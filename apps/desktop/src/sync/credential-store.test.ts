import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { OsProtectedCredentialStore, parseNativeCredential, type NativeCredential, type PrivateCredentialCipher } from './credential-store.ts'

const directories: string[] = []
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true }) })
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'techspar-sync-credential-')); directories.push(directory)
  const path = join(directory, 'credential.dat'), key = randomBytes(32)
  const cipher: PrivateCredentialCipher = {
    available: () => true,
    encrypt(value) { const nonce = randomBytes(12), encoder = createCipheriv('aes-256-gcm', key, nonce)
      return Buffer.concat([nonce, encoder.update(value, 'utf8'), encoder.final(), encoder.getAuthTag()]) },
    decrypt(bytes) { const value = Buffer.from(bytes), decoder = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12))
      decoder.setAuthTag(value.subarray(-16)); return Buffer.concat([decoder.update(value.subarray(12, -16)), decoder.final()]).toString('utf8') },
  }
  const value: NativeCredential = { version: 1, origin: 'https://sync.example.test', localAccountId: 'local-account', deviceId: crypto.randomUUID(), deviceName: '合成设备',
    key: { kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43), d: 'z'.repeat(43) } }
  return { path, directory, cipher, value, store: new OsProtectedCredentialStore(path, cipher) }
}

test('the main-process credential store persists only encrypted bytes with private file permissions', () => {
  const { store, value, path, cipher } = fixture()
  expect(store.load()).toBeUndefined(); store.save(value)
  expect(new OsProtectedCredentialStore(path, cipher).load()).toEqual(value)
  expect(store.load()).toEqual(value)
  const bytes = readFileSync(path)
  expect(bytes.toString()).not.toContain(value.origin); expect(bytes.toString()).not.toContain(value.key.d)
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
})

test('an encryption failure preserves the prior credential and cleans the incomplete temporary file', () => {
  const { store, value, cipher, directory } = fixture(); store.save(value)
  cipher.encrypt = () => { throw new Error('synthetic keychain failure') }
  expect(() => store.save({ ...value, deviceName: '另一设备' })).toThrow('keychain failure')
  expect(store.load()).toEqual(value); expect(readdirSync(directory)).toEqual(['credential.dat'])
})

test('unavailable OS protection denies reading and writing without a plaintext fallback; disconnect can delete ciphertext', () => {
  const { store, value, cipher, directory } = fixture(); store.save(value); cipher.available = () => false
  expect(() => store.load()).toThrow('系统凭据加密不可用'); expect(() => store.save(value)).toThrow('系统凭据加密不可用')
  store.clear(); expect(readdirSync(directory)).toEqual([])
})

test('the persisted refresh attempt and token binding are validated without accepting partial credential records', () => {
  const { value, store } = fixture()
  const tokens = { token_type: 'DPoP' as const, access_token: randomBytes(32).toString('base64url'), refresh_token: randomBytes(32).toString('base64url'), expires_in: 600,
    scope: 'sync:read sync:write' as const, device_id: value.deviceId, cloud_account_id: 'synthetic-cloud', server_instance_id: crypto.randomUUID(), epoch: crypto.randomUUID(), replica_generation: '1' }
  const authorized = { ...value, tokens, accessExpiresAt: Date.now() + 600000, refreshAttemptId: crypto.randomUUID() }
  store.save(authorized); expect(store.load()).toEqual(authorized)
  expect(() => parseNativeCredential({ ...authorized, tokens: { ...tokens, device_id: crypto.randomUUID() } })).toThrow('绑定不一致')
  expect(() => parseNativeCredential({ ...value, refreshAttemptId: crypto.randomUUID() })).toThrow('未授权')
  expect(() => parseNativeCredential({ ...value, origin: 'http://sync.example.test' })).toThrow('origin')
  expect(() => parseNativeCredential({ ...value, unexpected: 'field' })).toThrow('损坏')
})
