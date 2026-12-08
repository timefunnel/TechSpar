import { AppError } from '../kernel/errors.ts'
import type { TaskRecord } from './model.ts'
import type { PersistentTaskDispatcher, TaskExecution, TaskRepository, TaskSubmission } from './ports.ts'
import { assertJsonStructure } from '../kernel/json-structure.ts'

export type TaskHandler = (task: TaskRecord, execution: TaskExecution) => Promise<Record<string, unknown> | undefined>
export class TaskLeaseLostError extends AppError {
  constructor(message = '任务执行权已失效，迟到结果未提交') { super(message, 409, 'task_lease_lost') }
}
export async function commitTaskResult<T>(execution: TaskExecution | undefined, proposal: Record<string, unknown>, commit: () => Promise<T>): Promise<T> {
  try {
    execution?.assertActive()
    const result = await commit()
    if (result === false) throw new AppError('任务的目标源已变化或删除，结果未提交', 409, 'task_source_changed')
    return result
  } catch (error) {
    if (execution) {
      try { await execution.preserveCandidate(proposal, error instanceof AppError && error.code ? error.code : 'task_source_commit_failed') }
      catch (recordError) { throw new AggregateError([error, recordError], '任务源提交失败，候选成果保全也失败') }
    }
    throw error
  }
}
export function rejectedTaskWrite(error: unknown): boolean {
  return error instanceof AppError && Boolean(error.code && ['task_lease_lost', 'task_source_changed', 'source_writer_fenced', 'session_source_deleted', 'session_read_only', 'source_writer_revoked'].includes(error.code))
}
export type PersistentTaskQueueOptions = {
  owner?: string; leaseDurationMs?: number; heartbeatIntervalMs?: number; recoveryIntervalMs?: number
  recoveryPolicy?(task: TaskRecord): 'replay' | 'unknown'
  runWithContext?(task: TaskRecord, execution: TaskExecution, action: () => Promise<Record<string, unknown> | undefined>): Promise<Record<string, unknown> | undefined>
  onError?(error: unknown, task?: TaskRecord): void
}

export class PersistentTaskQueue implements PersistentTaskDispatcher {
  private readonly handlers = new Map<string, TaskHandler>()
  private readonly scheduled = new Set<string>()
  private readonly active = new Map<string, AbortController>()
  readonly owner: string
  private readonly leaseDurationMs: number
  private readonly heartbeatIntervalMs: number
  private readonly recoveryIntervalMs: number
  private recoveryTimer: ReturnType<typeof setInterval> | undefined
  private recovering = false
  constructor(private readonly repository: TaskRepository, private readonly options: PersistentTaskQueueOptions = {}) {
    this.owner = options.owner?.trim() || `task-worker:${globalThis.crypto.randomUUID()}`
    this.leaseDurationMs = options.leaseDurationMs ?? 30_000
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? Math.max(1, Math.floor(this.leaseDurationMs / 3))
    this.recoveryIntervalMs = options.recoveryIntervalMs ?? Math.max(10, Math.floor(this.leaseDurationMs / 2))
    if (!Number.isFinite(this.leaseDurationMs) || this.leaseDurationMs <= 0) throw new Error('Task lease duration must be positive')
    if (!Number.isFinite(this.heartbeatIntervalMs) || this.heartbeatIntervalMs <= 0 || this.heartbeatIntervalMs >= this.leaseDurationMs) throw new Error('Task heartbeat interval must be positive and shorter than the lease')
    if (!Number.isFinite(this.recoveryIntervalMs) || this.recoveryIntervalMs <= 0) throw new Error('Task recovery interval must be positive')
  }
  private report(error: unknown, task?: TaskRecord): void {
    if (this.options.onError) this.options.onError(error, task)
    else console.error('Persistent task queue control failed:', error)
  }
  register(type: string, handler: TaskHandler): void { this.handlers.set(type, handler) }
  async start(): Promise<void> {
    if (!this.recoveryTimer) {
      this.recoveryTimer = setInterval(() => { void this.recover().catch(error => this.report(error)) }, this.recoveryIntervalMs)
      ;(this.recoveryTimer as unknown as { unref?: () => void }).unref?.()
    }
    await this.recover()
  }
  stop(): void {
    if (this.recoveryTimer) clearInterval(this.recoveryTimer)
    this.recoveryTimer = undefined
    for (const controller of this.active.values()) controller.abort(new TaskLeaseLostError('任务宿主已停止，执行状态待确认'))
  }
  private async recover(): Promise<void> {
    if (this.recovering) return
    this.recovering = true
    try {
      for (const task of await this.repository.recoverable()) {
        if (task.status === 'running' && this.options.recoveryPolicy?.(task) === 'unknown') {
          await this.repository.interrupt(task, '旧任务执行状态未知，请确认是否重新发起')
        } else this.schedule(task.task_id, task.user_id)
      }
    } finally { this.recovering = false }
  }
  async enqueue(input: TaskSubmission): Promise<TaskRecord> {
    const task = await this.repository.upsert(input)
    if (task.status === 'pending') this.schedule(task.task_id, task.user_id)
    return task
  }
  get(taskId: string, userId: string): Promise<TaskRecord | undefined> { return this.repository.get(taskId, userId) }
  private schedule(taskId: string, userId: string): void {
    const key = `${taskId}:${userId}`
    if (this.scheduled.has(key)) return
    this.scheduled.add(key)
    queueMicrotask(() => { void this.run(taskId, userId, key).catch(error => this.report(error)) })
  }
  private async run(taskId: string, userId: string, key: string): Promise<void> {
    let task: TaskRecord | undefined, result: Record<string, unknown> | undefined
    let originalInput: Record<string, unknown> | undefined
    let heartbeat: ReturnType<typeof setInterval> | undefined, renewal: Promise<void> | undefined
    const controller = new AbortController()
    const stopHeartbeat = () => { if (heartbeat) clearInterval(heartbeat); heartbeat = undefined }
    const lose = (error: unknown) => { if (!controller.signal.aborted) controller.abort(error); stopHeartbeat() }
    try {
      const lease = { owner: this.owner, durationMs: this.leaseDurationMs }
      task = await this.repository.claim(taskId, userId, lease)
      if (!task) return
      this.active.set(key, controller)
      const attempt = task.attempts
      const guards = new Set<() => void>()
      const execution: TaskExecution = { signal: controller.signal, owner: this.owner, attempt, addGuard: guard => { guards.add(guard); execution.assertActive() }, retainInput: input => {
        if (originalInput) throw new AppError('任务原输入已绑定，不能替换执行上下文', 409, 'task_input_already_bound')
        assertJsonStructure(input); originalInput = structuredClone(input)
      }, preserveCandidate: (candidate, reason) => {
        if (Object.hasOwn(candidate, 'original_task_input')) throw new AppError('候选成果不能覆盖框架绑定的原任务输入', 422, 'invalid_task_candidate')
        return this.repository.preserveCandidate(task!, originalInput ? { ...candidate, original_task_input: originalInput } : candidate, reason)
      }, assertActive: () => {
        controller.signal.throwIfAborted()
        if (!this.repository.ownsLease(taskId, userId, this.owner, attempt)) { const error = new TaskLeaseLostError(); lose(error); throw error }
        try { for (const guard of guards) guard() } catch (error) { lose(error); throw error }
      } }
      heartbeat = setInterval(() => {
        if (renewal || controller.signal.aborted) return
        try { execution.assertActive() } catch (error) { lose(error); return }
        renewal = this.repository.renew(taskId, userId, lease).then(renewed => { if (!renewed) lose(new TaskLeaseLostError()) }, error => lose(error)).finally(() => { renewal = undefined })
      }, this.heartbeatIntervalMs)
      ;(heartbeat as unknown as { unref?: () => void }).unref?.()
      const handler = this.handlers.get(task.type)
      if (!handler) throw new Error(`No task handler registered for ${task.type}`)
      execution.assertActive()
      result = await (this.options.runWithContext ? this.options.runWithContext(task, execution, () => handler(task!, execution)) : handler(task, execution))
      stopHeartbeat()
      if (renewal) await renewal
      execution.assertActive()
      if (!await this.repository.complete(taskId, userId, this.owner, result)) throw new TaskLeaseLostError('任务完成时执行权已失效，未报告成功')
    } catch (error) {
      stopHeartbeat()
      if (task) {
        let failure = error, preservationFailed = false
        if (result !== undefined) {
          try { await this.repository.preserveCandidate(task, originalInput ? { ...result, original_task_input: originalInput } : result, '任务提交执行权或源版本已变化') }
          catch (recordError) { preservationFailed = true; failure = new AggregateError([error, recordError], '任务完成失败，候选成果保全也失败') }
        }
        const reason = failure instanceof Error ? failure.message.slice(0, 500) : String(failure).slice(0, 500)
        if (!await this.repository.fail(taskId, userId, this.owner, reason)) {
          await this.repository.interrupt(task, `执行权失效或调用结果未知：${reason}`)
          this.report(failure, task)
        } else if (controller.signal.aborted || preservationFailed) this.report(failure, task)
      } else this.report(error)
    } finally {
      stopHeartbeat(); this.active.delete(key); this.scheduled.delete(key)
    }
  }
}
