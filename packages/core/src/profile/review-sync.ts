import type { InterviewSession } from '../interview/model.ts'
import type { CandidateProfilePort, InterviewSessionRepository } from '../interview/ports.ts'
import { ProviderNotConfigured } from '../kernel/errors.ts'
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

// Run outside the review generation catch. A failed sync must leave the saved review readable.
export async function syncReviewedSession(
  { profile, sessions }: { profile: CandidateProfilePort; sessions: InterviewSessionRepository },
  session: InterviewSession,
): Promise<void> {
  if (!profile.afterReview) return
  try {
    await profile.afterReview({ userId: session.user_id, session })
  } catch (cause) {
    const failure = cause instanceof ProfileSyncError ? cause : new ProfileSyncError('profile', cause)
    await sessions.updateMeta(session.session_id, session.user_id, {
      profile_extract_failed: true, profile_sync_error: failure.message,
    })
    throw failure
  }
  await sessions.updateMeta(session.session_id, session.user_id, { profile_extract_failed: false, profile_sync_error: null })
}
