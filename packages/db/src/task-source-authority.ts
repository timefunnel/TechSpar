import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { TaskSourceAuthoritySchema, SyncValueSchema } from '@techspar/contracts'
import { AppError, canonicalSyncJson, sameSyncEntityContent, type ProfileSourceRepository, type SourceMutationScope, type TaskExecution, type TaskRecord, type TaskRepository } from '@techspar/core'
import type { BunSessionSourceRepository } from './session-source-repository.ts'
import type { BunCopilotSourceRepository } from './copilot-source-repository.ts'
import type { BunResumeSourceRepository } from './resume-source-repository.ts'

type TaskInput = Parameters<TaskRepository['upsert']>[0]
export interface TaskSourceHooks { readonly storageByteLimit?: number; register(input: TaskInput, write: () => boolean): void }
const sessionTasks = new Set(['resume_review', 'drill_review', 'jd_review', 'recording_review'])
const supportedTasks = new Set([...sessionTasks, 'copilot_prep', 'retrospective'])
const canonical = (value: unknown) => canonicalSyncJson(SyncValueSchema.parse(value))
const fingerprint = (type: string, payload: Record<string, unknown>) => createHash('sha256').update(canonical({ type, payload })).digest('hex')

/** Durable task input authority shares the source database; restart cannot invent a new user authorization. */
export class BunTaskSourceAuthority implements TaskSourceHooks {
  get storageByteLimit(): number { return this.sessions.storageByteLimit }
  constructor(private readonly database: Database, private readonly scope: SourceMutationScope, private readonly sessions: BunSessionSourceRepository, private readonly profile?: ProfileSourceRepository,
    private readonly topicName?: (account: string, topic: string) => string | undefined,
    private readonly copilotInputs?: { copilot: Pick<BunCopilotSourceRepository, 'captureFence' | 'allowsFence'>; resumes: Pick<BunResumeSourceRepository, 'capturePdfInput'> }) {
    database.exec('CREATE TABLE IF NOT EXISTS task_source_authorizations(user_id TEXT NOT NULL,task_id TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(user_id,task_id));')
  }
  register(input: TaskInput, write: () => boolean): void {
    this.database.transaction(() => {
      const writer = this.scope.current()
      if (!writer || !this.scope.permits(input.userId)) throw new AppError('任务登记缺少有效的源写授权', 401, 'source_writer_revoked')
      if (!supportedTasks.has(input.type)) throw new AppError('任务类型没有明确的源写授权规则', 422, 'task_source_type_unsupported')
      if (!write()) return
      let history: NonNullable<ReturnType<typeof TaskSourceAuthoritySchema.parse>['profile_history']> | undefined
      if (this.profile && input.type === 'retrospective') {
        if (!this.topicName || typeof input.payload.topic !== 'string' || !input.payload.topic.trim()) throw new AppError('回顾任务缺少明确的领域源输入', 422, 'task_source_input_required')
        const topic = input.payload.topic, sessions = this.sessions.captureTopicProfileInputs(input.userId, topic)
        if (!sessions.length) throw new AppError('回顾任务没有已保存的训练记录', 409, 'task_source_input_required')
        history = { topic, input: { topic_name: this.topicName(input.userId, topic) ?? null, sessions: sessions.map(input => ({ session_id: input.session.session_id, revision: input.revision, source: input.source })) } }
      }
      let copilot: ReturnType<typeof TaskSourceAuthoritySchema.parse>['copilot_input'], copilotFence: ReturnType<BunCopilotSourceRepository['captureFence']> | undefined
      if (input.type === 'copilot_prep' && this.copilotInputs) {
        if (typeof input.payload.prep_id !== 'string') throw new AppError('Copilot 任务缺少原准备身份', 422, 'task_source_input_required')
        copilotFence = this.copilotInputs.copilot.captureFence(input.userId, 'copilot_prep', input.payload.prep_id)
        copilot = { prep_id: input.payload.prep_id, pdf: this.copilotInputs.resumes.capturePdfInput(input.userId) }
        if (input.retryAttempt !== undefined && input.payload.reuse_result === true) {
          const previous = this.database.query<{ content: string }, [string, string]>('SELECT content FROM task_source_authorizations WHERE user_id=? AND task_id=?').get(input.userId, input.taskId)
          const original = previous ? TaskSourceAuthoritySchema.parse(JSON.parse(previous.content)).copilot_input : undefined
          if (!original || original.prep_id !== copilot.prep_id || !sameSyncEntityContent({ type: 'resume_pdf', id: 'pdf' }, original.pdf?.content ?? null, copilot.pdf?.content ?? null)) throw new AppError('原准备的 PDF 输入已变化，完整成果保留，请先查看恢复材料', 409, 'copilot_input_changed')
          copilot = original
        }
      }
      const authority = TaskSourceAuthoritySchema.parse({ version: 1, operation_id: crypto.randomUUID(), task_hash: fingerprint(input.type, input.payload),
        auth_version: writer.authVersion, expires_at: writer.expiresAt, ...(writer.webSessionId ? { web_session_id: writer.webSessionId } : {}),
        ...(history ? { profile_history: history } : {}),
        ...(copilot ? { copilot_input: copilot } : {}),
        fences: [...(sessionTasks.has(input.type) ? [this.sessions.captureFence(input.userId, input.taskId)] : []), ...(this.profile ? [this.profile.captureFence(input.userId)] : []), ...(copilotFence ? [copilotFence] : [])] })
      this.database.query('INSERT INTO task_source_authorizations VALUES (?,?,?) ON CONFLICT(user_id,task_id) DO UPDATE SET content=excluded.content').run(input.userId, input.taskId, canonical(authority))
      if (!this.scope.permits(input.userId)) throw new AppError('任务登记提交前源写授权已失效', 401, 'source_writer_revoked')
    }).immediate()
  }
  async run(task: TaskRecord, execution: TaskExecution, action: () => Promise<Record<string, unknown> | undefined>): Promise<Record<string, unknown> | undefined> {
    const row = this.database.query<{ content: string }, [string, string]>('SELECT content FROM task_source_authorizations WHERE user_id=? AND task_id=?').get(task.user_id, task.task_id)
    if (!row) throw new AppError('任务没有持久执行授权，请重新确认操作', 401, 'task_source_authorization_required')
    const authority = TaskSourceAuthoritySchema.parse(JSON.parse(row.content))
    if (authority.task_hash !== fingerprint(task.type, task.payload)) throw new AppError('任务输入与登记时的源授权不一致', 409, 'source_writer_fenced')
    if (this.profile && !authority.fences.some(fence => fence.key.type === 'profile_baseline' && fence.key.id === 'selection')) throw new AppError('旧任务缺少登记时的画像源版本，请重新确认操作', 409, 'task_source_authorization_required')
    if (this.profile && task.type === 'retrospective' && (!authority.profile_history || authority.profile_history.topic !== task.payload.topic || !this.topicName)) throw new AppError('旧回顾任务缺少持久原输入，请重新确认操作', 409, 'task_source_authorization_required')
    if (this.copilotInputs && task.type === 'copilot_prep' && (!authority.copilot_input || authority.copilot_input.prep_id !== task.payload.prep_id || !authority.fences.some(fence => fence.key.type === 'copilot_prep' && fence.key.id === task.payload.prep_id))) throw new AppError('旧 Copilot 任务缺少持久原准备或 PDF 输入，请重新确认操作', 409, 'task_source_authorization_required')
    if (authority.copilot_input && !execution.retainInput) throw new AppError('Copilot 任务宿主不支持原输入保全，请升级宿主', 500, 'task_input_retention_required')
    execution.retainInput?.({ version: 1, task_type: task.type, task_payload: task.payload, fences: authority.fences,
      ...(authority.profile_history ? { profile_history: authority.profile_history } : {}), ...(authority.copilot_input ? { copilot_input: authority.copilot_input } : {}) })
    const token = `${authority.operation_id}/${execution.owner}/${execution.attempt}`
    const assertAuthority = () => {
      if (authority.expires_at <= Date.now() || !this.database.query('SELECT 1 FROM users WHERE id=? AND auth_version=? AND disabled=0').get(task.user_id, authority.auth_version) ||
        !this.database.query('SELECT 1 FROM task_source_authorizations WHERE user_id=? AND task_id=? AND content=?').get(task.user_id, task.task_id, row.content) ||
        (authority.web_session_id && !this.database.query('SELECT 1 FROM web_auth_sessions WHERE id=? AND account_id=? AND auth_version=? AND revoked=0 AND expires_at>?').get(authority.web_session_id, task.user_id, authority.auth_version, Date.now())))
        throw new AppError('任务的持久源授权已失效', 401, 'source_writer_revoked')
      if (authority.fences.some(fence => !(fence.key.type === 'profile_baseline' ? this.profile?.allowsFence(task.user_id, fence, token) : ['copilot_prep', 'copilot_session'].includes(fence.key.type) ? this.copilotInputs?.copilot.allowsFence(task.user_id, fence, token) : this.sessions.allowsFence(task.user_id, fence, token)))) throw new AppError('任务输入源版本或 writer 代际已变化', 409, 'source_writer_fenced')
      if (authority.profile_history) {
        const { topic, input } = authority.profile_history
        if (!this.topicName || (this.topicName(task.user_id, topic) ?? null) !== input.topic_name) throw new AppError('回顾任务的原领域名称已变化', 409, 'source_writer_fenced')
        this.sessions.assertRetainedTopicProfileInputs(task.user_id, topic, input.sessions)
      }
      if (authority.copilot_input) {
        if (!this.copilotInputs) throw new AppError('Copilot 原输入端口未配置', 500, 'task_source_input_required')
        const original = authority.copilot_input.pdf, current = this.copilotInputs.resumes.capturePdfInput(task.user_id)
        if (original === null ? current !== null : current === null || original.key.id !== current.key.id || !sameSyncEntityContent(original.key, original.content, current.content)) throw new AppError('Copilot 任务原 PDF 输入或选中身份已变化', 409, 'source_writer_fenced')
      }
    }
    execution.addGuard(assertAuthority)
    const guard = () => { execution.assertActive(); return true }
    return this.scope.run({ accountId: task.user_id, authVersion: authority.auth_version, expiresAt: authority.expires_at,
      ...(authority.web_session_id ? { webSessionId: authority.web_session_id } : {}), signal: execution.signal, guard, task: { token, fences: authority.fences } }, async () => {
      if (!this.scope.permits(task.user_id)) throw new AppError('任务执行前的源授权已失效', 401, 'source_writer_revoked')
      for (const fence of authority.fences) if (fence.key.type === 'interview_session') this.sessions.verify(task.user_id, fence.key.id)
      return action()
    })
  }
}
