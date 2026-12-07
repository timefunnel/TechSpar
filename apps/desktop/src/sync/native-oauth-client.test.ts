import { expect, test } from 'bun:test'
import * as oauth from 'oauth4webapi'
import { randomBytes } from 'node:crypto'
import { NativeOAuthClient, type NativeNetwork } from './native-oauth-client.ts'
import type { NativeCredential } from './credential-store.ts'

const as: oauth.AuthorizationServer = { issuer: 'https://sync.example.test', authorization_response_iss_parameter_supported: true,
  authorization_endpoint: 'https://sync.example.test/api/auth/authorize', token_endpoint: 'https://sync.example.test/api/auth/token', code_challenge_methods_supported: ['S256'] }
const client: oauth.Client = { client_id: 'techspar-desktop' }

test('the pinned native client validates issuer and state and generates S256 under Bun', async () => {
  const verifier = oauth.generateRandomCodeVerifier(), state = oauth.generateRandomState()
  expect(verifier.length).toBeGreaterThanOrEqual(43)
  expect(await oauth.calculatePKCECodeChallenge(verifier)).toHaveLength(43)
  const callback = new URL('http://127.0.0.1:49876/oauth/callback')
  callback.searchParams.set('code', 'synthetic-code'); callback.searchParams.set('state', state); callback.searchParams.set('iss', as.issuer)
  expect(oauth.validateAuthResponse(as, client, callback, state).get('code')).toBe('synthetic-code')
  expect(() => oauth.validateAuthResponse(as, client, callback, 'wrong-state')).toThrow()
  callback.searchParams.set('iss', 'https://other.example.test')
  expect(() => oauth.validateAuthResponse(as, client, callback, state)).toThrow()
})

test('the pinned native client can construct a sender-bound DPoP token exchange', async () => {
  const pair = await oauth.generateKeyPair('ES256', { extractable: true })
  const handle = oauth.DPoP(client, pair)
  expect(await handle.calculateThumbprint()).toMatch(/^[A-Za-z0-9_-]{43}$/)
  let proof = ''
  const callback = new URL('http://127.0.0.1:49876/oauth/callback?code=synthetic-code')
  const state = oauth.generateRandomState()
  callback.searchParams.set('iss', as.issuer); callback.searchParams.set('state', state)
  const params = oauth.validateAuthResponse(as, client, callback, state)
  const response = await oauth.authorizationCodeGrantRequest(as, client, oauth.None(), params,
    'http://127.0.0.1:49876/oauth/callback', oauth.generateRandomCodeVerifier(), {
      DPoP: handle,
      [oauth.customFetch]: async (_input, init) => {
        proof = new Headers(init?.headers).get('dpop') ?? ''
        return Response.json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', token_type: 'DPoP', expires_in: 600, scope: 'sync:read sync:write' })
      },
    })
  expect(proof.split('.')).toHaveLength(3)
  expect((await oauth.processAuthorizationCodeResponse(as, client, response)).token_type).toBe('dpop')
})

async function credential(): Promise<NativeCredential> {
  const pair = await oauth.generateKeyPair('ES256', { extractable: true }), jwk = await crypto.subtle.exportKey('jwk', pair.privateKey)
  return { version: 1, origin: as.issuer, localAccountId: 'synthetic-local', deviceId: crypto.randomUUID(), deviceName: '合成桌面',
    key: { kty: 'EC', crv: 'P-256', x: jwk.x!, y: jwk.y!, d: jwk.d! } }
}
function metadata() { return { ...as, dpop_signing_alg_values_supported: ['ES256'] } }
function envelope(value: NativeCredential) { return {
  token_type: 'DPoP' as const, access_token: randomBytes(32).toString('base64url'), refresh_token: randomBytes(32).toString('base64url'), expires_in: 600,
  scope: 'sync:read sync:write' as const, device_id: value.deviceId, cloud_account_id: 'synthetic-cloud', server_instance_id: crypto.randomUUID(), epoch: crypto.randomUUID(), replica_generation: '1',
} }

test('the native host verifies metadata and retries only an explicit nonce challenge with a fresh ES256 proof', async () => {
  const value = await credential(), result = envelope(value), nonce = randomBytes(32).toString('base64url')
  const proofs: string[] = []
  const network = (async (input, options) => {
    const url = new URL(String(input)); expect(url.origin).toBe(as.issuer); expect(options?.redirect).toBe('error')
    if (url.pathname.startsWith('/.well-known/')) return Response.json(metadata())
    expect(url.pathname).toBe('/api/auth/token')
    const form = new URLSearchParams(String(options?.body))
    expect(form.get('client_id')).toBe('techspar-desktop'); expect(form.has('client_secret')).toBe(false)
    const proof = new Headers(options?.headers).get('dpop')!; proofs.push(proof)
    const [header, payload, signature] = proof.split('.'), publicJwk = JSON.parse(Buffer.from(header!, 'base64url').toString()).jwk
    expect(publicJwk.d).toBeUndefined()
    const key = await crypto.subtle.importKey('jwk', publicJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(signature!, 'base64url'), new TextEncoder().encode(`${header}.${payload}`))).toBe(true)
    if (proofs.length === 1) return Response.json({ error: 'use_dpop_nonce' }, { status: 401, headers: { 'WWW-Authenticate': 'DPoP error="use_dpop_nonce"', 'DPoP-Nonce': nonce } })
    expect(JSON.parse(Buffer.from(payload!, 'base64url').toString()).nonce).toBe(nonce)
    return Response.json(result)
  }) as NativeNetwork
  const host = await NativeOAuthClient.fromCredential(value, network); await host.discover()
  const verifier = oauth.generateRandomCodeVerifier(), state = oauth.generateRandomState(), redirect = 'http://127.0.0.1:49876/oauth/callback'
  const url = new URL(await host.authorizationUrl(value, redirect, state, verifier))
  expect(url.searchParams.get('code_challenge')).toBe(await oauth.calculatePKCECodeChallenge(verifier)); expect(url.href).not.toContain(verifier)
  const callback = new URL(redirect); callback.search = new URLSearchParams({ state, iss: as.issuer, code: 'synthetic-code' }).toString()
  expect(await host.exchange(callback, redirect, verifier, state)).toEqual(result)
  expect(proofs).toHaveLength(2); expect(proofs[0]).not.toBe(proofs[1])
})

test('invalid issuer, state and foreign metadata cannot cause a token request to a different endpoint', async () => {
  const value = await credential(); let requests = 0
  const host = await NativeOAuthClient.fromCredential(value, async () => { requests++; return Response.json({ ...metadata(), token_endpoint: 'https://foreign.example.test/api/auth/token' }) })
  await expect(host.discover()).rejects.toThrow('required native')
  expect(requests).toBe(1)
  const verifier = oauth.generateRandomCodeVerifier(), state = oauth.generateRandomState(), redirect = 'http://127.0.0.1:49876/oauth/callback'
  const callback = new URL(redirect); callback.search = new URLSearchParams({ state, iss: 'https://foreign.example.test', code: 'synthetic-code' }).toString()
  await expect(host.exchange(callback, redirect, verifier, state)).rejects.toThrow()
  callback.searchParams.set('iss', as.issuer)
  await expect(host.exchange(callback, redirect, verifier, 'wrong-state')).rejects.toThrow()
  expect(requests).toBe(1)
})

test('refresh submits the durable attempt unchanged across nonce retries and does not retry an ordinary grant rejection', async () => {
  const value = await credential(), attempt = crypto.randomUUID(), result = envelope(value); let calls = 0
  const host = await NativeOAuthClient.fromCredential(value, (async (_input, options) => {
    const body = new URLSearchParams(String(options?.body)); calls++
    expect(body.get('refresh_attempt_id')).toBe(attempt)
    if (calls === 1) return Response.json({ error: 'use_dpop_nonce' }, { status: 400, headers: { 'DPoP-Nonce': randomBytes(32).toString('base64url') } })
    return Response.json(result)
  }) as NativeNetwork)
  expect(await host.refresh(randomBytes(32).toString('base64url'), attempt)).toEqual(result); expect(calls).toBe(2)
  let rejections = 0
  const denied = await NativeOAuthClient.fromCredential(value, async () => { rejections++; return Response.json({ error: 'invalid_grant' }, { status: 400 }) })
  await expect(denied.refresh(randomBytes(32).toString('base64url'), attempt)).rejects.toThrow()
  expect(rejections).toBe(1)
})
