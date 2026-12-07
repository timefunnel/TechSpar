import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { NativeAuthHost } from './native-auth.ts'
import type { NativeCredential, NativeCredentialStore } from './credential-store.ts'
import type { NativeNetwork } from './native-oauth-client.ts'

const origin = 'https://sync.example.test'
class MemoryCredentials implements NativeCredentialStore {
  value?: NativeCredential
  load() { return this.value ? structuredClone(this.value) : undefined }
  save(value: NativeCredential) { this.value = structuredClone(value) }
  clear() { this.value = undefined }
}
function fixture() {
  const store = new MemoryCredentials(); let time = Date.now()
  const envelope = () => ({ token_type: 'DPoP' as const, access_token: randomBytes(32).toString('base64url'), refresh_token: randomBytes(32).toString('base64url'), expires_in: 600,
    scope: 'sync:read sync:write' as const, device_id: store.value!.deviceId, cloud_account_id: 'synthetic-cloud',
    server_instance_id: 'b7b85980-ff4c-4be5-a3b8-1f5ed56e9a56', epoch: 'cce73802-f5c5-46cd-97a3-086f5df8a4cd', replica_generation: '1',
    ...(store.value!.replicaInstanceId ? { replica_instance_id: store.value!.replicaInstanceId } : {}) })
  const network: NativeNetwork = async (input) => new URL(String(input)).pathname.startsWith('/.well-known')
    ? Response.json({ issuer: origin, authorization_endpoint: `${origin}/api/auth/authorize`, token_endpoint: `${origin}/api/auth/token`,
      authorization_response_iss_parameter_supported: true, code_challenge_methods_supported: ['S256'], dpop_signing_alg_values_supported: ['ES256'] })
    : Response.json(envelope())
  const openBrowser = async (value: string) => {
    const authorization = new URL(value), callback = new URL(authorization.searchParams.get('redirect_uri')!)
    callback.search = new URLSearchParams({ state: authorization.searchParams.get('state')!, iss: origin, code: 'synthetic-code' }).toString()
    expect((await fetch(callback)).status).toBe(200)
  }
  const input = { origin, localAccountId: 'synthetic-local', deviceName: '合成桌面' }
  const host = new NativeAuthHost(store, openBrowser, network, () => time)
  return { store, host, envelope, network, openBrowser, input, now: () => time, advance: () => { time += 600_000 } }
}

test('the desktop auth host persists the grant and returns only the approved nonsecret identity', async () => {
  const { host, store, input } = fixture(), identity = await host.connect(input)
  expect(identity.cloudAccountId).toBe('synthetic-cloud'); expect(identity.localAccountId).toBe('synthetic-local')
  expect(JSON.stringify(identity)).not.toContain(store.value!.tokens!.refresh_token)
  expect(JSON.stringify(identity)).not.toContain(store.value!.key.d)
  expect(host.identity()).toEqual(identity)
  await expect(host.connect(input)).rejects.toThrow('已连接')
})

test('a lost refresh response retains its durable attempt so a fresh host can recover the same rotation', async () => {
  const f = fixture(); await f.host.connect(f.input); f.advance()
  const rotated = f.envelope(), attempts: string[] = []; let calls = 0
  const network: NativeNetwork = async (_input, options) => {
    const parameters = new URLSearchParams(String(options?.body)); attempts.push(parameters.get('refresh_attempt_id')!)
    expect(f.store.value?.refreshAttemptId).toBe(attempts.at(-1)); calls++
    if (calls === 1) throw new Error('synthetic response lost after remote commit')
    return Response.json(rotated)
  }
  const first = new NativeAuthHost(f.store, f.openBrowser, network, f.now)
  await expect(first.credential()).rejects.toThrow('response lost')
  expect(f.store.value?.refreshAttemptId).toBe(attempts[0])
  const reopened = new NativeAuthHost(f.store, f.openBrowser, network, f.now), restored = await reopened.credential()
  expect(restored.tokens).toEqual(rotated); expect(restored.refreshAttemptId).toBeUndefined()
  expect(attempts).toEqual([attempts[0]!, attempts[0]!])
})

test('concurrent refresh consumers use one rotation and a disconnected workspace rejects the late response', async () => {
  const f = fixture(); await f.host.connect(f.input); f.advance()
  const result = f.envelope(); let finish!: (response: Response) => void, calls = 0
  const network: NativeNetwork = async () => { calls++; return new Promise<Response>(resolve => { finish = resolve }) }
  const host = new NativeAuthHost(f.store, f.openBrowser, network, f.now)
  const first = host.credential(), second = host.credential()
  const rejected = Promise.all([first, second]).then(() => { throw new Error('Disconnected workspace accepted credentials') }, error => {
    expect(error.message).toContain('绑定已变化')
  })
  while (!finish) await new Promise(resolve => setTimeout(resolve, 0))
  expect(calls).toBe(1); f.store.clear(); finish(Response.json(result)); await rejected
  expect(f.store.value).toBeUndefined()
})

test('browser launch failure cancels the one-time listener and cannot become an approved connection', async () => {
  const f = fixture(), host = new NativeAuthHost(f.store, async () => { throw new Error('synthetic browser unavailable') }, f.network, f.now)
  await expect(host.connect(f.input)).rejects.toThrow('browser unavailable')
  expect(f.store.value?.tokens).toBeUndefined()
  expect(host.identity()).toBeUndefined()
})

test('workspace identity is bound into authorization and tokens while only nonsecret account identity leaves the main host', async () => {
  const f = fixture(), replica = crypto.randomUUID()
  const host = new NativeAuthHost(f.store, async value => { expect(new URL(value).searchParams.get('replica_instance_id')).toBe(replica); await f.openBrowser(value) }, f.network, f.now)
  const identity = await host.connect({ ...f.input, replicaInstanceId: replica })
  expect(host.workspaceInstance()).toBe(replica); expect(f.store.value!.tokens!.replica_instance_id).toBe(replica)
  expect(JSON.stringify(identity)).not.toContain(f.store.value!.tokens!.refresh_token)
})
test('a token exchange cannot bind this workspace to a different replica identity', async () => {
  const f = fixture(), network: NativeNetwork = async (url, options) => String(url).includes('.well-known') ? f.network(url, options) : Response.json({ ...f.envelope(), replica_instance_id: crypto.randomUUID() })
  const host = new NativeAuthHost(f.store, f.openBrowser, network, f.now)
  await expect(host.connect({ ...f.input, replicaInstanceId: crypto.randomUUID() })).rejects.toThrow('工作区绑定不一致')
  expect(host.identity()).toBeUndefined(); expect(f.store.value!.tokens).toBeUndefined()
})
