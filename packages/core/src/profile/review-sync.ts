import type { InterviewSession } from '../interview/model.ts'
import type { CandidateProfilePort, InterviewSessionRepository } from '../interview/ports.ts'
import { AppError, ProviderNotConfigured } from '../kernel/errors.ts'
import { StructuredOutputError } from '../kernel/structured-output.ts'

const stages = {
  extraction: '画像提取',
  profile: '画像保存',
  scores: '评分保存',
  embedding: '记忆向量生成',
  vectors: '记忆写入',
  acknowledgement: '记忆写入确认',
} as const

// Only persist controlled diagnostics. Provider responses can include the input or credentials.
export class ProfileSyncError extends Error {
  constructor(readonly stage: keyof typeof stages, cause: unknown) {
    const status = (cause as { status?: number } | null)?.status
    const detail = cause instanceof ProviderNotConfigured ? '服务未配置'
      : cause instanceof StructuredOutputError ? '模型返回格式不正确'
      : typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600 ? `HTTP ${status}`
      : cause instanceof Error && ['TimeoutError', 'AbortError'].includes(cause.name) ? '请求超时或已取消'
      : ''
    super(`${stages[stage]}失败${detail ? `（${detail}）` : ''}`, { cause })
  }
}

export async function syncStep<T>(stage: keyof typeof stages, work: () => Promise<T>): Promise<T> {
  try { return await work() }
  catch (cause) { throw new ProfileSyncError(stage, cause) }
}

// Serialize deletion with review / drill writes, including the asynchronous vector projection.
// Re-read ownership after waiting so a queued writer cannot resurrect a deleted session.
const writes = new WeakMap<InterviewSessionRepository, Map<string, Promise<void>>>()

export async function withSessionWrite<T>(
  sessions: InterviewSessionRepository, userId: string, sessionId: string, work: (saved: InterviewSession) => Promise<T>,
): Promise<T> {
  const pending = writes.get(sessions) ?? new Map<string, Promise<void>>()
  writes.set(sessions, pending)
  const previous = pending.get(sessionId)
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  pending.set(sessionId, current)
  try {
    await previous
    const saved = await sessions.get(sessionId, userId)
    if (!saved) throw new AppError('Session not found.', 404)
    return await work(saved)
  } finally {
    release()
    if (pending.get(sessionId) === current) pending.delete(sessionId)
  }
}

// Run outside the review generation catch. A failed sync must leave the saved review readable.
export async function syncReviewedSession(
  { profile, sessions }: { profile: CandidateProfilePort; sessions: InterviewSessionRepository },
  session: InterviewSession,
): Promise<void> {
  if (!profile.afterReview) return
  await withSessionWrite(sessions, session.user_id, session.session_id, async saved => {
    try {
      await profile.afterReview!({ userId: saved.user_id, session: saved })
    } catch (cause) {
      const failure = cause instanceof ProfileSyncError ? cause : new ProfileSyncError('profile', cause)
      await sessions.updateMeta(saved.session_id, saved.user_id, {
        profile_extract_failed: true, profile_sync_error: failure.message,
      })
      throw failure
    }
    await sessions.updateMeta(saved.session_id, saved.user_id, { profile_extract_failed: false, profile_sync_error: null })
  })
}
