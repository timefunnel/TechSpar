import { Database } from 'bun:sqlite'
import { ProfileIndexDigestSchema, ProfileIndexStoredStateSchema, ProfileMemorySourceEntrySchema, type ProfileIndexStoredState } from '@techspar/contracts'
import { AppError, canonicalSyncJson, type ProfileIndexFence, type ProfileMemoryIndexStatus, type ProfileMemoryIndexStore, type ProfileMemorySourceEntry, type ProfileMemorySourceSnapshot } from '@techspar/core'
import { vectorBytes, vectorFromBytes } from './vector-bytes.ts'

const digest = ProfileIndexDigestSchema, stateSchema = ProfileIndexStoredStateSchema
type State = ProfileIndexStoredState
const canonical = (value: unknown) => canonicalSyncJson(value as Parameters<typeof canonicalSyncJson>[0])
function fail(message: string, code = 'profile_index_stale', status = 409): never { throw new AppError(message, status, code) }

/** Local disposable vectors. Every publication and read verifies the authoritative accepted text manifest. */
export class BunProfileMemoryIndexRepository implements ProfileMemoryIndexStore {
  constructor(readonly database: Database, private readonly authority: { current(userId: string): ProfileMemorySourceSnapshot; authorize(userId: string): boolean }) {
    database.exec(`CREATE TABLE IF NOT EXISTS profile_memory_index_state(user_id TEXT PRIMARY KEY,content TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS profile_memory_index_entries(user_id TEXT NOT NULL,source_id TEXT NOT NULL,payload TEXT NOT NULL,embedding BLOB NOT NULL,PRIMARY KEY(user_id,source_id));`)
  }
  private permit(account: string): void { if (!this.authority.authorize(account)) fail('画像索引调用授权已失效', 'source_writer_revoked', 401) }
  private state(account: string): State | null {
    const row = this.database.query<{ content: string }, [string]>('SELECT content FROM profile_memory_index_state WHERE user_id=?').get(account)
    if (!row) return null
    try { return stateSchema.parse(JSON.parse(row.content)) }
    catch { fail('本机画像索引元数据损坏或版本不兼容，请清理重建索引', 'profile_index_corrupt') }
  }
  private write(account: string, state: State): void {
    this.database.query('INSERT INTO profile_memory_index_state VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET content=excluded.content').run(account, canonical(stateSchema.parse(state)))
  }
  private owns(state: State | null, fence: ProfileIndexFence): boolean { return Boolean(state && state.status === 'building' && state.generation === fence.generation && state.operation_id === fence.operation_id && state.source_hash === fence.source_hash && state.configuration_hash === fence.configuration_hash) }
  begin(account: string, sourceHash: string, configurationHash: string): ProfileIndexFence {
    digest.parse(sourceHash); digest.parse(configurationHash)
    return this.database.transaction(() => {
      this.permit(account)
      if (this.authority.current(account).source_hash !== sourceHash) fail('画像记忆源已变化，请重新开始索引')
      const prior = this.state(account), fence: ProfileIndexFence = { generation: (BigInt(prior?.generation ?? '0') + 1n).toString(), operation_id: crypto.randomUUID(), source_hash: sourceHash, configuration_hash: configurationHash }
      this.write(account, { ...fence, status: 'building', index_version: 1, dimension: null, entry_count: 0, error: null })
      this.permit(account); return fence
    }).immediate()
  }
  finish(account: string, fence: ProfileIndexFence, entries: readonly (ProfileMemorySourceEntry & { embedding: Float32Array })[]): void {
    this.database.transaction(() => {
      this.permit(account)
      const state = this.state(account), source = this.authority.current(account)
      if (!this.owns(state, fence) || source.source_hash !== fence.source_hash) fail('画像来源、索引配置或执行代际已变化，旧向量未接受')
      const plain = entries.map(({ embedding: _, ...entry }) => ProfileMemorySourceEntrySchema.parse(entry)), dimension = entries[0]?.embedding?.length ?? 0
      if (canonical(plain) !== canonical(source.entries)) fail('画像索引内容与已验证的源清单不一致', 'profile_index_content_mismatch')
      if (entries.some(entry => !(entry.embedding instanceof Float32Array) || !dimension || entry.embedding.length !== dimension || !entry.embedding.every(Number.isFinite))) fail('画像索引向量数量或维度无效', 'profile_index_vectors_invalid', 502)
      this.database.query('DELETE FROM profile_memory_index_entries WHERE user_id=?').run(account)
      const statement = this.database.prepare('INSERT INTO profile_memory_index_entries VALUES (?,?,?,?)')
      try { for (let index = 0; index < entries.length; index++) statement.run(account, plain[index]!.source_id, canonical(plain[index]), vectorBytes(entries[index]!.embedding)) }
      finally { statement.finalize() }
      this.write(account, { ...state!, status: 'ready', dimension, entry_count: entries.length, error: null })
      this.permit(account)
    }).immediate()
  }
  fail(account: string, fence: ProfileIndexFence, error: string): boolean {
    return this.database.transaction(() => {
      const state = this.state(account)
      if (!this.owns(state, fence)) return false
      this.write(account, { ...state!, status: 'error', error }); return true
    }).immediate()
  }
  invalidate(account: string): void {
    this.database.transaction(() => {
      this.permit(account)
      // Explicit cache reset does not need to parse corrupt cache metadata.
      // A subsequent begin has a fresh operation UUID, so old jobs cannot reuse its generation.
      this.database.query('DELETE FROM profile_memory_index_state WHERE user_id=?').run(account)
      this.database.query('DELETE FROM profile_memory_index_entries WHERE user_id=?').run(account)
      this.permit(account)
    }).immediate()
  }
  status(account: string, sourceHash: string, configurationHash: string): ProfileMemoryIndexStatus {
    digest.parse(sourceHash); digest.parse(configurationHash)
    return this.database.transaction(() => {
      this.permit(account)
      const state = this.state(account)
      if (!state) return { status: 'missing' as const, source_hash: null, configuration_hash: null, index_version: 1, dimension: null, entry_count: 0, error: null }
      const source = this.authority.current(account)
      const result: ProfileMemoryIndexStatus = { status: state.source_hash !== sourceHash || state.configuration_hash !== configurationHash || source.source_hash !== sourceHash ? 'stale' : state.status,
        source_hash: state.source_hash, configuration_hash: state.configuration_hash, index_version: state.index_version, dimension: state.dimension, entry_count: state.entry_count, error: state.error }
      if (result.status === 'ready') {
        try { this.readyEntries(account, state, source) }
        catch (error) {
          if (!(error instanceof AppError) || error.code !== 'profile_index_corrupt') throw error
          result.status = 'error'; result.error = error.message
        }
      }
      this.permit(account); return result
    }).deferred()
  }
  private readyEntries(account: string, state: State, source: ProfileMemorySourceSnapshot): Array<ProfileMemorySourceEntry & { embedding: Float32Array }> {
    const rows = this.database.query<{ source_id: string; payload: string; embedding: Uint8Array }, [string]>('SELECT source_id,payload,embedding FROM profile_memory_index_entries WHERE user_id=? ORDER BY source_id').all(account)
    let plain: ProfileMemorySourceEntry[]
    try { plain = rows.map(row => ProfileMemorySourceEntrySchema.parse(JSON.parse(row.payload))) }
    catch { fail('本机画像索引正文元数据已损坏', 'profile_index_corrupt') }
    if (rows.length !== state.entry_count || canonical(plain) !== canonical(source.entries) || rows.some((row, index) => row.source_id !== plain[index]!.source_id || row.embedding.byteLength !== state.dimension! * 4)) fail('本机画像索引与源清单不完整或已损坏', 'profile_index_corrupt')
    const result = rows.map((row, index) => ({ ...plain[index]!, embedding: vectorFromBytes(row.embedding) }))
    if (result.some(entry => !entry.embedding.every(Number.isFinite))) fail('本机画像索引含无效向量', 'profile_index_corrupt')
    return result
  }
  read(account: string, sourceHash: string, configurationHash: string): Array<ProfileMemorySourceEntry & { embedding: Float32Array }> {
    return this.database.transaction(() => {
      this.permit(account)
      digest.parse(sourceHash); digest.parse(configurationHash)
      const state = this.state(account), source = this.authority.current(account)
      if (!state || state.status !== 'ready' || state.source_hash !== sourceHash || state.configuration_hash !== configurationHash || source.source_hash !== sourceHash) fail('画像记忆索引未就绪，请先重建索引', 'profile_index_not_ready')
      const result = this.readyEntries(account, state, source)
      this.permit(account); return result
    }).deferred()
  }
}
