import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { calculateJwkThumbprint, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { AuthService, WebSessionService, type KnowledgeUseCases, type QuotaUseCases, type ResumeUseCases, type SettingsUseCases } from '@techspar/core'
import { BunNativeGrantRepository, BunUserRepository, BunWebSessionRepository } from '@techspar/db'
import { AesGcmSyncSecretCodec, JoseDeviceProofVerifier, JoseTokenService, NativeOAuthProtocol } from '@techspar/platform'
import { createApp } from '../../../apps/api/src/app.ts'
import { WEB_SESSION_COOKIE } from '../../../apps/api/src/http/browser-session.ts'

const origin = 'https://sync.example.test'
const account = 'synthetic-owner'
const passwords = { async hash(value: string) { return `test-only:${value}` }, async verify(value: string, hash: string) { return hash === `test-only:${value}` } }
let db: Database, users: BunUserRepository, sessions: WebSessionService, grants: BunNativeGrantRepository, app: ReturnType<typeof createApp>
let cookie: string, csrf: string
beforeEach(async () => {
  db = new Database(':memory:')
  users = new BunUserRepository(db, 'owner@example.test'); users.initialize()
  await users.create({ id: account, email: 'owner@example.test', password: 'test-only:synthetic-password', name: '测试账户' })
  sessions = new WebSessionService(users, new BunWebSessionRepository(db))
  grants = new BunNativeGrantRepository(db, new AesGcmSyncSecretCodec(randomBytes(32).toString('base64url')),
    () => ({ instanceId: '299bbdab-f3b7-4438-b25a-9bdd36c4760f', epoch: '9f5d910f-7c7e-4e26-9d88-25ffbe7e04e7' }))
  const registration = { allowRegistration: false }
  app = createApp({ auth: new AuthService(users, passwords, sessions, { next: () => crypto.randomUUID() }, registration), registration,
    tokens: sessions, browserAuthentication: { sessions, origin }, nativeAuthorization: new NativeOAuthProtocol(grants, new JoseDeviceProofVerifier(), origin),
    settings: { async getSettings() { return {} } } as unknown as SettingsUseCases, quota: {} as QuotaUseCases,
    knowledge: {} as KnowledgeUseCases, resume: {} as ResumeUseCases })
  const response = await request('/api/auth/login', 'POST', { email: 'owner@example.test', password: 'synthetic-password' }, false)
  cookie = response.headers.get('set-cookie')!.split(';', 1)[0]!
  csrf = (await response.json()).csrf_token
})
afterEach(() => { db.close() })
function request(path: string, method = 'GET', body?: unknown, authenticated = true, extra: HeadersInit = {}) {
  const headers = new Headers(extra)
  if (authenticated) { headers.set('cookie', cookie); headers.set('x-csrf-token', csrf) }
  if (method !== 'GET') headers.set('origin', origin)
  if (body !== undefined) headers.set('content-type', 'application/json')
  return app.request(`${origin}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

describe('web and native authorization HTTP boundary', () => {
  test('issues only a secure HttpOnly cookie and returns CSRF through verified identity', async () => {
    const response = await request('/api/auth/login', 'POST', { email: 'owner@example.test', password: 'synthetic-password' }, false)
    const body = await response.json(), header = response.headers.get('set-cookie')!
    expect(body.session_mode).toBe('cookie'); expect(body.token).toBeUndefined()
    expect(header).toContain(`${WEB_SESSION_COOKIE}=`); expect(header).toContain('Secure'); expect(header).toContain('HttpOnly'); expect(header).toContain('SameSite=Lax')
    const identity = await app.request(`${origin}/api/auth/me`, { headers: { cookie: header.split(';', 1)[0]! } })
    expect(await identity.json()).toMatchObject({ id: account, session_mode: 'cookie', csrf_token: body.csrf_token })
    expect(identity.headers.get('cache-control')).toBe('no-store')
  })
  test('rejects wrong Host, spoofed forwarding headers, cross-origin login and missing Origin', async () => {
    expect((await request('/api/auth/me', 'GET', undefined, true, { host: 'attacker.example', 'x-forwarded-host': 'sync.example.test' })).status).toBe(403)
    const payload = JSON.stringify({ email: 'owner@example.test', password: 'synthetic-password' })
    for (const suppliedOrigin of [undefined, 'https://attacker.example']) {
      const headers = new Headers({ 'content-type': 'application/json' }); if (suppliedOrigin) headers.set('origin', suppliedOrigin)
      expect((await app.request(`${origin}/api/auth/login`, { method: 'POST', headers, body: payload })).status).toBe(403)
    }
  })
  test('requires CSRF for logout and password updates and revokes the session after logout', async () => {
    const failed = await app.request(`${origin}/api/auth/logout`, { method: 'POST', headers: { origin, cookie } })
    expect(failed.status).toBe(403)
    expect((await request('/api/auth/logout', 'POST')).status).toBe(200)
    expect((await request('/api/auth/me')).status).toBe(401)
  })
  test('never accepts a bearer token as an alternative to the configured web session', async () => {
    const local = new JoseTokenService('synthetic-secret'), token = await local.create(account)
    expect((await request('/api/auth/me', 'GET', undefined, false, { authorization: `Bearer ${token}` })).status).toBe(401)
    expect((await request('/api/auth/me', 'GET', undefined, true, { authorization: `Bearer ${token}` })).status).toBe(401)
    expect((await app.request(`${origin}/api/auth/me`, { headers: { cookie: `${WEB_SESSION_COOKIE}=invalid` } })).status).toBe(401)
  })
  test('password change and disabling an account invalidate web and local sessions', async () => {
    const local = new JoseTokenService('synthetic-secret', Date.now, id => users.authorizationVersion(id))
    const token = await local.create(account, 0)
    expect((await request('/api/auth/password', 'POST', { current_password: 'synthetic-password', new_password: 'synthetic-new-password' })).status).toBe(200)
    expect((await request('/api/auth/me')).status).toBe(401); expect(await local.decode(token)).toBeUndefined()
    const another = await local.create(account, 1), web = await sessions.create(account, 1)
    db.query('UPDATE users SET disabled=1 WHERE id=?').run(account)
    expect(sessions.session(web)).toBeUndefined(); expect(await local.decode(another)).toBeUndefined()
    expect((await request('/api/auth/login', 'POST', { email: 'owner@example.test', password: 'synthetic-new-password' }, false)).status).toBe(401)
  })
  test('approves via browser CSRF and exchanges a bound PKCE code after DPoP nonce challenge', async () => {
    const pair = await generateKeyPair('ES256', { extractable: true }), jwk = await exportJWK(pair.publicKey)
    const verifier = randomBytes(32).toString('base64url'), deviceId = crypto.randomUUID(), state = randomBytes(32).toString('base64url')
    const params = new URLSearchParams({ client_id: 'techspar-desktop', response_type: 'code', device_id: deviceId, device_name: '测试桌面',
      redirect_uri: 'http://127.0.0.1:49876/oauth/callback', state, code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256', dpop_jkt: await calculateJwkThumbprint(jwk), scope: 'sync:read sync:write' })
    const start = await request(`/api/auth/authorize?${params}`)
    expect(start.status).toBe(302)
    const id = new URL(start.headers.get('location')!, origin).searchParams.get('request')!
    expect((await request(`/api/auth/requests/${id}`)).status).toBe(200)
    const approved = await request(`/api/auth/requests/${id}/approve`, 'POST'), redirect = new URL((await approved.json()).redirect_uri)
    expect(redirect.searchParams.get('iss')).toBe(origin); expect(redirect.searchParams.get('state')).toBe(state)
    const form = new URLSearchParams({ grant_type: 'authorization_code', client_id: 'techspar-desktop', code: redirect.searchParams.get('code')!,
      code_verifier: verifier, redirect_uri: params.get('redirect_uri')! })
    const exchange = async (nonce?: string) => app.request(`${origin}/api/auth/token`, { method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', dpop: await new SignJWT({ jti: crypto.randomUUID(), iat: Math.floor(Date.now() / 1000),
        htm: 'POST', htu: `${origin}/api/auth/token`, ...(nonce ? { nonce } : {}) }).setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk }).sign(pair.privateKey) }, body: form.toString() })
    const challenge = await exchange(); expect(challenge.status).toBe(401); expect((await challenge.json()).code).toBe('use_dpop_nonce')
    const issued = await exchange(challenge.headers.get('dpop-nonce')!), result = await issued.json()
    expect(issued.status).toBe(200); expect(result.device_id).toBe(deviceId)
    expect((await request('/api/auth/me', 'GET', undefined, false, { authorization: `DPoP ${result.access_token}` })).status).toBe(401)
    expect((await request('/api/auth/devices')).status).toBe(200)
    expect((await request(`/api/auth/devices/${deviceId}`, 'DELETE')).status).toBe(200)
    expect(grants.access(result.access_token)).toBeUndefined(); expect(grants.refresh(result.refresh_token)).toBeUndefined()
  })
  test('rejects token content type and duplicate form keys before exchanging', async () => {
    expect((await request('/api/auth/token', 'POST', {})).status).toBe(415)
    const duplicate = await app.request(`${origin}/api/auth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'client_id=a&client_id=b' })
    expect(duplicate.status).toBe(400)
  })
  test('OpenAPI describes cookie, CSRF and DPoP boundaries instead of accepting bearer on web endpoints', async () => {
    const response = await request('/openapi.json'), document = await response.json()
    expect(document.paths['/api/auth/me'].get.security).toEqual([{ WebSession: [] }])
    expect(document.paths['/api/auth/requests/{id}/approve'].post.security).toEqual([{ WebSession: [], CSRF: [] }])
    expect(document.paths['/api/auth/token'].post.security).toEqual([{ DPoPProof: [] }])
    expect(document.paths['/api/auth/authorize'].get.security).toBeUndefined()
  })
})
