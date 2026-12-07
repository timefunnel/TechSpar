import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { openLoopbackCallback } from './loopback-callback.ts'
const issuer = 'https://sync.example.test'
const state = () => randomBytes(32).toString('base64url')

test('callback listener ignores foreign state, issuer, path and duplicate parameters before accepting the matching response', async () => {
  const expectedState = state(), listener = await openLoopbackCallback(expectedState, issuer)
  const url = new URL(listener.redirectUri)
  expect(url.hostname).toBe('127.0.0.1'); expect(Number(url.port)).toBeGreaterThanOrEqual(1024)
  url.searchParams.set('code', 'synthetic-code'); url.searchParams.set('iss', issuer); url.searchParams.set('state', expectedState)
  const valid = url.href
  for (const changed of [
    valid.replace(expectedState, state()), valid.replace(encodeURIComponent(issuer), encodeURIComponent('https://foreign.example.test')),
    valid.replace('/oauth/callback', '/wrong'), valid + '&state=' + expectedState,
  ]) expect((await fetch(changed)).status).toBe(400)
  expect((await fetch(valid, { headers: { host: 'attacker.example' } })).status).toBe(400)
  const response = await fetch(valid)
  expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store')
  expect((await listener.callback).href).toBe(valid)
  await expect(fetch(valid)).rejects.toThrow()
})

test('cancel and timeout fail explicitly and close the callback listener', async () => {
  const listener = await openLoopbackCallback(state(), issuer)
  const cancelled = listener.callback.then(() => { throw new Error('Cancelled authorization unexpectedly succeeded') }, error => {
    expect(error.message).toContain('取消')
  })
  await listener.cancel(); await cancelled
  await expect(fetch(listener.redirectUri)).rejects.toThrow()
  const timed = await openLoopbackCallback(state(), issuer, 5)
  await expect(timed.callback).rejects.toThrow('过期')
})
