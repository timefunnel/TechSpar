import { Database } from 'bun:sqlite'
import { AppError, assertJsonStructure, canonicalSyncJson, identifiedCopilotTurns, validatedCopilotSessionCheckpoint, type CopilotPrepRecord, type CopilotPrepListEntry, type CopilotRepository, type CopilotSessionState } from '@techspar/core'
import { SyncCopilotOutputSchema, type SyncCopilotOutput } from '@techspar/contracts'
import { initializeResultCandidates, preserveResultCandidate } from './result-candidates.ts'
import { initializeCopilotAnswerRequests, claimCopilotAnswer, failCopilotAnswer, acceptCopilotAnswer, copilotAnswerStatus } from './copilot-answer-requests.ts'
import { createHash } from 'node:crypto'

type PrepRow = Omit<CopilotPrepRecord, 'result'> & { result: string | null }
type SessionRow = Omit<CopilotSessionState, 'conversation'> & { conversation: string }
function json<T>(value: string | null | undefined, empty: T): T { if (value == null) return empty; try { return JSON.parse(value) as T } catch { throw new AppError('Copilot 数据 JSON 无效，原记录保留', 409, 'invalid_copilot_source') } }
function prep(row: PrepRow): CopilotPrepRecord { return { ...row, result: json<Record<string, unknown> | null>(row.result, null) } }
function session(row: SessionRow): CopilotSessionState { return { ...row, conversation: json(row.conversation, []) } }
export function validatedCopilotOutput(value: unknown): SyncCopilotOutput {
  assertJsonStructure(value)
  const output = SyncCopilotOutputSchema.parse(value)
  if (output.input_manifest && createHash('sha256').update(canonicalSyncJson(output.input_manifest)).digest('hex') !== output.input_manifest_hash) throw new AppError('Copilot 原输入清单 hash 不一致，原 SQL 保留', 409, 'invalid_copilot_source')
  return output
}

export function readCopilotOutputs(database: Database, userId: string, sessionId: string, allowLegacyAbsent = false): SyncCopilotOutput[] {
  if (!database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='copilot_session_outputs'").get()) {
    if (!allowLegacyAbsent) throw new AppError('Copilot 原成果表缺失，请检查数据库，原记录保留', 409, 'invalid_copilot_source')
    return [] // The historical SQL schema had no accepted-output table.
  }
  let bytes = 0
  return database.query<{ position: number; bytes: Uint8Array }, [string, string]>('SELECT position,CAST(content AS BLOB) AS bytes FROM copilot_session_outputs WHERE user_id=? AND session_id=? ORDER BY position').all(userId, sessionId).map((row, position) => {
    bytes += row.bytes.byteLength
    if (bytes > 50 * 1024 * 1024) throw new AppError('Copilot 原成果超过 checkpoint 50 MiB 上限，原 SQL 保留', 413, 'copilot_source_too_large')
    if (row.position !== position) throw new AppError('Copilot 原成果序列不连续，原 SQL 保留', 409, 'invalid_copilot_source')
    let value: unknown
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(row.bytes)) } catch { throw new AppError('Copilot 原成果 UTF-8 或 JSON 无效，原 SQL 保留', 409, 'invalid_copilot_source') }
    return validatedCopilotOutput(value)
  })
}
export function writeCopilotOutputs(database: Database, userId: string, sessionId: string, outputs: readonly SyncCopilotOutput[]): void {
  const prior = readCopilotOutputs(database, userId, sessionId)
  if (outputs.length < prior.length || prior.some((value, index) => canonicalSyncJson(value) !== canonicalSyncJson(outputs[index]!))) throw new AppError('已接受的 Copilot 成果不可覆盖或移除', 409, 'copilot_immutable_result')
  for (let position = prior.length; position < outputs.length; position++) {
    const output = validatedCopilotOutput(outputs[position]!)
    database.query('INSERT INTO copilot_session_outputs VALUES (?,?,?,?)').run(userId, sessionId, position, canonicalSyncJson(output))
    if (output.kind === 'answer') acceptCopilotAnswer(database, userId, sessionId, output.output_id, output.input_message_id)
  }
}

export function initializeCopilotBusinessSchema(database: Database): void {
    database.exec(`
      CREATE TABLE IF NOT EXISTS copilot_preps (
        prep_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, company TEXT DEFAULT '', position TEXT DEFAULT '', jd_text TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'running', progress TEXT DEFAULT '', error TEXT DEFAULT '', result TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_copilot_preps_user ON copilot_preps(user_id);
      CREATE TABLE IF NOT EXISTS copilot_realtime_sessions (
        session_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, prep_id TEXT NOT NULL, conversation TEXT NOT NULL DEFAULT '[]',
        last_node_id TEXT, turn_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_copilot_realtime_user ON copilot_realtime_sessions(user_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS copilot_session_outputs(user_id TEXT NOT NULL,session_id TEXT NOT NULL,position INTEGER NOT NULL,content TEXT NOT NULL,PRIMARY KEY(user_id,session_id,position));
    `)
    initializeResultCandidates(database)
    initializeCopilotAnswerRequests(database)
}

export class BunCopilotRepository implements CopilotRepository {
  private readonly sqlite: Database
  private readonly ownsDatabase: boolean
  constructor(source: string | Database) { this.ownsDatabase = typeof source === 'string'; this.sqlite = typeof source === 'string' ? new Database(source, { create: true }) : source; this.sqlite.exec('PRAGMA busy_timeout = 5000'); this.sqlite.exec('PRAGMA journal_mode = WAL') }
  initialize(): void { initializeCopilotBusinessSchema(this.sqlite) }
  async createPrep(input: { prepId: string; userId: string; company: string; position: string; jdText: string }): Promise<void> {
    this.preparePrep(input)
  }
  preparePrep(input: { prepId: string; userId: string; company: string; position: string; jdText: string }): undefined {
    this.sqlite.query("INSERT INTO copilot_preps (prep_id, user_id, company, position, jd_text, status, progress, error) VALUES ($id, $userId, $company, $position, $jd, 'running', '初始化中...', '')").run({ $id: input.prepId, $userId: input.userId, $company: input.company, $position: input.position, $jd: input.jdText })
    return undefined
  }
  async getPrep(prepId: string, userId: string): Promise<CopilotPrepRecord | undefined> { const row = this.sqlite.query<PrepRow, { $id: string; $userId: string }>('SELECT * FROM copilot_preps WHERE prep_id = $id AND user_id = $userId').get({ $id: prepId, $userId: userId }); return row ? prep(row) : undefined }
  async listPreps(userId: string): Promise<CopilotPrepListEntry[]> { return this.sqlite.query<CopilotPrepListEntry, [string]>('SELECT prep_id,user_id,company,position,status,progress,error,created_at,substr(jd_text,1,80) AS jd_excerpt FROM copilot_preps WHERE user_id=? ORDER BY created_at DESC,rowid DESC').all(userId) }
  async updatePrepProgress(prepId: string, userId: string, progress: string): Promise<void> { this.sqlite.query("UPDATE copilot_preps SET status = 'running', progress = $progress, error = '' WHERE prep_id = $id AND user_id = $userId").run({ $progress: progress, $id: prepId, $userId: userId }) }
  async completePrep(prepId: string, userId: string, result: Record<string, unknown>): Promise<void> { this.sqlite.query("UPDATE copilot_preps SET status = 'done', progress = '准备完成', error = '', result = $result WHERE prep_id = $id AND user_id = $userId").run({ $result: JSON.stringify(result), $id: prepId, $userId: userId }) }
  async failPrep(prepId: string, userId: string, error: string): Promise<void> { this.sqlite.query("UPDATE copilot_preps SET status = 'error', error = $error WHERE prep_id = $id AND user_id = $userId").run({ $error: error, $id: prepId, $userId: userId }) }
  async deletePrep(prepId: string, userId: string): Promise<boolean> { return this.sqlite.transaction(() => { this.sqlite.query('DELETE FROM copilot_session_outputs WHERE user_id=? AND session_id IN (SELECT session_id FROM copilot_realtime_sessions WHERE prep_id=? AND user_id=?)').run(userId, prepId, userId); this.sqlite.query('DELETE FROM copilot_realtime_sessions WHERE prep_id = $id AND user_id = $userId').run({ $id: prepId, $userId: userId }); return this.sqlite.query('DELETE FROM copilot_preps WHERE prep_id = $id AND user_id = $userId').run({ $id: prepId, $userId: userId }).changes > 0 })() }
  async loadSession(sessionId: string, userId: string): Promise<CopilotSessionState | undefined> { const row = this.sqlite.query<SessionRow, { $id: string; $userId: string }>('SELECT * FROM copilot_realtime_sessions WHERE session_id = $id AND user_id = $userId').get({ $id: sessionId, $userId: userId }); return row ? { ...session(row), outputs: readCopilotOutputs(this.sqlite, userId, sessionId) } : undefined }
  async listSessions(userId: string, prepId: string) {
    return this.sqlite.query<{ session_id: string; prep_id: string; created_at: string; updated_at: string; status: 'active' | 'stopped'; turn_count: number }, [string, string]>(
      'SELECT session_id,prep_id,created_at,updated_at,status,turn_count FROM copilot_realtime_sessions WHERE user_id=? AND prep_id=? ORDER BY updated_at DESC,session_id').all(userId, prepId).map(row => ({ ...row, read_only: false }))
  }
  prepareAnswer(input: Parameters<CopilotRepository['prepareAnswer']>[0]) {
    return claimCopilotAnswer(this.sqlite, input, () => {
      const row = this.sqlite.query<SessionRow, [string, string]>('SELECT * FROM copilot_realtime_sessions WHERE user_id=? AND session_id=?').get(input.userId, input.sessionId)
      const turn = row ? session(row).conversation.at(-1) : undefined
      if (turn?.role !== 'hr' || turn.message_id !== input.inputMessageId) throw new AppError('原回答输入已变化', 409, 'copilot_input_changed')
    })
  }
  failAnswer(input: Parameters<CopilotRepository['failAnswer']>[0]): void { failCopilotAnswer(this.sqlite, input) }
  answerStatus(userId: string, sessionId: string, requestId: string) { return copilotAnswerStatus(this.sqlite, userId, sessionId, requestId) }
  async saveSession(state: CopilotSessionState): Promise<void> {
    if (this.sqlite.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_migrations'").get() && this.sqlite.query("SELECT 1 FROM source_migrations WHERE module='copilot'").get()) throw new AppError('copilot_source_write_required', 503, 'legacy_copilot_writer_disabled')
    const turns = identifiedCopilotTurns(state.conversation), checkpoint = validatedCopilotSessionCheckpoint({ conversation: turns, outputs: state.outputs ?? readCopilotOutputs(this.sqlite, state.user_id, state.session_id), turn_count: state.turn_count, last_node_id: state.last_node_id ?? null })
    if (new TextEncoder().encode(canonicalSyncJson(checkpoint)).byteLength > 50 * 1024 * 1024) throw new AppError('Copilot checkpoint 超过 50 MiB，原内容保留', 413, 'copilot_source_too_large')
    this.sqlite.transaction(() => {
      const owner = this.sqlite.query<{ user_id: string }, { $id: string }>('SELECT user_id FROM copilot_realtime_sessions WHERE session_id = $id').get({ $id: state.session_id })
      if (owner && owner.user_id !== state.user_id) throw new Error('Copilot session belongs to another user')
      this.sqlite.query(`INSERT INTO copilot_realtime_sessions (session_id, user_id, prep_id, conversation, last_node_id, turn_count, status, created_at, updated_at)
      VALUES ($id, $userId, $prepId, $conversation, $lastNodeId, $turnCount, $status, $createdAt, $updatedAt)
      ON CONFLICT(session_id) DO UPDATE SET prep_id = excluded.prep_id, conversation = excluded.conversation, last_node_id = excluded.last_node_id, turn_count = excluded.turn_count, status = excluded.status, updated_at = excluded.updated_at
      WHERE copilot_realtime_sessions.user_id = excluded.user_id`).run({ $id: state.session_id, $userId: state.user_id, $prepId: state.prep_id, $conversation: JSON.stringify(turns), $lastNodeId: state.last_node_id || null, $turnCount: state.turn_count, $status: state.status, $createdAt: state.created_at, $updatedAt: state.updated_at })
      writeCopilotOutputs(this.sqlite, state.user_id, state.session_id, checkpoint.outputs)
    }).immediate()
    state.conversation = turns; state.outputs = checkpoint.outputs
  }
  async preserveRealtimeCandidate(input: Parameters<CopilotRepository['preserveRealtimeCandidate']>[0], reason: string): Promise<void> {
    preserveResultCandidate(this.sqlite, { account: input.userId, operation: `copilot_realtime:${input.sessionId}:${input.operationId}`, attempt: 1, owner: input.owner }, input.materials, reason, 2 * 1024 * 1024 * 1024, new Date().toISOString())
  }
  close(): void { if (this.ownsDatabase) this.sqlite.close() }
}
