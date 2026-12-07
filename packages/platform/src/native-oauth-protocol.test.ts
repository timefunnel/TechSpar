import { expect, test } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import OAuth2Server from '@node-oauth/oauth2-server'

// Protocol compatibility PoC; persistence, DPoP verification and revocation are tested separately.
function protocol() {
  const verifier = randomBytes(32).toString('base64url')
  const redirectUri = 'http://127.0.0.1:49876/oauth/callback'
  const client: OAuth2Server.Client = { id: 'techspar-desktop', grants: ['authorization_code', 'refresh_token'],
    redirectUris: [redirectUri] }
  const user = { id: 'synthetic-account' }
  let code: OAuth2Server.AuthorizationCode | undefined = { authorizationCode: randomBytes(32).toString('base64url'),
    expiresAt: new Date(Date.now() + 60_000), redirectUri, client, user,
    scope: ['sync:read', 'sync:write'], codeChallengeMethod: 'S256',
    codeChallenge: createHash('sha256').update(verifier).digest('base64url') }
  const codeValue = code.authorizationCode
  const model: OAuth2Server.AuthorizationCodeModel = {
    async getClient(id, secret) { return id === client.id && !secret ? client : false },
    async getAccessToken() { return false },
    async getAuthorizationCode(input) { return code?.authorizationCode === input ? code : false },
    async saveAuthorizationCode(input) { return { ...input, client, user } },
    async revokeAuthorizationCode(input) { if (input.authorizationCode !== code?.authorizationCode) return false; code = undefined; return true },
    async generateAccessToken() { return randomBytes(32).toString('base64url') },
    async generateRefreshToken() { return randomBytes(32).toString('base64url') },
    async saveToken(token) { return { ...token, accessToken: token.accessToken, client, user, token_type: 'DPoP' } },
  }
  const server = new OAuth2Server({ model, accessTokenLifetime: 600, refreshTokenLifetime: 30 * 86400,
    requirePKCE: true, requireClientAuthentication: { authorization_code: false, refresh_token: false }, allowExtendedTokenAttributes: true })
  async function exchange(inputVerifier = verifier, redirect = redirectUri) {
    const response = new OAuth2Server.Response()
    const body = { grant_type: 'authorization_code', client_id: client.id, code: codeValue, code_verifier: inputVerifier, redirect_uri: redirect }
    const token = await server.token(new OAuth2Server.Request({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded',
      'content-length': String(Buffer.byteLength(new URLSearchParams(body).toString())) }, query: {}, body }), response)
    return { token, response }
  }
  return { exchange }
}

test('the pinned OAuth server supports public-client S256 PKCE under Bun', async () => {
  const p = protocol()
  const { token, response } = await p.exchange()
  expect(token.accessToken).toHaveLength(43)
  expect(token.refreshToken).toHaveLength(43)
  expect(response.body.token_type).toBe('DPoP')
  expect(response.body.scope).toBe('sync:read sync:write')
  await expect(p.exchange()).rejects.toBeInstanceOf(OAuth2Server.InvalidGrantError)
})

test('the pinned PKCE patch consumes a code on a failed verifier and rejects short verifiers', async () => {
  const p = protocol()
  await expect(p.exchange('x')).rejects.toBeInstanceOf(OAuth2Server.InvalidRequestError)
  await expect(p.exchange()).rejects.toBeInstanceOf(OAuth2Server.InvalidGrantError)
})

test('an authorization code cannot be exchanged at a different loopback redirect', async () => {
  const p = protocol()
  await expect(p.exchange(undefined, 'http://127.0.0.1:49877/oauth/callback')).rejects.toThrow('redirect')
})
