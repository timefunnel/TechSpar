import { afterEach, expect, test } from 'bun:test'
import * as oauth from 'oauth4webapi'
import { randomBytes } from 'node:crypto'
import { startProtectedSidecarBridge, type ProtectedSidecarBridge } from './sidecar-bridge.ts'
import type { NativeCredential } from './credential-store.ts'
import type { NativeNetwork } from './native-oauth-client.ts'
import type { SyncBindingIdentity } from '@techspar/contracts'

const running: ProtectedSidecarBridge[] = []
const identities = new Map<ProtectedSidecarBridge, SyncBindingIdentity>()
afterEach(async () => { for (const bridge of running.splice(0)) await bridge.stop() })
async function fixture() {
  const pair = await oauth.generateKeyPair('ES256', { extractable: true }), jwk = await crypto.subtle.exportKey('jwk', pair.privateKey)
  const id = crypto.randomUUID(), identity = { instanceId: crypto.randomUUID(), epoch: crypto.randomUUID(), protocolVersion: 1 }
  const credential: NativeCredential = { version: 1, origin: 'https://sync.example.test', localAccountId: 'synthetic-local', deviceName: '合成桌面', deviceId: id,
    key: { kty: 'EC', crv: 'P-256', x: jwk.x!, y: jwk.y!, d: jwk.d! }, accessExpiresAt: Date.now() + 600000,
    tokens: { token_type: 'DPoP', access_token: randomBytes(32).toString('base64url'), refresh_token: randomBytes(32).toString('base64url'), expires_in: 600,
      scope: 'sync:read sync:write', device_id: id, cloud_account_id: 'synthetic-cloud', server_instance_id: identity.instanceId, epoch: identity.epoch, replica_generation: '1' } }
  let networkCalls = 0, credentialCalls = 0
  const network: NativeNetwork = async (input, options) => {
    networkCalls++; expect(String(input)).toBe('https://sync.example.test/api/sync/v1/capabilities')
    expect(new Headers(options?.headers).get('authorization')).toBe(`DPoP ${credential.tokens!.access_token}`)
    expect(new Headers(options?.headers).get('dpop')?.split('.')).toHaveLength(3)
    return Response.json(identity)
  }
  const approved: SyncBindingIdentity = { origin: credential.origin, localAccountId: credential.localAccountId, deviceId: credential.deviceId,
    cloudAccountId: credential.tokens!.cloud_account_id, serverInstanceId: identity.instanceId, epoch: identity.epoch, generation: '1' }
  const bridge = await startProtectedSidecarBridge({ async credential() { credentialCalls++; return credential }, identity: () => approved }, network); running.push(bridge); identities.set(bridge, approved)
  return { bridge, identity, credential, counts: () => ({ networkCalls, credentialCalls }) }
}
function invoke(bridge: ProtectedSidecarBridge, command: unknown = { kind: 'capabilities' }, account = 'synthetic-local', extra: HeadersInit = {}) {
  const headers = new Headers({ 'content-type': 'application/json', 'x-techspar-sync-capability': bridge.capability })
  new Headers(extra).forEach((value, key) => headers.set(key, value))
  const identity = { ...(identities.get(bridge) ?? { origin: 'https://sync.example.test', serverInstanceId: crypto.randomUUID(), cloudAccountId: 'synthetic-cloud',
    deviceId: crypto.randomUUID(), epoch: crypto.randomUUID(), generation: '1' }), localAccountId: account }
  return fetch(`${bridge.origin}/private/sync/request`, { method: 'POST', headers, body: JSON.stringify({ identity, command }) })
}
test('only the per-launch sidecar capability can invoke the private typed bridge', async () => {
  const f = await fixture()
  const denied: HeadersInit[] = [{ 'x-techspar-sync-capability': '' }, { 'x-techspar-sync-capability': 'é'.repeat(43) }, { origin: 'https://attacker.example' }, { host: 'attacker.example' }, { cookie: 'anything' }]
  for (const extra of denied)
    expect((await invoke(f.bridge, undefined, undefined, extra)).status).toBe(401)
  expect(f.counts()).toEqual({ networkCalls: 0, credentialCalls: 0 })
  const response = await invoke(f.bridge), text = await response.text()
  expect(response.status).toBe(200); expect(JSON.parse(text)).toEqual(f.identity)
  expect(text).not.toContain(f.credential.key.d); expect(text).not.toContain(f.credential.tokens!.refresh_token)
})
test('the bridge rejects general fetch/sign commands, unknown fields and another local account', async () => {
  const f = await fixture()
  expect((await invoke(f.bridge, { kind: 'fetch', url: 'https://attacker.example' })).status).toBe(422)
  expect((await invoke(f.bridge, { kind: 'capabilities', headers: { Authorization: 'synthetic' } })).status).toBe(422)
  expect((await invoke(f.bridge, { kind: 'capabilities' }, 'another-local')).status).toBe(403)
  expect(f.counts().networkCalls).toBe(0)
})
test('an unavailable credential produces an explicit bridge failure', async () => {
  const bridge = await startProtectedSidecarBridge({ async credential() { throw new Error('synthetic keychain locked') }, identity: () => undefined }); running.push(bridge)
  const response = await invoke(bridge)
  expect(response.status).toBe(502); expect(await response.json()).toMatchObject({ code: 'private_sync_failed', detail: 'synthetic keychain locked' })
})
