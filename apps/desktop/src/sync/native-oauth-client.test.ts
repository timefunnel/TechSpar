import { expect, test } from 'bun:test'
import * as oauth from 'oauth4webapi'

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
