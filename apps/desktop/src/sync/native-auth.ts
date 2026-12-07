import * as oauth from 'oauth4webapi'
import { parseNativeCredential, type NativeCredential, type NativeCredentialStore } from './credential-store.ts'
import { NativeOAuthClient, type NativeNetwork } from './native-oauth-client.ts'
import { openLoopbackCallback, type LoopbackCallback } from './loopback-callback.ts'

export type DesktopCloudIdentity = { origin: string; localAccountId: string; cloudAccountId: string; deviceId: string;
  serverInstanceId: string; epoch: string; generation: string }
function publicIdentity(credential: NativeCredential): DesktopCloudIdentity {
  if (!credential.tokens) throw new Error('桌面设备尚未获得授权')
  return { origin: credential.origin, localAccountId: credential.localAccountId, cloudAccountId: credential.tokens.cloud_account_id,
    deviceId: credential.deviceId, serverInstanceId: credential.tokens.server_instance_id, epoch: credential.tokens.epoch, generation: credential.tokens.replica_generation }
}

/** Owns the browser flow and durable refresh attempt; only a nonsecret binding identity leaves this host. */
export class NativeAuthHost {
  private authorizing = false
  private generation = 0
  private callback?: LoopbackCallback
  private refreshing?: Promise<NativeCredential>
  constructor(private readonly store: NativeCredentialStore, private readonly openBrowser: (url: string) => Promise<void>,
    private readonly network: NativeNetwork = fetch, private readonly now: () => number = Date.now) {}
  identity(): DesktopCloudIdentity | undefined {
    const credential = this.store.load()
    return credential?.tokens ? publicIdentity(credential) : undefined
  }
  workspaceInstance(): string | undefined { return this.store.load()?.replicaInstanceId }
  async connect(input: { origin: string; localAccountId: string; deviceName: string; replicaInstanceId?: string }): Promise<DesktopCloudIdentity> {
    if (this.authorizing) throw new Error('设备授权正在进行，请完成或取消当前请求')
    this.authorizing = true
    const generation = ++this.generation
    try {
      const previous = this.store.load()
      if (previous?.tokens) throw new Error('此工作区已连接云端，请先断开当前绑定')
      const pair = await oauth.generateKeyPair('ES256', { extractable: true }), jwk = await crypto.subtle.exportKey('jwk', pair.privateKey)
      const credential = parseNativeCredential({ version: 1, ...input, deviceId: crypto.randomUUID(),
        key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d } })
      this.store.save(credential)
      const client = await NativeOAuthClient.fromCredential(credential, this.network)
      await client.discover()
      if (generation !== this.generation) throw new Error('桌面授权已取消')
      const state = oauth.generateRandomState(), verifier = oauth.generateRandomCodeVerifier()
      const callback = await openLoopbackCallback(state, input.origin)
      this.callback = callback
      const response = callback.callback.then(url => ({ ok: true as const, url }), error => ({ ok: false as const, error }))
      await this.openBrowser(await client.authorizationUrl(credential, callback.redirectUri, state, verifier))
      const result = await response
      if (!result.ok) throw result.error
      const tokens = await client.exchange(result.url, callback.redirectUri, verifier, state)
      const current = this.store.load()
      if (generation !== this.generation || !current || current.deviceId !== credential.deviceId || current.origin !== credential.origin || current.localAccountId !== credential.localAccountId || current.replicaInstanceId !== credential.replicaInstanceId)
        throw new Error('工作区绑定已变化，迟到的授权响应未应用')
      const authorized = parseNativeCredential({ ...credential, tokens, accessExpiresAt: this.now() + tokens.expires_in * 1000 })
      this.store.save(authorized)
      return publicIdentity(authorized)
    } finally {
      await this.callback?.cancel(); this.callback = undefined; this.authorizing = false
    }
  }
  async cancel(): Promise<void> { this.generation++; await this.callback?.cancel() }
  async credential(): Promise<NativeCredential> {
    if (this.refreshing) return this.refreshing
    const credential = this.store.load()
    if (!credential?.tokens) throw new Error('此工作区尚未连接云端')
    if (!credential.refreshAttemptId && credential.accessExpiresAt! > this.now() + 30_000) return credential
    const operation = this.refresh(credential)
    const tracked = operation.finally(() => { if (this.refreshing === tracked) this.refreshing = undefined })
    this.refreshing = tracked
    return tracked
  }
  private async refresh(credential: NativeCredential): Promise<NativeCredential> {
    const attempt = credential.refreshAttemptId ?? crypto.randomUUID()
    const pending = { ...credential, refreshAttemptId: attempt }
    this.store.save(pending)
    const client = await NativeOAuthClient.fromCredential(pending, this.network)
    const tokens = await client.refresh(pending.tokens!.refresh_token, attempt)
    const current = this.store.load()
    if (!current || current.origin !== pending.origin || current.localAccountId !== pending.localAccountId || current.deviceId !== pending.deviceId ||
      current.refreshAttemptId !== attempt || current.tokens?.refresh_token !== pending.tokens!.refresh_token)
      throw new Error('工作区绑定已变化，迟到的令牌轮换响应未应用')
    if (tokens.device_id !== pending.deviceId || tokens.cloud_account_id !== pending.tokens!.cloud_account_id ||
      tokens.server_instance_id !== pending.tokens!.server_instance_id || tokens.replica_generation !== pending.tokens!.replica_generation || tokens.replica_instance_id !== pending.replicaInstanceId)
      throw new Error('服务端令牌轮换改变了授权身份，请重新连接')
    const { refreshAttemptId: _, ...value } = pending
    const refreshed = parseNativeCredential({ ...value, tokens, accessExpiresAt: this.now() + tokens.expires_in * 1000 })
    this.store.save(refreshed)
    return refreshed
  }
}
