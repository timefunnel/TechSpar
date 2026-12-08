import { expect, test } from 'bun:test'
import { CopilotSocketTickets } from './copilot-ticket.ts'
import { boundaryApp } from '../../../../tests-ts/contracts/test-app.ts'

test('realtime tickets are single-use, short-lived and bound to the original session and account', async () => {
  let now = 1000, valid = true
  const store = new CopilotSocketTickets(() => now), auth = { accountId: 'account-a', valid: async () => valid }
  const first = store.issue('session-a', auth)
  await expect(store.consume(first.ticket, 'session-b')).rejects.toThrow('does not match')
  expect((await store.consume(first.ticket, 'session-a')).accountId).toBe('account-a')
  await expect(store.consume(first.ticket, 'session-a')).rejects.toThrow('expired')
  const expired = store.issue('session-a', auth); now += 20_000
  await expect(store.consume(expired.ticket, 'session-a')).rejects.toThrow('expired')
  const revoked = store.issue('session-a', auth); valid = false
  await expect(store.consume(revoked.ticket, 'session-a')).rejects.toThrow('revoked')
  valid = true
  await expect(store.consume(revoked.ticket, 'session-a')).rejects.toThrow('expired')
})

test('unused realtime ticket capacity is bounded and expired entries release capacity', () => {
  let now = 0
  const store = new CopilotSocketTickets(() => now)
  for (let i = 0; i < 1000; i++) store.issue(String(i), { accountId: 'account-a', valid: async () => true })
  expect(() => store.issue('overflow', { accountId: 'account-a', valid: async () => true })).toThrow('请求过多')
  now = 20_000
  expect(store.issue('new', { accountId: 'account-a', valid: async () => true }).expires_in).toBe(20)
})

test('the local API enforces the configured Host and exact Origin before public or authenticated writes', async () => {
  let calls = 0
  const app = boundaryApp({ localOrigin: () => 'http://127.0.0.1:9000', auth: { async login() { calls++; return { token: 'synthetic', user: { id: 'user-a', email: 'a@example.test', name: '合成' } } } } as never })
  const body = JSON.stringify({ email: 'a@example.test', password: 'synthetic' })
  for (const headers of [{ host: 'foreign.example' }, { host: '127.0.0.1:9000', origin: 'https://foreign.example' }, { host: '127.0.0.1:9000', origin: 'http://localhost:9000' }] as Array<Record<string, string>>) {
    const response = await app.request('http://127.0.0.1:9000/api/auth/login', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body })
    expect(response.status).toBe(403)
  }
  expect(calls).toBe(0)
  expect((await app.request('http://127.0.0.1:9000/api/auth/login', { method: 'POST', headers: { host: '127.0.0.1:9000', origin: 'http://127.0.0.1:9000', 'content-type': 'application/json' }, body })).status).toBe(200)
  expect(calls).toBe(1)
})
