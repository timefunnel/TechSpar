import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { CopilotLocalRuntimeSchema, SyncAccountIdSchema, SyncContentSchema, SyncEntityKeySchema, SyncCopilotPrepPayloadSchema, SyncCopilotSessionPayloadSchema, SyncSessionWriterSchema,
  type SyncContent, type SyncEntityKey, type SyncCopilotSessionCheckpoint } from '@techspar/contracts'
import { AppError, canonicalSyncJson, decodeCopilotPrepSource, decodeCopilotSessionSource, encodeCopilotPrepSource, encodeCopilotSessionSource, sameSyncContent, sameSyncEntityContent,
  identifiedCopilotTurns, portableCopilotPrepResult, type CopilotPrepRecord, type CopilotPrepListEntry, type CopilotRepository, type CopilotSessionState, type SourceUnitOfWork, type SourceWriterFence } from '@techspar/core'
import { initializeCopilotBusinessSchema, readCopilotOutputs, writeCopilotOutputs } from './copilot-repository.ts'
import { preserveResultCandidate } from './result-candidates.ts'
import { claimCopilotAnswer, failCopilotAnswer, recoverCopilotAnswerRequests, copilotAnswerStatus } from './copilot-answer-requests.ts'
import type { BunSyncBlobRepository } from './sync-blob-repository.ts'
import type { SyncSourceAdapter } from './sync-repository.ts'
import type { LegacyCopilotRecord, PreparedCopilotAccount } from './copilot-source-migration.ts'

type Kind = 'copilot_prep' | 'copilot_session'
type State = { writer: string; reference: string; revision: number; task_token: string | null }
type SourceHeader = { company: string; position: string; status: string; created_at: string; prep_id: string; updated_at: string }
const canonical = (value: unknown) => canonicalSyncJson(value as Parameters<typeof canonicalSyncJson>[0])
function fail(message: string, code = 'invalid_copilot_source', status = 409): never { throw new AppError(message, status, code) }
function json(value: string): unknown { try { return JSON.parse(value) } catch { return fail('Copilot 原记录 JSON 无效，原件保留') } }

/** Copilot SQL is authoritative. Checkpoint blobs are immutable transport versions; runtime never becomes another business writer. */
export class BunCopilotSourceRepository implements CopilotRepository {
  readonly isSourced = true
  readonly sources: readonly SyncSourceAdapter[]
  constructor(readonly database: Database, private readonly blobs: BunSyncBlobRepository, private readonly unitOfWork: SourceUnitOfWork,
    private readonly instanceId: () => string, private readonly authorize: (account: string) => boolean, private readonly paused: (account: string) => boolean,
    private readonly taskToken: () => string | null = () => null, private readonly taskFences: () => readonly SourceWriterFence[] | undefined = () => undefined) {
    initializeCopilotBusinessSchema(database)
    database.exec(`CREATE TABLE IF NOT EXISTS source_migrations(module TEXT PRIMARY KEY,schema_version INTEGER NOT NULL,manifest TEXT NOT NULL,backup_path TEXT NOT NULL,activated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS copilot_source_state(user_id TEXT NOT NULL,kind TEXT NOT NULL,entity_id TEXT NOT NULL,writer TEXT NOT NULL,reference TEXT NOT NULL,revision INTEGER NOT NULL,task_token TEXT,PRIMARY KEY(user_id,kind,entity_id));
      CREATE TABLE IF NOT EXISTS copilot_local_runtime(user_id TEXT NOT NULL,prep_id TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(user_id,prep_id));
      CREATE TABLE IF NOT EXISTS copilot_source_staging(user_id TEXT NOT NULL,kind TEXT NOT NULL,entity_id TEXT NOT NULL,legacy_hash TEXT NOT NULL,content TEXT NOT NULL,runtime TEXT,PRIMARY KEY(user_id,kind,entity_id));
      CREATE TABLE IF NOT EXISTS copilot_source_write_gate(id INTEGER PRIMARY KEY CHECK(id=1),depth INTEGER NOT NULL); INSERT OR IGNORE INTO copilot_source_write_gate VALUES (1,0);`)
    for (const table of ['copilot_preps', 'copilot_realtime_sessions', 'copilot_session_outputs']) for (const event of ['INSERT', 'UPDATE', 'DELETE']) database.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_source_${event.toLowerCase()} BEFORE ${event} ON ${table}
      WHEN EXISTS(SELECT 1 FROM source_migrations WHERE module='copilot' AND schema_version=1) AND (SELECT depth FROM copilot_source_write_gate WHERE id=1)=0 BEGIN SELECT RAISE(ABORT,'copilot_source_write_required'); END;`)
    this.sources = (['copilot_prep', 'copilot_session'] as Kind[]).map(type => ({ type,
      read: (_db, account, id) => this.active() ? this.read(type, account, id) : null,
      list: (_db, account) => this.active() ? this.list(type, account) : [],
      validate: (content, id) => { SyncContentSchema.parse(content); SyncEntityKeySchema.parse({ type, id }); if (!content.deleted) (type === 'copilot_prep' ? SyncCopilotPrepPayloadSchema : SyncCopilotSessionPayloadSchema).parse(content.payload) },
      validateContent: (_db, account, _id, content) => { if (!content.deleted) this.decode(type, account, content) },
      validatePush: (_db, principal, operation, current, accepted) => {
        if (accepted.deleted || sameSyncEntityContent(operation.key, current?.content ?? null, accepted)) return
        const writer = SyncSessionWriterSchema.parse((accepted.payload as { writer: unknown }).writer)
        if (!principal.replicaInstanceId || writer.instance_id !== principal.replicaInstanceId || writer.instance_id === this.instanceId()) fail('设备不能冒用其他工作区的 Copilot writer', 'source_writer_fenced', 403)
        const before = current && !current.content.deleted ? SyncSessionWriterSchema.parse((current.content.payload as { writer: unknown }).writer) : null
        if (before ? canonical(before) !== canonical(writer) : writer.generation !== '1') fail('Copilot writer 不能通过同步隐式交接', 'source_writer_fenced', 403)
      },
      write: (_db, account, id, content) => { this.requireActive(); this.rowsWrite(() => this.apply(type, account, id, content, null)) },
      ...(type === 'copilot_prep' ? { validateReferences: (_db: Database, account: string) => this.validateReferences(account) } : {}),
    }))
  }
  initialize(): void { initializeCopilotBusinessSchema(this.database) }
  private active(): boolean { return Boolean(this.database.query("SELECT 1 FROM source_migrations WHERE module='copilot' AND schema_version=1").get()) }
  private requireActive(): void { if (!this.active()) fail('Copilot 源尚未迁移，原 SQL 保留', 'source_migration_required', 503) }
  private rowsWrite<T>(action: () => T): T { return this.database.transaction(() => { this.database.query('UPDATE copilot_source_write_gate SET depth=depth+1 WHERE id=1').run(); try { return action() } finally { this.database.query('UPDATE copilot_source_write_gate SET depth=depth-1 WHERE id=1').run() } }).immediate() }
  private meta(kind: Kind, account: string, id: string): State | null { return this.database.query<State, [string, string, string]>('SELECT writer,reference,revision,task_token FROM copilot_source_state WHERE user_id=? AND kind=? AND entity_id=?').get(account, kind, id) }
  private read(kind: Kind, account: string, id: string): SyncContent | null {
    const meta = this.meta(kind, account, id), table = kind === 'copilot_prep' ? 'copilot_preps' : 'copilot_realtime_sessions', primary = kind === 'copilot_prep' ? 'prep_id' : 'session_id'
    const fields = kind === 'copilot_prep' ? 'company,position,status,created_at' : 'prep_id,status,created_at,updated_at'
    const row = this.database.query<SourceHeader, [string, string]>(`SELECT ${fields} FROM ${table} WHERE user_id=? AND ${primary}=?`).get(account, id)
    if (!row) { if (meta) fail('Copilot 源元数据没有对应 SQL 原记录'); return null }
    if (!meta) fail('Copilot SQL 缺少已提交 checkpoint，旧 writer 已停止')
    const ref = SyncContentSchema.shape.blobs.element.parse(json(meta.reference)); this.blobs.requireReference(account, ref)
    const writer = SyncSessionWriterSchema.parse(json(meta.writer)), checkpoint = { $blob: ref.handle }
    const payload = kind === 'copilot_prep' ? SyncCopilotPrepPayloadSchema.parse({ company: row.company, position: row.position, status: row.status, created_at: row.created_at, writer, checkpoint })
      : SyncCopilotSessionPayloadSchema.parse({ prep_id: row.prep_id, prep_hash: this.prepReferenceHash(account, row.prep_id), created_at: row.created_at, updated_at: row.updated_at, status: row.status, writer, checkpoint })
    return { schema_version: 1, deleted: false, payload, blobs: [ref] }
  }
  private list(kind: Kind, account: string) {
    const table = kind === 'copilot_prep' ? 'copilot_preps' : 'copilot_realtime_sessions', primary = kind === 'copilot_prep' ? 'prep_id' : 'session_id'
    return this.database.query<{ id: string }, [string]>(`SELECT ${primary} AS id FROM ${table} WHERE user_id=? ORDER BY ${primary}`).all(account).map(row => ({ key: { type: kind, id: row.id }, content: this.read(kind, account, row.id)! }))
  }
  private decode(kind: Kind, account: string, content: SyncContent) { const read = (ref: SyncContent['blobs'][number]) => this.blobs.read(account, ref); return kind === 'copilot_prep' ? decodeCopilotPrepSource(content, read) : decodeCopilotSessionSource(content, read) }
  private verifySqlBody(kind: Kind, account: string, id: string, content: SyncContent): void {
    let body: unknown
    if (kind === 'copilot_prep') {
      const row = this.database.query<{ jd_text: string; result: string | null }, [string, string]>('SELECT jd_text,result FROM copilot_preps WHERE user_id=? AND prep_id=?').get(account, id)
      if (!row) return fail('Copilot SQL 原准备输入已删除', 'copilot_source_deleted', 404)
      body = { jd_text: row.jd_text, result: row.result === null ? null : json(row.result) }
    } else {
      const row = this.database.query<{ conversation: string; last_node_id: string | null; turn_count: number }, [string, string]>('SELECT conversation,last_node_id,turn_count FROM copilot_realtime_sessions WHERE user_id=? AND session_id=?').get(account, id)
      if (!row) return fail('Copilot SQL 原会话已删除', 'copilot_source_deleted', 404)
      body = { conversation: json(row.conversation), outputs: this.outputs(account, id), last_node_id: row.last_node_id, turn_count: row.turn_count }
    }
    if (createHash('sha256').update(canonical(body)).digest('hex') !== content.blobs[0]!.hash) fail('Copilot SQL 原内容与已提交 checkpoint 不一致，原件保留', 'copilot_source_checkpoint_mismatch')
  }
  private prepReferenceHash(account: string, id: string): string { const state = this.meta('copilot_prep', account, id); if (!state) return fail('Copilot 会话缺少原准备成果', 'invalid_copilot_reference'); return SyncContentSchema.shape.blobs.element.parse(json(state.reference)).hash }
  private permit(account: string, kind: Kind, id: string, create = false): State | null {
    this.requireActive(); SyncAccountIdSchema.parse(account)
    if (!this.authorize(account)) fail('Copilot 源写授权已失效', 'source_writer_revoked', 401)
    if (this.paused(account)) fail('首次对齐期间不能修改 Copilot 源', 'sync_bootstrap_in_progress')
    const state = this.meta(kind, account, id)
    if (!state && !create) fail('Copilot 原记录已删除，迟到结果未保存', 'copilot_source_deleted', 404)
    if (state && SyncSessionWriterSchema.parse(json(state.writer)).instance_id !== this.instanceId()) fail('Copilot 来源为其他设备，请创建分支后继续', 'copilot_read_only')
    const fences = this.taskFences(), fence = fences?.find(fence => fence.key.type === kind && fence.key.id === id)
    if (fences && (!fence || !this.allowsFence(account, fence, this.taskToken() ?? ''))) fail('Copilot 任务源版本或 writer 代际已变化', 'source_writer_fenced')
    return state
  }
  private apply(kind: Kind, account: string, id: string, content: SyncContent, token: string | null): void {
    const before = this.read(kind, account, id)
    if (sameSyncContent(before, content)) return
    if (sameSyncEntityContent({ type: kind, id }, before, content)) { this.database.query('UPDATE copilot_source_state SET reference=? WHERE user_id=? AND kind=? AND entity_id=?').run(canonical(content.blobs[0]), account, kind, id); return }
    if (content.deleted) {
      this.database.query(`DELETE FROM ${kind === 'copilot_prep' ? 'copilot_preps' : 'copilot_realtime_sessions'} WHERE user_id=? AND ${kind === 'copilot_prep' ? 'prep_id' : 'session_id'}=?`).run(account, id)
      this.database.query('DELETE FROM copilot_source_state WHERE user_id=? AND kind=? AND entity_id=?').run(account, kind, id)
      this.database.query(`DELETE FROM ${kind === 'copilot_prep' ? 'copilot_local_runtime' : 'copilot_session_outputs'} WHERE user_id=? AND ${kind === 'copilot_prep' ? 'prep_id' : 'session_id'}=?`).run(account, id); return
    }
    const table = kind === 'copilot_prep' ? 'copilot_preps' : 'copilot_realtime_sessions', primary = kind === 'copilot_prep' ? 'prep_id' : 'session_id'
    const owner = this.database.query<{ user_id: string }, [string]>(`SELECT user_id FROM ${table} WHERE ${primary}=?`).get(id)
    if (owner && owner.user_id !== account) fail('Copilot 身份属于其他账户，未覆盖', 'source_identity_conflict')
    if (kind === 'copilot_prep' && before && SyncCopilotPrepPayloadSchema.parse(before.payload).status === 'done') fail('已接受的 Copilot 准备成果不可覆盖', 'copilot_immutable_result')
    if (kind === 'copilot_prep') {
      const { payload, checkpoint } = decodeCopilotPrepSource(content, ref => this.blobs.read(account, ref))
      this.database.query('INSERT INTO copilot_preps(prep_id,user_id,company,position,jd_text,status,progress,error,result,created_at) VALUES (?,?,?,?,?,?,\'\',\'\',?,?) ON CONFLICT(prep_id) DO UPDATE SET company=excluded.company,position=excluded.position,jd_text=excluded.jd_text,status=excluded.status,result=excluded.result WHERE copilot_preps.user_id=excluded.user_id').run(id, account, payload.company, payload.position, checkpoint.jd_text, payload.status, checkpoint.result === null ? null : canonical(checkpoint.result), payload.created_at)
    } else {
      const { payload, checkpoint } = decodeCopilotSessionSource(content, ref => this.blobs.read(account, ref))
      if (before) {
        const original = decodeCopilotSessionSource(before, ref => this.blobs.read(account, ref))
        if (payload.prep_id !== original.payload.prep_id || payload.created_at !== original.payload.created_at || checkpoint.conversation.length < original.checkpoint.conversation.length || original.checkpoint.conversation.some((turn, index) => canonical(turn) !== canonical(checkpoint.conversation[index]))) fail('Copilot 会话原输入不可覆盖，请建立新分支', 'copilot_immutable_input')
      }
      if (this.prepReferenceHash(account, payload.prep_id) !== payload.prep_hash) fail('Copilot 会话原准备输入 hash 不一致', 'invalid_copilot_reference')
      this.database.query('INSERT INTO copilot_realtime_sessions VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET prep_id=excluded.prep_id,conversation=excluded.conversation,last_node_id=excluded.last_node_id,turn_count=excluded.turn_count,status=excluded.status,updated_at=excluded.updated_at WHERE copilot_realtime_sessions.user_id=excluded.user_id').run(id, account, payload.prep_id, canonical(checkpoint.conversation), checkpoint.last_node_id, checkpoint.turn_count, payload.status, payload.created_at, payload.updated_at)
      this.saveOutputs(account, id, checkpoint.outputs)
    }
    // Save metadata only after SQL, using the original before value for generation and immutable checks.
    const prior = this.meta(kind, account, id), revision = (prior?.revision ?? 0) + 1
    if (!Number.isSafeInteger(revision)) fail('Copilot 本机代际计数超出支持范围')
    this.database.query('INSERT INTO copilot_source_state VALUES (?,?,?,?,?,?,?) ON CONFLICT(user_id,kind,entity_id) DO UPDATE SET writer=excluded.writer,reference=excluded.reference,revision=excluded.revision,task_token=excluded.task_token').run(account, kind, id, canonical((content.payload as { writer: unknown }).writer), canonical(content.blobs[0]), revision, token)
    if (kind === 'copilot_prep') this.database.query('DELETE FROM copilot_local_runtime WHERE user_id=? AND prep_id=?').run(account, id)
  }
  private saveOutputs(account: string, id: string, outputs: SyncCopilotSessionCheckpoint['outputs']): void {
    writeCopilotOutputs(this.database, account, id, outputs)
  }
  private outputs(account: string, id: string): SyncCopilotSessionCheckpoint['outputs'] { return readCopilotOutputs(this.database, account, id) }
  private validateReferences(account: string): void {
    if (!this.active()) return
    if (this.database.query("SELECT 1 FROM copilot_source_state m LEFT JOIN copilot_preps p ON m.kind='copilot_prep' AND p.user_id=m.user_id AND p.prep_id=m.entity_id LEFT JOIN copilot_realtime_sessions s ON m.kind='copilot_session' AND s.user_id=m.user_id AND s.session_id=m.entity_id WHERE m.user_id=? AND ((m.kind='copilot_prep' AND p.prep_id IS NULL) OR (m.kind='copilot_session' AND s.session_id IS NULL) OR m.kind NOT IN ('copilot_prep','copilot_session')) LIMIT 1").get(account)) fail('Copilot 源元数据缺少同账户 SQL 记录', 'invalid_copilot_reference')
    for (const source of this.list('copilot_session', account)) {
      const payload = SyncCopilotSessionPayloadSchema.parse(source.content.payload), prep = this.read('copilot_prep', account, payload.prep_id)
      if (!prep || SyncCopilotPrepPayloadSchema.parse(prep.payload).status !== 'done' || prep.blobs[0]!.hash !== payload.prep_hash) fail('Copilot 会话缺少同账户原准备成果', 'invalid_copilot_reference')
    }
  }
  async createPrep(input: { prepId: string; userId: string; company: string; position: string; jdText: string }): Promise<void> {
    this.preparePrep(input)
  }
  preparePrep(input: { prepId: string; userId: string; company: string; position: string; jdText: string }): undefined {
    this.unitOfWork.run(input.userId, [{ type: 'copilot_prep', id: input.prepId }], () => this.rowsWrite(() => {
      this.permit(input.userId, 'copilot_prep', input.prepId, true)
      if (this.read('copilot_prep', input.userId, input.prepId)) fail('Copilot 准备身份已存在，请建立新记录', 'source_identity_conflict')
      const content = encodeCopilotPrepSource({ company: input.company, position: input.position, created_at: new Date().toISOString(), status: 'prepared', writer: { instance_id: this.instanceId(), generation: '1' } }, { jd_text: input.jdText, result: null }, (bytes, media) => this.blobs.put(input.userId, bytes, media))
      this.apply('copilot_prep', input.userId, input.prepId, content, this.taskToken())
      this.database.query('INSERT INTO copilot_local_runtime VALUES (?,?,?)').run(input.userId, input.prepId, canonical({ status: 'running', progress: '初始化中...', error: '' }))
    }))
    return undefined
  }
  async getPrep(prepId: string, userId: string): Promise<CopilotPrepRecord | undefined> {
    this.requireActive(); const content = this.read('copilot_prep', userId, prepId); if (!content) return undefined
    this.verifySqlBody('copilot_prep', userId, prepId, content)
    const { payload, checkpoint } = decodeCopilotPrepSource(content, ref => this.blobs.read(userId, ref)), state = this.meta('copilot_prep', userId, prepId)!, readOnly = payload.writer.instance_id !== this.instanceId()
    const local = !readOnly ? this.database.query<{ content: string }, [string, string]>('SELECT content FROM copilot_local_runtime WHERE user_id=? AND prep_id=?').get(userId, prepId) : null
    return { prep_id: prepId, user_id: userId, company: payload.company, position: payload.position, created_at: payload.created_at, ...checkpoint, status: payload.status, progress: '', error: '', ...(local ? CopilotLocalRuntimeSchema.parse(json(local.content)) : {}), read_only: readOnly, source_revision: String(state.revision) }
  }
  async listPreps(userId: string): Promise<CopilotPrepListEntry[]> {
    this.requireActive()
    const rows = this.database.query<CopilotPrepListEntry, [string]>('SELECT prep_id,user_id,company,position,status,progress,error,created_at,substr(jd_text,1,80) AS jd_excerpt FROM copilot_preps WHERE user_id=? ORDER BY created_at DESC,prep_id').all(userId)
    return rows.map(row => {
      const content = this.read('copilot_prep', userId, row.prep_id)!, payload = SyncCopilotPrepPayloadSchema.parse(content.payload), readOnly = payload.writer.instance_id !== this.instanceId()
      const local = !readOnly ? this.database.query<{ content: string }, [string, string]>('SELECT content FROM copilot_local_runtime WHERE user_id=? AND prep_id=?').get(userId, row.prep_id) : null
      return { ...row, ...(local ? CopilotLocalRuntimeSchema.parse(json(local.content)) : {}), read_only: readOnly }
    })
  }
  private runtime(prepId: string, userId: string, content: { status: 'running' | 'error'; progress: string; error: string }): void {
    this.unitOfWork.run(userId, [], () => { this.permit(userId, 'copilot_prep', prepId); this.database.query('INSERT INTO copilot_local_runtime VALUES (?,?,?) ON CONFLICT(user_id,prep_id) DO UPDATE SET content=excluded.content').run(userId, prepId, canonical(content)) })
  }
  async updatePrepProgress(prepId: string, userId: string, progress: string): Promise<void> { this.runtime(prepId, userId, { status: 'running', progress, error: '' }) }
  async failPrep(prepId: string, userId: string, error: string): Promise<void> { this.runtime(prepId, userId, { status: 'error', progress: '', error }) }
  async completePrep(prepId: string, userId: string, result: Record<string, unknown>): Promise<void> {
    this.unitOfWork.run(userId, [{ type: 'copilot_prep', id: prepId }], () => this.rowsWrite(() => {
      this.permit(userId, 'copilot_prep', prepId)
      const before = this.read('copilot_prep', userId, prepId)!, payload = SyncCopilotPrepPayloadSchema.parse(before.payload), checkpoint = decodeCopilotPrepSource(before, ref => this.blobs.read(userId, ref)).checkpoint
      const { checkpoint: _reference, ...header } = payload
      const content = encodeCopilotPrepSource({ ...header, status: 'done' }, { jd_text: checkpoint.jd_text, result: portableCopilotPrepResult(result, userId) }, (bytes, media) => this.blobs.put(userId, bytes, media))
      this.apply('copilot_prep', userId, prepId, content, this.taskToken())
      this.database.query('DELETE FROM copilot_local_runtime WHERE user_id=? AND prep_id=?').run(userId, prepId)
    }))
  }
  async deletePrep(prepId: string, userId: string): Promise<boolean> {
    this.requireActive(); if (!this.read('copilot_prep', userId, prepId)) return false
    if (!this.authorize(userId)) fail('Copilot 删除授权已失效', 'source_writer_revoked', 401)
    if (this.paused(userId)) fail('首次对齐期间不能删除 Copilot', 'sync_bootstrap_in_progress')
    return this.database.transaction(() => {
      const children = this.database.query<{ session_id: string }, [string, string]>('SELECT session_id FROM copilot_realtime_sessions WHERE user_id=? AND prep_id=? ORDER BY session_id').all(userId, prepId)
      const keys: SyncEntityKey[] = [...children.map(row => ({ type: 'copilot_session' as const, id: row.session_id })), { type: 'copilot_prep', id: prepId }]
      for (let offset = 0; offset < keys.length; offset += 100) this.unitOfWork.run(userId, keys.slice(offset, offset + 100), () => this.rowsWrite(() => { for (const key of keys.slice(offset, offset + 100)) this.apply(key.type as Kind, userId, key.id, { schema_version: 1, deleted: true, payload: null, blobs: [] }, this.taskToken()) }))
      return true
    }).immediate()
  }
  async loadSession(sessionId: string, userId: string): Promise<CopilotSessionState | undefined> {
    this.requireActive(); const content = this.read('copilot_session', userId, sessionId); if (!content) return undefined
    this.verifySqlBody('copilot_session', userId, sessionId, content)
    const { payload, checkpoint } = decodeCopilotSessionSource(content, ref => this.blobs.read(userId, ref))
    return { session_id: sessionId, user_id: userId, prep_id: payload.prep_id, created_at: payload.created_at, updated_at: payload.updated_at, status: payload.status, ...checkpoint, read_only: payload.writer.instance_id !== this.instanceId(), source_revision: String(this.meta('copilot_session', userId, sessionId)!.revision) }
  }
  async listSessions(userId: string, prepId: string) {
    this.requireActive()
    return this.database.query<{ session_id: string; prep_id: string; created_at: string; updated_at: string; status: 'active' | 'stopped'; turn_count: number }, [string, string]>(
      'SELECT session_id,prep_id,created_at,updated_at,status,turn_count FROM copilot_realtime_sessions WHERE user_id=? AND prep_id=? ORDER BY updated_at DESC,session_id').all(userId, prepId).map(row => {
      const source = this.read('copilot_session', userId, row.session_id)!, payload = SyncCopilotSessionPayloadSchema.parse(source.payload)
      return { ...row, read_only: payload.writer.instance_id !== this.instanceId() }
    })
  }
  prepareAnswer(input: Parameters<CopilotRepository['prepareAnswer']>[0]) {
    return this.unitOfWork.run(input.userId, [], () => {
      const prior = this.permit(input.userId, 'copilot_session', input.sessionId)
      return claimCopilotAnswer(this.database, input, () => {
        if (!prior || String(prior.revision) !== input.expectedRevision) fail('回答重试的原会话版本已变化', 'copilot_input_changed')
        const content = this.read('copilot_session', input.userId, input.sessionId)!, checkpoint = decodeCopilotSessionSource(content, ref => this.blobs.read(input.userId, ref)).checkpoint
        const turn = checkpoint.conversation.at(-1)
        if (turn?.role !== 'hr' || turn.message_id !== input.inputMessageId) fail('请在当前问题上明确重试，原输入保留', 'copilot_input_changed')
      })
    })
  }
  failAnswer(input: Parameters<CopilotRepository['failAnswer']>[0]): void { failCopilotAnswer(this.database, input) }
  answerStatus(userId: string, sessionId: string, requestId: string) { return copilotAnswerStatus(this.database, userId, sessionId, requestId) }
  recoverAnswerRequests(): void { recoverCopilotAnswerRequests(this.database) }
  async saveSession(state: CopilotSessionState): Promise<void> {
    const saved = this.unitOfWork.run(state.user_id, [{ type: 'copilot_session', id: state.session_id }], () => this.rowsWrite(() => {
      const prior = this.permit(state.user_id, 'copilot_session', state.session_id, true)
      if (prior && state.source_revision !== String(prior.revision)) fail('Copilot 会话版本已变化，迟到保存未接受', 'source_writer_fenced')
      const turns = identifiedCopilotTurns(state.conversation)
      const prep = this.read('copilot_prep', state.user_id, state.prep_id)
      if (!prep || SyncCopilotPrepPayloadSchema.parse(prep.payload).status !== 'done') fail('Copilot 原准备成果未完成或已删除', 'invalid_copilot_reference')
      const writer = prior ? SyncSessionWriterSchema.parse(json(prior.writer)) : { instance_id: this.instanceId(), generation: '1' }
      const content = encodeCopilotSessionSource({ prep_id: state.prep_id, prep_hash: prep.blobs[0]!.hash, status: state.status, created_at: state.created_at, updated_at: state.updated_at, writer }, { conversation: turns, outputs: state.outputs ?? this.outputs(state.user_id, state.session_id), turn_count: state.turn_count, last_node_id: state.last_node_id ?? null }, (bytes, media) => this.blobs.put(state.user_id, bytes, media))
      this.apply('copilot_session', state.user_id, state.session_id, content, this.taskToken())
      return { turns, revision: String(this.meta('copilot_session', state.user_id, state.session_id)!.revision) }
    }))
    state.conversation = saved.turns; state.source_revision = saved.revision
  }
  async preserveRealtimeCandidate(input: Parameters<CopilotRepository['preserveRealtimeCandidate']>[0], reason: string): Promise<void> {
    preserveResultCandidate(this.database, { account: input.userId, operation: `copilot_realtime:${input.sessionId}:${input.operationId}`, attempt: 1, owner: input.owner }, input.materials, reason, this.blobs.storageByteLimit, new Date().toISOString())
  }
  captureFence(account: string, kind: Kind, id: string): SourceWriterFence { const state = this.permit(account, kind, id)!; const writer = SyncSessionWriterSchema.parse(json(state.writer)); return { key: { type: kind, id }, revision: String(state.revision), writerInstanceId: writer.instance_id, writerGeneration: writer.generation } }
  allowsFence(account: string, fence: SourceWriterFence, token: string): boolean { if (!['copilot_prep', 'copilot_session'].includes(fence.key.type) || !token) return false; const state = this.meta(fence.key.type as Kind, account, fence.key.id); if (!state) return false; const writer = SyncSessionWriterSchema.parse(json(state.writer)); return writer.instance_id === fence.writerInstanceId && writer.generation === fence.writerGeneration && (String(state.revision) === fence.revision || state.task_token === token) }
  stageLegacy(record: LegacyCopilotRecord, guard: () => void): void {
    guard()
    const ref = this.blobs.putUnpublished(record.accountId, record.bytes, 'application/json', guard), payload = record.content.payload
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('旧 Copilot staging payload 无效', 'source_migration_incomplete')
    const content: SyncContent = { ...record.content, payload: { ...payload, checkpoint: { $blob: ref.handle } }, blobs: [ref] }
    this.decode(record.kind, record.accountId, content)
    this.database.query('INSERT INTO copilot_source_staging VALUES (?,?,?,?,?,?)').run(record.accountId, record.kind, record.id, record.hash, canonical(content), record.runtime ? canonical(CopilotLocalRuntimeSchema.parse(record.runtime)) : null)
    guard()
  }
  verifyStaged(record: LegacyCopilotRecord, guard: () => void): void {
    guard()
    const row = this.database.query<{ legacy_hash: string; content: string; runtime: string | null }, [string, string, string]>('SELECT legacy_hash,content,runtime FROM copilot_source_staging WHERE user_id=? AND kind=? AND entity_id=?').get(record.accountId, record.kind, record.id)
    if (!row || row.legacy_hash !== record.hash || !sameSyncEntityContent({ type: record.kind, id: record.id }, SyncContentSchema.parse(json(row.content)), record.content) || canonical(row.runtime === null ? null : json(row.runtime)) !== canonical(record.runtime ?? null)) fail('Copilot staging 与数据库备份原件不一致', 'source_migration_incomplete')
    this.decode(record.kind, record.accountId, SyncContentSchema.parse(json(row.content)))
    guard()
  }
  activateLegacy(sources: readonly PreparedCopilotAccount[], guard: () => void): void {
    this.rowsWrite(() => {
      for (const table of ['copilot_source_state', 'copilot_local_runtime']) if (this.database.query(`SELECT 1 FROM ${table} LIMIT 1`).get()) fail('Copilot 激活前存在未分类的源或本机执行状态，原件保留', 'source_migration_incomplete')
      const expectedCount = sources.reduce((sum, source) => sum + source.preps.length + source.sessions.length, 0)
      if (this.database.query<{ total: number }, []>('SELECT COUNT(*) total FROM copilot_source_staging').get()!.total !== expectedCount) fail('Copilot staging 含额外或无归属材料，原件保留', 'source_migration_incomplete')
      const records = new Map<string, Array<{ kind: Kind; entity_id: string; legacy_hash: string; content: string; runtime: string | null }>>()
      for (const source of sources) {
        const rows = this.database.query<{ kind: Kind; entity_id: string; legacy_hash: string; content: string; runtime: string | null }, [string]>('SELECT kind,entity_id,legacy_hash,content,runtime FROM copilot_source_staging WHERE user_id=? ORDER BY kind,entity_id').all(source.accountId)
        const expected = new Map([...source.preps.map(row => [`copilot_prep/${row.id}`, row.hash] as const), ...source.sessions.map(row => [`copilot_session/${row.id}`, row.hash] as const)])
        if (rows.length !== expected.size || rows.some(row => expected.get(`${row.kind}/${row.entity_id}`) !== row.legacy_hash)) fail('Copilot staging 原件清单不一致', 'source_migration_incomplete')
        for (const row of rows) {
          const content = SyncContentSchema.parse(json(row.content)); this.decode(row.kind, source.accountId, content)
          if (row.kind === 'copilot_prep' && content.blobs[0]!.hash !== source.preps.find(prep => prep.id === row.entity_id)!.checkpoint_hash) fail('Copilot staging 准备成果 hash 与清单不一致', 'source_migration_incomplete')
          if (row.runtime) CopilotLocalRuntimeSchema.parse(json(row.runtime))
          if (row.kind === 'copilot_session' && row.runtime !== null) fail('Copilot 会话 staging 夹带了准备任务状态', 'source_migration_incomplete')
        }
        records.set(source.accountId, rows)
      }
      guard()
      for (const source of sources) {
        this.database.query('DELETE FROM copilot_session_outputs WHERE user_id=?').run(source.accountId)
        this.database.query('DELETE FROM copilot_realtime_sessions WHERE user_id=?').run(source.accountId)
        this.database.query('DELETE FROM copilot_preps WHERE user_id=?').run(source.accountId)
        const rows = records.get(source.accountId)!
        for (const kind of ['copilot_prep', 'copilot_session'] as const) for (const row of rows.filter(row => row.kind === kind)) {
          this.apply(kind, source.accountId, row.entity_id, SyncContentSchema.parse(json(row.content)), null)
          if (row.runtime) this.database.query('INSERT INTO copilot_local_runtime VALUES (?,?,?)').run(source.accountId, row.entity_id, row.runtime)
        }
        guard()
      }
      this.database.exec('DELETE FROM copilot_source_staging')
      guard()
    })
  }
}
