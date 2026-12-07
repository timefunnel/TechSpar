import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { SYNC_MAX_OPERATIONS, SyncAccountIdSchema, SyncBlobReferenceSchema, SyncContentSchema, SyncCounterSchema, SyncEntityKeySchema, SyncSessionMessageSchema, SyncSessionPayloadSchema, SyncSessionStatusSchema, SyncSessionWriterSchema,
  type SyncContent, type SyncSessionCheckpoint, type SyncSessionPayload } from '@techspar/contracts'
import { AppError, assertSessionCheckpointIdentity, canonicalSyncJson, decodeSessionSource, encodeSessionSource, sameSyncContent, sameSyncEntityContent, type InterviewSession, type SessionSummary, type SourceUnitOfWork, type SourceWriterFence, type SessionArchiveSnapshot, type ProfileReviewInputSnapshot } from '@techspar/core'
import type { BunSyncBlobRepository } from './sync-blob-repository.ts'
import type { SyncSourceAdapter } from './sync-repository.ts'
import { initializeInterviewSchema } from './interview-repositories.ts'

export type SessionSourceHooks = {
  readonly storageByteLimit?: number
  mutate<T>(account: string, id: string, action: () => T, create?: boolean, remove?: boolean, clearReviewState?: boolean): T
  localMutation<T>(account: string, action: () => T, lease?: boolean): T
  expireReviewing(account: string | undefined, maxAgeSeconds: number): number
  verify(account: string, id: string): void
  present(session: InterviewSession): InterviewSession
  presentSummary(account: string, summary: SessionSummary): SessionSummary
}
type Row = { session_id: string; user_id: string; mode: string; topic: string | null; status: string; created_at: string; updated_at: string; meta: string; questions: string; transcript: string; scores: string; weak_points: string; overall: string; reference_answers: string; review: string | null; review_error: string | null }
type Meta = { writer: string; reference: string; revision: number; last_writer_token: string | null }
type SourceHeader = Pick<Row, 'session_id' | 'mode' | 'topic' | 'status' | 'created_at' | 'updated_at'> & { writer: string | null; reference: string | null }
type Runtime = { profile_extract_failed?: boolean; status_override?: 'reviewing' | 'review_failed'; review_error?: string | null; changed_at?: number }
export type PreparedSessionAccount = { accountId: string; files: []; sessions: Array<{ id: string; hash: string }>; controlHash: string; controlCount: number }
type StagedSession = { session_id: string; source_hash: string; content: string; runtime: string }
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const bytes = (value: Parameters<typeof canonicalSyncJson>[0]) => new TextEncoder().encode(canonicalSyncJson(value))
const canonical = (value: unknown) => canonicalSyncJson(value as Parameters<typeof canonicalSyncJson>[0])
/** SQL migration and old personal archives assign the same identities to the same legacy history. */
export function legacySessionMessages(sessionId: string): () => string {
  let index = 0
  return () => {
    const hex = createHash('sha256').update(canonical(['techspar-legacy-session-message-v1', sessionId, index++])).digest('hex')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
  }
}
function *sqlRows<T>(database: Database, sql: string, ...args: Array<string | number | null>): Iterable<T> {
  const statement = database.prepare<T, Array<string | number | null>>(sql)
  try { yield* statement.iterate(...args) } finally { statement.finalize() }
}
const fail = (message: string, code = 'invalid_session_source', status = 409): never => { throw new AppError(message, status, code) }
function json(value: string | null, empty: unknown): unknown {
  if (value === null) return empty
  if (typeof value !== 'string') fail('旧会话 JSON 字段类型无效，原材料保留')
  try { return JSON.parse(value!) } catch { return fail('会话 JSON 损坏，原材料保留') }
}
function object(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === 'object' && !Array.isArray(value)) }
function messages(value: unknown, prior: unknown, id: () => string): SyncSessionCheckpoint['transcript'] {
  if (!Array.isArray(value)) return fail('会话消息不是数组')
  const before = Array.isArray(prior) ? prior : [], result: SyncSessionCheckpoint['transcript'] = []
  for (const [index, raw] of value.entries()) {
    if (!object(raw) || Object.keys(raw).some(key => !['role', 'content', 'time', 'message_id', 'parent_message_id'].includes(key))) return fail('会话消息含未识别字段，原材料保留')
    const old = before[index]
    const parent = result[index - 1]?.message_id ?? null
    const reuse = !Object.hasOwn(raw, 'message_id') && object(old) && old.role === raw.role && old.content === raw.content && old.parent_message_id === parent
    const identity = Object.hasOwn(raw, 'message_id') ? raw.message_id : reuse ? old.message_id : id()
    if (Object.hasOwn(raw, 'parent_message_id') && raw.parent_message_id !== parent) return fail('会话消息祖先关系无效')
    result.push(SyncSessionMessageSchema.parse({ ...raw, ...(reuse && typeof old.time === 'string' ? { time: old.time } : {}), message_id: identity, parent_message_id: parent }))
  }
  return result
}

export type StoredSessionRow = Row
export function captureStoredSession(database: Database, row: StoredSessionRow, prior?: SyncSessionCheckpoint, generate: () => string = () => crypto.randomUUID(), archivedState?: { user_id: string; state: string } | null): { checkpoint: SyncSessionCheckpoint; runtime: Runtime; status: SyncSessionPayload['status'] } {
  const fields = new Set(['session_id', 'user_id', 'mode', 'topic', 'status', 'created_at', 'updated_at', 'meta', 'questions', 'transcript', 'scores', 'weak_points', 'overall', 'reference_answers', 'review', 'review_error'])
  if (Object.keys(row).some(field => !fields.has(field))) return fail('会话 SQL 含未识别字段，原记录保留，请升级后迁移', 'source_migration_unknown_field')
  const meta = json(row.meta, {})
  if (!object(meta)) return fail('会话 metadata 不是对象')
  const runtime: Runtime = {}
  if (Object.hasOwn(meta, 'profile_extract_failed')) {
    if (typeof meta.profile_extract_failed !== 'boolean') fail('画像执行状态字段无效')
    runtime.profile_extract_failed = meta.profile_extract_failed as boolean; delete meta.profile_extract_failed
  }
  let status = row.status
  if (status === 'reviewing' || status === 'review_failed') { runtime.status_override = status; runtime.review_error = row.review_error; runtime.changed_at = Date.now(); status = row.review ? 'reviewed' : 'ended' }
  const restored = archivedState === undefined ? database.query<{ user_id: string; state: string }, [string]>('SELECT user_id,state FROM resume_interview_state WHERE session_id=?').get(row.session_id) : archivedState
  if (restored && restored.user_id !== row.user_id) return fail('会话恢复状态账户归属无效')
  const state = restored ? json(restored.state, null) : null
  if (state !== null && !object(state)) return fail('简历面试恢复状态不是对象')
  const transcript = messages(json(row.transcript, []), prior?.transcript, generate)
  const checkpoint = { meta, questions: json(row.questions, []), transcript,
    scores: json(row.scores, []), weak_points: json(row.weak_points, []), overall: json(row.overall, {}), reference_answers: json(row.reference_answers, {}),
    review: row.review, resume_state: state ? { ...state, messages: messages(state.messages, transcript, generate) } : null } as unknown as SyncSessionCheckpoint
  return { checkpoint, runtime, status: SyncSessionStatusSchema.parse(status) }
}

/** Reconstruct and verify the same committed domain source for ordinary reads and portable exports. */
export function readCommittedSessionSource(database: Database, account: string, id: string, requireReference: (reference: SyncContent['blobs'][number]) => void): SyncContent | null {
  const row = database.query<StoredSessionRow, [string, string]>('SELECT * FROM sessions WHERE user_id=? AND session_id=?').get(account, id)
  if (!row) return null
  const meta = database.query<Meta, [string, string]>('SELECT writer,reference,revision,last_writer_token FROM session_source_state WHERE user_id=? AND session_id=?').get(account, id)
  if (!meta) return fail('会话缺少已提交 checkpoint，旧 writer 禁止绕过源事务')
  const capture = captureStoredSession(database, row, undefined, () => fail('已激活会话缺少稳定消息身份'))
  assertSessionCheckpointIdentity(id, capture.checkpoint)
  if (Object.keys(capture.runtime).length) return fail('运行状态仍位于公开会话源中')
  const reference = SyncBlobReferenceSchema.parse(JSON.parse(meta.reference)); requireReference(reference)
  return encodeSessionSource({ mode: row.mode as SyncSessionPayload['mode'], topic: row.topic, status: capture.status, created_at: row.created_at ?? '', updated_at: row.updated_at ?? '', writer: SyncSessionWriterSchema.parse(JSON.parse(meta.writer)) }, capture.checkpoint, (data, media) => {
    if (hash(data) !== reference.hash || data.byteLength !== reference.size || media !== reference.media_type) return fail('会话内容与 checkpoint 不一致，写入或复制已停止')
    return reference
  })
}

/** Mutable business fields stay in sessions/state; immutable checkpoint bytes are the versioned transport snapshot. */
export class BunSessionSourceRepository implements SessionSourceHooks {
  get storageByteLimit(): number { return this.blobs.storageByteLimit }
  readonly sources: readonly SyncSourceAdapter[]
  constructor(readonly database: Database, private readonly blobs: BunSyncBlobRepository, private readonly unitOfWork: SourceUnitOfWork,
    private readonly instanceId: string | (() => string), private readonly mutationToken: () => string | null, private readonly authorizeLocal: (account: string) => boolean, private readonly paused: (account: string) => boolean,
    private readonly taskFences: () => readonly SourceWriterFence[] | undefined = () => undefined) {
    if (typeof instanceId === 'string') SyncSessionWriterSchema.parse({ instance_id: instanceId, generation: '1' }); initializeInterviewSchema(database)
    database.exec(`CREATE TABLE IF NOT EXISTS session_source_state(user_id TEXT NOT NULL,session_id TEXT NOT NULL,writer TEXT NOT NULL,reference TEXT NOT NULL,revision INTEGER NOT NULL,last_writer_token TEXT,PRIMARY KEY(user_id,session_id));
      CREATE TABLE IF NOT EXISTS session_local_runtime(user_id TEXT NOT NULL,session_id TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(user_id,session_id));
      CREATE TABLE IF NOT EXISTS session_source_staging(user_id TEXT NOT NULL,session_id TEXT NOT NULL,source_hash TEXT NOT NULL,content TEXT NOT NULL,runtime TEXT NOT NULL,PRIMARY KEY(user_id,session_id));
      CREATE TABLE IF NOT EXISTS source_migrations(module TEXT PRIMARY KEY,schema_version INTEGER NOT NULL,manifest TEXT NOT NULL,backup_path TEXT NOT NULL,activated_at TEXT NOT NULL);`)
    database.exec(`CREATE TABLE IF NOT EXISTS session_source_write_gate(id INTEGER PRIMARY KEY CHECK(id=1),depth INTEGER NOT NULL CHECK(depth>=0)); INSERT OR IGNORE INTO session_source_write_gate VALUES (1,0);`)
    for (const table of ['sessions', 'resume_interview_state']) for (const operation of ['INSERT', 'UPDATE', 'DELETE'])
      database.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_source_${operation.toLowerCase()} BEFORE ${operation} ON ${table}
        WHEN EXISTS(SELECT 1 FROM source_migrations WHERE module='interview_sessions') AND NOT EXISTS(SELECT 1 FROM session_source_write_gate WHERE id=1 AND depth>0)
        BEGIN SELECT RAISE(ABORT,'session_source_write_required'); END;`)
    this.sources = [{ type: 'interview_session',
      read: (_db, account, id) => this.active() ? this.read(account, id) : null,
      list: (_db, account) => this.active() ? this.listSources(account) : [],
      validate: (content, id) => { SyncEntityKeySchema.parse({ type: 'interview_session', id }); SyncContentSchema.parse(content); if (!content.deleted) SyncSessionPayloadSchema.parse(content.payload) },
      validateContent: (_db, account, id, content) => { if (!content.deleted) assertSessionCheckpointIdentity(id, decodeSessionSource(content, ref => this.blobs.read(account, ref)).checkpoint) },
      validatePush: (_db, principal, _operation, current, accepted) => {
        if (accepted.deleted || sameSyncEntityContent({ type: 'interview_session', id: _operation.key.id }, current?.content ?? null, accepted)) return
        const writer = SyncSessionPayloadSchema.parse(accepted.payload).writer
        if (!principal.replicaInstanceId) return fail('设备授权尚未绑定工作区身份，请重新授权后同步会话', 'source_owner_unbound')
        if (principal.replicaInstanceId === this.localInstance() || writer.instance_id !== principal.replicaInstanceId) return fail('设备不能冒用其他工作区的会话 writer', 'source_writer_fenced', 403)
        const previous = current && !current.content.deleted ? SyncSessionPayloadSchema.parse(current.content.payload).writer : undefined
        if (previous ? canonical(previous) !== canonical(writer) : writer.generation !== '1') return fail('会话 writer 不能通过同步隐式交接，请建立新的分支', 'source_writer_fenced', 403)
      },
      write: (_db, account, id, content) => { this.requireActive(); this.rowsWrite(() => this.write(account, id, content)) },
      validateReferences: (_db, account) => {
        if (!this.active()) return
        if (this.database.query('SELECT 1 FROM resume_interview_state r LEFT JOIN sessions s ON s.session_id=r.session_id AND s.user_id=r.user_id WHERE r.user_id=? AND s.session_id IS NULL LIMIT 1').get(account)) fail('简历面试恢复状态缺少同账户父会话')
      },
    }]
  }
  private localInstance(): string { return typeof this.instanceId === 'string' ? this.instanceId : this.instanceId() }
  private rowsWrite<T>(action: () => T): T {
    return this.database.transaction(() => {
      this.database.query('UPDATE session_source_write_gate SET depth=depth+1 WHERE id=1').run()
      try { return action() } finally { this.database.query('UPDATE session_source_write_gate SET depth=depth-1 WHERE id=1').run() }
    }).immediate()
  }
  private headerSource(account: string, row: SourceHeader): SyncContent {
    if (!row.writer || !row.reference) return fail('会话缺少已提交 checkpoint，旧 writer 已停止')
    const reference = SyncBlobReferenceSchema.parse(JSON.parse(row.reference)); this.blobs.requireReference(account, reference)
    return { schema_version: 1, deleted: false, payload: SyncSessionPayloadSchema.parse({ mode: row.mode, topic: row.topic, status: row.status,
      created_at: row.created_at ?? '', updated_at: row.updated_at ?? '', writer: JSON.parse(row.writer), checkpoint: { $blob: reference.handle } }), blobs: [reference] }
  }
  private *listSources(account: string): Iterable<{ key: { type: 'interview_session'; id: string }; content: SyncContent }> {
    // Triggers require every mutable row to pass source publication. Listing only committed headers avoids reading all transcript bodies on each save.
    const rows = sqlRows<SourceHeader>(this.database, `SELECT s.session_id,s.mode,s.topic,s.status,s.created_at,s.updated_at,m.writer,m.reference FROM sessions s
      LEFT JOIN session_source_state m ON m.user_id=s.user_id AND m.session_id=s.session_id WHERE s.user_id=? ORDER BY s.session_id`, account)
    for (const row of rows) yield { key: { type: 'interview_session', id: row.session_id }, content: this.headerSource(account, row) }
  }
  captureFence(account: string, id: string): SourceWriterFence {
    if (this.paused(account)) return fail('首次对齐期间不能开始新的会话任务', 'sync_bootstrap_in_progress')
    this.verify(account, id)
    const meta = this.meta(account, id)
    if (!meta) return fail('会话已删除，任务不能再领取写权', 'session_source_deleted', 404)
    const writer = SyncSessionWriterSchema.parse(JSON.parse(meta.writer))
    if (writer.instance_id !== this.localInstance()) return fail('远端会话只读，任务不能领取其写权', 'session_read_only')
    return { key: { type: 'interview_session', id }, revision: String(meta.revision), writerInstanceId: writer.instance_id, writerGeneration: writer.generation }
  }
  allowsFence(account: string, fence: SourceWriterFence, token: string): boolean {
    if (fence.key.type !== 'interview_session' || !token) return false
    const meta = this.meta(account, fence.key.id)
    if (!meta) return false
    const writer = SyncSessionWriterSchema.parse(JSON.parse(meta.writer))
    return writer.instance_id === fence.writerInstanceId && writer.generation === fence.writerGeneration &&
      (String(meta.revision) === fence.revision || meta.last_writer_token === token)
  }
  private active() { return Boolean(this.database.query("SELECT 1 FROM source_migrations WHERE module='interview_sessions' AND schema_version=1").get()) }
  private requireActive() { if (!this.active()) fail('会话源尚未迁移，原记录保留', 'source_migration_required', 503) }
  private row(account: string, id: string): Row | undefined { return this.database.query<Row, [string, string]>('SELECT * FROM sessions WHERE user_id=? AND session_id=?').get(account, id) ?? undefined }
  private meta(account: string, id: string): Meta | undefined { return this.database.query<Meta, [string, string]>('SELECT writer,reference,revision,last_writer_token FROM session_source_state WHERE user_id=? AND session_id=?').get(account, id) ?? undefined }
  private runtime(account: string, id: string): Runtime { const row = this.database.query<{ content: string }, [string, string]>('SELECT content FROM session_local_runtime WHERE user_id=? AND session_id=?').get(account, id); return row ? JSON.parse(row.content) : {} }
  private capture(row: Row, prior?: SyncSessionCheckpoint, generate: () => string = () => crypto.randomUUID(), database = this.database) { return captureStoredSession(database, row, prior, generate) }
  private legacyHash(database: Database, row: Row): string {
    const restored = database.query('SELECT * FROM resume_interview_state WHERE session_id=?').get(row.session_id)
    return hash(bytes({ session: row, restored } as unknown as Parameters<typeof bytes>[0]))
  }
  /** SQL preflight does not alter legacy sessions/state or publish a checkpoint. */
  prepareLegacy(accounts: readonly string[], database = this.database): PreparedSessionAccount[] {
    const known = new Set(accounts), identities = new Set<string>(), result: PreparedSessionAccount[] = accounts.map(accountId => ({ accountId, files: [], sessions: [], controlHash: '', controlCount: 0 }))
    const byAccount = new Map(result.map(account => [account.accountId, account])), controls = new Map(accounts.map(account => [account, createHash('sha256')]))
    for (const row of sqlRows<Row>(database, 'SELECT * FROM sessions ORDER BY user_id,session_id')) {
      if (!known.has(row.user_id)) fail('旧会话缺少已确认的账户归属，原记录保留', 'source_migration_account_mapping_required')
      SyncAccountIdSchema.parse(row.user_id); SyncEntityKeySchema.parse({ type: 'interview_session', id: row.session_id })
      const c = this.capture(row, undefined, legacySessionMessages(row.session_id), database)
      encodeSessionSource({ mode: row.mode as SyncSessionPayload['mode'], topic: row.topic, status: c.status, writer: { instance_id: this.localInstance(), generation: '1' },
        created_at: row.created_at ?? '', updated_at: row.updated_at ?? '' }, c.checkpoint, (data, media) => ({ handle: this.localInstance(), hash: hash(data), size: data.byteLength, media_type: media }))
      assertSessionCheckpointIdentity(row.session_id, c.checkpoint)
      identities.add(`${row.user_id}/${row.session_id}`)
      byAccount.get(row.user_id)!.sessions.push({ id: row.session_id, hash: this.legacyHash(database, row) })
    }
    if (database.query('SELECT 1 FROM resume_interview_state r LEFT JOIN sessions s ON s.session_id=r.session_id AND s.user_id=r.user_id WHERE s.session_id IS NULL LIMIT 1').get())
      fail('旧简历恢复状态缺少同账户父会话，原记录保留', 'source_migration_orphan_reference')
    const hasTasks = Boolean(database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'").get())
    const control = (account: string, table: string, row: unknown) => { controls.get(account)!.update(canonical([table, row])).update('\n'); byAccount.get(account)!.controlCount++ }
    for (const row of sqlRows<{ user_id: string; session_id: string | null }>(database, 'SELECT * FROM job_prep_operations ORDER BY user_id,operation_key')) {
      if (!known.has(row.user_id) || row.session_id && !identities.has(`${row.user_id}/${row.session_id}`))
        fail('旧备面操作缺少账户或同账户会话引用，原记录保留', 'source_migration_orphan_reference')
      control(row.user_id, 'job_prep_operations', row)
    }
    if (hasTasks) for (const row of sqlRows<{ user_id: string; payload: string; result: string | null }>(database, 'SELECT * FROM tasks ORDER BY user_id,task_id')) {
      if (!known.has(row.user_id)) fail('旧任务缺少已确认的账户归属，原记录保留', 'source_migration_account_mapping_required')
      if (!object(json(row.payload, {})) || row.result !== null && !object(json(row.result, {}))) fail('旧任务输入或结果不是 JSON 对象，原记录保留')
      control(row.user_id, 'tasks', row)
    }
    for (const table of ['task_source_authorizations', 'task_result_candidates', 'resume_state_candidates', 'job_prep_candidates']) {
      if (!database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue
      const order = table === 'resume_state_candidates' ? 'user_id,session_id,candidate_id' : table === 'job_prep_candidates' ? 'user_id,operation_key,owner,candidate_id' : `user_id,task_id${table === 'task_result_candidates' ? ',attempt,owner,hash' : ''}`
      for (const row of sqlRows<{ user_id: string }>(database, `SELECT * FROM ${table} ORDER BY ${order}`)) {
        if (!known.has(row.user_id)) fail('旧任务控制资料缺少账户归属，原记录保留', 'source_migration_account_mapping_required')
        control(row.user_id, table, row)
      }
    }
    for (const account of result) account.controlHash = controls.get(account.accountId)!.digest('hex')
    return result
  }
  stageLegacy(account: string, source: { id: string; hash: string }, snapshot: Database, guard: () => void): void {
    guard()
    if (this.active()) fail('会话迁移已经激活，staging 禁止写入')
    const row = snapshot.query<Row, [string, string]>('SELECT * FROM sessions WHERE user_id=? AND session_id=?').get(account, source.id)
    if (!row || this.legacyHash(snapshot, row) !== source.hash) return fail('旧会话备份与迁移清单不一致，原记录保留', 'source_backup_invalid')
    const c = this.capture(row, undefined, legacySessionMessages(source.id), snapshot)
    const content = encodeSessionSource({ mode: row.mode as SyncSessionPayload['mode'], topic: row.topic, status: c.status, writer: { instance_id: this.localInstance(), generation: '1' },
      created_at: row.created_at ?? '', updated_at: row.updated_at ?? '' }, c.checkpoint, (data, media) => this.blobs.putUnpublished(account, data, media, guard))
    if (c.runtime.status_override === 'reviewing') { c.runtime.status_override = 'review_failed'; c.runtime.review_error = '旧复盘执行状态未知，请确认是否重新生成' }
    this.database.query('INSERT INTO session_source_staging VALUES (?,?,?,?,?)').run(account, source.id, source.hash, canonical(content), JSON.stringify(c.runtime))
    guard()
  }
  activateLegacy(sources: readonly PreparedSessionAccount[], guard: () => void): void {
    guard()
    if (canonical(this.prepareLegacy(sources.map(source => source.accountId))) !== canonical(sources)) fail('会话迁移期间旧 writer 修改了资料，staging 保留', 'source_migration_writer_active')
    for (const source of sources) {
      const staged = this.database.query<StagedSession, [string]>('SELECT session_id,source_hash,content,runtime FROM session_source_staging WHERE user_id=? ORDER BY session_id').all(source.accountId)
      if (canonical(staged.map(row => ({ id: row.session_id, hash: row.source_hash }))) !== canonical(source.sessions)) fail('会话 staging 清单不完整，原记录保留')
      for (const row of staged) {
        const content = SyncContentSchema.parse(JSON.parse(row.content)), payload = SyncSessionPayloadSchema.parse(content.payload)
        this.applyRows(source.accountId, row.session_id, content)
        this.database.query('INSERT INTO session_source_state VALUES (?,?,?,?,1,NULL)').run(source.accountId, row.session_id, JSON.stringify(payload.writer), JSON.stringify(content.blobs[0]))
        this.database.query('INSERT INTO session_local_runtime VALUES (?,?,?)').run(source.accountId, row.session_id, row.runtime)
      }
      this.database.query('DELETE FROM session_source_staging WHERE user_id=?').run(source.accountId)
    }
    if (this.database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'").get())
      this.database.query("UPDATE tasks SET status='error',error='旧任务执行授权或调用结果未确认，请手动重新发起',lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE status IN ('pending','running')").run()
    guard()
  }
  private read(account: string, id: string): SyncContent | null {
    return readCommittedSessionSource(this.database, account, id, reference => this.blobs.requireReference(account, reference))
  }
  verify(account: string, id: string): void { this.requireActive(); this.read(account, id) }
  captureProfileInput(account: string, id: string): ProfileReviewInputSnapshot {
    this.requireActive()
    return this.database.transaction(() => {
      const source = this.read(account, id), state = this.meta(account, id)
      if (!source || !state) return fail('画像输入会话已删除，不能再生成成果', 'session_source_deleted', 404)
      return this.readProfileInput(account, id, String(state.revision), source)
    }).deferred()
  }
  /** Reads retained input attachments even after the live session changes or is deleted. */
  readProfileInput(account: string, id: string, revision: string, source: SyncContent): ProfileReviewInputSnapshot {
    this.requireActive(); SyncAccountIdSchema.parse(account); SyncEntityKeySchema.parse({ type: 'interview_session', id }); SyncCounterSchema.parse(revision)
    const { payload, checkpoint } = decodeSessionSource(source, ref => this.blobs.read(account, ref))
    const session: InterviewSession = { session_id: id, user_id: account, mode: payload.mode, topic: payload.topic, status: payload.status,
      created_at: payload.created_at, updated_at: payload.updated_at, meta: checkpoint.meta, questions: checkpoint.questions as InterviewSession['questions'],
      transcript: checkpoint.transcript, scores: checkpoint.scores, weak_points: checkpoint.weak_points, overall: checkpoint.overall,
      reference_answers: checkpoint.reference_answers, review: checkpoint.review, review_error: null, read_only: payload.writer.instance_id !== this.localInstance() }
    return { session, source: structuredClone(source), source_hash: source.blobs[0]!.hash, revision }
  }
  assertProfileInput(account: string, input: ProfileReviewInputSnapshot): void {
    if (input.session.user_id !== account) fail('画像原会话输入与账户不一致', 'profile_input_mismatch', 401)
    const current = this.captureProfileInput(account, input.session.session_id)
    if (current.revision !== input.revision || current.source_hash !== input.source_hash || !sameSyncEntityContent({ type: 'interview_session', id: input.session.session_id }, current.source, input.source) || canonical(current.session) !== canonical(input.session)) fail('画像原会话输入源版本已变化或快照不一致，已接受材料保留', 'profile_source_stale')
  }
  captureTopicProfileInputs(account: string, topic: string): ProfileReviewInputSnapshot[] {
    this.requireActive()
    return this.database.transaction(() => this.database.query<{ session_id: string }, [string, string]>("SELECT session_id FROM sessions WHERE user_id=? AND topic=? AND status='reviewed' ORDER BY created_at ASC,session_id ASC LIMIT 50").all(account, topic)
      .map(row => this.captureProfileInput(account, row.session_id))).deferred()
  }
  assertTopicProfileInputs(account: string, topic: string, inputs: readonly ProfileReviewInputSnapshot[]): void {
    this.requireActive()
    this.database.transaction(() => {
      const ids = this.database.query<{ session_id: string }, [string, string]>("SELECT session_id FROM sessions WHERE user_id=? AND topic=? AND status='reviewed' ORDER BY created_at ASC,session_id ASC LIMIT 50").all(account, topic).map(row => row.session_id)
      if (canonical(ids) !== canonical(inputs.map(input => input.session.session_id))) fail('画像回顾使用的会话清单已变化，原成果保留', 'profile_source_stale')
      for (const input of inputs) this.assertProfileInput(account, input)
    }).deferred()
  }
  /** Durable task guards compare committed headers and immutable blob identities without loading 50 transcript bodies on every lease check. */
  assertRetainedTopicProfileInputs(account: string, topic: string, inputs: readonly { session_id: string; revision: string; source: SyncContent }[]): void {
    this.requireActive()
    this.database.transaction(() => {
      const ids = this.database.query<{ session_id: string }, [string, string]>("SELECT session_id FROM sessions WHERE user_id=? AND topic=? AND status='reviewed' ORDER BY created_at ASC,session_id ASC LIMIT 50").all(account, topic).map(row => row.session_id)
      if (canonical(ids) !== canonical(inputs.map(input => input.session_id))) fail('画像回顾使用的会话清单已变化，原成果保留', 'profile_source_stale')
      for (const input of inputs) {
        const current = this.read(account, input.session_id), state = this.meta(account, input.session_id)
        if (!state || String(state.revision) !== input.revision || !sameSyncEntityContent({ type: 'interview_session', id: input.session_id }, current, input.source)) fail('画像回顾的原会话源版本已变化，原成果保留', 'profile_source_stale')
      }
    }).deferred()
  }
  present(session: InterviewSession): InterviewSession {
    this.verify(session.user_id, session.session_id)
    const meta = this.meta(session.user_id, session.session_id)!, writer = SyncSessionWriterSchema.parse(JSON.parse(meta.writer)), own = writer.instance_id === this.localInstance()
    const local = own ? this.runtime(session.user_id, session.session_id) : {}
    return { ...session, read_only: !own, status: local.status_override ?? session.status, review_error: local.review_error ?? null,
      meta: { ...session.meta, ...(local.profile_extract_failed === undefined ? {} : { profile_extract_failed: local.profile_extract_failed }) } }
  }
  presentSummary(account: string, summary: SessionSummary): SessionSummary {
    this.requireActive()
    const row = this.database.query<SourceHeader, [string, string]>(`SELECT s.session_id,s.mode,s.topic,s.status,s.created_at,s.updated_at,m.writer,m.reference FROM sessions s
      LEFT JOIN session_source_state m ON m.user_id=s.user_id AND m.session_id=s.session_id WHERE s.user_id=? AND s.session_id=?`).get(account, summary.session_id)
    if (!row) return fail('会话摘要的源已删除，未显示过期结果', 'session_source_deleted', 404)
    this.headerSource(account, row)
    const meta = this.meta(account, summary.session_id)!, own = SyncSessionWriterSchema.parse(JSON.parse(meta.writer)).instance_id === this.localInstance()
    const local = own ? this.runtime(account, summary.session_id) : {}
    return { ...summary, read_only: !own, status: local.status_override ?? summary.status, review_error: local.review_error ?? null,
      meta: { ...summary.meta, ...(local.profile_extract_failed === undefined ? {} : { profile_extract_failed: local.profile_extract_failed }) } }
  }
  localMutation<T>(account: string, action: () => T, lease = false): T {
    this.requireActive()
    return this.database.transaction(() => {
      if (!this.authorizeLocal(account)) return fail('会话执行控制的授权已失效', 'source_writer_revoked', 401)
      if (!lease && this.paused(account)) return fail('首次对齐期间不能开始新的会话操作', 'sync_bootstrap_in_progress')
      const result = action()
      if (!this.authorizeLocal(account)) return fail('会话执行控制提交前授权已失效', 'source_writer_revoked', 401)
      return result
    }).immediate()
  }
  expireReviewing(account: string | undefined, maxAgeSeconds: number): number {
    if (!account) return fail('会话控制维护必须指定已授权账户', 'source_writer_revoked', 401)
    return this.localMutation(account, () => {
      let changed = 0
      for (const row of this.database.query<{ session_id: string; content: string }, [string]>('SELECT session_id,content FROM session_local_runtime WHERE user_id=?').all(account)) {
        const local: Runtime = JSON.parse(row.content)
        if (local.status_override !== 'reviewing' || !local.changed_at || local.changed_at > Date.now() - maxAgeSeconds * 1000) continue
        local.status_override = 'review_failed'; local.review_error = '执行状态未知，请确认是否重新生成'; local.changed_at = Date.now()
        this.database.query('UPDATE session_local_runtime SET content=? WHERE user_id=? AND session_id=?').run(JSON.stringify(local), account, row.session_id); changed++
      }
      return changed
    }, true)
  }
  mutate<T>(account: string, id: string, action: () => T, create = false, remove = false, clearReviewState = false): T {
    this.requireActive(); SyncAccountIdSchema.parse(account)
    return this.unitOfWork.run(account, [{ type: 'interview_session', id }], () => this.rowsWrite(() => {
      const before = this.row(account, id), oldMeta = this.meta(account, id)
      const fences = this.taskFences()
      if (fences) {
        const expected = fences.find(fence => fence.key.type === 'interview_session' && fence.key.id === id), currentWriter = oldMeta ? SyncSessionWriterSchema.parse(JSON.parse(oldMeta.writer)) : undefined
        if (!expected || !oldMeta || !this.mutationToken() || currentWriter?.instance_id !== expected.writerInstanceId || currentWriter.generation !== expected.writerGeneration ||
          (String(oldMeta.revision) !== expected.revision && oldMeta.last_writer_token !== this.mutationToken())) return fail('会话源版本或 writer 代际已变化，任务结果未应用', 'source_writer_fenced')
      }
      if (!before && !create && !remove) return fail('会话已删除，迟到写入未应用', 'session_source_deleted', 404)
      if (!remove && before && SyncSessionWriterSchema.parse(JSON.parse(oldMeta!.writer)).instance_id !== this.localInstance()) return fail('此会话来自其他设备，请创建分支后继续', 'session_read_only')
      const previous = before ? this.capture(before).checkpoint : undefined
      const result = action(), after = this.row(account, id)
      if (!after) { this.database.query('DELETE FROM session_source_state WHERE user_id=? AND session_id=?').run(account, id); this.database.query('DELETE FROM session_local_runtime WHERE user_id=? AND session_id=?').run(account, id); return result }
      const capture = this.capture(after, previous), writer = oldMeta ? SyncSessionWriterSchema.parse(JSON.parse(oldMeta.writer)) : { instance_id: this.localInstance(), generation: '1' }
      if (capture.runtime.status_override && before) capture.status = SyncSessionStatusSchema.parse(before.status)
      const checkpoint = encodeSessionSource({ mode: after.mode as SyncSessionPayload['mode'], topic: after.topic, status: capture.status, writer, created_at: after.created_at ?? '', updated_at: after.updated_at ?? '' }, capture.checkpoint, (data, media) => this.blobs.put(account, data, media))
      const unchanged = before && oldMeta && SyncBlobReferenceSchema.parse(JSON.parse(oldMeta.reference)).hash === checkpoint.blobs[0]!.hash && before.mode === after.mode && before.topic === after.topic && before.status === capture.status
      if (unchanged) checkpoint.payload = { ...SyncSessionPayloadSchema.parse(checkpoint.payload), updated_at: before.updated_at ?? '' }
      const local = { ...this.runtime(account, id), ...capture.runtime }
      if (after.status === 'reviewed' || clearReviewState) { delete local.status_override; delete local.review_error; delete local.changed_at }
      this.applyRows(account, id, checkpoint)
      this.database.query('INSERT INTO session_local_runtime VALUES (?,?,?) ON CONFLICT(user_id,session_id) DO UPDATE SET content=excluded.content').run(account, id, JSON.stringify(local))
      const revision = (oldMeta?.revision ?? 0) + Number(!unchanged)
      if (!Number.isSafeInteger(revision)) return fail('会话本地修订计数超过支持范围')
      this.database.query('INSERT INTO session_source_state VALUES (?,?,?,?,?,?) ON CONFLICT(user_id,session_id) DO UPDATE SET writer=excluded.writer,reference=excluded.reference,revision=excluded.revision,last_writer_token=excluded.last_writer_token').run(account, id, JSON.stringify(writer), JSON.stringify(checkpoint.blobs[0]), revision, unchanged ? oldMeta.last_writer_token : this.mutationToken())
      return result
    }))
  }
  private applyRows(account: string, id: string, content: SyncContent): void {
    const { payload, checkpoint: c } = decodeSessionSource(content, reference => this.blobs.read(account, reference))
    const owner = this.database.query<{ user_id: string }, [string]>('SELECT user_id FROM sessions WHERE session_id=?').get(id)
    if (owner && owner.user_id !== account) return fail('会话身份与其他资料冲突，未覆盖', 'source_identity_conflict')
    this.database.query(`INSERT INTO sessions(session_id,user_id,mode,topic,meta,questions,transcript,scores,weak_points,overall,reference_answers,review,status,review_error,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?) ON CONFLICT(session_id) DO UPDATE SET mode=excluded.mode,topic=excluded.topic,meta=excluded.meta,questions=excluded.questions,transcript=excluded.transcript,
      scores=excluded.scores,weak_points=excluded.weak_points,overall=excluded.overall,reference_answers=excluded.reference_answers,review=excluded.review,status=excluded.status,review_error=NULL,created_at=excluded.created_at,updated_at=excluded.updated_at`)
      .run(id, account, payload.mode, payload.topic, JSON.stringify(c.meta), JSON.stringify(c.questions), JSON.stringify(c.transcript), JSON.stringify(c.scores), JSON.stringify(c.weak_points), JSON.stringify(c.overall), JSON.stringify(c.reference_answers), c.review, payload.status, payload.created_at, payload.updated_at)
    if (c.resume_state) this.database.query('INSERT INTO resume_interview_state VALUES (?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at').run(id, account, JSON.stringify(c.resume_state), payload.updated_at)
    else this.database.query('DELETE FROM resume_interview_state WHERE user_id=? AND session_id=?').run(account, id)
  }
  private write(account: string, id: string, content: SyncContent): void {
    const current = this.read(account, id)
    if (sameSyncContent(current, content)) return
    if (sameSyncEntityContent({ type: 'interview_session', id }, current, content)) {
      this.database.query('UPDATE session_source_state SET reference=? WHERE user_id=? AND session_id=?').run(JSON.stringify(content.blobs[0]), account, id)
      return
    }
    if (content.deleted) {
      for (const table of ['sessions', 'resume_interview_state', 'session_source_state', 'session_local_runtime']) this.database.query(`DELETE FROM ${table} WHERE user_id=? AND session_id=?`).run(account, id)
      return
    }
    this.applyRows(account, id, content)
    const payload = SyncSessionPayloadSchema.parse(content.payload), previous = this.meta(account, id), revision = (previous?.revision ?? 0) + 1
    if (!Number.isSafeInteger(revision)) return fail('会话本地修订计数超过支持范围')
    this.database.query('INSERT INTO session_source_state VALUES (?,?,?,?,?,NULL) ON CONFLICT(user_id,session_id) DO UPDATE SET writer=excluded.writer,reference=excluded.reference,revision=excluded.revision,last_writer_token=NULL').run(account, id, JSON.stringify(payload.writer), JSON.stringify(content.blobs[0]), revision)
    if (payload.writer.instance_id !== this.localInstance()) this.database.query('DELETE FROM session_local_runtime WHERE user_id=? AND session_id=?').run(account, id)
  }
  async importArchive(account: string, snapshot: SessionArchiveSnapshot, overwrite: boolean): Promise<{ imported: number; skipped: number }> {
    this.requireActive(); SyncAccountIdSchema.parse(account)
    if (new Set(snapshot.sessions.map(session => session.id)).size !== snapshot.sessions.length) return fail('归档会话身份重复，未导入', 'invalid_archive_session', 400)
    let imported = 0, skipped = 0
    return this.database.transaction(() => {
      for (let offset = 0; offset < snapshot.sessions.length; offset += SYNC_MAX_OPERATIONS) {
        const group = snapshot.sessions.slice(offset, offset + SYNC_MAX_OPERATIONS)
        this.unitOfWork.run(account, group.map(session => ({ type: 'interview_session', id: session.id })), () => {
          for (const session of group) {
            const before = this.read(account, session.id), oldWriter = before ? SyncSessionPayloadSchema.parse(before.payload).writer : undefined
            if (before && !overwrite) { skipped++; continue }
            const writer = oldWriter ?? session.header.writer ?? { instance_id: this.localInstance(), generation: '1' }
            const content = encodeSessionSource({ ...session.header, writer }, session.checkpoint, (data, media) => this.blobs.put(account, data, media))
            if (before && before.blobs[0]!.hash === content.blobs[0]!.hash && before.blobs[0]!.size === content.blobs[0]!.size && before.blobs[0]!.media_type === content.blobs[0]!.media_type) {
              content.blobs = before.blobs
              content.payload = { ...SyncSessionPayloadSchema.parse(content.payload), checkpoint: { $blob: before.blobs[0]!.handle } }
            }
            if (sameSyncContent(before, content)) { skipped++; continue }
            if (before && oldWriter!.instance_id !== this.localInstance()) return fail('来自其他设备的会话只读，归档不能覆盖；请先保全并建立新分支', 'session_read_only')
            this.rowsWrite(() => this.write(account, session.id, content)); imported++
          }
        })
      }
      return { imported, skipped }
    }).immediate()
  }
}
