import * as oauth from 'oauth4webapi'
import { NativeAuthorizeParametersSchema, NativeTokenEnvelopeSchema, SyncCapabilitiesSchema, SyncChangesPageSchema, SyncHttpCommandSchema, SyncPushResultSchema, SyncSnapshotPageSchema, SyncBlobChunkSchema, SyncBlobStatusSchema,
  type SyncHttpCommand } from '@techspar/contracts'
import type { NativeCredential } from './credential-store.ts'

export type NativeTokenResult = ReturnType<typeof NativeTokenEnvelopeSchema.parse>
export type NativeNetwork = (input: RequestInfo | URL, options?: RequestInit) => Promise<Response>
export class NativeHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}
function tokenResult(value: unknown): NativeTokenResult {
  const parsed = NativeTokenEnvelopeSchema.safeParse(value)
  if (!parsed.success) throw new NativeHttpError(502, 'invalid_token_response', 'Cloud returned invalid native credentials')
  return parsed.data
}

/** Network and signing stay in the main process. The host never accepts an arbitrary target URL. */
export class NativeOAuthClient {
  private readonly client: oauth.Client = { client_id: 'techspar-desktop' }
  private readonly authority: oauth.AuthorizationServer
  private readonly dpop: oauth.DPoPHandle
  private constructor(readonly origin: string, pair: CryptoKeyPair, private readonly network: NativeNetwork) {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'https:' || parsed.origin !== origin) throw new Error('Cloud sync requires an exact HTTPS origin')
    this.authority = { issuer: origin, authorization_response_iss_parameter_supported: true,
      authorization_endpoint: `${origin}/api/auth/authorize`, token_endpoint: `${origin}/api/auth/token`, code_challenge_methods_supported: ['S256'] }
    this.dpop = oauth.DPoP(this.client, pair)
  }
  static async fromCredential(credential: NativeCredential, network: NativeNetwork = fetch): Promise<NativeOAuthClient> {
    const { d: _, ...publicKey } = credential.key
    const [publicCryptoKey, privateCryptoKey] = await Promise.all([
      crypto.subtle.importKey('jwk', publicKey, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']),
      crypto.subtle.importKey('jwk', credential.key, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']),
    ])
    return new NativeOAuthClient(credential.origin, { publicKey: publicCryptoKey, privateKey: privateCryptoKey }, network)
  }
  private readonly fixedFetch = async (url: string, options: RequestInit): Promise<Response> => {
    const endpoint = new URL(url)
    if (endpoint.origin !== this.origin || !['/.well-known/oauth-authorization-server', '/api/auth/token'].includes(endpoint.pathname) || endpoint.search)
      throw new Error('Native OAuth attempted an unapproved endpoint')
    const response = await this.network(endpoint, { ...options, redirect: 'error', signal: AbortSignal.timeout(15_000) })
    if (response.status >= 300 && response.status < 400) throw new NativeHttpError(response.status, 'unexpected_redirect', 'Cloud authentication cannot redirect to another endpoint')
    return response
  }
  async discover(): Promise<void> {
    const response = await oauth.discoveryRequest(new URL(this.origin), { algorithm: 'oauth2', [oauth.customFetch]: this.fixedFetch })
    const metadata = await oauth.processDiscoveryResponse(new URL(this.origin), response)
    if (metadata.authorization_endpoint !== this.authority.authorization_endpoint || metadata.token_endpoint !== this.authority.token_endpoint ||
      metadata.authorization_response_iss_parameter_supported !== true || !metadata.code_challenge_methods_supported?.includes('S256') ||
      !Array.isArray(metadata.dpop_signing_alg_values_supported) || !metadata.dpop_signing_alg_values_supported.includes('ES256'))
      throw new Error('Cloud server does not provide the required native authorization protocol')
  }
  async authorizationUrl(credential: NativeCredential, redirectUri: string, state: string, verifier: string): Promise<string> {
    const parameters = NativeAuthorizeParametersSchema.parse({ client_id: this.client.client_id, response_type: 'code', device_id: credential.deviceId,
      ...(credential.replicaInstanceId ? { replica_instance_id: credential.replicaInstanceId } : {}),
      device_name: credential.deviceName, redirect_uri: redirectUri, state, scope: 'sync:read sync:write',
      code_challenge: await oauth.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256', dpop_jkt: await this.dpop.calculateThumbprint() })
    const url = new URL(this.authority.authorization_endpoint!)
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(parameters)) if (value !== undefined) query.set(key, value)
    url.search = query.toString()
    return url.href
  }
  async exchange(callback: URL, redirectUri: string, verifier: string, state: string): Promise<NativeTokenResult> {
    const registered = new URL(redirectUri)
    if (callback.origin !== registered.origin || callback.pathname !== registered.pathname) throw new Error('Native callback does not match this loopback listener')
    const parameters = oauth.validateAuthResponse(this.authority, this.client, callback, state)
    return this.retryNonce(async () => {
      const response = await oauth.authorizationCodeGrantRequest(this.authority, this.client, oauth.None(), parameters, redirectUri, verifier,
        { DPoP: this.dpop, [oauth.customFetch]: this.fixedFetch })
      const raw = response.clone()
      await oauth.processAuthorizationCodeResponse(this.authority, this.client, response)
      return tokenResult(await raw.json())
    })
  }
  async refresh(refreshToken: string, attemptId: string): Promise<NativeTokenResult> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(attemptId)) throw new Error('Refresh requires a durable UUID attempt')
    return this.retryNonce(async () => {
      const response = await oauth.refreshTokenGrantRequest(this.authority, this.client, oauth.None(), refreshToken,
        { DPoP: this.dpop, additionalParameters: { refresh_attempt_id: attemptId }, [oauth.customFetch]: this.fixedFetch })
      const raw = response.clone()
      await oauth.processRefreshTokenResponse(this.authority, this.client, response)
      return tokenResult(await raw.json())
    })
  }
  async execute(input: SyncHttpCommand, accessToken: string): Promise<unknown> {
    const command = SyncHttpCommandSchema.parse(input), url = new URL(`/api/sync/v1/${command.kind}`, this.origin)
    let body: string | undefined
    if (command.kind === 'push') body = JSON.stringify(command.request)
    else if (command.kind === 'ack') body = JSON.stringify({ epoch: command.epoch, cursor: command.cursor })
    else if (command.kind === 'blob_begin') body = JSON.stringify({ epoch: command.epoch, reference: command.reference })
    else if (command.kind === 'blob_write') body = JSON.stringify({ epoch: command.epoch, chunk: command.chunk })
    else if (command.kind === 'blob_finish') body = JSON.stringify({ epoch: command.epoch, handle: command.handle })
    else if (command.kind !== 'capabilities') for (const [key, value] of Object.entries(command)) {
      if (key !== 'kind' && value !== undefined) url.searchParams.set(key, String(value))
    }
    const response = await this.retryNonce(() => oauth.protectedResourceRequest(accessToken, body === undefined ? 'GET' : 'POST', url,
      new Headers(body === undefined ? {} : { 'Content-Type': 'application/json' }), body, { DPoP: this.dpop,
        [oauth.customFetch]: async (endpoint, options) => {
          const fixed = new URL(endpoint)
          if (fixed.origin !== this.origin || fixed.pathname !== url.pathname || fixed.search !== url.search) throw new Error('Sync attempted an unapproved endpoint')
          if (options.body !== undefined && options.body !== null && typeof options.body !== 'string') throw new Error('Sync JSON transport received an unsupported body')
          const result = await this.network(fixed, { ...options, body: options.body, redirect: 'error', signal: AbortSignal.timeout(30_000) })
          if (result.status >= 300 && result.status < 400) throw new NativeHttpError(result.status, 'unexpected_redirect', 'Sync endpoint cannot redirect')
          return result
        } }))
    const result: unknown = await response.json()
    if (!response.ok) {
      const error = result as { detail?: unknown; code?: unknown }
      throw new NativeHttpError(response.status, typeof error?.code === 'string' ? error.code : 'sync_http_error',
        typeof error?.detail === 'string' ? error.detail : `Cloud sync failed with HTTP ${response.status}`)
    }
    const responseSchema = command.kind === 'capabilities' ? SyncCapabilitiesSchema : command.kind === 'changes' ? SyncChangesPageSchema
      : command.kind === 'push' ? SyncPushResultSchema : command.kind === 'snapshot' ? SyncSnapshotPageSchema
      : command.kind === 'blob_read' ? SyncBlobChunkSchema : command.kind === 'blob_status' ? SyncBlobStatusSchema.nullable()
      : command.kind.startsWith('blob_') ? SyncBlobStatusSchema : undefined
    if (responseSchema) {
      const parsed = responseSchema.safeParse(result)
      if (!parsed.success) {
        if (command.kind === 'capabilities' && result && typeof result === 'object' && typeof (result as { protocolVersion?: unknown }).protocolVersion === 'number' && (result as { protocolVersion: number }).protocolVersion !== 1)
          throw new NativeHttpError(409, 'upgrade_required', 'Cloud sync protocol requires a compatible desktop client')
        throw new NativeHttpError(502, 'invalid_sync_response', 'Cloud sync response failed contract validation')
      }
      return parsed.data
    }
    switch (command.kind) {
      case 'ack': {
        if (!result || typeof result !== 'object' || Array.isArray(result) || Object.keys(result).length !== 1 || (result as { status?: unknown }).status !== 'ok')
          throw new NativeHttpError(502, 'invalid_sync_response', 'Cloud did not confirm the persisted cursor')
        return result
      }
      default: throw new NativeHttpError(502, 'invalid_sync_response', 'Unsupported sync response command')
    }
  }
  private async retryNonce<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation() }
    catch (error) { if (!oauth.isDPoPNonceError(error)) throw error; return operation() }
  }
}
