import { randomBytes } from 'node:crypto'
import OAuth2Server from '@node-oauth/oauth2-server'
import { NativeAuthorizeParametersSchema, NativeTokenEnvelopeSchema, SyncEntityTypeSchema, type NativeAuthorizeParameters } from '@techspar/contracts'
import {
  AppError, DeviceNonceChallenge, NATIVE_SYNC_CLIENT_ID, NATIVE_SYNC_SCOPE,
  type ApprovedNativeRequest, type DeviceProofVerifier, type NativeAuthorizationRequest, type NativeGrantRepository,
  type NativeTokenEnvelope, type NewDeviceTokens, type StoredNativeCode, type StoredRefreshToken,
  type SyncPrincipal, type WebSession, type NativeAuthorizationUseCases,
} from '@techspar/core'

export { DeviceNonceChallenge } from '@techspar/core'
function tokenSecret(): string { return randomBytes(32).toString('base64url') }
function nativeClient(redirectUri?: string): OAuth2Server.Client {
  return { id: NATIVE_SYNC_CLIENT_ID, grants: ['authorization_code', 'refresh_token'], redirectUris: redirectUri ? [redirectUri] : [] }
}
function oauthRequest(body: Record<string, string>): OAuth2Server.Request {
  return new OAuth2Server.Request({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded',
    'content-length': String(Buffer.byteLength(new URLSearchParams(body).toString())) }, query: {}, body })
}
function sourceTokens(token: Omit<OAuth2Server.Token, 'client' | 'user'>): NewDeviceTokens {
  if (typeof token.accessToken !== 'string' || typeof token.refreshToken !== 'string' ||
    !(token.accessTokenExpiresAt instanceof Date) || !(token.refreshTokenExpiresAt instanceof Date)) throw new Error('OAuth library returned incomplete token attributes')
  return { accessToken: token.accessToken, refreshToken: token.refreshToken,
    accessExpiresAt: token.accessTokenExpiresAt.getTime(), refreshExpiresAt: token.refreshTokenExpiresAt.getTime() }
}

export class NativeOAuthProtocol implements NativeAuthorizationUseCases {
  constructor(private readonly repository: NativeGrantRepository, private readonly proofs: DeviceProofVerifier,
    readonly origin: string, private readonly now: () => number = Date.now) {
    const url = new URL(origin)
    if (url.protocol !== 'https:' || url.origin !== origin) throw new Error('OAuth issuer requires an exact HTTPS origin')
  }
  begin(input: NativeAuthorizeParameters): NativeAuthorizationRequest {
    const params = NativeAuthorizeParametersSchema.parse(input), redirect = new URL(params.redirect_uri)
    if (redirect.protocol !== 'http:' || redirect.hostname !== '127.0.0.1' || !redirect.port || Number(redirect.port) < 1024 ||
      redirect.pathname !== '/oauth/callback' || redirect.search || redirect.hash || redirect.username || redirect.password)
      throw new AppError('Native redirect must use the registered loopback callback', 422, 'invalid_redirect_uri')
    const request: NativeAuthorizationRequest = { id: crypto.randomUUID(), clientId: params.client_id, deviceId: params.device_id, deviceName: params.device_name,
      redirectUri: params.redirect_uri, state: params.state, challenge: params.code_challenge, keyThumbprint: params.dpop_jkt,
      ...(params.replica_instance_id ? { replicaInstanceId: params.replica_instance_id } : {}),
      entityTypes: [...SyncEntityTypeSchema.options], expiresAt: this.now() + 5 * 60_000 }
    this.repository.request(request)
    return request
  }
  pending(id: string): NativeAuthorizationRequest | undefined { return this.repository.pending(id) }
  devices(accountId: string) { return this.repository.devices(accountId) }
  revokeDevice(accountId: string, deviceId: string): void { this.repository.revokeDevice(accountId, deviceId) }
  async approve(id: string, session: WebSession): Promise<string> {
    const approved = this.repository.approve(id, session), client = nativeClient(approved.redirectUri)
    const user = { id: approved.accountId }
    const model: OAuth2Server.AuthorizationCodeModel = {
      async getClient(clientId, secret) { return clientId === client.id && !secret ? client : false },
      async getAccessToken() { return false },
      async getAuthorizationCode() { return false },
      async revokeAuthorizationCode() { return false },
      async saveToken() { throw new Error('Approval cannot issue device tokens') },
      async generateAuthorizationCode() { return tokenSecret() },
      validateScope: async (_user, _client, scope) => this.validScope(scope) ? scope! : false,
      saveAuthorizationCode: async code => {
        this.repository.saveCode(approved, code.authorizationCode, code.expiresAt.getTime())
        return { ...code, client, user }
      },
    }
    const server = this.server(model), response = new OAuth2Server.Response()
    await server.authorize(oauthRequest({ client_id: client.id, response_type: 'code', scope: NATIVE_SYNC_SCOPE,
      redirect_uri: approved.redirectUri, state: approved.state, code_challenge: approved.challenge, code_challenge_method: 'S256' }), response,
    { authenticateHandler: { handle: async () => user }, authorizationCodeLifetime: 120 })
    const location = response.headers?.location
    if (!location) throw new Error('OAuth authorization did not return a callback')
    const redirect = new URL(location), expected = new URL(approved.redirectUri)
    if (redirect.origin !== expected.origin || redirect.pathname !== expected.pathname || !redirect.searchParams.get('code') || redirect.searchParams.get('state') !== approved.state)
      throw new Error('OAuth library produced an invalid native callback')
    redirect.searchParams.set('iss', this.origin)
    return redirect.href
  }
  private validScope(scope: string[] | undefined): boolean {
    return Boolean(scope && scope.length === 2 && new Set(scope).size === 2 && scope.includes('sync:read') && scope.includes('sync:write'))
  }
  private server(model: OAuth2Server.AuthorizationCodeModel | OAuth2Server.RefreshTokenModel): OAuth2Server {
    return new OAuth2Server({ model, accessTokenLifetime: 600, refreshTokenLifetime: 30 * 86400, requirePKCE: true,
      requireClientAuthentication: { authorization_code: false, refresh_token: false }, alwaysIssueNewRefreshToken: true, allowExtendedTokenAttributes: true })
  }
  private async proof(proof: string, method: string, url: string, expectedThumbprint: string, accessToken?: string): Promise<void> {
    const verified = await this.proofs.verify(proof, { method, url, accessToken })
    if (verified.keyThumbprint !== expectedThumbprint) throw new AppError('Device proof is not bound to this grant', 401, 'invalid_dpop_proof')
    const accepted = this.repository.acceptProof(verified)
    if (!accepted.accepted) {
      if (accepted.nonce) throw new DeviceNonceChallenge(accepted.nonce)
      throw new AppError('DPoP proof expired or was replayed', 401, 'invalid_dpop_proof')
    }
  }
  async token(body: Record<string, string>, proof: string): Promise<NativeTokenEnvelope> {
    if (body.client_id !== NATIVE_SYNC_CLIENT_ID || Object.hasOwn(body, 'client_secret') ||
      (body.scope !== undefined && body.scope !== NATIVE_SYNC_SCOPE)) throw new AppError('Invalid native token request', 400, 'invalid_request')
    const type = body.grant_type
    if (type !== 'authorization_code' && type !== 'refresh_token') throw new AppError('Unsupported native grant', 400, 'unsupported_grant_type')
    const allowed = new Set(type === 'authorization_code'
      ? ['grant_type', 'client_id', 'code', 'code_verifier', 'redirect_uri', 'scope']
      : ['grant_type', 'client_id', 'refresh_token', 'refresh_attempt_id', 'scope'])
    if (Object.keys(body).some(key => !allowed.has(key))) throw new AppError('Unexpected native grant parameter', 400, 'invalid_request')
    let storedCode: StoredNativeCode | undefined, storedRefresh: StoredRefreshToken | undefined
    let attempt = crypto.randomUUID()
    if (type === 'authorization_code') {
      if (!body.code || body.code.length > 128) throw new AppError('Invalid authorization code', 400, 'invalid_grant')
      storedCode = this.repository.code(body.code)
      if (!storedCode) throw new AppError('Authorization code is unavailable', 400, 'invalid_grant')
      await this.proof(proof, 'POST', `${this.origin}/api/auth/token`, storedCode.keyThumbprint)
    } else {
      if (!body.refresh_token || body.refresh_token.length > 128 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.refresh_attempt_id ?? ''))
        throw new AppError('A persisted refresh attempt is required', 400, 'invalid_request')
      attempt = body.refresh_attempt_id! as typeof attempt
      storedRefresh = this.repository.refresh(body.refresh_token)
      if (!storedRefresh) throw new AppError('Refresh authorization is unavailable', 400, 'invalid_grant')
      await this.proof(proof, 'POST', `${this.origin}/api/auth/token`, storedRefresh.grant.keyThumbprint)
      const recovered = this.repository.recoverRefresh(storedRefresh.id, attempt, storedRefresh.grant.keyThumbprint)
      if (recovered) return NativeTokenEnvelopeSchema.parse(recovered)
    }
    const client = nativeClient(storedCode?.redirectUri), user = { id: storedCode?.accountId ?? storedRefresh!.grant.accountId }
    let issued: NativeTokenEnvelope | undefined
    const model: OAuth2Server.AuthorizationCodeModel & OAuth2Server.RefreshTokenModel = {
      async getClient(id, secret) { return id === client.id && !secret ? client : false },
      async getAccessToken() { return false },
      async generateAccessToken() { return tokenSecret() }, async generateRefreshToken() { return tokenSecret() },
      validateScope: async (_user, _client, scope) => this.validScope(scope) ? scope! : false,
      async saveAuthorizationCode() { throw new Error('Token exchange cannot create an approval') },
      getAuthorizationCode: async raw => {
        const code = this.repository.code(raw)
        return code && storedCode && code.codeId === storedCode.codeId ? { authorizationCode: raw, expiresAt: new Date(code.codeExpiresAt),
          redirectUri: code.redirectUri, codeChallenge: code.challenge, codeChallengeMethod: 'S256', client, user, scope: ['sync:read', 'sync:write'] } : false
      },
      revokeAuthorizationCode: async () => Boolean(storedCode && this.repository.reserveCode(storedCode.codeId, attempt)),
      getRefreshToken: async raw => {
        const token = this.repository.refresh(raw)
        return token && storedRefresh && token.id === storedRefresh.id ? { refreshToken: raw,
          refreshTokenExpiresAt: new Date(token.expiresAt), client, user, scope: ['sync:read', 'sync:write'] } : false
      },
      revokeToken: async () => Boolean(storedRefresh && this.repository.reserveRefresh(storedRefresh.id, attempt)),
      saveToken: async token => {
        const input = sourceTokens(token)
        issued = storedCode ? this.repository.issueCodeTokens(storedCode.codeId, attempt, input, storedCode.keyThumbprint)
          : this.repository.issueRefreshTokens(storedRefresh!.id, attempt, input, storedRefresh!.grant.keyThumbprint)
        return { ...token, accessToken: token.accessToken, client, user, token_type: 'DPoP' }
      },
    }
    try {
      await this.server(model).token(oauthRequest(body), new OAuth2Server.Response())
      if (!issued) throw new Error('OAuth exchange did not commit device credentials')
      return NativeTokenEnvelopeSchema.parse(issued)
    } catch (error) {
      if (storedCode) this.repository.denyCode(storedCode.codeId, attempt)
      if (storedRefresh) {
        const recovered = this.repository.recoverRefresh(storedRefresh.id, attempt, storedRefresh.grant.keyThumbprint)
        if (recovered) return NativeTokenEnvelopeSchema.parse(recovered)
      }
      if (error instanceof OAuth2Server.OAuthError && error.inner instanceof AppError) throw error.inner
      if (error instanceof OAuth2Server.OAuthError) throw new AppError(error.message, error.code, error.name)
      throw error
    }
  }
  async authenticate(authorization: string, proof: string, method: string, pathname: string): Promise<SyncPrincipal> {
    const match = /^DPoP ([A-Za-z0-9_-]{43})$/i.exec(authorization)
    if (!match) throw new AppError('A sender-bound device token is required', 401, 'authentication_required')
    const token = this.repository.access(match[1]!)
    if (!token) throw new AppError('Device token is expired or revoked', 401, 'device_revoked')
    await this.proof(proof, method, `${this.origin}${pathname}`, token.keyThumbprint, match[1]!)
    if (!this.repository.validPrincipal(token)) throw new AppError('Device authorization changed while verifying the proof', 401, 'device_revoked')
    return token
  }
}
