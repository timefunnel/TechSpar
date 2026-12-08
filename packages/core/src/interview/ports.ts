import type { InterviewStreamEvent } from './results.ts'
import type { DrillState, ResumeDrillPlan } from './drill-model.ts'
import type { IdGenerator } from '../account/ports.ts'
import type { RequestContext } from '../kernel/context.ts'
import type { KnowledgeQuery, KnowledgeStore } from '../knowledge/ports.ts'
import type { TextGenerationUseCases } from '../provider/ports.ts'
import type { ProviderSettingsRepository } from '../provider/ports.ts'
import type { ResumeUseCases } from '../resume/ports.ts'
import type { InterviewDraftResult, InterviewResumeResult, InterviewReviewSubmissionResult, InterviewStartResult, JobPrepPreview, JobPrepStartResult, TaskStatusResult } from './results.ts'
import type {
  InterviewAnswer,
  InterviewMessage,
  InterviewMode,
  InterviewQuestion,
  InterviewSession,
  JobPrepInput,
  ResumeInterviewState,
  SessionStatus,
  SessionSummary,
  StartInterviewInput,
  TaskRecord,
} from './model.ts'

export type JobPreparationResult = { sessionId: string; meta: Record<string, unknown>; questions: InterviewQuestion[]; existing: boolean; expectedSession?: InterviewSession }

export interface InterviewSessionRepository {
  initialize(): void
  claimJobPrep(input: { userId: string; key: string; fingerprint: string; owner: string }): Promise<{ state: 'claimed' | 'busy' | 'conflict' | 'done'; sessionId?: string }>
  renewJobPrep(userId: string, key: string, owner: string): Promise<void>
  releaseJobPrep(userId: string, key: string, owner: string): Promise<void>
  completeJobPrep(input: JobPreparationResult & { userId: string; key: string; owner: string }): Promise<boolean>
  preserveJobPrepResult(userId: string, key: string, owner: string, input: unknown, result: JobPreparationResult, reason: string): Promise<string>
  create(input: { sessionId: string; userId: string; mode: InterviewMode; topic?: string; questions?: InterviewQuestion[]; meta?: Record<string, unknown>; status?: 'ongoing' | 'prepared' }): Promise<void>
  createResumeCheckpoint(input: { sessionId: string; userId: string; topic?: string; meta: Record<string, unknown>; state: ResumeInterviewState; opening: string }): Promise<void>
  confirmResumeDrillPlan(input: { sessionId: string; userId: string; expectedRevision: number; plan: ResumeDrillPlan }): Promise<boolean>
  get(sessionId: string, userId: string): Promise<InterviewSession | undefined>
  drillSessions(userId: string, topic?: string): Promise<InterviewSession[]>
  saveDrillState(input: { sessionId: string; userId: string; expectedRevision: number; state: DrillState; finished?: { review: string; scores: Array<Record<string, unknown>>; overall: Record<string, unknown>; transcript: InterviewMessage[] } }): Promise<boolean>
  appendMessage(sessionId: string, userId: string, role: 'user' | 'assistant', content: string): Promise<boolean>
  saveQuestions(sessionId: string, userId: string, questions: InterviewQuestion[]): Promise<boolean>
  saveAnswers(sessionId: string, userId: string, answers: InterviewAnswer[]): Promise<boolean>
  updateStatus(sessionId: string, userId: string, status: SessionStatus, options?: { reviewError?: string; clearError?: boolean }): Promise<boolean>
  /** Runs synchronously inside the task repository's shared source transaction. */
  prepareReview(session: InterviewSession, answers?: InterviewAnswer[]): undefined
  saveReview(input: { sessionId: string; userId: string; review: string; scores?: Array<Record<string, unknown>>; weakPoints?: unknown[]; overall?: Record<string, unknown> }): Promise<boolean>
  updateMeta(sessionId: string, userId: string, patch: Record<string, unknown>): Promise<boolean>
  saveReferenceAnswer(sessionId: string, userId: string, questionId: string, answer: string): Promise<boolean>
  list(input: { userId: string; limit: number; offset: number; mode?: InterviewMode; topic?: string }): Promise<{ items: SessionSummary[]; total: number }>
  delete(sessionId: string, userId: string): Promise<boolean>
  topics(userId: string): Promise<string[]>
  recentQuestions(userId: string, topic: string, options?: { sessionLimit?: number; maxQuestions?: number }): Promise<string[]>
  reviewedByTopic(userId: string, topic: string, limit?: number): Promise<InterviewSession[]>
  expireStaleReviewing(userId?: string, maxAgeSeconds?: number): Promise<number>
}

export interface ResumeInterviewStateRepository {
  initialize(): void
  load(sessionId: string, userId: string): Promise<ResumeInterviewState | undefined>
  save(sessionId: string, userId: string, state: ResumeInterviewState): Promise<void>
  delete(sessionId: string, userId: string): Promise<void>
}

export type TaskLease = Readonly<{ owner: string; durationMs: number }>
export type TaskSubmission = { taskId: string; userId: string; type: string; payload: Record<string, unknown>; prepareSource?: () => undefined; reuseExisting?: boolean; retryAttempt?: number }
export type TaskExecution = Readonly<{ signal: AbortSignal; owner: string; attempt: number; assertActive(): void; addGuard(guard: () => void): void; retainInput?(input: Record<string, unknown>): void; preserveCandidate(result: Record<string, unknown>, reason: string): Promise<void> }>

export interface TaskRepository {
  initialize(): void
  upsert(input: TaskSubmission): Promise<TaskRecord>
  get(taskId: string, userId: string): Promise<TaskRecord | undefined>
  claim(taskId: string, userId: string, lease: TaskLease): Promise<TaskRecord | undefined>
  renew(taskId: string, userId: string, lease: TaskLease): Promise<boolean>
  complete(taskId: string, userId: string, owner: string, result?: Record<string, unknown>): Promise<boolean>
  fail(taskId: string, userId: string, owner: string, error: string): Promise<boolean>
  recoverable(): Promise<TaskRecord[]>
  ownsLease(taskId: string, userId: string, owner: string, attempt: number): boolean
  interrupt(task: TaskRecord, reason: string): Promise<boolean>
  preserveCandidate(task: TaskRecord, result: Record<string, unknown>, reason: string): Promise<void>
}

export interface PersistentTaskDispatcher {
  enqueue(input: TaskSubmission): Promise<TaskRecord>
  get(taskId: string, userId: string): Promise<TaskRecord | undefined>
}

export interface CandidateProfilePort {
  summary(userId: string, topic?: string, memoryQuery?: string): Promise<string>
  targetRole(userId: string): Promise<string>
  updateTargetRole(userId: string, role: string): Promise<void>
  sourceBasis?(userId: string): import('@techspar/contracts').SyncProfileBasis
  afterReview?(input: { userId: string; session: InterviewSession; execution?: TaskExecution }): Promise<Record<string, unknown> | undefined>
  addPredictedWeakPoints?(input: { userId: string; topic: string; points: string[]; prepId: string; sourceHash: string; profileBasis?: import('@techspar/contracts').SyncProfileBasis; execution?: TaskExecution }): Promise<void>
}

export interface InterviewUseCases {
  previewJob(context: RequestContext, input: JobPrepInput): Promise<{ session_id: string; preview: JobPrepPreview }>
  startJob(context: RequestContext, input: JobPrepInput): Promise<JobPrepStartResult>
  start(context: RequestContext, input: StartInterviewInput): Promise<InterviewStartResult>
  chat(context: RequestContext, sessionId: string, message: string): Promise<{ session_id: string; message: string; is_finished: boolean }>
  chatStream(context: RequestContext, sessionId: string, message: string): AsyncIterable<InterviewStreamEvent>
  end(context: RequestContext, sessionId: string, answers: InterviewAnswer[]): Promise<InterviewReviewSubmissionResult>
  draft(context: RequestContext, sessionId: string, answers: InterviewAnswer[]): Promise<InterviewDraftResult>
  generateReview(context: RequestContext, sessionId: string): Promise<InterviewReviewSubmissionResult>
  referenceAnswer(context: RequestContext, sessionId: string, questionId: string | number): Promise<{ reference_answer: string; cached: boolean }>
  resume(context: RequestContext, sessionId: string): Promise<InterviewResumeResult>
  review(context: RequestContext, sessionId: string): Promise<InterviewSession>
  history(context: RequestContext, input: { limit?: number; offset?: number; mode?: InterviewMode; topic?: string }): Promise<{ items: SessionSummary[]; total: number }>
  delete(context: RequestContext, sessionId: string): Promise<{ ok: true }>
  topics(context: RequestContext): Promise<string[]>
  task(context: RequestContext, taskId: string): Promise<TaskStatusResult>
  runReviewTask(task: TaskRecord, execution?: TaskExecution): Promise<Record<string, unknown> | undefined>
}

export type InterviewDependencies = {
  sessions: InterviewSessionRepository
  states: ResumeInterviewStateRepository
  tasks: PersistentTaskDispatcher
  ids: IdGenerator
  ai: TextGenerationUseCases
  resume: ResumeUseCases
  knowledge: KnowledgeQuery
  knowledgeStore: KnowledgeStore
  settings: ProviderSettingsRepository
  profile: CandidateProfilePort
  maxQuestionsPerPhase?: number
  jobPrepHeartbeatMs?: number
}
