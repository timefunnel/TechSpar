import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { SYNC_BLOB_CHUNK_BYTES, type SyncBlobReference } from '@techspar/contracts'
import type { SyncPrincipal } from '@techspar/core'
import { BunSyncBlobRepository } from '@techspar/db'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'techspar-sync-blob-')), path = join(directory, 'blobs.sqlite'), databases: Database[] = []
  cleanup.push(async () => { for (const db of databases) db.close(); await rm(directory, { recursive: true }) })
  let allowed = true, checks = 0, revokeAt = Infinity
  const epoch = crypto.randomUUID()
  const open = () => {
    const database = new Database(path, { create: true }); database.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL'); databases.push(database)
    return new BunSyncBlobRepository(database, { accountByteLimit: 50 * 1024 * 1024, serverEpoch: () => epoch, authorizeSource: () => allowed,
      authorizeDevice: () => { checks++; if (checks === revokeAt) allowed = false; return allowed } })
  }
  const principal: SyncPrincipal = { accountId: 'owner', deviceId: crypto.randomUUID(), generation: '1', authVersion: 0 }
  const blob = open()
  return { blob, principal, epoch, open, deny: () => { allowed = false }, revokeAtCommit: () => { revokeAt = checks + 2 } }
}
function reference(bytes: Uint8Array): SyncBlobReference { return { handle: crypto.randomUUID(), hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.byteLength, media_type: 'application/pdf' } }
const part = (ref: SyncBlobReference, bytes: Uint8Array, offset = 0) => ({ handle: ref.handle, offset, data: Buffer.from(bytes.subarray(offset, offset + SYNC_BLOB_CHUNK_BYTES)).toString('base64') })

test('durable upload resumes after database reopen and an identical chunk retry never changes immutable bytes', async () => {
  const f = await fixture(), bytes = new Uint8Array(SYNC_BLOB_CHUNK_BYTES + 19).fill(7), ref = reference(bytes)
  expect(f.blob.begin(f.principal, f.epoch, ref)).toMatchObject({ complete: false, received_bytes: 0 })
  f.blob.write(f.principal, f.epoch, part(ref, bytes))
  expect(() => f.blob.finish(f.principal, f.epoch, ref.handle)).toThrow('尚未完整')
  const reopened = f.open()
  expect(reopened.status(f.principal, f.epoch, ref.handle)).toMatchObject({ complete: false, received_bytes: SYNC_BLOB_CHUNK_BYTES })
  expect(reopened.write(f.principal, f.epoch, part(ref, bytes)).received_bytes).toBe(SYNC_BLOB_CHUNK_BYTES)
  const bad = bytes.slice(); bad[0] = 8
  expect(() => reopened.write(f.principal, f.epoch, part(ref, bad))).toThrow('不一致')
  reopened.write(f.principal, f.epoch, part(ref, bytes, SYNC_BLOB_CHUNK_BYTES))
  expect(reopened.finish(f.principal, f.epoch, ref.handle).complete).toBe(true)
  expect(reopened.finish(f.principal, f.epoch, ref.handle).complete).toBe(true)
  expect(reopened.read('owner', ref)).toEqual(bytes)
})
test('hash failures and invalid offsets cannot publish or read a partially uploaded attachment', async () => {
  const f = await fixture(), bytes = new Uint8Array([1, 2, 3]), ref = { ...reference(bytes), hash: 'a'.repeat(64) }
  f.blob.begin(f.principal, f.epoch, ref)
  expect(() => f.blob.chunk(f.principal, f.epoch, ref.handle, 0)).toThrow('尚未校验')
  expect(() => f.blob.write(f.principal, f.epoch, { ...part(ref, bytes), offset: 1 })).toThrow('边界')
  expect(() => f.blob.write(f.principal, f.epoch, { ...part(ref, bytes), data: 'AQI=' })).toThrow('边界')
  f.blob.write(f.principal, f.epoch, part(ref, bytes))
  expect(() => f.blob.finish(f.principal, f.epoch, ref.handle)).toThrow('hash')
  expect(f.blob.status(f.principal, f.epoch, ref.handle)?.complete).toBe(false)
  expect(() => f.blob.requireReference('owner', ref)).toThrow('尚未完整可用')
})
test('identical hashes in another account do not grant access and changed handle metadata is rejected', async () => {
  const f = await fixture(), bytes = new Uint8Array([1, 2, 3]), ref = f.blob.put('owner', bytes, 'application/pdf')
  const other = { ...f.principal, accountId: 'another-owner' }
  expect(f.blob.status(other, f.epoch, ref.handle)).toBeNull()
  expect(() => f.blob.chunk(other, f.epoch, ref.handle, 0)).toThrow('不存在')
  expect(() => f.blob.read('another-owner', ref)).toThrow('不存在')
  expect(() => f.blob.begin(f.principal, f.epoch, { ...ref, hash: 'b'.repeat(64) })).toThrow('不可变')
  const different = f.blob.put('another-owner', bytes, 'application/pdf')
  expect(different.handle).not.toBe(ref.handle); expect(different.hash).toBe(ref.hash)
})
test('late device revocation rolls back a chunk and source authorization cannot silently bypass the limit', async () => {
  const f = await fixture(), bytes = new Uint8Array([1, 2, 3]), ref = reference(bytes)
  f.blob.begin(f.principal, f.epoch, ref); f.revokeAtCommit()
  expect(() => f.blob.write(f.principal, f.epoch, part(ref, bytes))).toThrow('提交前授权')
  expect(f.blob.database.query('SELECT 1 FROM sync_blob_chunks').all()).toEqual([])
  expect(() => f.blob.put('owner', bytes, 'application/pdf')).toThrow('授权已失效')
  const g = await fixture()
  g.blob.begin(g.principal, g.epoch, { ...reference(bytes), size: 50 * 1024 * 1024 })
  expect(() => g.blob.begin(g.principal, g.epoch, reference(bytes))).toThrow('上限')
  expect(g.blob.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(1)
})
test('the replica sink fences late downloads and verified reads detect altered persistent bytes', async () => {
  const f = await fixture(), bytes = new Uint8Array([1, 2, 3]), ref = reference(bytes); let active = true
  const sink = f.blob.replicaSink('owner', () => { if (!active) throw new Error('synthetic binding changed') })
  sink.begin(ref); sink.write(part(ref, bytes)); active = false
  expect(() => sink.finish(ref.handle)).toThrow('binding changed')
  active = true; sink.finish(ref.handle)
  f.blob.database.query('UPDATE sync_blob_chunks SET bytes=? WHERE handle=?').run(new Uint8Array([7, 8, 9]), ref.handle)
  expect(() => f.blob.read('owner', ref)).toThrow('hash')
})
test('the existing 50 MiB PDF boundary persists and roundtrips while a larger blob is explicitly rejected', async () => {
  const f = await fixture(), bytes = new Uint8Array(50 * 1024 * 1024).fill(31)
  bytes.set(new TextEncoder().encode('%PDF-1.7'))
  const ref = f.blob.put('owner', bytes, 'application/pdf')
  const read = f.blob.read('owner', ref)
  expect(read.byteLength).toBe(bytes.byteLength); expect(createHash('sha256').update(read).digest('hex')).toBe(ref.hash)
  expect(f.blob.database.query('SELECT 1 FROM sync_blob_chunks').all()).toHaveLength(100)
  expect(() => f.blob.begin(f.principal, f.epoch, { ...reference(bytes), size: bytes.byteLength + 1 })).toThrow()
}, 15000)
test('a restored server baseline rejects old attachment requests without advancing persisted upload progress', async () => {
  const f = await fixture(), bytes = new Uint8Array([1, 2, 3]), ref = reference(bytes)
  f.blob.begin(f.principal, f.epoch, ref)
  expect(() => f.blob.write(f.principal, crypto.randomUUID(), part(ref, bytes))).toThrow('基线已变化')
  expect(f.blob.status(f.principal, f.epoch, ref.handle)?.received_bytes).toBe(0)
})
