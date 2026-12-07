import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { createHash, randomBytes } from 'node:crypto'
import { SyncEntityTypeSchema, type NativeAuthorizeParameters } from '@techspar/contracts'
import { AuthService, WebSessionService, type NativeTokenEnvelope, type PasswordHasher } from '@techspar/core'
import { BunNativeGrantRepository, BunUserRepository, BunWebSessionRepository } from '@techspar/db'
import { AesGcmSyncSecretCodec } from './sync-secret-codec.ts'
import { JoseDeviceProofVerifier } from './device-proof-verifier.ts'
import { DeviceNonceChallenge, NativeOAuthProtocol } from './native-oauth-protocol.ts'

const ORIGIN = 'https://sync.example.test'
const ACCOUNT = 'synthetic-account'
const passwords: PasswordHasher = { async hash(value) { return `test-only:${value}` }, async verify(value, hash) { return hash === `test-only:${value}` } }

let db: Database, users: BunUserRepository, sessions: WebSessionService, grants: BunNativeGrantRepository, protocol: NativeOAuthProtocol
let time: number, nonce: string | undefined
let pair: Awaited<ReturnType<typeof generateKeyPair>>, publicJwk: Awaited<ReturnType<typeof exportJWK>>, thumb: string
const host = { instanceId: 'eeb4c246-22c5-49b9-8d7e-433c2a4f2960', epoch: 'b6a63db7-63e0-4f98-a1f3-a2af43af9d5b' }

beforeEach(async () => {
  time = Date.now(); nonce = undefined
  db = new Database(':memory:')
  users = new BunUserRepository(db, 'owner@example.test'); users.initialize()
  await users.create({ id: ACCOUNT, email: 'owner@example.test', password: await passwords.hash('synthetic-old-password'), name: '测试账户' })
  sessions = new WebSessionService(users, new BunWebSessionRepository(db, () => time), () => time)
  grants = new BunNativeGrantRepository(db, new AesGcmSyncSecretCodec(randomBytes(32).toString('base64url')), () => host, () => time)
  protocol = new NativeOAuthProtocol(grants, new JoseDeviceProofVerifier(() => time), ORIGIN, () => time)
  pair = await generateKeyPair('ES256', { extractable: true }); publicJwk = await exportJWK(pair.publicKey); thumb = await calculateJwkThumbprint(publicJwk)
})
afterEach(() => { db.close() })

async function proof(method = 'POST', path = '/api/auth/token', access?: string, options: Record<string, unknown> = {}): Promise<string> {
  return new SignJWT({ jti: crypto.randomUUID(), iat: Math.floor(time / 1000), htm: method, htu: `${ORIGIN}${path}`,
    ...(nonce ? { nonce } : {}), ...(access ? { ath: createHash('sha256').update(access).digest('base64url') } : {}), ...options })
    .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: publicJwk }).sign(pair.privateKey)
}
async function pendingCode(replicaInstanceId?: string) {
  const verifier = randomBytes(32).toString('base64url')
  const parameters: NativeAuthorizeParameters = { client_id: 'techspar-desktop', response_type: 'code', device_id: crypto.randomUUID(), device_name: '合成桌面',
    ...(replicaInstanceId ? { replica_instance_id: replicaInstanceId } : {}),
    redirect_uri: 'http://127.0.0.1:49876/oauth/callback', state: randomBytes(32).toString('base64url'), code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), dpop_jkt: thumb, scope: 'sync:read sync:write' }
  const pending = protocol.begin(parameters), web = await sessions.create(ACCOUNT, 0)
  const redirect = new URL(await protocol.approve(pending.id, sessions.session(web)!))
  expect(redirect.searchParams.get('state')).toBe(parameters.state)
  expect(redirect.searchParams.get('iss')).toBe(ORIGIN)
  return { parameters, verifier, code: redirect.searchParams.get('code')!, web }
}
async function token(body: Record<string, string>): Promise<NativeTokenEnvelope> {
  try { return await protocol.token(body, await proof()) }
  catch (error) {
    if (!(error instanceof DeviceNonceChallenge)) throw error
    nonce = error.nonce
    return protocol.token(body, await proof())
  }
}
async function paired(replicaInstanceId?: string) {
  const pending = await pendingCode(replicaInstanceId)
  const issued = await token({ grant_type: 'authorization_code', client_id: 'techspar-desktop', code: pending.code,
    code_verifier: pending.verifier, redirect_uri: pending.parameters.redirect_uri })
  return { pending, issued }
}
const refreshBody = (issued: NativeTokenEnvelope, attempt = crypto.randomUUID()): Record<string, string> => ({
  grant_type: 'refresh_token', client_id: 'techspar-desktop', refresh_token: issued.refresh_token, refresh_attempt_id: attempt,
})

describe('native authorization with real SQLite and ES256 proofs', () => {
  test('the approved workspace is bound into access principals and refresh receipts; a forged workspace principal is rejected', async () => {
    const replica = crypto.randomUUID(), { issued } = await paired(replica), captured = grants.access(issued.access_token)!
    expect(issued.replica_instance_id).toBe(replica); expect(captured.replicaInstanceId).toBe(replica)
    expect(grants.validPrincipal({ ...captured, replicaInstanceId: crypto.randomUUID() })).toBeFalse()
    const refreshed = await token(refreshBody(issued)); expect(refreshed.replica_instance_id).toBe(replica)
    expect(grants.access(refreshed.access_token)!.replicaInstanceId).toBe(replica)
  })
  test('a workspace cannot obtain a second active device grant or impersonate the server host', async () => {
    const replica = crypto.randomUUID(), first = await paired(replica)
    const duplicate = await pendingCode(replica)
    await expect(token({ grant_type: 'authorization_code', client_id: 'techspar-desktop', code: duplicate.code, code_verifier: duplicate.verifier, redirect_uri: duplicate.parameters.redirect_uri })).rejects.toThrow('已有有效设备授权')
    expect(grants.devices(ACCOUNT)).toHaveLength(1); expect(grants.access(first.issued.access_token)).toBeDefined()
    await expect(pendingCode(host.instanceId)).rejects.toThrow('冒用了服务器')
    grants.revokeDevice(ACCOUNT, first.issued.device_id)
    expect((await paired(replica)).issued.replica_instance_id).toBe(replica)
    expect(grants.access(first.issued.access_token)).toBeUndefined()
  })
  test('creates sender-bound device credentials only after browser approval and a nonce challenge', async () => {
    const { pending, issued } = await paired()
    expect(issued.token_type).toBe('DPoP')
    expect(issued.device_id).toBe(pending.parameters.device_id)
    expect(issued.cloud_account_id).toBe(ACCOUNT)
    expect(grants.access(issued.access_token)?.keyThumbprint).toBe(thumb)
    expect(grants.devices(ACCOUNT)[0]?.entityTypes).toEqual(SyncEntityTypeSchema.options)
    const persisted = JSON.stringify(db.query('SELECT * FROM sync_access_tokens').all()) + JSON.stringify(db.query('SELECT * FROM sync_refresh_tokens').all()) + JSON.stringify(db.query('SELECT * FROM native_authorization_codes').all())
    expect(persisted).not.toContain(issued.access_token)
    expect(persisted).not.toContain(issued.refresh_token)
    expect(persisted).not.toContain(pending.verifier)
  })

  test('a failed PKCE verifier consumes the code without creating a grant', async () => {
    const pending = await pendingCode()
    const body = { grant_type: 'authorization_code', client_id: 'techspar-desktop', code: pending.code, code_verifier: 'x', redirect_uri: pending.parameters.redirect_uri }
    await expect(token(body)).rejects.toThrow('code_verifier')
    expect(grants.code(pending.code)).toBeUndefined()
    expect(grants.devices(ACCOUNT)).toEqual([])
    await expect(token({ ...body, code_verifier: pending.verifier })).rejects.toThrow('unavailable')
  })

  test('a different device key cannot consume an approved authorization code', async () => {
    const pending = await pendingCode(), other = await generateKeyPair('ES256')
    const forged = await new SignJWT({ jti: crypto.randomUUID(), iat: Math.floor(time / 1000), htm: 'POST', htu: `${ORIGIN}/api/auth/token` })
      .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: await exportJWK(other.publicKey) }).sign(other.privateKey)
    await expect(protocol.token({ grant_type: 'authorization_code', client_id: 'techspar-desktop', code: pending.code,
      code_verifier: pending.verifier, redirect_uri: pending.parameters.redirect_uri }, forged)).rejects.toThrow('not bound')
    expect(grants.code(pending.code)).toBeDefined()
    expect(grants.devices(ACCOUNT)).toEqual([])
  })

  test('rejects changed loopback redirects and non-public-client credentials', async () => {
    const pending = await pendingCode()
    const body = { grant_type: 'authorization_code', client_id: 'techspar-desktop', code: pending.code, code_verifier: pending.verifier,
      redirect_uri: 'http://127.0.0.1:49877/oauth/callback' }
    await expect(token(body)).rejects.toThrow('redirect')
    await expect(token({ ...body, client_secret: 'not-a-native-secret' })).rejects.toThrow('Invalid native token request')
  })

  test('rejects DPoP replay, wrong method, URL, token hash and bearer authentication', async () => {
    const { issued } = await paired(), authorization = `DPoP ${issued.access_token}`
    const valid = await proof('GET', '/api/sync/v1/capabilities', issued.access_token)
    expect((await protocol.authenticate(authorization, valid, 'GET', '/api/sync/v1/capabilities')).accountId).toBe(ACCOUNT)
    await expect(protocol.authenticate(authorization, valid, 'GET', '/api/sync/v1/capabilities')).rejects.toThrow('replayed')
    await expect(protocol.authenticate(authorization, await proof('POST', '/api/sync/v1/capabilities', issued.access_token), 'GET', '/api/sync/v1/capabilities')).rejects.toThrow('verification failed')
    await expect(protocol.authenticate(authorization, await proof('GET', '/api/sync/v1/push', issued.access_token), 'GET', '/api/sync/v1/capabilities')).rejects.toThrow('verification failed')
    await expect(protocol.authenticate(authorization, await proof('GET', '/api/sync/v1/capabilities', 'different-token'), 'GET', '/api/sync/v1/capabilities')).rejects.toThrow('verification failed')
    await expect(protocol.authenticate(`Bearer ${issued.access_token}`, valid, 'GET', '/api/sync/v1/capabilities')).rejects.toThrow('sender-bound')
  })

  test('revoked devices cannot use already captured principals', async () => {
    const { issued } = await paired(), captured = grants.access(issued.access_token)!
    expect(grants.validPrincipal(captured)).toBe(true)
    grants.revokeDevice(ACCOUNT, issued.device_id)
    expect(grants.validPrincipal(captured)).toBe(false)
    expect(grants.access(issued.access_token)).toBeUndefined()
    await expect(protocol.authenticate(`DPoP ${issued.access_token}`, await proof('GET', '/api/sync/v1/capabilities', issued.access_token), 'GET', '/api/sync/v1/capabilities')).rejects.toThrow('revoked')
  })

  test('disabling an account invalidates captured principals, web sessions and refresh tokens', async () => {
    const { issued, pending } = await paired(), principal = grants.access(issued.access_token)!
    db.query('UPDATE users SET disabled=1 WHERE id=?').run(ACCOUNT)
    expect(grants.validPrincipal(principal)).toBe(false)
    expect(grants.access(issued.access_token)).toBeUndefined()
    expect(grants.refresh(issued.refresh_token)).toBeUndefined()
    expect(sessions.session(pending.web)).toBeUndefined()
  })

  test('changing a password invalidates both web sessions and device grants', async () => {
    const { issued, pending } = await paired()
    const auth = new AuthService(users, passwords, sessions, { next: () => crypto.randomUUID() }, { allowRegistration: false })
    await auth.changePassword(ACCOUNT, 'synthetic-old-password', 'synthetic-new-password')
    expect(await sessions.decode(pending.web)).toBeUndefined()
    expect(grants.access(issued.access_token)).toBeUndefined()
    await expect(auth.login('owner@example.test', 'synthetic-old-password')).rejects.toThrow('Invalid email or password')
    const loggedIn = await auth.login('owner@example.test', 'synthetic-new-password')
    expect(loggedIn.user).not.toHaveProperty('auth_version')
    expect(sessions.session(loggedIn.token)?.authVersion).toBe(1)
  })

  test('a password changed during credential verification cannot issue a new session for the old password', async () => {
    let release!: () => void, entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const verifier: PasswordHasher = { hash: passwords.hash, async verify() { entered(); await new Promise<void>(resolve => { release = resolve }); return true } }
    const auth = new AuthService(users, verifier, sessions, { next: () => crypto.randomUUID() }, { allowRegistration: false })
    const login = auth.login('owner@example.test', 'synthetic-old-password')
    await started
    await users.updatePassword(ACCOUNT, await passwords.hash('synthetic-new-password'), 0)
    release()
    await expect(login).rejects.toThrow('Account changed during authentication')
    expect(db.query('SELECT * FROM web_auth_sessions').all()).toEqual([])
  })

  test('device approval checks the stored recent-authentication timestamp', async () => {
    const web = await sessions.create(ACCOUNT, 0)
    time += 6 * 60_000
    const params: NativeAuthorizeParameters = { client_id: 'techspar-desktop', response_type: 'code', device_id: crypto.randomUUID(), device_name: '合成设备',
      redirect_uri: 'http://127.0.0.1:49876/oauth/callback', state: randomBytes(32).toString('base64url'), code_challenge: randomBytes(32).toString('base64url'), code_challenge_method: 'S256', dpop_jkt: thumb, scope: 'sync:read sync:write' }
    const request = protocol.begin(params), session = sessions.session(web)!
    await expect(protocol.approve(request.id, { ...session, authenticatedAt: time })).rejects.toThrow('Recent web authentication')
  })

  test('a refresh response can be recovered only for the same durable attempt with a fresh proof', async () => {
    const { issued } = await paired(), attempt = crypto.randomUUID(), body = refreshBody(issued, attempt)
    const rotated = await token(body)
    expect(rotated.refresh_token).not.toBe(issued.refresh_token)
    expect(await token(body)).toEqual(rotated)
    const record = grants.refresh(issued.refresh_token)!
    expect(record.consumedAt).not.toBeNull()
    const persisted = db.query<{ recovery: string }, [string]>('SELECT recovery FROM sync_refresh_tokens WHERE token_hash=?').get(record.id)!
    expect(persisted.recovery).not.toContain(rotated.refresh_token)
    expect(db.query('SELECT * FROM sync_refresh_tokens').all()).toHaveLength(2)
    const usedProof = await proof()
    expect(await protocol.token(body, usedProof)).toEqual(rotated)
    await expect(protocol.token(body, usedProof)).rejects.toThrow('replayed')
  })

  test('reuse of a consumed refresh token for a different attempt revokes its family', async () => {
    const { issued } = await paired(), rotated = await token(refreshBody(issued))
    await expect(token(refreshBody(issued))).rejects.toThrow('authorization revoked')
    expect(grants.access(rotated.access_token)).toBeUndefined()
    expect(grants.access(issued.access_token)).toBeUndefined()
  })

  test('a reservation interrupted before token commit can resume using the same attempt', async () => {
    const { issued } = await paired(), attempt = crypto.randomUUID(), record = grants.refresh(issued.refresh_token)!
    expect(grants.reserveRefresh(record.id, attempt)).toBe(true)
    const result = await token(refreshBody(issued, attempt))
    expect(grants.access(result.access_token)).toBeDefined()
    expect(grants.refresh(issued.refresh_token)?.consumedAt).not.toBeNull()
  })

  test('recovery is bounded and does not provide a permanent old-token grace period', async () => {
    const { issued } = await paired(), body = refreshBody(issued)
    const rotated = await token(body)
    time += 31_000
    await expect(token(body)).rejects.toThrow('authorization revoked')
    expect(grants.access(rotated.access_token)).toBeUndefined()
  })

  test('short access tokens expire independently of the longer device grant', async () => {
    const { issued } = await paired()
    time += 601_000
    expect(grants.access(issued.access_token)).toBeUndefined()
    expect(grants.devices(ACCOUNT)[0]?.expiresAt).toBeGreaterThan(time)
  })
})
