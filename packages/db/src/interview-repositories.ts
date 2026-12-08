import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { AppError, assertJsonStructure, canonicalSyncJson } from '@techspar/core'
import { SyncResumeInterviewCheckpointSchema, SyncSessionMessageSchema, SyncValueSchema } from '@techspar/contracts'
import type { SessionSourceHooks } from './session-source-repository.ts'
import type { TaskSourceHooks } from './task-source-authority.ts'
import { requireRecoveryCapacity } from './recovery-capacity.ts'
import type {
  InterviewAnswer,
  DrillState,
  ResumeDrillPlan,
  InterviewMode,
  InterviewQuestion,
  InterviewSession,
  InterviewSessionRepository,
  JobPreparationResult,
  ResumeInterviewState,
  ResumeInterviewStateRepository,
  SessionStatus,
  SessionSummary,
  TaskRecord,
  TaskRepository,
  TaskLease,
  TaskSubmission,
  TaskStatus,
} from '@techspar/core'

type SessionRow = {
  session_id: string
  mode: InterviewMode
  topic: string | null
  meta: string | null
  questions: string | null
  transcript: string | null
  scores: string | null
  weak_points: string | null
  overall: string | null
  reference_answers: string | null
  review: string | null
  status: SessionStatus | null
  review_error: string | null
  user_id: string | null
  created_at: string | null
  updated_at: string | null
}

function json<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback
  try { return JSON.parse(value) as T } catch { return fallback }
}

function asSession(row: SessionRow): InterviewSession {
  return {
    session_id: row.session_id,
    mode: row.mode,
    topic: row.topic,
    meta: json(row.meta, {}),
    questions: json(row.questions, []),
    transcript: json(row.transcript, []),
    scores: json(row.scores, []),
    weak_points: json(row.weak_points, []),
    overall: json(row.overall, {}),
    reference_answers: json(row.reference_answers, {}),
    review: row.review,
    status: row.status || 'ended',
    review_error: row.review_error,
    user_id: row.user_id || '',
    created_at: row.created_at || '',
    updated_at: row.updated_at || '',
  }
}
function sessionSnapshot(value: InterviewSession): string {
  const { profile_extract_failed: _runtime, ...meta } = value.meta
  return canonicalSyncJson(SyncValueSchema.parse({ mode: value.mode, topic: value.topic, meta, questions: value.questions,
    transcript: value.transcript, scores: value.scores, weak_points: value.weak_points, overall: value.overall, reference_answers: value.reference_answers, review: value.review, status: value.status }))
}

export function initializeInterviewSchema(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS job_prep_operations (
      user_id TEXT NOT NULL, operation_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
      owner TEXT NOT NULL, session_id TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, operation_key)
    );
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      mode TEXT NOT NULL,
      topic TEXT,
      meta TEXT DEFAULT '{}',
      questions TEXT DEFAULT '[]',
      transcript TEXT DEFAULT '[]',
      scores TEXT DEFAULT '[]',
      weak_points TEXT DEFAULT '[]',
      overall TEXT DEFAULT '{}',
      reference_answers TEXT DEFAULT '{}',
      review TEXT,
      status TEXT DEFAULT 'ongoing',
      review_error TEXT,
      user_id TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user_created ON sessions(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_user_topic ON sessions(user_id, topic);
    CREATE TABLE IF NOT EXISTS resume_interview_state (
      session_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      state TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_resume_state_user ON resume_interview_state(user_id);
    CREATE TABLE IF NOT EXISTS resume_state_candidates(user_id TEXT NOT NULL,session_id TEXT NOT NULL,candidate_id TEXT NOT NULL,content TEXT NOT NULL,reason TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(user_id,session_id,candidate_id));
    CREATE TABLE IF NOT EXISTS job_prep_candidates(user_id TEXT NOT NULL,operation_key TEXT NOT NULL,owner TEXT NOT NULL,candidate_id TEXT NOT NULL,content TEXT NOT NULL,reason TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(user_id,operation_key,owner,candidate_id));
  `)
  const columns = new Set(database.query<{ name: string }, []>('PRAGMA table_info(sessions)').all().map((row) => row.name))
  const additions: Array<[string, string]> = [
    ['questions', "TEXT DEFAULT '[]'"], ['overall', "TEXT DEFAULT '{}'"], ['user_id', 'TEXT'],
    ['meta', "TEXT DEFAULT '{}'"], ['reference_answers', "TEXT DEFAULT '{}'"],
    ['status', "TEXT DEFAULT 'ongoing'"], ['review_error', 'TEXT'],
  ]
  for (const [name, definition] of additions) {
    if (!columns.has(name)) {
      database.exec(`ALTER TABLE sessions ADD COLUMN ${name} ${definition}`)
      if (name === 'status') database.exec("UPDATE sessions SET status = CASE WHEN review IS NOT NULL AND review != '' THEN 'reviewed' ELSE 'ended' END")
    }
  }
}

export class BunInterviewSessionRepository implements InterviewSessionRepository {
  private readonly sqlite: Database
  private readonly ownsDatabase: boolean

  constructor(source: string | Database, private readonly hooks?: SessionSourceHooks) {
    this.ownsDatabase = typeof source === 'string'
    this.sqlite = typeof source === 'string' ? new Database(source, { create: true }) : source
    this.sqlite.exec('PRAGMA journal_mode = WAL')
    this.sqlite.exec('PRAGMA busy_timeout = 5000')
  }

  initialize(): void { initializeInterviewSchema(this.sqlite) }
  private assertAccess(): void {
    if (!this.hooks && this.sqlite.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_migrations'").get() && this.sqlite.query("SELECT 1 FROM source_migrations WHERE module='interview_sessions'").get()) throw new AppError('会话源已迁移，旧 SQL writer 已禁用', 503, 'legacy_session_writer_disabled')
  }
  private writeMutation<T>(account: string, id: string, action: () => T, create = false, remove = false, clearReviewState = false): T { this.assertAccess(); return this.hooks ? this.hooks.mutate(account, id, action, create, remove, clearReviewState) : action() }
  private localMutation<T>(account: string, action: () => T, lease = false): T { this.assertAccess(); return this.hooks ? this.hooks.localMutation(account, action, lease) : action() }
  private present(row: SessionRow): InterviewSession { return this.hooks ? this.hooks.present(asSession(row)) : asSession(row) }

  async claimJobPrep(input: { userId: string; key: string; fingerprint: string; owner: string }) {
    return this.localMutation(input.userId, () => {
      return this.sqlite.transaction(() => {
        const row = this.sqlite.query<{ fingerprint: string; session_id: string | null; updated_at: number }, [string, string]>(
          'SELECT fingerprint, session_id, updated_at FROM job_prep_operations WHERE user_id = ? AND operation_key = ?',
        ).get(input.userId, input.key)
        if (row?.fingerprint !== undefined && row.fingerprint !== input.fingerprint) return { state: 'conflict' as const }
        if (row?.session_id) return { state: 'done' as const, sessionId: row.session_id }
        if (row && row.updated_at > Date.now() - 120_000) return { state: 'busy' as const }
        this.sqlite.query(`INSERT INTO job_prep_operations (user_id, operation_key, fingerprint, owner, updated_at)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, operation_key) DO UPDATE SET owner = excluded.owner, updated_at = excluded.updated_at`)
          .run(input.userId, input.key, input.fingerprint, input.owner, Date.now())
        return { state: 'claimed' as const }
      }).immediate()

    }, false)
  }

  async renewJobPrep(userId: string, key: string, owner: string): Promise<void> {
    return this.localMutation(userId, () => {
      if (this.sqlite.query('UPDATE job_prep_operations SET updated_at=? WHERE user_id=? AND operation_key=? AND owner=? AND session_id IS NULL AND updated_at>?').run(Date.now(), userId, key, owner, Date.now() - 120_000).changes !== 1)
        throw new AppError('备面生成的执行租约已失效，迟到结果不会提交', 409, 'job_prep_lease_lost')

    }, true)
  }

  async releaseJobPrep(userId: string, key: string, owner: string): Promise<void> {
    return this.localMutation(userId, () => {
      this.sqlite.query('DELETE FROM job_prep_operations WHERE user_id = ? AND operation_key = ? AND owner = ? AND session_id IS NULL').run(userId, key, owner)

    }, true)
  }

  async completeJobPrep(input: JobPreparationResult & { userId: string; key: string; owner: string }): Promise<boolean> {
    return this.writeMutation(input.userId, input.sessionId, () => {
      return this.sqlite.transaction(() => {
        const owned = this.sqlite.query('SELECT 1 FROM job_prep_operations WHERE user_id=? AND operation_key=? AND owner=? AND session_id IS NULL AND updated_at>?').get(input.userId, input.key, input.owner, Date.now() - 120_000)
        if (!owned) return false
        const status = input.questions.length ? 'ongoing' : 'prepared'
        if (input.existing) {
          const row = this.sqlite.query<SessionRow, [string, string]>('SELECT * FROM sessions WHERE session_id=? AND user_id=?').get(input.sessionId, input.userId)
          if (!input.expectedSession || !row || sessionSnapshot(this.present(row)) !== sessionSnapshot(input.expectedSession))
            throw new AppError('岗位方案在生成期间已变化，迟到题目未提交', 409, 'source_writer_fenced')
          const changed = this.sqlite.query(`UPDATE sessions SET questions = ?, status = ?, updated_at = CURRENT_TIMESTAMP
            WHERE session_id = ? AND user_id = ? AND mode = 'jd_prep' AND status = 'prepared'`)
            .run(JSON.stringify(input.questions), status, input.sessionId, input.userId).changes
          if (!changed) return false
        } else {
          this.sqlite.query(`INSERT INTO sessions (session_id, user_id, mode, meta, questions, status) VALUES (?, ?, 'jd_prep', ?, ?, ?)`)
            .run(input.sessionId, input.userId, JSON.stringify(input.meta), JSON.stringify(input.questions), status)
        }
        this.sqlite.query('UPDATE job_prep_operations SET session_id = ?, updated_at = ? WHERE user_id = ? AND operation_key = ? AND owner = ?')
          .run(input.sessionId, Date.now(), input.userId, input.key, input.owner)
        return true
      }).immediate()

    }, !input.existing)
  }
  async preserveJobPrepResult(userId: string, key: string, owner: string, input: unknown, result: JobPreparationResult, reason: string): Promise<string> {
    const { expectedSession: _expected, ...generated } = result
    assertJsonStructure({ input, result: generated })
    const content = canonicalSyncJson(SyncValueSchema.parse(JSON.parse(JSON.stringify({ input, result: generated })))), size = new TextEncoder().encode(content).byteLength
    const candidateId = createHash('sha256').update(content).digest('hex')
    this.sqlite.transaction(() => {
      if (this.sqlite.query('SELECT 1 FROM job_prep_candidates WHERE user_id=? AND operation_key=? AND owner=? AND candidate_id=?').get(userId, key, owner, candidateId)) return
      requireRecoveryCapacity(this.sqlite, userId, size, this.hooks?.storageByteLimit ?? 2 * 1024 * 1024 * 1024)
      this.sqlite.query('INSERT INTO job_prep_candidates VALUES (?,?,?,?,?,?,?)').run(userId, key, owner, candidateId, content, reason, new Date().toISOString())
    }).immediate()
    return candidateId
  }

  async create(input: { sessionId: string; userId: string; mode: InterviewMode; topic?: string; questions?: InterviewQuestion[]; meta?: Record<string, unknown>; status?: 'ongoing' | 'prepared' }): Promise<void> {
    return this.writeMutation(input.userId, input.sessionId, () => {
      this.sqlite.query(`INSERT INTO sessions (session_id, mode, topic, meta, questions, status, user_id) VALUES ($id, $mode, $topic, $meta, $questions, $status, $userId)`).run({
        $id: input.sessionId, $mode: input.mode, $topic: input.topic ?? null, $meta: JSON.stringify(input.meta || {}), $questions: JSON.stringify(input.questions || []), $status: input.status ?? 'ongoing', $userId: input.userId,
      })

    }, true)
  }

  async confirmResumeDrillPlan(input: { sessionId: string; userId: string; expectedRevision: number; plan: ResumeDrillPlan }): Promise<boolean> {
    return this.writeMutation(input.userId, input.sessionId, () => {
      return this.sqlite.transaction(() => {
        const row = this.sqlite.query<SessionRow, [string, string]>('SELECT * FROM sessions WHERE session_id = ? AND user_id = ?').get(input.sessionId, input.userId)
        if (!row || row.mode !== 'topic_drill' || row.status !== 'prepared') return false
        const meta = json<Record<string, unknown>>(row.meta, {})
        const plan = meta.resume_drill_plan as ResumeDrillPlan | undefined
        if (!plan || plan.confirmed || plan.revision !== input.expectedRevision || input.plan.revision !== input.expectedRevision + 1) return false
        meta.resume_drill_plan = input.plan
        return this.sqlite.query('UPDATE sessions SET meta = ?, updated_at = CURRENT_TIMESTAMP WHERE session_id = ? AND user_id = ?').run(JSON.stringify(meta), input.sessionId, input.userId).changes === 1
      }).immediate()

    })
  }
  async createResumeCheckpoint(input: { sessionId: string; userId: string; topic?: string; meta: Record<string, unknown>; state: ResumeInterviewState; opening: string }): Promise<void> {
    this.writeMutation(input.userId, input.sessionId, () => this.sqlite.transaction(() => {
      this.sqlite.query('INSERT INTO sessions(session_id,user_id,mode,topic,meta,transcript,status) VALUES (?,?,?, ?,?,?,?)').run(input.sessionId, input.userId, 'resume', input.topic ?? null, JSON.stringify(input.meta), JSON.stringify([{ role: 'assistant', content: input.opening, time: new Date().toISOString() }]), 'ongoing')
      this.sqlite.query('INSERT INTO resume_interview_state(session_id,user_id,state) VALUES (?,?,?)').run(input.sessionId, input.userId, JSON.stringify(input.state))
    }).immediate(), true)
  }

  async get(sessionId: string, userId: string): Promise<InterviewSession | undefined> {
    this.assertAccess()
    const row = this.sqlite.query<SessionRow, { $id: string; $userId: string }>('SELECT * FROM sessions WHERE session_id = $id AND user_id = $userId').get({ $id: sessionId, $userId: userId })
    return row ? this.present(row) : undefined
  }

  async drillSessions(userId: string, topic?: string): Promise<InterviewSession[]> {
    this.assertAccess()
    return this.sqlite.query<SessionRow, { $user: string; $topic: string | null }>(
      "SELECT * FROM sessions WHERE user_id = $user AND mode = 'topic_drill' AND ($topic IS NULL OR topic = $topic) ORDER BY created_at DESC, rowid DESC",
    ).all({ $user: userId, $topic: topic ?? null }).map(row => this.present(row))
  }

  async saveDrillState(input: { sessionId: string; userId: string; expectedRevision: number; state: DrillState; finished?: { review: string; scores: Array<Record<string, unknown>>; overall: Record<string, unknown>; transcript: import('@techspar/core').InterviewMessage[] } }): Promise<boolean> {
    return this.writeMutation(input.userId, input.sessionId, () => {
      return this.sqlite.transaction(() => {
        const row = this.sqlite.query<SessionRow, [string, string]>('SELECT * FROM sessions WHERE session_id = ? AND user_id = ?').get(input.sessionId, input.userId)
        if (!row || row.mode !== 'topic_drill' || (row.status !== 'ongoing' && row.status !== 'reviewed') || row.status === 'reviewed' && input.finished) return false
        const meta = json<Record<string, unknown>>(row.meta, {})
        const state = meta.drill_learning as DrillState | undefined
        if (state?.version !== 1 || state.revision !== input.expectedRevision || input.state.revision !== input.expectedRevision + 1) return false
        meta.drill_learning = input.state
        const final = input.finished
        // Compatibility projection for the existing history screen. Learning
        // state remains canonical and this projection is written atomically.
        const transcript = input.state.questions.flatMap(question => {
          const attempt = input.state.progress[question.id]?.attempt
          return attempt ? [{ role: 'assistant', content: question.question, time: attempt.at }, { role: 'user', content: attempt.answer, time: attempt.at }] : []
        })
        this.sqlite.query(`UPDATE sessions SET meta = ?, questions = ?, transcript = ?, scores = ?, overall = ?, review = ?, status = ?, updated_at = CURRENT_TIMESTAMP WHERE session_id = ? AND user_id = ?`).run(
          JSON.stringify(meta), JSON.stringify(input.state.questions), JSON.stringify(final ? final.transcript : transcript),
          final ? JSON.stringify(final.scores) : row.scores, final ? JSON.stringify(final.overall) : row.overall,
          final ? final.review : row.review, final ? 'reviewed' : row.status, input.sessionId, input.userId,
        )
        return true
      }).immediate()

    })
  }

  async appendMessage(sessionId: string, userId: string, role: 'user' | 'assistant', content: string): Promise<boolean> {
    return this.writeMutation(userId, sessionId, () => {
      const transaction = this.sqlite.transaction(() => {
        const row = this.sqlite.query<{ transcript: string | null }, { $id: string; $userId: string }>('SELECT transcript FROM sessions WHERE session_id = $id AND user_id = $userId').get({ $id: sessionId, $userId: userId })
        if (!row) return false
        const transcript = json<Array<Record<string, unknown>>>(row.transcript, [])
        transcript.push({ role, content, time: new Date().toISOString() })
        this.sqlite.query('UPDATE sessions SET transcript = $transcript, updated_at = CURRENT_TIMESTAMP WHERE session_id = $id AND user_id = $userId').run({ $transcript: JSON.stringify(transcript), $id: sessionId, $userId: userId })
        return true
      })
      return transaction()

    })
  }

  async saveQuestions(sessionId: string, userId: string, questions: InterviewQuestion[]): Promise<boolean> {
    return this.writeMutation(userId, sessionId, () => {
      return this.sqlite.query('UPDATE sessions SET questions = $questions, updated_at = CURRENT_TIMESTAMP WHERE session_id = $id AND user_id = $userId').run({ $questions: JSON.stringify(questions), $id: sessionId, $userId: userId }).changes > 0

    })
  }

  async saveAnswers(sessionId: string, userId: string, answers: InterviewAnswer[]): Promise<boolean> {
    return this.writeMutation(userId, sessionId, () => this.sqlite.transaction(() => this.replaceAnswers(sessionId, userId, answers)).immediate())
  }
  private replaceAnswers(sessionId: string, userId: string, answers: InterviewAnswer[]): boolean {
    const row = this.sqlite.query<{ questions: string | null }, [string, string]>('SELECT questions FROM sessions WHERE session_id=? AND user_id=?').get(sessionId, userId)
    if (!row) return false
    const questions = json<InterviewQuestion[]>(row.questions, [])
    const answerMap = new Map(answers.map(answer => [String(answer.question_id), answer.answer])), now = new Date().toISOString()
    const transcript = questions.flatMap(question => {
      const answer = answerMap.get(String(question.id)) || ''
      return [{ role: 'assistant', content: question.question, time: now }, ...(answer ? [{ role: 'user', content: answer, time: now }] : [])]
    })
    this.sqlite.query('UPDATE sessions SET transcript=?,updated_at=CURRENT_TIMESTAMP WHERE session_id=? AND user_id=?').run(JSON.stringify(transcript), sessionId, userId)
    return true
  }

  async updateStatus(sessionId: string, userId: string, status: SessionStatus, options?: { reviewError?: string; clearError?: boolean }): Promise<boolean> {
    return this.writeMutation(userId, sessionId, () => {
      return this.setStatus(sessionId, userId, status, options)
    }, false, false, status !== 'reviewing' && status !== 'review_failed')
  }
  private setStatus(sessionId: string, userId: string, status: SessionStatus, options?: { reviewError?: string; clearError?: boolean }): boolean {
    const reviewError = options?.clearError ? null : options?.reviewError
    const result = reviewError !== undefined || options?.clearError
      ? this.sqlite.query('UPDATE sessions SET status=?,review_error=?,updated_at=CURRENT_TIMESTAMP WHERE session_id=? AND user_id=?').run(status, reviewError ?? null, sessionId, userId)
      : this.sqlite.query('UPDATE sessions SET status=?,updated_at=CURRENT_TIMESTAMP WHERE session_id=? AND user_id=?').run(status, sessionId, userId)
    return result.changes > 0
  }
  prepareReview(session: InterviewSession, answers?: InterviewAnswer[]): undefined {
    this.assertAccess()
    this.sqlite.transaction(() => {
      this.writeMutation(session.user_id, session.session_id, () => {
        const row = this.sqlite.query<SessionRow, [string, string]>('SELECT * FROM sessions WHERE session_id=? AND user_id=?').get(session.session_id, session.user_id)
        if (!row || sessionSnapshot(this.present(row)) !== sessionSnapshot(session)) throw new AppError('会话内容或状态已变化，复盘任务未登记，请重新加载后确认', 409, 'source_writer_fenced')
        if (answers && !this.replaceAnswers(session.session_id, session.user_id, answers)) throw new AppError('会话已删除，回答未保存', 404, 'session_source_deleted')
        if (session.status === 'ongoing') this.setStatus(session.session_id, session.user_id, 'ended')
      }, false, false, session.status === 'ongoing')
      this.writeMutation(session.user_id, session.session_id, () => {
        if (!this.setStatus(session.session_id, session.user_id, 'reviewing', { clearError: true })) throw new AppError('会话已删除，复盘任务未登记', 404, 'session_source_deleted')
      })
    }).immediate()
    return undefined
  }

  async saveReview(input: { sessionId: string; userId: string; review: string; scores?: Array<Record<string, unknown>>; weakPoints?: unknown[]; overall?: Record<string, unknown> }): Promise<boolean> {
    return this.writeMutation(input.userId, input.sessionId, () => {
      return this.sqlite.query(`UPDATE sessions SET review = $review, scores = $scores, weak_points = $weakPoints, overall = $overall, status = 'reviewed', review_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE session_id = $id AND user_id = $userId`).run({
        $review: input.review, $scores: JSON.stringify(input.scores || []), $weakPoints: JSON.stringify(input.weakPoints || []), $overall: JSON.stringify(input.overall || {}), $id: input.sessionId, $userId: input.userId,
      }).changes > 0

    })
  }

  async updateMeta(sessionId: string, userId: string, patch: Record<string, unknown>): Promise<boolean> {
    return this.writeMutation(userId, sessionId, () => {
      const transaction = this.sqlite.transaction(() => {
        const row = this.sqlite.query<{ meta: string | null }, { $id: string; $userId: string }>('SELECT meta FROM sessions WHERE session_id = $id AND user_id = $userId').get({ $id: sessionId, $userId: userId })
        if (!row) return false
        const before = json<Record<string, unknown>>(row.meta, {})
        const after = { ...before, ...patch }
        if (JSON.stringify(before) === JSON.stringify(after)) return false
        this.sqlite.query('UPDATE sessions SET meta = $meta, updated_at = CURRENT_TIMESTAMP WHERE session_id = $id AND user_id = $userId').run({ $meta: JSON.stringify(after), $id: sessionId, $userId: userId })
        return true
      })
      return transaction()

    })
  }

  async saveReferenceAnswer(sessionId: string, userId: string, questionId: string, answer: string): Promise<boolean> {
    return this.writeMutation(userId, sessionId, () => {
      const transaction = this.sqlite.transaction(() => {
        const row = this.sqlite.query<{ reference_answers: string | null }, { $id: string; $userId: string }>('SELECT reference_answers FROM sessions WHERE session_id = $id AND user_id = $userId').get({ $id: sessionId, $userId: userId })
        if (!row) return false
        const references = json<Record<string, string>>(row.reference_answers, {})
        references[questionId] = answer
        this.sqlite.query('UPDATE sessions SET reference_answers = $references, updated_at = CURRENT_TIMESTAMP WHERE session_id = $id AND user_id = $userId').run({ $references: JSON.stringify(references), $id: sessionId, $userId: userId })
        return true
      })
      return transaction()

    })
  }

  async list(input: { userId: string; limit: number; offset: number; mode?: InterviewMode; topic?: string }): Promise<{ items: SessionSummary[]; total: number }> {
    this.assertAccess()
    const conditions = ["user_id = $userId", "(status != 'ongoing' OR transcript != '[]' OR (mode = 'jd_prep' AND questions != '[]'))"]
    if (input.mode) conditions.push('mode = $mode')
    if (input.topic) conditions.push('topic = $topic')
    const where = conditions.join(' AND ')
    const params = { $userId: input.userId, $mode: input.mode ?? null, $topic: input.topic ?? null, $limit: input.limit, $offset: input.offset }
    const total = this.sqlite.query<{ total: number }, typeof params>(`SELECT COUNT(*) AS total FROM sessions WHERE ${where}`).get(params)?.total || 0
    const rows = this.sqlite.query<Pick<SessionRow, 'session_id' | 'mode' | 'topic' | 'meta' | 'created_at' | 'overall' | 'status' | 'review_error'>, typeof params>(`SELECT session_id, mode, topic, meta, created_at, overall, status, review_error FROM sessions WHERE ${where} ORDER BY created_at DESC, rowid DESC LIMIT $limit OFFSET $offset`).all(params)
    return { items: rows.map((row) => {
      const meta = json<Record<string, unknown>>(row.meta, {})
      delete meta.source_transcript
      const overall = json<Record<string, unknown>>(row.overall, {})
      const summary: SessionSummary = { session_id: row.session_id, mode: row.mode, topic: row.topic, meta, created_at: row.created_at || '', avg_score: typeof overall.avg_score === 'number' ? overall.avg_score : null, status: row.status || 'ended', review_error: row.review_error }
      return this.hooks ? this.hooks.presentSummary(input.userId, summary) : summary
    }), total }
  }

  async delete(sessionId: string, userId: string): Promise<boolean> {
    return this.writeMutation(userId, sessionId, () => {
      const transaction = this.sqlite.transaction(() => {
        this.sqlite.query('DELETE FROM resume_interview_state WHERE session_id = $id AND user_id = $userId').run({ $id: sessionId, $userId: userId })
        const hasTasks = this.sqlite.query<{ present: number }, []>("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get()
        if (hasTasks) this.sqlite.query('DELETE FROM tasks WHERE task_id = $id AND user_id = $userId').run({ $id: sessionId, $userId: userId })
        return this.sqlite.query('DELETE FROM sessions WHERE session_id = $id AND user_id = $userId').run({ $id: sessionId, $userId: userId }).changes > 0
      })
      return transaction()

    }, false, true)
  }

  async topics(userId: string): Promise<string[]> {
    this.assertAccess()
    return this.sqlite.query<{ topic: string }, { $userId: string }>("SELECT DISTINCT topic FROM sessions WHERE topic IS NOT NULL AND status = 'reviewed' AND user_id = $userId ORDER BY topic").all({ $userId: userId }).map((row) => row.topic)
  }

  async recentQuestions(userId: string, topic: string, options?: { sessionLimit?: number; maxQuestions?: number }): Promise<string[]> {
    this.assertAccess()
    const rows = this.sqlite.query<{ session_id: string; questions: string | null }, { $userId: string; $topic: string; $limit: number }>('SELECT session_id,questions FROM sessions WHERE topic = $topic AND user_id = $userId ORDER BY created_at DESC, rowid DESC LIMIT $limit').all({ $userId: userId, $topic: topic, $limit: options?.sessionLimit ?? 5 })
    if (this.hooks) for (const row of rows) this.hooks.verify(userId, row.session_id)
    const output = rows.reverse().flatMap((row) => json<InterviewQuestion[]>(row.questions, []).map((question) => question.question).filter(Boolean))
    return output.slice(-(options?.maxQuestions ?? 20))
  }

  async reviewedByTopic(userId: string, topic: string, limit = 50): Promise<InterviewSession[]> {
    this.assertAccess()
    const rows = this.sqlite.query<SessionRow, { $userId: string; $topic: string; $limit: number }>("SELECT * FROM sessions WHERE topic = $topic AND user_id = $userId AND status = 'reviewed' ORDER BY created_at ASC LIMIT $limit").all({ $userId: userId, $topic: topic, $limit: limit })
    return rows.map(row => this.present(row))
  }

  async expireStaleReviewing(userId?: string, maxAgeSeconds = 300): Promise<number> {
    this.assertAccess()
    if (this.hooks) return this.hooks.expireReviewing(userId, maxAgeSeconds)
    const threshold = new Date(Date.now() - maxAgeSeconds * 1000).toISOString().replace('T', ' ').slice(0, 19)
    const result = userId
      ? this.sqlite.query("UPDATE sessions SET status = 'review_failed', review_error = '复盘生成超时，请重新生成', updated_at = CURRENT_TIMESTAMP WHERE status = 'reviewing' AND updated_at < $threshold AND user_id = $userId").run({ $threshold: threshold, $userId: userId })
      : this.sqlite.query("UPDATE sessions SET status = 'review_failed', review_error = '服务重启导致复盘中断，请重新生成', updated_at = CURRENT_TIMESTAMP WHERE status = 'reviewing'").run()
    return result.changes
  }

  close(): void { if (this.ownsDatabase) this.sqlite.close() }
}

const storedMessageSchema = SyncSessionMessageSchema.partial({ message_id: true, parent_message_id: true })
const storedResumeStateSchema = SyncResumeInterviewCheckpointSchema.extend({ messages: storedMessageSchema.array() })
function readResumeState(content: string): ResumeInterviewState {
  let value: unknown
  try { value = JSON.parse(content) } catch { throw new AppError('已保存的面试恢复状态 JSON 损坏，原记录保留', 409, 'invalid_resume_checkpoint') }
  assertJsonStructure(value)
  const parsed = storedResumeStateSchema.safeParse(value)
  if (!parsed.success) throw new AppError('已保存的面试恢复状态结构损坏，原记录保留', 409, 'invalid_resume_checkpoint')
  return parsed.data
}
function readResumeTranscript(content: string | null): ResumeInterviewState['messages'] {
  let value: unknown
  try { value = content === null ? [] : JSON.parse(content) } catch { throw new AppError('已保存的面试消息 JSON 损坏，原记录保留', 409, 'invalid_resume_checkpoint') }
  assertJsonStructure(value)
  const parsed = storedMessageSchema.array().safeParse(value)
  if (!parsed.success) throw new AppError('已保存的面试消息结构损坏，原记录保留', 409, 'invalid_resume_checkpoint')
  return parsed.data
}
const resumeFingerprint = (state: ResumeInterviewState) => createHash('sha256').update(canonicalSyncJson(SyncValueSchema.parse(state))).digest('hex')
const isMessagePrefix = (prefix: ResumeInterviewState['messages'], messages: ResumeInterviewState['messages']) => prefix.length <= messages.length && prefix.every((message, index) => message.role === messages[index]?.role && message.content === messages[index]?.content)

export class BunResumeInterviewStateRepository implements ResumeInterviewStateRepository {
  private readonly sqlite: Database
  private readonly ownsDatabase: boolean
  constructor(source: string | Database, private readonly hooks?: SessionSourceHooks) { this.ownsDatabase = typeof source === 'string'; this.sqlite = typeof source === 'string' ? new Database(source, { create: true }) : source; this.sqlite.exec('PRAGMA journal_mode = WAL'); this.sqlite.exec('PRAGMA busy_timeout = 5000') }
  private assertAccess(): void {
    if (!this.hooks && this.sqlite.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_migrations'").get() && this.sqlite.query("SELECT 1 FROM source_migrations WHERE module='interview_sessions'").get()) throw new AppError('会话源已迁移，旧恢复状态 writer 已禁用', 503, 'legacy_session_writer_disabled')
  }
  initialize(): void { initializeInterviewSchema(this.sqlite) }
  async load(sessionId: string, userId: string): Promise<ResumeInterviewState | undefined> {
    this.assertAccess(); if (this.hooks) this.hooks.verify(userId, sessionId)
    const row = this.sqlite.query<{ state: string }, { $id: string; $userId: string }>('SELECT state FROM resume_interview_state WHERE session_id = $id AND user_id = $userId').get({ $id: sessionId, $userId: userId })
    if (!row) return undefined
    const parsed = readResumeState(row.state)
    if (!this.hooks) return parsed
    const session = this.sqlite.query<{ transcript: string | null }, [string, string]>('SELECT transcript FROM sessions WHERE session_id=? AND user_id=?').get(sessionId, userId)
    if (!session) throw new AppError('面试恢复点缺少父会话，原记录保留', 409, 'invalid_resume_checkpoint')
    const transcript = readResumeTranscript(session.transcript)
    if (!isMessagePrefix(parsed.messages, transcript) || transcript.slice(parsed.messages.length).some(message => message.role !== 'user'))
      throw new AppError('面试恢复点与已保存消息不一致，请检查原材料', 409, 'invalid_resume_checkpoint')
    // Failed provider calls leave durable user input beyond the last completed state.
    return { ...parsed, messages: transcript, source_base_hash: resumeFingerprint(parsed) }
  }
  async save(sessionId: string, userId: string, state: ResumeInterviewState): Promise<void> {
    this.assertAccess()
    const { source_base_hash: baseHash, ...persisted } = state
    assertJsonStructure(persisted)
    if (!storedResumeStateSchema.safeParse(persisted).success) throw new AppError('面试恢复状态结构无效，原记录保留', 422, 'invalid_resume_checkpoint')
    const save = () => this.sqlite.transaction(() => {
      const owner = this.sqlite.query<{ user_id: string; state: string }, { $id: string }>('SELECT user_id,state FROM resume_interview_state WHERE session_id = $id').get({ $id: sessionId })
      if (owner && owner.user_id !== userId) throw new Error('Resume interview state belongs to another user')
      let previous: ResumeInterviewState | undefined
      if (owner) {
        previous = readResumeState(owner.state)
        if (this.hooks && !baseHash || baseHash && resumeFingerprint(previous) !== baseHash)
          throw new AppError('面试恢复点已被其他操作更新，迟到结果未覆盖当前记录', 409, 'source_writer_fenced')
        if (previous.is_finished && !state.is_finished || !isMessagePrefix(previous.messages, state.messages))
          throw new AppError('面试恢复点已被其他操作推进，迟到结果未覆盖当前记录', 409, 'source_writer_fenced')
      }
      const session = this.sqlite.query<{ transcript: string | null }, [string, string]>('SELECT transcript FROM sessions WHERE session_id=? AND user_id=?').get(sessionId, userId)
      if (session) {
        const transcript = readResumeTranscript(session.transcript)
        if (!isMessagePrefix(transcript, state.messages)) throw new AppError('面试输入已被其他操作更新，迟到结果未覆盖当前记录', 409, 'source_writer_fenced')
        const additions = state.messages.slice(transcript.length)
        if (previous && additions.some(message => message.role !== 'assistant')) throw new AppError('面试输入尚未保存，恢复点未提交', 409, 'source_writer_fenced')
        for (const message of additions) transcript.push({ ...message, time: message.time ?? new Date().toISOString(),
          ...(this.hooks ? { message_id: crypto.randomUUID(), parent_message_id: transcript.at(-1)?.message_id ?? null } : {}) })
        persisted.messages = transcript
        this.sqlite.query('UPDATE sessions SET transcript=?,updated_at=CURRENT_TIMESTAMP WHERE session_id=? AND user_id=?').run(JSON.stringify(transcript), sessionId, userId)
      }
      this.sqlite.query(`INSERT INTO resume_interview_state (session_id, user_id, state, updated_at) VALUES ($id, $userId, $state, CURRENT_TIMESTAMP) ON CONFLICT(session_id) DO UPDATE SET state = excluded.state, updated_at = CURRENT_TIMESTAMP`).run({ $id: sessionId, $userId: userId, $state: JSON.stringify(persisted) })
    }).immediate()
    try { if (this.hooks) this.hooks.mutate(userId, sessionId, save); else save() }
    catch (error) {
      if (!(error instanceof AppError) || !error.code || !['source_writer_fenced', 'session_source_deleted', 'session_read_only', 'source_writer_revoked', 'quota_exceeded', 'sync_bootstrap_in_progress'].includes(error.code)) throw error
      assertJsonStructure(state)
      const content = canonicalSyncJson(SyncValueSchema.parse(persisted)), size = new TextEncoder().encode(content).byteLength
      const candidateId = crypto.randomUUID()
      this.sqlite.transaction(() => {
        requireRecoveryCapacity(this.sqlite, userId, size, this.hooks?.storageByteLimit ?? 2 * 1024 * 1024 * 1024)
        this.sqlite.query('INSERT INTO resume_state_candidates VALUES (?,?,?,?,?,?)').run(userId, sessionId, candidateId, content, error.code!, new Date().toISOString())
      }).immediate()
      throw new AppError(`${error.message}；模型结果已保全为只读恢复材料`, error.status, error.code, { candidate_id: candidateId })
    }
  }
  async delete(sessionId: string, userId: string): Promise<void> { this.assertAccess(); const remove = () => { this.sqlite.query('DELETE FROM resume_interview_state WHERE session_id = $id AND user_id = $userId').run({ $id: sessionId, $userId: userId }) }; if (this.hooks) this.hooks.mutate(userId, sessionId, remove); else remove() }
  close(): void { if (this.ownsDatabase) this.sqlite.close() }
}

type TaskRow = { task_id: string; user_id: string; type: string; status: TaskStatus; payload: string; result: string | null; error: string | null; attempts: number; lease_owner: string | null; lease_expires_at: string | null; created_at: string; updated_at: string; payload_bytes: Uint8Array; result_bytes: Uint8Array | null }
const taskColumns = '*,CAST(payload AS BLOB) AS payload_bytes,CAST(result AS BLOB) AS result_bytes'
function taskObject(bytes: Uint8Array, label: string): Record<string, unknown> {
  let value: string
  try { value = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new AppError(`任务${label} UTF-8 损坏，原记录保留`, 409, 'invalid_task_record') }
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch { throw new AppError(`任务${label} JSON 损坏，原记录保留`, 409, 'invalid_task_record') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AppError(`任务${label}必须是对象，原记录保留`, 409, 'invalid_task_record')
  assertJsonStructure(parsed)
  return parsed as Record<string, unknown>
}
function asTask(row: TaskRow): TaskRecord { const { payload_bytes, result_bytes, ...record } = row; return { ...record, payload: taskObject(payload_bytes, '输入'), result: result_bytes === null ? null : taskObject(result_bytes, '结果') } }

export class BunTaskRepository implements TaskRepository {
  private readonly sqlite: Database
  private readonly ownsDatabase: boolean
  constructor(source: string | Database, private readonly clock: () => Date = () => new Date(), private readonly hooks?: TaskSourceHooks) { this.ownsDatabase = typeof source === 'string'; this.sqlite = typeof source === 'string' ? new Database(source, { create: true }) : source; this.sqlite.exec('PRAGMA journal_mode = WAL'); this.sqlite.exec('PRAGMA busy_timeout = 5000') }
  initialize(): void {
    this.sqlite.exec(`CREATE TABLE IF NOT EXISTS tasks (task_id TEXT NOT NULL, user_id TEXT NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', payload TEXT NOT NULL DEFAULT '{}', result TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_expires_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (task_id, user_id)); CREATE INDEX IF NOT EXISTS idx_tasks_recoverable ON tasks(status, updated_at);`)
    const columns = new Set(this.sqlite.query<{ name: string }, []>('PRAGMA table_info(tasks)').all().map((row) => row.name))
    const additions: Array<[string, string]> = [['lease_owner', 'TEXT'], ['lease_expires_at', 'TEXT']]
    for (const [name, definition] of additions) {
      if (columns.has(name)) continue
      try { this.sqlite.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${definition}`) } catch (error) {
        const addedByAnotherInstance = this.sqlite.query<{ name: string }, []>('PRAGMA table_info(tasks)').all().some((row) => row.name === name)
        if (!addedByAnotherInstance) throw error
      }
    }
    this.sqlite.exec('CREATE INDEX IF NOT EXISTS idx_tasks_lease ON tasks(status, lease_expires_at)')
    this.sqlite.exec(`CREATE TABLE IF NOT EXISTS task_result_candidates(user_id TEXT NOT NULL,task_id TEXT NOT NULL,attempt INTEGER NOT NULL,owner TEXT NOT NULL,hash TEXT NOT NULL,result TEXT NOT NULL,reason TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(user_id,task_id,attempt,owner,hash));`)
  }
  async upsert(input: TaskSubmission): Promise<TaskRecord> {
    if (!this.hooks && this.sqlite.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_migrations'").get() && this.sqlite.query("SELECT 1 FROM source_migrations WHERE module='interview_sessions'").get()) throw new AppError('会话源已迁移，旧任务登记 writer 已禁用', 503, 'legacy_task_writer_disabled')
    const now = this.clock().toISOString()
    if (input.reuseExisting && input.retryAttempt !== undefined || input.retryAttempt !== undefined && (!Number.isSafeInteger(input.retryAttempt) || input.retryAttempt < 0)) throw new AppError('任务提交策略无效', 422, 'invalid_task_submission')
    assertJsonStructure(input.payload)
    const write = () => {
      if (input.reuseExisting || input.retryAttempt !== undefined) {
        const row = this.sqlite.query<TaskRow, [string, string]>(`SELECT ${taskColumns} FROM tasks WHERE task_id=? AND user_id=?`).get(input.taskId, input.userId)
        const existing = row ? asTask(row) : undefined
        if (existing && existing.type === input.type && canonicalSyncJson(SyncValueSchema.parse(existing.payload)) === canonicalSyncJson(SyncValueSchema.parse(input.payload))) return false
        if (input.reuseExisting && existing) throw new AppError('同一请求身份的输入已变化，原任务保留', 409, 'task_request_conflict')
        if (input.retryAttempt !== undefined && (!existing || existing.type !== input.type || existing.status !== 'error' || existing.attempts !== input.retryAttempt)) throw new AppError('原任务状态已变化，请刷新后确认重试', 409, 'task_retry_conflict')
      }
      const written = this.sqlite.query(`INSERT INTO tasks (task_id, user_id, type, status, payload, result, error, attempts, lease_owner, lease_expires_at, updated_at) VALUES ($id, $userId, $type, 'pending', $payload, NULL, NULL, 0, NULL, NULL, CURRENT_TIMESTAMP) ON CONFLICT(task_id, user_id) DO UPDATE SET type = excluded.type, status = 'pending', payload = excluded.payload, result = NULL, error = NULL, attempts = CASE WHEN $retry THEN tasks.attempts ELSE 0 END, lease_owner = NULL, lease_expires_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE tasks.status != 'running' OR tasks.lease_expires_at IS NULL OR tasks.lease_expires_at <= $now`).run({ $id: input.taskId, $userId: input.userId, $type: input.type, $payload: JSON.stringify(input.payload), $now: now, $retry: input.retryAttempt === undefined ? 0 : 1 }).changes > 0
      if (input.prepareSource) {
        if (!written) throw new AppError('任务仍在运行，新的源提交未应用，请刷新后确认', 409, 'task_already_running')
        const prepared: unknown = input.prepareSource()
        if (prepared !== undefined) throw new AppError('任务源提交必须是同步事务操作，登记已回滚', 500, 'invalid_task_source_transaction')
      }
      return written
    }
    if (this.hooks) this.hooks.register(input, write); else this.sqlite.transaction(write).immediate()
    return (await this.get(input.taskId, input.userId))!
  }
  async get(taskId: string, userId: string): Promise<TaskRecord | undefined> {
    const row = this.sqlite.query<TaskRow, { $id: string; $userId: string }>(`SELECT ${taskColumns} FROM tasks WHERE task_id = $id AND user_id = $userId`).get({ $id: taskId, $userId: userId })
    return row ? asTask(row) : undefined
  }
  async claim(taskId: string, userId: string, lease: TaskLease): Promise<TaskRecord | undefined> {
    if (!lease.owner.trim() || !Number.isFinite(lease.durationMs) || lease.durationMs <= 0) throw new Error('Invalid task lease')
    const now = this.clock()
    return this.sqlite.transaction(() => {
      const row = this.sqlite.query<TaskRow, { $id: string; $userId: string; $owner: string; $now: string; $expiresAt: string }>(`UPDATE tasks SET status = 'running', attempts = attempts + 1, error = NULL, lease_owner = $owner, lease_expires_at = $expiresAt, updated_at = CURRENT_TIMESTAMP WHERE task_id = $id AND user_id = $userId AND (status = 'pending' OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= $now))) RETURNING ${taskColumns}`).get({ $id: taskId, $userId: userId, $owner: lease.owner, $now: now.toISOString(), $expiresAt: new Date(now.getTime() + lease.durationMs).toISOString() })
      return row ? asTask(row) : undefined
    }).immediate()
  }
  async renew(taskId: string, userId: string, lease: TaskLease): Promise<boolean> {
    if (!lease.owner.trim() || !Number.isFinite(lease.durationMs) || lease.durationMs <= 0) throw new Error('Invalid task lease')
    const now = this.clock(); const expiresAt = new Date(now.getTime() + lease.durationMs).toISOString()
    return this.sqlite.query("UPDATE tasks SET lease_expires_at = $expiresAt, updated_at = CURRENT_TIMESTAMP WHERE task_id = $id AND user_id = $userId AND status = 'running' AND lease_owner = $owner AND lease_expires_at > $now").run({ $expiresAt: expiresAt, $now: now.toISOString(), $id: taskId, $userId: userId, $owner: lease.owner }).changes > 0
  }
  async complete(taskId: string, userId: string, owner: string, result: Record<string, unknown> = {}): Promise<boolean> {
    return this.sqlite.query("UPDATE tasks SET status = 'done', result = $result, error = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE task_id = $id AND user_id = $userId AND status = 'running' AND lease_owner = $owner AND lease_expires_at > $now").run({ $result: JSON.stringify(result), $now: this.clock().toISOString(), $id: taskId, $userId: userId, $owner: owner }).changes > 0
  }
  async fail(taskId: string, userId: string, owner: string, error: string): Promise<boolean> {
    return this.sqlite.query("UPDATE tasks SET status = 'error', error = $error, lease_owner = NULL, lease_expires_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE task_id = $id AND user_id = $userId AND status = 'running' AND lease_owner = $owner AND lease_expires_at > $now").run({ $error: error, $now: this.clock().toISOString(), $id: taskId, $userId: userId, $owner: owner }).changes > 0
  }
  async recoverable(): Promise<TaskRecord[]> {
    return this.sqlite.query<TaskRow, { $now: string }>(`SELECT ${taskColumns} FROM tasks WHERE status = 'pending' OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= $now)) ORDER BY created_at ASC`).all({ $now: this.clock().toISOString() }).map(asTask)
  }
  ownsLease(taskId: string, userId: string, owner: string, attempt: number): boolean {
    return Boolean(this.sqlite.query("SELECT 1 FROM tasks WHERE task_id=? AND user_id=? AND status='running' AND lease_owner=? AND attempts=? AND lease_expires_at>?").get(taskId, userId, owner, attempt, this.clock().toISOString()))
  }
  async interrupt(task: TaskRecord, reason: string): Promise<boolean> {
    return this.sqlite.query("UPDATE tasks SET status='error',error=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE task_id=? AND user_id=? AND status='running' AND attempts=? AND lease_owner IS ?").run(reason.slice(0, 500), task.task_id, task.user_id, task.attempts, task.lease_owner ?? null).changes === 1
  }
  async preserveCandidate(task: TaskRecord, result: Record<string, unknown>, reason: string): Promise<void> {
    assertJsonStructure(result)
    const content = canonicalSyncJson(SyncValueSchema.parse(result))
    const hash = createHash('sha256').update(content).digest('hex')
    this.sqlite.transaction(() => {
      if (this.sqlite.query('SELECT 1 FROM task_result_candidates WHERE user_id=? AND task_id=? AND attempt=? AND owner=? AND hash=?').get(task.user_id, task.task_id, task.attempts, task.lease_owner ?? '', hash)) return
      requireRecoveryCapacity(this.sqlite, task.user_id, new TextEncoder().encode(content).byteLength, this.hooks?.storageByteLimit ?? 2 * 1024 * 1024 * 1024)
      this.sqlite.query('INSERT INTO task_result_candidates VALUES (?,?,?,?,?,?,?,?)').run(task.user_id, task.task_id, task.attempts, task.lease_owner ?? '', hash, content, reason.slice(0, 500), this.clock().toISOString())
    }).immediate()
  }
  close(): void { if (this.ownsDatabase) this.sqlite.close() }
}
