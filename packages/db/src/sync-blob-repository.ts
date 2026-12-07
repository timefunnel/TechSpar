import { Database } from 'bun:sqlite'
import { createHash, timingSafeEqual } from 'node:crypto'
import { SYNC_BLOB_CHUNK_BYTES, SyncAccountIdSchema, SyncBlobChunkSchema, SyncBlobReferenceSchema,
  type SyncBlobChunk, type SyncBlobReference, type SyncBlobStatus } from '@techspar/contracts'
import { AppError, canonicalSyncJson, type ReplicaBlobSink, type SyncBlobServerUseCases, type SyncPrincipal } from '@techspar/core'
import { recoveryMaterialUsage } from './recovery-capacity.ts'

type BlobRow = { handle: string; hash: string; size: number; media_type: string; complete: number; received_bytes: number }
type Options = { accountByteLimit: number; serverEpoch(): string; authorizeSource(accountId: string): boolean; authorizeDevice(principal: SyncPrincipal): boolean }
function fail(message: string, code: string, status = 409): never { throw new AppError(message, status, code) }
const referenceOf = ({ handle, hash, size, media_type }: BlobRow): SyncBlobReference => ({ handle, hash, size, media_type })
const statusOf = (row: BlobRow): SyncBlobStatus => ({ reference: referenceOf(row), complete: row.complete === 1, received_bytes: row.received_bytes })

/** Immutable, account-owned bytes live in bounded SQLite chunks, sharing the source backup and transaction boundary. */
export class BunSyncBlobRepository implements SyncBlobServerUseCases {
  get storageByteLimit(): number { return this.options.accountByteLimit }
  constructor(readonly database: Database, private readonly options: Options) {
    if (!Number.isSafeInteger(options.accountByteLimit) || options.accountByteLimit < 50 * 1024 * 1024) throw new Error('Sync blob account limit must support the existing 50 MiB PDF boundary')
    database.exec(`CREATE TABLE IF NOT EXISTS sync_blobs (
      account_id TEXT NOT NULL, handle TEXT NOT NULL, hash TEXT NOT NULL, size INTEGER NOT NULL, media_type TEXT NOT NULL,
      complete INTEGER NOT NULL DEFAULT 0, received_bytes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(account_id,handle)
    ); CREATE INDEX IF NOT EXISTS idx_sync_blobs_hash ON sync_blobs(account_id,hash,size,media_type);
    CREATE TABLE IF NOT EXISTS sync_blob_chunks (
      account_id TEXT NOT NULL, handle TEXT NOT NULL, offset INTEGER NOT NULL, bytes BLOB NOT NULL,
      PRIMARY KEY(account_id,handle,offset)
    );`)
  }
  private transaction<T>(permit: () => boolean, action: () => T): T {
    return this.database.transaction(() => {
      if (!permit()) fail('附件操作的授权已失效', 'device_revoked', 401)
      const result = action()
      if (!permit()) fail('附件操作提交前授权已失效', 'device_revoked', 401)
      return result
    }).immediate()
  }
  private row(accountId: string, handle: string): BlobRow | undefined {
    SyncAccountIdSchema.parse(accountId)
    return this.database.query<BlobRow, [string, string]>('SELECT handle,hash,size,media_type,complete,received_bytes FROM sync_blobs WHERE account_id=? AND handle=?').get(accountId, handle) ?? undefined
  }
  private require(accountId: string, handle: string): BlobRow { return this.row(accountId, handle) ?? fail('当前账户的附件不存在', 'blob_unavailable', 404) }
  private beginOwned(accountId: string, input: SyncBlobReference): SyncBlobStatus {
    const reference = SyncBlobReferenceSchema.parse(input), existing = this.row(accountId, reference.handle)
    if (!/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(reference.media_type)) fail('附件媒体类型无效', 'invalid_blob', 422)
    if (existing) {
      if (canonicalSyncJson(referenceOf(existing)) !== canonicalSyncJson(reference)) fail('附件句柄已对应其他不可变内容', 'blob_identity_mismatch')
      return statusOf(existing)
    }
    const usage = this.database.query<{ bytes: number; count: number }, [string]>('SELECT COALESCE(SUM(size),0) AS bytes,COUNT(*) AS count FROM sync_blobs WHERE account_id=?').get(accountId)!
    if (usage.bytes + recoveryMaterialUsage(this.database, accountId).bytes + reference.size > this.options.accountByteLimit || usage.count >= 20000) fail('账户附件与恢复材料总容量或附件数量已达上限，本地资料保留', 'quota_exceeded', 413)
    this.database.query('INSERT INTO sync_blobs(account_id,handle,hash,size,media_type) VALUES (?,?,?,?,?)').run(accountId, reference.handle, reference.hash, reference.size, reference.media_type)
    return { reference, complete: false, received_bytes: 0 }
  }
  private writeOwned(accountId: string, input: SyncBlobChunk): SyncBlobStatus {
    const chunk = SyncBlobChunkSchema.parse(input), row = this.require(accountId, chunk.handle), data = Buffer.from(chunk.data, 'base64')
    if (!Number.isSafeInteger(chunk.offset) || chunk.offset % SYNC_BLOB_CHUNK_BYTES || chunk.offset >= row.size ||
      data.toString('base64') !== chunk.data || data.byteLength !== Math.min(SYNC_BLOB_CHUNK_BYTES, row.size - chunk.offset)) fail('附件分块边界或编码无效', 'invalid_blob_chunk', 422)
    if (chunk.offset < row.received_bytes) {
      const old = this.database.query<{ bytes: Uint8Array }, [string, string, number]>('SELECT bytes FROM sync_blob_chunks WHERE account_id=? AND handle=? AND offset=?').get(accountId, chunk.handle, chunk.offset)
      if (!old || old.bytes.byteLength !== data.byteLength || !timingSafeEqual(old.bytes, data)) fail('重试分块内容与已保存内容不一致', 'blob_chunk_mismatch')
      return statusOf(row)
    }
    if (row.complete || chunk.offset !== row.received_bytes) fail('附件分块未按持久化位置继续', 'blob_offset_mismatch')
    this.database.query('INSERT INTO sync_blob_chunks VALUES (?,?,?,?)').run(accountId, chunk.handle, chunk.offset, data)
    this.database.query('UPDATE sync_blobs SET received_bytes=? WHERE account_id=? AND handle=?').run(chunk.offset + data.byteLength, accountId, chunk.handle)
    return statusOf(this.require(accountId, chunk.handle))
  }
  private finishOwned(accountId: string, handle: string): SyncBlobStatus {
    const row = this.require(accountId, handle)
    if (row.complete) return statusOf(row)
    if (row.received_bytes !== row.size) fail('附件尚未完整上传', 'blob_incomplete')
    const hash = createHash('sha256'); let offset = 0
    for (const chunk of this.database.query<{ offset: number; bytes: Uint8Array }, [string, string]>(
      'SELECT offset,bytes FROM sync_blob_chunks WHERE account_id=? AND handle=? ORDER BY offset').iterate(accountId, handle)) {
      if (chunk.offset !== offset || chunk.bytes.byteLength !== Math.min(SYNC_BLOB_CHUNK_BYTES, row.size - offset)) fail('附件持久化分块不完整', 'blob_incomplete')
      hash.update(chunk.bytes); offset += chunk.bytes.byteLength
    }
    if (offset !== row.size || hash.digest('hex') !== row.hash) fail('附件内容 hash 校验失败，源内容未发布', 'blob_hash_mismatch')
    this.database.query('UPDATE sync_blobs SET complete=1 WHERE account_id=? AND handle=?').run(accountId, handle)
    return statusOf(this.require(accountId, handle))
  }
  private chunkOwned(accountId: string, handle: string, offset: number): SyncBlobChunk {
    const row = this.require(accountId, handle)
    if (!row.complete) fail('附件尚未校验完成', 'blob_incomplete')
    if (!Number.isSafeInteger(offset) || offset < 0 || offset % SYNC_BLOB_CHUNK_BYTES || offset >= row.size) fail('附件读取位置无效', 'invalid_blob_chunk', 422)
    const chunk = this.database.query<{ bytes: Uint8Array }, [string, string, number]>('SELECT bytes FROM sync_blob_chunks WHERE account_id=? AND handle=? AND offset=?').get(accountId, handle, offset)
    if (!chunk || chunk.bytes.byteLength !== Math.min(SYNC_BLOB_CHUNK_BYTES, row.size - offset)) fail('附件持久化分块丢失或边界损坏', 'blob_unavailable')
    return { handle, offset, data: Buffer.from(chunk.bytes).toString('base64') }
  }
  private devicePermit(principal: SyncPrincipal, epoch: string): boolean {
    if (!this.options.authorizeDevice(principal)) return false
    if (this.options.serverEpoch() !== epoch) fail('附件请求的服务器基线已变化，本地资料保留', 'reset_required')
    return true
  }
  begin(principal: SyncPrincipal, epoch: string, reference: SyncBlobReference) { return this.transaction(() => this.devicePermit(principal, epoch), () => this.beginOwned(principal.accountId, reference)) }
  write(principal: SyncPrincipal, epoch: string, chunk: SyncBlobChunk) { return this.transaction(() => this.devicePermit(principal, epoch), () => this.writeOwned(principal.accountId, chunk)) }
  finish(principal: SyncPrincipal, epoch: string, handle: string) { return this.transaction(() => this.devicePermit(principal, epoch), () => this.finishOwned(principal.accountId, handle)) }
  status(principal: SyncPrincipal, epoch: string, handle: string) { return this.transaction(() => this.devicePermit(principal, epoch), () => { const row = this.row(principal.accountId, handle); return row ? statusOf(row) : null }) }
  chunk(principal: SyncPrincipal, epoch: string, handle: string, offset: number) { return this.transaction(() => this.devicePermit(principal, epoch), () => this.chunkOwned(principal.accountId, handle, offset)) }
  replicaSink(accountId: string, assertActive: () => void): ReplicaBlobSink {
    const permit = () => { assertActive(); return true }
    return { status: handle => this.transaction(permit, () => { const row = this.row(accountId, handle); return row ? statusOf(row) : null }),
      begin: reference => this.transaction(permit, () => this.beginOwned(accountId, reference)), write: chunk => this.transaction(permit, () => this.writeOwned(accountId, chunk)),
      finish: handle => this.transaction(permit, () => this.finishOwned(accountId, handle)), chunk: (handle, offset) => this.transaction(permit, () => this.chunkOwned(accountId, handle, offset)) }
  }
  put(accountId: string, bytes: Uint8Array, mediaType: string): SyncBlobReference {
    return this.putAuthorized(accountId, bytes, mediaType, () => this.options.authorizeSource(accountId))
  }
  /** Trusted maintenance/recovery staging only; no source is published by this method. */
  putUnpublished(accountId: string, bytes: Uint8Array, mediaType: string, assertActive: () => void): SyncBlobReference {
    return this.putAuthorized(accountId, bytes, mediaType, () => { assertActive(); return true })
  }
  private putAuthorized(accountId: string, bytes: Uint8Array, mediaType: string, permit: () => boolean): SyncBlobReference {
    const hash = createHash('sha256').update(bytes).digest('hex')
    const reference = SyncBlobReferenceSchema.parse({ handle: crypto.randomUUID(), hash, size: bytes.byteLength, media_type: mediaType })
    return this.transaction(permit, () => {
      const existing = this.database.query<BlobRow, [string, string, number, string]>('SELECT handle,hash,size,media_type,complete,received_bytes FROM sync_blobs WHERE account_id=? AND hash=? AND size=? AND media_type=? AND complete=1 LIMIT 1').get(accountId, hash, bytes.byteLength, mediaType)
      if (existing) return referenceOf(existing)
      this.beginOwned(accountId, reference)
      for (let offset = 0; offset < bytes.byteLength; offset += SYNC_BLOB_CHUNK_BYTES)
        this.writeOwned(accountId, { handle: reference.handle, offset, data: Buffer.from(bytes.subarray(offset, offset + SYNC_BLOB_CHUNK_BYTES)).toString('base64') })
      this.finishOwned(accountId, reference.handle)
      return reference
    })
  }
  requireReference(accountId: string, reference: SyncBlobReference): void {
    const row = this.require(accountId, reference.handle)
    if (!row.complete || canonicalSyncJson(referenceOf(row)) !== canonicalSyncJson(reference)) fail('源引用的附件尚未完整可用', 'blob_unavailable')
  }
  read(accountId: string, reference: SyncBlobReference): Uint8Array {
    this.requireReference(accountId, reference)
    const output = new Uint8Array(reference.size)
    for (let offset = 0; offset < reference.size; offset += SYNC_BLOB_CHUNK_BYTES) output.set(Buffer.from(this.chunkOwned(accountId, reference.handle, offset).data, 'base64'), offset)
    if (createHash('sha256').update(output).digest('hex') !== reference.hash) fail('持久化附件 hash 校验失败', 'blob_hash_mismatch')
    return output
  }
  prefix(accountId: string, reference: SyncBlobReference, length: number): Uint8Array {
    if (!Number.isSafeInteger(length) || length < 0 || length > SYNC_BLOB_CHUNK_BYTES) fail('附件前缀读取长度无效', 'invalid_blob_chunk', 422)
    this.requireReference(accountId, reference)
    if (!reference.size || !length) return new Uint8Array()
    return Buffer.from(this.chunkOwned(accountId, reference.handle, 0).data, 'base64').subarray(0, Math.min(length, reference.size))
  }
}
