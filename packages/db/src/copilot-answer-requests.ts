import type { Database } from 'bun:sqlite'
import { CopilotAnswerExecutionSchema as RowSchema } from '@techspar/contracts'
import { AppError, type CopilotAnswerRequest } from '@techspar/core'


export function initializeCopilotAnswerRequests(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS copilot_answer_requests(user_id TEXT NOT NULL,session_id TEXT NOT NULL,request_id TEXT NOT NULL,input_message_id TEXT NOT NULL,
    expected_revision TEXT NOT NULL,input_hash TEXT NOT NULL,owner TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(user_id,request_id));
    CREATE INDEX IF NOT EXISTS copilot_answer_active ON copilot_answer_requests(user_id,session_id,status);`)
}
export function claimCopilotAnswer(db: Database, input: CopilotAnswerRequest, validateInput: () => void): { claimed: boolean; status: 'running' | 'unknown' | 'error' | 'done' } {
  return db.transaction(() => {
    const raw = db.query<Record<string, unknown>, [string, string]>('SELECT * FROM copilot_answer_requests WHERE user_id=? AND request_id=?').get(input.userId, input.requestId)
    if (raw) {
      const row = RowSchema.parse(raw)
      if (row.session_id !== input.sessionId || row.input_message_id !== input.inputMessageId || row.expected_revision !== input.expectedRevision) throw new AppError('同一回答请求的原会话、输入或版本已变化', 409, 'copilot_request_conflict')
      return { claimed: false, status: row.status }
    }
    if (db.query("SELECT 1 FROM copilot_answer_requests WHERE user_id=? AND session_id=? AND status='running'").get(input.userId, input.sessionId)) throw new AppError('原会话仍有正在执行的回答，请先确认其结果', 409, 'copilot_answer_busy')
    validateInput()
    const at = new Date().toISOString(), row = RowSchema.parse({ user_id: input.userId, session_id: input.sessionId, request_id: input.requestId, input_message_id: input.inputMessageId,
      expected_revision: input.expectedRevision, input_hash: input.inputHash, owner: input.owner, status: 'running', created_at: at, updated_at: at })
    db.query('INSERT INTO copilot_answer_requests VALUES (?,?,?,?,?,?,?,?,?,?)').run(row.user_id, row.session_id, row.request_id, row.input_message_id, row.expected_revision, row.input_hash, row.owner, row.status, row.created_at, row.updated_at)
    return { claimed: true, status: 'running' as const }
  }).immediate()
}
export function acceptCopilotAnswer(db: Database, userId: string, sessionId: string, requestId: string, inputId: string): void {
  const raw = db.query<Record<string, unknown>, [string, string]>('SELECT * FROM copilot_answer_requests WHERE user_id=? AND request_id=?').get(userId, requestId)
  if (!raw) return // Pre-protocol accepted outputs have no execution record.
  const row = RowSchema.parse(raw)
  if (row.session_id !== sessionId || row.input_message_id !== inputId) throw new AppError('已接受回答与原执行输入不一致', 409, 'copilot_request_conflict')
  db.query("UPDATE copilot_answer_requests SET status='done',updated_at=? WHERE user_id=? AND request_id=?").run(new Date().toISOString(), userId, requestId)
}
export function failCopilotAnswer(db: Database, input: CopilotAnswerRequest): void {
  const raw = db.query<Record<string, unknown>, [string, string]>('SELECT * FROM copilot_answer_requests WHERE user_id=? AND request_id=?').get(input.userId, input.requestId)
  if (!raw) throw new AppError('原回答执行登记缺失', 409, 'copilot_request_missing')
  const row = RowSchema.parse(raw)
  if (row.owner !== input.owner || row.session_id !== input.sessionId || row.input_message_id !== input.inputMessageId) throw new AppError('原回答执行身份已变化', 409, 'copilot_request_conflict')
  if (row.status === 'running') db.query("UPDATE copilot_answer_requests SET status='error',updated_at=? WHERE user_id=? AND request_id=? AND owner=? AND status='running'").run(new Date().toISOString(), input.userId, input.requestId, input.owner)
}
export function copilotAnswerStatus(db: Database, userId: string, sessionId: string, requestId: string) {
  const raw = db.query<Record<string, unknown>, [string, string]>('SELECT * FROM copilot_answer_requests WHERE user_id=? AND request_id=?').get(userId, requestId)
  if (!raw) return { request_id: requestId, status: 'not_registered' as const }
  const row = RowSchema.parse(raw)
  if (row.session_id !== sessionId) throw new AppError('原执行请求属于另一会话', 409, 'copilot_request_conflict')
  return { request_id: requestId, input_message_id: row.input_message_id, status: row.status }
}
/** Called once before this host accepts connections; never retries unknown paid work. */
export function recoverCopilotAnswerRequests(db: Database): void {
  db.transaction(() => {
    for (const raw of db.query<Record<string, unknown>, []>('SELECT * FROM copilot_answer_requests').iterate()) RowSchema.parse(raw)
    db.query("UPDATE copilot_answer_requests SET status='unknown',updated_at=? WHERE status='running'").run(new Date().toISOString())
  }).immediate()
}
