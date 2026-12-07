import { Database } from 'bun:sqlite'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { AppError, assertSessionCheckpointIdentity, canonicalSyncJson, MAX_EDITOR_STATE_BYTES, MAX_KNOWLEDGE_UPLOAD_BYTES, MAX_RESUME_BYTES, decodeSessionSource, encodeSessionSource, decodeSyncResume, type KnowledgeArchiveSnapshot, type MigrationDatabase, type PersonalArchiveSnapshot, type ResumeArchiveSnapshot, type SessionArchiveSnapshot, type TrainingSettings } from '@techspar/core'
import { ResumeEditorStateSchema, SYNC_BLOB_CHUNK_BYTES, SyncAccountIdSchema, SyncBlobReferenceSchema, SyncContentSchema, SyncEntityKeySchema, SyncHighFrequencyPayloadSchema, SyncKnowledgeDocumentIdSchema, SyncKnowledgeDocumentPayloadSchema, SyncKnowledgeTopicPayloadSchema, SyncResumePdfPayloadSchema, SyncSessionCheckpointSchema, SyncSessionPayloadSchema, TrainingSettingsSchema, type SyncBlobReference, type SyncContent, type SyncSessionPayload } from '@techspar/contracts'
import { personalArchiveSnapshot, personalTables } from './personal-archive.ts'
import { initializePersonalBusinessSchema } from './personal-agent-repository.ts'
import { readCommittedPersonalSource } from './personal-source-repository.ts'
import { captureStoredSession, legacySessionMessages, readCommittedSessionSource, type StoredSessionRow } from './session-source-repository.ts'
import { copyPersonalProfile, profileArchiveSnapshot } from './profile-archive.ts'

const TABLES = {
  sessions: { primary: 'session_id', ddl: `CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, mode TEXT NOT NULL, topic TEXT, meta TEXT DEFAULT '{}', questions TEXT DEFAULT '[]', transcript TEXT DEFAULT '[]', scores TEXT DEFAULT '[]', weak_points TEXT DEFAULT '[]', overall TEXT DEFAULT '{}', reference_answers TEXT DEFAULT '{}', review TEXT, status TEXT DEFAULT 'ongoing', review_error TEXT, user_id TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)` },
  personal_documents: { primary: 'document_id', ddl: `CREATE TABLE IF NOT EXISTS personal_documents (document_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, filename TEXT NOT NULL, stored_name TEXT NOT NULL, extension TEXT NOT NULL, size_bytes INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'indexing', chunk_count INTEGER NOT NULL DEFAULT 0, error TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)` },
  personal_conversations: { primary: 'conversation_id', ddl: `CREATE TABLE IF NOT EXISTS personal_conversations (conversation_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '新对话', messages TEXT NOT NULL DEFAULT '[]', created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)` },
  copilot_preps: { primary: 'prep_id', ddl: `CREATE TABLE IF NOT EXISTS copilot_preps (prep_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, company TEXT DEFAULT '', position TEXT DEFAULT '', jd_text TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'running', progress TEXT DEFAULT '', error TEXT DEFAULT '', result TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)` },
  copilot_realtime_sessions: { primary: 'session_id', ddl: `CREATE TABLE IF NOT EXISTS copilot_realtime_sessions (session_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, prep_id TEXT NOT NULL, conversation TEXT NOT NULL DEFAULT '[]', last_node_id TEXT, turn_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)` },
} as const
const EXPORT_TABLES = { ...TABLES, training_preferences: { primary: 'user_id', ddl: 'CREATE TABLE training_preferences(user_id TEXT PRIMARY KEY,num_questions INTEGER NOT NULL,divergence INTEGER NOT NULL)' } }
const RESUME_TABLES = {
  resume_documents: 'CREATE TABLE resume_documents(user_id TEXT NOT NULL,document_id TEXT NOT NULL,content TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(user_id,document_id))',
  resume_pdfs: 'CREATE TABLE resume_pdfs(user_id TEXT NOT NULL,document_id TEXT NOT NULL,content TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(user_id,document_id))',
  resume_workspace_state: 'CREATE TABLE resume_workspace_state(user_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,active_resume_id TEXT,active_pdf_id TEXT,has_pdf_history INTEGER NOT NULL,updated_at TEXT NOT NULL)',
  sync_blobs: 'CREATE TABLE sync_blobs(account_id TEXT NOT NULL,handle TEXT NOT NULL,hash TEXT NOT NULL,size INTEGER NOT NULL,media_type TEXT NOT NULL,complete INTEGER NOT NULL,received_bytes INTEGER NOT NULL,PRIMARY KEY(account_id,handle))',
  sync_blob_chunks: 'CREATE TABLE sync_blob_chunks(account_id TEXT NOT NULL,handle TEXT NOT NULL,offset INTEGER NOT NULL,bytes BLOB NOT NULL,PRIMARY KEY(account_id,handle,offset))',
} as const
const RESUME_COLUMNS: Record<keyof typeof RESUME_TABLES, readonly string[]> = {
  resume_documents: ['user_id', 'document_id', 'content', 'updated_at'], resume_pdfs: ['user_id', 'document_id', 'content', 'updated_at'],
  resume_workspace_state: ['user_id', 'revision', 'active_resume_id', 'active_pdf_id', 'has_pdf_history', 'updated_at'],
  sync_blobs: ['account_id', 'handle', 'hash', 'size', 'media_type', 'complete', 'received_bytes'],
  sync_blob_chunks: ['account_id', 'handle', 'offset', 'bytes'],
}
const KNOWLEDGE_TABLES = ['knowledge_topics', 'knowledge_documents', 'knowledge_high_frequency'] as const
const SESSION_FIELDS = ['session_id', 'mode', 'topic', 'meta', 'questions', 'transcript', 'scores', 'weak_points', 'overall', 'reference_answers', 'review', 'status', 'review_error', 'user_id', 'created_at', 'updated_at'] as const
const RESUME_STATE_FIELDS = ['session_id', 'user_id', 'state', 'updated_at'] as const
const RESUME_STATE_DDL = 'CREATE TABLE resume_interview_state(session_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,state TEXT NOT NULL,updated_at TEXT DEFAULT CURRENT_TIMESTAMP)'
function *archiveRows<T>(database: Database, sql: string, ...args: string[]): Iterable<T> {
  const statement = database.prepare<T, string[]>(sql)
  try { yield* statement.iterate(...args) } finally { statement.finalize() }
}
function copySessionSource(source: Database, target: Database, owner: string): void {
  if (!exists(source, 'session_source_state')) return
  if (!exists(source, 'source_migrations') || !source.query("SELECT 1 FROM source_migrations WHERE module='interview_sessions' AND schema_version=1").get()) throw new AppError('会话源未激活，不能导出暂存数据', 409, 'source_archive_incomplete')
  for (const [table, expected] of [['sessions', SESSION_FIELDS], ['resume_interview_state', RESUME_STATE_FIELDS]] as const)
    if (!exists(source, table) || columns(source, table).length !== expected.length || !expected.every(field => columns(source, table).includes(field))) throw new AppError('会话源结构无法导出，请升级', 409, 'archive_upgrade_required')
  target.exec(`${TABLES.sessions.ddl}; ${RESUME_STATE_DDL}; CREATE TABLE session_archive_sources(user_id TEXT NOT NULL,session_id TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(user_id,session_id)); CREATE TABLE session_archive_state(user_id TEXT PRIMARY KEY,schema_version INTEGER NOT NULL);`)
  target.query('INSERT INTO session_archive_state VALUES (?,1)').run(owner)
  for (const table of ['sync_blobs', 'sync_blob_chunks'] as const) if (!exists(target, table)) target.exec(RESUME_TABLES[table])
  for (const row of archiveRows<StoredSessionRow>(source, 'SELECT * FROM sessions WHERE user_id=? ORDER BY session_id', owner)) {
    const content = readCommittedSessionSource(source, owner, row.session_id, reference => { snapshotBlob(source, owner, reference, { label: '会话 checkpoint', code: 'invalid_archive_session' }) })!
    target.query(`INSERT INTO sessions(${SESSION_FIELDS.join(',')}) VALUES (${SESSION_FIELDS.map(() => '?').join(',')})`).run(...SESSION_FIELDS.map(field => row[field]))
    const state = source.query<Record<string, unknown>, [string, string]>('SELECT * FROM resume_interview_state WHERE user_id=? AND session_id=?').get(owner, row.session_id)
    if (state) target.query(`INSERT INTO resume_interview_state(${RESUME_STATE_FIELDS.join(',')}) VALUES (?,?,?,?)`).run(...RESUME_STATE_FIELDS.map(field => state[field] as never))
    target.query('INSERT INTO session_archive_sources VALUES (?,?,?)').run(owner, row.session_id, canonicalSyncJson(content))
    for (const ref of content.blobs) {
      if (target.query('SELECT 1 FROM sync_blobs WHERE account_id=? AND handle=?').get(owner, ref.handle)) continue
      for (const table of ['sync_blobs', 'sync_blob_chunks'] as const) {
        const fields = RESUME_COLUMNS[table]
        if (columns(source, table).length !== fields.length || !fields.every(field => columns(source, table).includes(field))) throw new AppError('会话附件结构无法导出，请升级', 409, 'archive_upgrade_required')
        const insert = target.query(`INSERT INTO ${table}(${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`)
        for (const blob of archiveRows<Record<string, unknown>>(source, `SELECT ${fields.join(',')} FROM ${table} WHERE account_id=? AND handle=?`, owner, ref.handle)) insert.run(...fields.map(field => blob[field] as never))
      }
    }
  }
  if (source.query('SELECT 1 FROM resume_interview_state r LEFT JOIN sessions s ON s.session_id=r.session_id AND s.user_id=r.user_id WHERE r.user_id=? AND s.session_id IS NULL LIMIT 1').get(owner)) throw new AppError('会话恢复状态缺少父记录，导出停止', 409, 'source_archive_incomplete')
}
function copyPersonalAgent(source:Database,target:Database,owner:string):void{
  if(!exists(source,'personal_source_state'))return
  if(!exists(source,'source_migrations')||!source.query("SELECT 1 FROM source_migrations WHERE module='personal_agent' AND schema_version=1").get())throw new AppError('个人资料源尚未激活，导出停止',409,'source_archive_incomplete')
  initializePersonalBusinessSchema(target)
  target.exec('CREATE TABLE personal_archive_sources(user_id TEXT NOT NULL,entity_type TEXT NOT NULL,entity_id TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(user_id,entity_type,entity_id));CREATE TABLE personal_archive_state(user_id TEXT PRIMARY KEY,schema_version INTEGER NOT NULL)')
  target.query('INSERT INTO personal_archive_state VALUES (?,1)').run(owner)
  for(const table of ['sync_blobs','sync_blob_chunks'] as const)if(!exists(target,table))target.exec(RESUME_TABLES[table])
  for(const [type,definition] of Object.entries(personalTables) as Array<[keyof typeof personalTables,typeof personalTables[keyof typeof personalTables]]>){
    if(columns(source,definition.table).length!==definition.fields.length||!definition.fields.every(field=>columns(source,definition.table).includes(field)))throw new AppError('个人资料字段无法安全导出，请升级',409,'archive_upgrade_required')
    for(const row of archiveRows<Record<string,unknown>>(source,`SELECT * FROM ${definition.table} WHERE user_id=? ORDER BY ${definition.key}`,owner)){
      const content=readCommittedPersonalSource(source,type,owner,String(row[definition.key]),ref=>snapshotBlob(source,owner,ref,{label:'个人原件',code:'invalid_archive_personal'}))!
      if(type==='personal_document'){row.status='needs_reindex';row.chunk_count=0;row.error=null}
      target.query(`INSERT INTO ${definition.table}(${definition.fields.join(',')}) VALUES (${definition.fields.map(()=>'?').join(',')})`).run(...definition.fields.map(field=>row[field] as never))
      target.query('INSERT INTO personal_archive_sources VALUES (?,?,?,?)').run(owner,type,String(row[definition.key]),canonicalSyncJson(content))
      for(const reference of content.blobs){
        if(target.query('SELECT 1 FROM sync_blobs WHERE account_id=? AND handle=?').get(owner,reference.handle))continue
        for(const table of ['sync_blobs','sync_blob_chunks'] as const){const fields=RESUME_COLUMNS[table];if(columns(source,table).length!==fields.length||!fields.every(field=>columns(source,table).includes(field)))throw new AppError('个人原件附件结构无法导出，请升级',409,'archive_upgrade_required');for(const blob of archiveRows<Record<string,unknown>>(source,`SELECT * FROM ${table} WHERE account_id=? AND handle=?`,owner,reference.handle))target.query(`INSERT INTO ${table}(${fields.join(',')}) VALUES (${fields.map(()=>'?').join(',')})`).run(...fields.map(field=>blob[field] as never))}
      }
    }
  }
}
function copyPersonalKnowledge(source: Database, target: Database, owner: string): void {
  if (!exists(source, 'knowledge_topics')) return
  if (!exists(source, 'source_migrations') || !source.query("SELECT 1 FROM source_migrations WHERE module='knowledge' AND schema_version=1").get()) throw new AppError('知识库源未激活，导出停止', 409, 'source_archive_incomplete')
  const handles = new Set<string>()
  for (const table of KNOWLEDGE_TABLES) {
    if (!exists(source, table) || columns(source, table).length !== 3 || !['user_id', 'entity_id', 'content'].every(field => columns(source, table).includes(field))) throw new AppError('知识库源结构无法导出，请升级', 409, 'archive_upgrade_required')
    target.exec(`CREATE TABLE ${table}(user_id TEXT NOT NULL,entity_id TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(user_id,entity_id))`)
    for (const row of source.query<{ entity_id: string; content: string }, [string]>(`SELECT entity_id,content FROM ${table} WHERE user_id=?`).all(owner)) {
      const content = SyncContentSchema.parse(JSON.parse(row.content))
      for (const reference of content.blobs) handles.add(reference.handle)
      target.query(`INSERT INTO ${table} VALUES (?,?,?)`).run(owner, row.entity_id, row.content)
    }
  }
  target.exec('CREATE TABLE knowledge_initialized(user_id TEXT PRIMARY KEY,schema_version INTEGER NOT NULL)')
  const initialized = source.query<{ schema_version: number }, [string]>('SELECT schema_version FROM knowledge_initialized WHERE user_id=?').get(owner)
  target.query('INSERT INTO knowledge_initialized VALUES (?,?)').run(owner, initialized?.schema_version ?? 0)
  for (const table of ['sync_blobs', 'sync_blob_chunks'] as const) if (!exists(target, table)) target.exec(RESUME_TABLES[table])
  for (const handle of handles) {
    if (target.query('SELECT 1 FROM sync_blobs WHERE account_id=? AND handle=?').get(owner, handle)) continue
    for (const table of ['sync_blobs', 'sync_blob_chunks'] as const) {
      const fields = RESUME_COLUMNS[table], sourceFields = columns(source, table)
      if (sourceFields.length !== fields.length || !fields.every(field => sourceFields.includes(field))) throw new AppError('知识附件结构无法导出，请升级', 409, 'archive_upgrade_required')
      const insert = target.query(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`)
      for (const row of source.query<Record<string, unknown>, [string, string]>(`SELECT ${fields.join(',')} FROM ${table} WHERE account_id=? AND handle=?`).all(owner, handle)) insert.run(...fields.map(field => row[field] as never))
    }
  }
}

function copyPersonalResumes(source: Database, target: Database, owner: string): void {
  if (!exists(source, 'resume_documents')) return
  if (!exists(source, 'source_migrations') || !source.query("SELECT 1 FROM source_migrations WHERE module='resume' AND schema_version=1").get())
    throw new AppError('简历源未激活，不能导出 staging', 409, 'source_archive_incomplete')
  const handles = new Set<string>()
  for (const [table, ddl] of Object.entries(RESUME_TABLES)) {
    if (!exists(source, table)) throw new AppError('简历源或附件表缺失', 409, 'source_archive_incomplete')
    target.exec(ddl)
    const fields = columns(target, table)
    const sourceFields = columns(source, table)
    if (sourceFields.length !== fields.length || !fields.every(field => sourceFields.includes(field))) throw new AppError('简历源结构无法导出，请升级', 409, 'archive_upgrade_required')
    const rows = table.startsWith('sync_blob') ? [...handles].flatMap(handle => source.query<Record<string, unknown>, [string, string]>(`SELECT ${fields.join(',')} FROM ${table} WHERE account_id=? AND handle=?`).all(owner, handle))
      : source.query<Record<string, unknown>, [string]>(`SELECT ${fields.join(',')} FROM ${table} WHERE user_id=?`).all(owner)
    const insert = target.query(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`)
    for (const row of rows) {
      if (table === 'resume_documents' || table === 'resume_pdfs') for (const reference of SyncContentSchema.parse(JSON.parse(String(row.content))).blobs) handles.add(reference.handle)
      insert.run(...fields.map(field => row[field] as never))
    }
  }
  if (!target.query('SELECT 1 FROM resume_workspace_state WHERE user_id=?').get(owner)) {
    if (target.query('SELECT 1 FROM resume_documents WHERE user_id=?').get(owner) || target.query('SELECT 1 FROM resume_pdfs WHERE user_id=?').get(owner))
      throw new AppError('简历源缺少工作区状态，导出停止', 409, 'source_archive_incomplete')
    target.query('INSERT INTO resume_workspace_state VALUES (?,?,?,?,?,?)').run(owner, 0, null, null, 0, '')
  }
}
function snapshotBlob(db: Database, owner: string, raw: SyncBlobReference, kind = { label: '简历', code: 'invalid_archive_resume' }): Uint8Array {
  const ref = SyncBlobReferenceSchema.parse(raw)
  const row = db.query<{ hash: string; size: number; media_type: string; complete: number; received_bytes: number }, [string, string]>('SELECT hash,size,media_type,complete,received_bytes FROM sync_blobs WHERE account_id=? AND handle=?').get(owner, ref.handle)
  if (!row || row.complete !== 1 || row.received_bytes !== ref.size || row.hash !== ref.hash || row.size !== ref.size || row.media_type !== ref.media_type || ref.size > MAX_RESUME_BYTES)
    throw new AppError(`归档${kind.label}附件缺失或引用不一致`, 400, kind.code)
  const output = new Uint8Array(ref.size), chunks = db.query<{ offset: number; bytes: Uint8Array }, [string, string]>('SELECT offset,bytes FROM sync_blob_chunks WHERE account_id=? AND handle=? ORDER BY offset').all(owner, ref.handle)
  let offset = 0
  for (const chunk of chunks) {
    if (chunk.offset !== offset || chunk.bytes.byteLength !== Math.min(SYNC_BLOB_CHUNK_BYTES, ref.size - offset) || !chunk.bytes.byteLength)
      throw new AppError(`归档${kind.label}附件分块不连续`, 400, kind.code)
    output.set(chunk.bytes, offset); offset += chunk.bytes.byteLength
  }
  if (offset !== ref.size || createHash('sha256').update(output).digest('hex') !== ref.hash) throw new AppError(`归档${kind.label}附件 hash 无效`, 400, kind.code)
  return output
}

function exists(database: Database, table: string): boolean { return Boolean(database.query<{ present: number }, { $table: string }>("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = $table").get({ $table: table })) }
function columns(database: Database, table: string): string[] { return database.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name) }
function json<T>(value: unknown, fallback: T): T { try { return typeof value === 'string' ? JSON.parse(value) as T : fallback } catch { return fallback } }
function numeric(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) ? value : undefined }
function average(values: number[]): number | undefined { return values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length * 10) / 10 : undefined }

const MODE_AVERAGES: Record<string, { key: string; window: number }> = {
  resume: { key: 'resume_avg_score', window: 10 },
  topic_drill: { key: 'drill_avg_score', window: 20 },
  jd_prep: { key: 'job_prep_avg_score', window: 10 },
  recording: { key: 'recording_avg_score', window: 20 },
  copilot: { key: 'copilot_avg_score', window: 10 },
}

export class BunDataMigrationRepository implements MigrationDatabase {
  constructor(private readonly path: string) {}

  async exportPersonal(userId: string): Promise<Uint8Array | undefined> {
    try { await readFile(this.path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
    const directory = await mkdtemp(join(tmpdir(), 'techspar-export-db-')); const destination = join(directory, 'interviews.db')
    const source = new Database(this.path, { readonly: true }); const target = new Database(destination, { create: true })
    try {
      source.transaction(() => {
        for (const [table, spec] of Object.entries(EXPORT_TABLES)) {
          if (table === 'sessions' && exists(source, 'session_source_state')) continue
          if ((table === 'personal_documents' || table === 'personal_conversations') && exists(source,'personal_source_state')) continue
          target.exec(spec.ddl)
          if (!exists(source, table)) continue
          const common = columns(source, table).filter((column) => columns(target, table).includes(column))
          if (!common.includes(spec.primary) || !common.includes('user_id')) throw new Error(`${table} 表缺少主键或 user_id，无法安全导出`)
          const rows = source.query<Record<string, unknown>, { $userId: string }>(`SELECT ${common.join(', ')} FROM ${table} WHERE user_id = $userId`).all({ $userId: userId })
          const insert = target.query(`INSERT INTO ${table} (${common.join(', ')}) VALUES (${common.map(() => '?').join(', ')})`)
          for (const row of rows) insert.run(...common.map((column) => row[column] as never))
        }
        copyPersonalResumes(source, target, userId)
        copyPersonalKnowledge(source, target, userId)
        copySessionSource(source, target, userId)
        copyPersonalAgent(source,target,userId)
        copyPersonalProfile(source, target, userId, reference => {
          snapshotBlob(source, userId, reference, { label: '画像原材料', code: 'invalid_archive_profile' })
          for (const table of ['sync_blobs', 'sync_blob_chunks'] as const) if (!exists(target, table)) target.exec(RESUME_TABLES[table])
          if (target.query('SELECT 1 FROM sync_blobs WHERE account_id=? AND handle=?').get(userId, reference.handle)) return
          for (const table of ['sync_blobs', 'sync_blob_chunks'] as const) {
            const fields = RESUME_COLUMNS[table]
            if (columns(source, table).length !== fields.length || !fields.every(field => columns(source, table).includes(field))) throw new AppError('画像附件表结构无法导出，请升级', 409, 'archive_upgrade_required')
            for (const blob of archiveRows<Record<string, unknown>>(source, `SELECT ${fields.join(',')} FROM ${table} WHERE account_id=? AND handle=?`, userId, reference.handle)) target.query(`INSERT INTO ${table}(${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`).run(...fields.map(field => blob[field] as never))
          }
        })
      }).deferred()
      target.exec('VACUUM')
      target.close(); source.close()
      return await readFile(destination)
    } finally { try { target.close() } catch {} try { source.close() } catch {} await rm(directory, { recursive: true, force: true }) }
  }

  async exportSystem(): Promise<Uint8Array | undefined> {
    try { await readFile(this.path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
    const directory = await mkdtemp(join(tmpdir(), 'techspar-system-db-')); const destination = join(directory, 'interviews.db')
    const source = new Database(this.path, { readonly: true })
    try { source.exec(`VACUUM INTO '${destination.replaceAll("'", "''")}'`); source.close(); return await readFile(destination) }
    finally { try { source.close() } catch {} await rm(directory, { recursive: true, force: true }) }
  }
  async trainingSnapshot(bytes: Uint8Array, expectedOwner?: string): Promise<Map<string, TrainingSettings>> {
    const directory = await mkdtemp(join(tmpdir(), 'techspar-source-snapshot-')), path = join(directory, 'snapshot.sqlite')
    await Bun.write(path, bytes)
    let snapshot: Database | undefined
    try {
      snapshot = new Database(path, { readonly: true })
      const result = new Map<string, TrainingSettings>()
      if (!exists(snapshot, 'training_preferences')) return result
      const fields = columns(snapshot, 'training_preferences')
      if (fields.length !== 3 || !['user_id', 'num_questions', 'divergence'].every(field => fields.includes(field)))
        throw new AppError('归档训练偏好源结构无法识别', 400, 'archive_upgrade_required')
      const rows = snapshot.query<{ user_id: string; num_questions: number; divergence: number }, []>('SELECT user_id,num_questions,divergence FROM training_preferences').all()
      for (const row of rows) {
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(row.user_id) || (expectedOwner !== undefined && row.user_id !== expectedOwner)) throw new AppError('归档包含其他账户的训练偏好', 400, 'archive_account_mismatch')
        const value = TrainingSettingsSchema.strict().safeParse({ num_questions: row.num_questions, divergence: row.divergence })
        if (!value.success) throw new AppError('归档训练偏好无效', 400, 'invalid_archive_training')
        result.set(row.user_id, value.data)
      }
      return result
    } finally { snapshot?.close(); await rm(directory, { recursive: true }) }
  }
  async resumeSnapshot(bytes: Uint8Array, expectedOwner?: string): Promise<Map<string, ResumeArchiveSnapshot>> {
    const directory = await mkdtemp(join(tmpdir(), 'techspar-resume-snapshot-')), path = join(directory, 'snapshot.sqlite')
    let db: Database | undefined
    try {
      await Bun.write(path, bytes); db = new Database(path, { readonly: true })
      const result = new Map<string, ResumeArchiveSnapshot>()
      if (!exists(db, 'resume_documents')) return result
      for (const table of Object.keys(RESUME_TABLES) as Array<keyof typeof RESUME_TABLES>) {
        if (!exists(db, table)) throw new AppError('归档简历源或附件表缺失', 400, 'invalid_archive_resume')
        const expected = RESUME_COLUMNS[table]
        const fields = columns(db, table)
        if (fields.length !== expected.length || !expected.every(field => fields.includes(field))) throw new AppError('归档简历源结构无法识别，请升级', 400, 'archive_upgrade_required')
        const accountField = table.startsWith('sync_blob') ? 'account_id' : 'user_id'
        for (const row of db.query<{ owner: string }, []>(`SELECT DISTINCT ${accountField} AS owner FROM ${table}`).all()) {
          if (!SyncAccountIdSchema.safeParse(row.owner).success || expectedOwner !== undefined && row.owner !== expectedOwner)
            throw new AppError('归档简历包含其他账户资料', 400, 'archive_account_mismatch')
          if (!table.startsWith('sync_blob') && !result.has(row.owner)) result.set(row.owner, { pdfs: [] })
        }
      }
      for (const [owner, snapshot] of result) {
        const resumes: Record<string, unknown> = {}
        for (const row of db.query<{ document_id: string; content: string }, [string]>('SELECT document_id,content FROM resume_documents WHERE user_id=? ORDER BY document_id').all(owner)) {
          SyncEntityKeySchema.parse({ type: 'resume_document', id: row.document_id })
          const content = SyncContentSchema.parse(JSON.parse(row.content))
          if (content.deleted) throw new AppError('归档简历源包含墓碑行', 400, 'invalid_archive_resume')
          resumes[row.document_id] = { id: row.document_id, ...decodeSyncResume(content, ref => snapshotBlob(db!, owner, ref)) }
        }
        const meta = db.query<{ revision: number; active_resume_id: string | null; updated_at: string }, [string]>('SELECT revision,active_resume_id,updated_at FROM resume_workspace_state WHERE user_id=?').get(owner)
        if (!meta) throw new AppError('归档简历缺少工作区状态', 400, 'invalid_archive_resume')
        snapshot.editor = ResumeEditorStateSchema.parse({ schema_version: 1, ...meta, resumes })
        if (new TextEncoder().encode(JSON.stringify(resumes)).byteLength > MAX_EDITOR_STATE_BYTES) throw new AppError('归档模板简历超过 10 MB', 400, 'invalid_archive_resume')
        for (const row of db.query<{ document_id: string; content: string }, [string]>('SELECT document_id,content FROM resume_pdfs WHERE user_id=? ORDER BY document_id').all(owner)) {
          SyncEntityKeySchema.parse({ type: 'resume_pdf', id: row.document_id })
          const content = SyncContentSchema.parse(JSON.parse(row.content)), payload = SyncResumePdfPayloadSchema.parse(content.payload), ref = content.blobs[0]
          if (content.deleted || content.blobs.length !== 1 || !ref || ref.handle !== payload.file.$blob || ref.media_type !== 'application/pdf') throw new AppError('归档 PDF 简历引用无效', 400, 'invalid_archive_resume')
          const pdf = snapshotBlob(db, owner, ref)
          if (!Buffer.from(pdf.subarray(0, 1024)).toString('latin1').includes('%PDF-')) throw new AppError('归档 PDF 简历文件头无效', 400, 'invalid_archive_resume')
          snapshot.pdfs.push({ id: row.document_id, filename: payload.filename, bytes: pdf })
        }
      }
      return result
    } finally { db?.close(); await rm(directory, { recursive: true }) }
  }
  async knowledgeSnapshot(bytes: Uint8Array, expectedOwner?: string): Promise<Map<string, KnowledgeArchiveSnapshot>> {
    const directory = await mkdtemp(join(tmpdir(), 'techspar-knowledge-snapshot-')), path = join(directory, 'snapshot.sqlite')
    let db: Database | undefined
    try {
      await Bun.write(path, bytes); db = new Database(path, { readonly: true })
      const result = new Map<string, KnowledgeArchiveSnapshot>()
      if (!exists(db, 'knowledge_topics')) return result
      for (const table of [...KNOWLEDGE_TABLES, 'knowledge_initialized']) {
        const expected = table === 'knowledge_initialized' ? ['user_id', 'schema_version'] : ['user_id', 'entity_id', 'content']
        if (!exists(db, table) || columns(db, table).length !== expected.length || !expected.every(field => columns(db!, table).includes(field))) throw new AppError('归档知识源结构无法识别，请升级', 400, 'archive_upgrade_required')
        for (const row of db.query<{ user_id: string }, []>(`SELECT DISTINCT user_id FROM ${table}`).all()) {
          if (!SyncAccountIdSchema.safeParse(row.user_id).success || expectedOwner !== undefined && row.user_id !== expectedOwner) throw new AppError('归档知识源含其他账户资料', 400, 'archive_account_mismatch')
          if (!result.has(row.user_id)) result.set(row.user_id, { initialized: false, topics: [], documents: [], highFrequencies: [] })
        }
      }
      const text = (owner: string, content: ReturnType<typeof SyncContentSchema.parse>, handle: string) => {
        const ref = content.blobs[0]
        if (content.blobs.length !== 1 || !ref || ref.handle !== handle || ref.media_type !== 'text/markdown' || ref.size > MAX_KNOWLEDGE_UPLOAD_BYTES) throw new AppError('归档知识正文引用无效', 400, 'invalid_archive_knowledge')
        const data = snapshotBlob(db!, owner, ref)
        try { return new TextDecoder('utf-8', { fatal: true }).decode(data) } catch { throw new AppError('归档知识正文 UTF-8 无效', 400, 'invalid_archive_knowledge') }
      }
      for (const [owner, value] of result) {
        const version = db.query<{ schema_version: number }, [string]>('SELECT schema_version FROM knowledge_initialized WHERE user_id=?').get(owner)?.schema_version ?? 0
        if (![0, 1].includes(version)) throw new AppError('归档知识初始化版本无法识别', 400, 'archive_upgrade_required')
        value.initialized = version === 1
        for (const table of KNOWLEDGE_TABLES) for (const row of db.query<{ entity_id: string; content: string }, [string]>(`SELECT entity_id,content FROM ${table} WHERE user_id=? ORDER BY entity_id`).all(owner)) {
          const content = SyncContentSchema.parse(JSON.parse(row.content)), type = table === 'knowledge_topics' ? 'knowledge_topic' : table === 'knowledge_documents' ? 'knowledge_document' : 'high_frequency'
          SyncEntityKeySchema.parse({ type, id: row.entity_id })
          if (content.deleted) throw new AppError('归档知识源包含墓碑行', 400, 'invalid_archive_knowledge')
          if (type === 'knowledge_topic') {
            if (content.blobs.length) throw new AppError('归档知识主题夹带附件', 400, 'invalid_archive_knowledge')
            value.topics.push({ id: row.entity_id, ...SyncKnowledgeTopicPayloadSchema.parse(content.payload) })
          } else if (type === 'knowledge_document') {
            SyncKnowledgeDocumentIdSchema.parse(row.entity_id)
            const payload = SyncKnowledgeDocumentPayloadSchema.parse(content.payload)
            value.documents.push({ id: row.entity_id, directoryId: payload.directoryId, filename: payload.filename, text: text(owner, content, payload.body.$blob) })
          } else {
            const payload = SyncHighFrequencyPayloadSchema.parse(content.payload)
            if (payload.topicId !== row.entity_id) throw new AppError('归档高频题身份不一致', 400, 'invalid_archive_knowledge')
            value.highFrequencies.push({ topicId: payload.topicId, text: text(owner, content, payload.body.$blob) })
          }
        }
        const topics = new Set(value.topics.map(topic => topic.id)), directories = new Set(value.topics.map(topic => topic.directoryId))
        if (value.documents.some(doc => !directories.has(doc.directoryId)) || value.highFrequencies.some(item => !topics.has(item.topicId))) throw new AppError('归档知识源关联引用无效', 400, 'invalid_archive_knowledge')
      }
      return result
    } finally { db?.close(); await rm(directory, { recursive: true }) }
  }

  async sessionSnapshot(bytes: Uint8Array, expectedOwner?: string): Promise<Map<string, SessionArchiveSnapshot>> {
    const directory = await mkdtemp(join(tmpdir(), 'techspar-session-snapshot-')), path = join(directory, 'snapshot.sqlite')
    let db: Database | undefined
    try {
      await Bun.write(path, bytes); db = new Database(path, { readonly: true })
      const result = new Map<string, SessionArchiveSnapshot>(), portable = exists(db, 'session_archive_sources'), live = exists(db, 'session_source_state')
      const invalid = (message: string): never => { throw new AppError(message, 400, 'invalid_archive_session') }
      if (portable && live) invalid('归档同时包含两种会话源格式，未导入')
      if (!exists(db, 'sessions')) {
        if (portable || live || exists(db, 'resume_interview_state')) invalid('归档会话源缺少业务记录表')
        return result
      }
      const sessionFields = columns(db, 'sessions')
      if (!sessionFields.includes('session_id') || !sessionFields.includes('user_id') || sessionFields.some(field => !(SESSION_FIELDS as readonly string[]).includes(field))) throw new AppError('归档会话字段无法识别，请升级后导入', 400, 'archive_upgrade_required')
      if ((portable || live) && (sessionFields.length !== SESSION_FIELDS.length || !exists(db, 'resume_interview_state'))) invalid('归档会话源缺少恢复状态或字段')
      if (exists(db, 'resume_interview_state') && (columns(db, 'resume_interview_state').length !== RESUME_STATE_FIELDS.length || !RESUME_STATE_FIELDS.every(field => columns(db!, 'resume_interview_state').includes(field)))) throw new AppError('归档恢复状态字段无法识别，请升级后导入', 400, 'archive_upgrade_required')
      const owner = (value: string) => {
        if (!SyncAccountIdSchema.safeParse(value).success || expectedOwner !== undefined && value !== expectedOwner) throw new AppError('归档会话含其他账户或无归属资料', 400, 'archive_account_mismatch')
        if (!result.has(value)) result.set(value, { sessions: [] })
      }
      for (const row of db.query<{ user_id: string }, []>('SELECT DISTINCT user_id FROM sessions').all()) owner(row.user_id)
      if (portable) {
        for (const [table, fields] of [['session_archive_sources', ['user_id', 'session_id', 'content']], ['session_archive_state', ['user_id', 'schema_version']]] as const)
          if (!exists(db, table) || columns(db, table).length !== fields.length || !fields.every(field => columns(db!, table).includes(field))) invalid('归档会话源清单结构无效')
        for (const row of db.query<{ user_id: string; schema_version: number }, []>('SELECT * FROM session_archive_state').all()) { owner(row.user_id); if (row.schema_version !== 1) throw new AppError('归档会话源版本无法识别，请升级', 400, 'archive_upgrade_required') }
        for (const row of db.query<{ user_id: string }, []>('SELECT DISTINCT user_id FROM session_archive_sources').all()) owner(row.user_id)
      }
      if (live) {
        if (!exists(db, 'source_migrations') || !db.query("SELECT 1 FROM source_migrations WHERE module='interview_sessions' AND schema_version=1").get()) invalid('归档会话源未激活，暂存资料不能导入')
        if (exists(db, 'users')) for (const row of db.query<{ id: string }, []>('SELECT id FROM users').all()) owner(row.id)
        for (const row of db.query<{ user_id: string }, []>('SELECT DISTINCT user_id FROM session_source_state').all()) owner(row.user_id)
      }
      if (exists(db, 'resume_interview_state')) {
        for (const row of db.query<{ user_id: string }, []>('SELECT DISTINCT user_id FROM resume_interview_state').all()) owner(row.user_id)
        if (db.query('SELECT 1 FROM resume_interview_state r LEFT JOIN sessions s ON s.session_id=r.session_id AND s.user_id=r.user_id WHERE s.session_id IS NULL LIMIT 1').get()) invalid('归档恢复状态缺少同账户父会话')
      }
      const legacyNamespace = 'e3c5e9c4-9a39-4f4a-8a61-98c9fbe060af'
      for (const [account, snapshot] of result) {
        if (portable && !db.query('SELECT 1 FROM session_archive_state WHERE user_id=? AND schema_version=1').get(account)) invalid('归档会话缺少账户源清单')
        for (const raw of archiveRows<StoredSessionRow>(db, 'SELECT * FROM sessions WHERE user_id=? ORDER BY session_id', account)) {
          SyncEntityKeySchema.parse({ type: 'interview_session', id: raw.session_id })
          let content: SyncContent | undefined
          if (live) content = readCommittedSessionSource(db, account, raw.session_id, ref => { snapshotBlob(db!, account, ref, { label: '会话 checkpoint', code: 'invalid_archive_session' }) })!
          else if (portable) {
            const row = db.query<{ content: string }, [string, string]>('SELECT content FROM session_archive_sources WHERE user_id=? AND session_id=?').get(account, raw.session_id)
            if (!row) invalid('归档会话缺少对应 checkpoint 源')
            let parsed: unknown
            try { parsed = JSON.parse(row!.content) } catch { invalid('归档会话源 JSON 无效') }
            const checked = SyncContentSchema.safeParse(parsed)
            if (!checked.success) invalid('归档会话源结构无效')
            content = checked.data!
            const payload = SyncSessionPayloadSchema.parse(content.payload), c = captureStoredSession(db, raw, undefined, () => invalid('归档已激活消息缺少稳定身份'))
            if (Object.keys(c.runtime).length || content.deleted || content.blobs.length !== 1) invalid('归档会话源含私有执行状态或无效附件')
            const rebuilt = encodeSessionSource({ mode: raw.mode as SyncSessionPayload['mode'], topic: raw.topic, status: c.status, created_at: raw.created_at ?? '', updated_at: raw.updated_at ?? '', writer: payload.writer }, c.checkpoint, (data, media) => {
              const ref = content!.blobs[0]!
              if (ref.hash !== createHash('sha256').update(data).digest('hex') || ref.size !== data.byteLength || ref.media_type !== media) invalid('归档会话记录与 checkpoint 不一致')
              return ref
            })
            if (canonicalSyncJson(rebuilt) !== canonicalSyncJson(content)) invalid('归档会话源与业务字段不一致')
          }
          if (content) {
            const decoded = decodeSessionSource(content, ref => snapshotBlob(db!, account, ref, { label: '会话 checkpoint', code: 'invalid_archive_session' })), { checkpoint: _pointer, ...header } = decoded.payload
            snapshot.sessions.push({ id: raw.session_id, header, checkpoint: decoded.checkpoint })
          } else {
            // Explicit compatibility with fields absent before their historical SQLite schema migration.
            const row = Object.assign({ topic: null, meta: '{}', questions: '[]', transcript: '[]', scores: '[]', weak_points: '[]', overall: '{}', reference_answers: '{}', review: null, review_error: null, created_at: '', updated_at: '' },
              raw, { status: sessionFields.includes('status') ? raw.status : raw.review ? 'reviewed' : 'ended' }) as StoredSessionRow
            const c = captureStoredSession(db, row, undefined, legacySessionMessages(row.session_id), exists(db, 'resume_interview_state') ? undefined : null)
            const header = { mode: row.mode as SyncSessionPayload['mode'], topic: row.topic, status: c.status, created_at: row.created_at, updated_at: row.updated_at }
            encodeSessionSource({ ...header, writer: { instance_id: legacyNamespace, generation: '1' } }, c.checkpoint, (data, media) => ({ handle: legacyNamespace, hash: createHash('sha256').update(data).digest('hex'), size: data.byteLength, media_type: media }))
            snapshot.sessions.push({ id: raw.session_id, header, checkpoint: SyncSessionCheckpointSchema.parse(c.checkpoint) })
          }
          const record = snapshot.sessions.at(-1)!
          assertSessionCheckpointIdentity(record.id, record.checkpoint)
        }
        if (portable && db.query<{ count: number }, [string]>('SELECT count(*) AS count FROM session_archive_sources WHERE user_id=?').get(account)!.count !== snapshot.sessions.length) invalid('归档 checkpoint 存在缺少业务记录的源')
        if (live && db.query<{ count: number }, [string]>('SELECT count(*) AS count FROM session_source_state WHERE user_id=?').get(account)!.count !== snapshot.sessions.length) invalid('归档 checkpoint 版本缺少对应业务记录')
      }
      return result
    } finally { db?.close(); await rm(directory, { recursive: true }) }
  }

  async personalSnapshot(bytes:Uint8Array,expectedOwner?:string,files?:ReadonlyMap<string,Uint8Array>):Promise<Map<string,PersonalArchiveSnapshot>>{
    const directory=await mkdtemp(join(tmpdir(),'techspar-personal-snapshot-')),path=join(directory,'snapshot.sqlite')
    let db:Database|undefined
    try{await Bun.write(path,bytes);db=new Database(path,{readonly:true});return personalArchiveSnapshot(db,(owner,ref)=>snapshotBlob(db!,owner,ref,{label:'个人原件',code:'invalid_archive_personal'}),expectedOwner,files)}finally{db?.close();await rm(directory,{recursive:true,force:true})}
  }
  async profileSnapshot(bytes: Uint8Array, expectedOwner?: string): Promise<Map<string, import('@techspar/core').ProfileArchiveSnapshot>> {
    const directory = await mkdtemp(join(tmpdir(), 'techspar-profile-archive-')), path = join(directory, 'snapshot.sqlite')
    let database: Database | undefined
    try {
      await Bun.write(path, bytes); database = new Database(path, { readonly: true })
      return await profileArchiveSnapshot(database, (owner, ref) => snapshotBlob(database!, owner, ref, { label: '画像原材料', code: 'invalid_archive_profile' }), expectedOwner)
    } finally { database?.close(); await rm(directory, { recursive: true }) }
  }
  async importPersonal(bytes: Uint8Array, userId: string, strategy: 'skip' | 'overwrite', sourceModules: readonly string[] = []) {
    const directory = await mkdtemp(join(tmpdir(), 'techspar-import-db-')); const sourcePath = join(directory, 'interviews.db'); await Bun.write(sourcePath, bytes)
    const source = new Database(sourcePath, { readonly: true }); const target = new Database(this.path, { create: true }); target.exec('PRAGMA journal_mode = WAL'); target.exec('PRAGMA busy_timeout = 5000')
    let inserted = 0; let skipped = 0
    try {
      target.transaction(() => {
        for (const [table, spec] of Object.entries(TABLES)) {
          if (table === 'sessions' && sourceModules.includes('interview_sessions')) continue
          if((table==='personal_documents'||table==='personal_conversations')&&sourceModules.includes('personal_agent'))continue
          if((table==='personal_documents'||table==='personal_conversations')&&exists(target,'source_migrations')&&target.query("SELECT 1 FROM source_migrations WHERE module='personal_agent'").get())throw new AppError('个人资料源已激活，归档必须通过源事务导入',409,'source_archive_unavailable')
          if (table === 'sessions' && exists(target, 'source_migrations') && target.query("SELECT 1 FROM source_migrations WHERE module='interview_sessions'").get()) throw new AppError('会话源已激活，归档必须通过源事务导入', 409, 'source_archive_unavailable')
          target.exec(spec.ddl)
          if (!exists(source, table)) continue
          const targetColumns = columns(target, table)
          const common = columns(source, table).filter((column) => targetColumns.includes(column))
          if (!common.includes(spec.primary) || !common.includes('user_id')) throw new Error(`${table} 表缺少主键或 user_id，无法合并`)
          const rows = source.query<Record<string, unknown>, []>(`SELECT ${common.join(', ')} FROM ${table}`).all()
          const insert = target.query(`INSERT INTO ${table} (${common.join(', ')}) VALUES (${common.map(() => '?').join(', ')})`)
          for (const sourceRow of rows) {
            const row: Record<string, unknown> = { ...sourceRow, user_id: userId }; const primaryValue = row[spec.primary]
            const current = target.query<{ user_id: string }, { $primary: string }>(`SELECT user_id FROM ${table} WHERE ${spec.primary} = $primary`).get({ $primary: String(primaryValue) })
            if (current) {
              if (current.user_id !== userId || strategy !== 'overwrite') { skipped += 1; continue }
              const setters = common.filter((column) => column !== spec.primary)
              target.query(`UPDATE ${table} SET ${setters.map((column) => `${column} = ?`).join(', ')} WHERE ${spec.primary} = ? AND user_id = ?`).run(...setters.map((column) => row[column] as never), primaryValue as never, userId)
              inserted += 1; continue
            }
            insert.run(...common.map((column) => row[column] as never)); inserted += 1
          }
        }
      })()
      return { inserted, skipped }
    } finally { source.close(); target.close(); await rm(directory, { recursive: true, force: true }) }
  }

  async rebuiltStats(userId: string): Promise<Record<string, unknown>> {
    const database = new Database(this.path, { create: true })
    try {
      if (!exists(database, 'sessions')) return { stats: {}, topic_counts: {} }
      const rows = database.query<{ session_id: string; mode: string; topic: string | null; scores: string; overall: string; created_at: string }, { $userId: string }>("SELECT session_id, mode, topic, scores, overall, created_at FROM sessions WHERE user_id = $userId AND (status = 'reviewed' OR (review IS NOT NULL AND review != '')) ORDER BY created_at, session_id").all({ $userId: userId })
      const counts: Record<string, number> = {}; const topics: Record<string, number> = {}; const history: Array<Record<string, unknown>> = []; let totalAnswers = 0
      for (const row of rows) {
        counts[row.mode] = (counts[row.mode] || 0) + 1; if (row.topic) topics[row.topic] = (topics[row.topic] || 0) + 1
        const scores = json<Array<Record<string, unknown>>>(row.scores, []); const values = scores.map((item) => numeric(item.score)).filter((value): value is number => value !== undefined); totalAnswers += values.length
        const overall = json<Record<string, unknown>>(row.overall, {}); const average = numeric(overall.avg_score) ?? (values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length * 10) / 10 : undefined)
        if (average !== undefined) history.push({ date: row.created_at.slice(0, 10), mode: row.mode, topic: row.topic, avg_score: average, session_id: row.session_id, ...(overall.dimension_scores && typeof overall.dimension_scores === 'object' ? { dimension_scores: overall.dimension_scores } : {}) })
      }
      const recent = history.slice(-30).map((item) => item.avg_score as number)
      const realtimeCopilot = exists(database, 'copilot_realtime_sessions') ? database.query<{ total: number }, { $userId: string }>('SELECT COUNT(*) AS total FROM copilot_realtime_sessions WHERE user_id = $userId').get({ $userId: userId })?.total || 0 : 0
      const copilotSessions = Math.max(counts.copilot || 0, realtimeCopilot)
      const modeAverages = Object.fromEntries(Object.entries(MODE_AVERAGES).flatMap(([mode, config]) => {
        const value = average(history.filter((item) => item.mode === mode).slice(-config.window).map((item) => item.avg_score as number))
        return value === undefined ? [] : [[config.key, value]]
      }))
      const dimensions = history.filter((item) => item.dimension_scores && typeof item.dimension_scores === 'object').slice(-5)
      const dimensionKeys = new Set(dimensions.flatMap((item) => Object.keys(item.dimension_scores as Record<string, unknown>)))
      const dimensionScores = Object.fromEntries([...dimensionKeys].flatMap((key) => {
        const value = average(dimensions.map((item) => numeric((item.dimension_scores as Record<string, unknown>)[key])).filter((item): item is number => item !== undefined))
        return value === undefined ? [] : [[key, value]]
      }))
      return { stats: {
        total_sessions: rows.length + Math.max(0, copilotSessions - (counts.copilot || 0)), total_answers: totalAnswers,
        resume_sessions: counts.resume || 0, drill_sessions: counts.topic_drill || 0, job_prep_sessions: counts.jd_prep || 0,
        recording_sessions: counts.recording || 0, copilot_sessions: copilotSessions, score_history: history,
        ...modeAverages, ...(recent.length ? { avg_score: average(recent) } : {}), ...(Object.keys(dimensionScores).length ? { dimension_scores: dimensionScores } : {}),
      }, topic_counts: topics }
    } finally { database.close() }
  }

  async invalidateDerivedData(userId: string): Promise<void> {
    const database = new Database(this.path, { create: true })
    try {
      if (exists(database, 'memory_vectors')) database.query('DELETE FROM memory_vectors WHERE user_id = $userId').run({ $userId: userId })
      if (exists(database, 'question_embeddings')) database.query('DELETE FROM question_embeddings WHERE user_id = $userId').run({ $userId: userId })
      if (exists(database, 'personal_documents') && !(exists(database,'source_migrations') && database.query("SELECT 1 FROM source_migrations WHERE module='personal_agent'").get())) database.query("UPDATE personal_documents SET status = 'needs_reindex', chunk_count = 0, error = NULL, updated_at = CURRENT_TIMESTAMP WHERE user_id = $userId").run({ $userId: userId })
    } finally { database.close() }
  }
}
