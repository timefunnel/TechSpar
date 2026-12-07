import type { RequestContext } from '../kernel/context.ts'
import type { InterviewSessionRepository, PersistentTaskDispatcher, TaskExecution } from '../interview/ports.ts'
import type { InterviewSession, TaskRecord } from '../interview/model.ts'
import type { KnowledgeStore } from '../knowledge/ports.ts'
import type { EmbeddingUseCases, TextGenerationUseCases } from '../provider/ports.ts'
import type { ResumeUseCases } from '../resume/ports.ts'
import type { CandidateProfile, ProfileViewMarker, RetrospectiveResult, WeakPoint } from './model.ts'
import type { SyncContent, SyncProfileArtifactBody, SyncProfileArtifactPayload, SyncProfileBasis, SyncProfileEventBody, SyncProfileHistoryCapsule } from '@techspar/contracts'
import type { ProfileProjectionConflict, ProfileSourceArtifact, ProfileSourceEvent } from './source-projection.ts'
import type { SourceWriterFence } from '../kernel/source-unit-of-work.ts'

export interface CandidateProfileRepository {
  load(userId: string): Promise<CandidateProfile>
  save(userId: string, profile: CandidateProfile): Promise<void>
  update<T>(userId: string, mutate: (profile: CandidateProfile) => T | Promise<T>): Promise<T>
}

export type ProfileSourceSnapshot = {
  profile: CandidateProfile
  basis: SyncProfileBasis
  baselines: Array<{ baseline_id: string; total_sessions: number; selected: boolean }>
  unacknowledged_baselines: string[]
  conflicts: ProfileProjectionConflict[]
  pending_artifacts: ProfileSourceArtifact[]
}
export type ProfileReviewState = { kind: 'new' | 'unproven' } | { kind: 'historical'; extraction?: Record<string, unknown> } | { kind: 'artifact'; artifact: ProfileSourceArtifact; applied: boolean }
/** Explicit fact commands replace arbitrary writes to a derived profile. */
export interface ProfileSourceRepository {
  load(userId: string): Promise<CandidateProfile>
  snapshot(userId: string): ProfileSourceSnapshot
  assertBasis(userId: string, expected: SyncProfileBasis): void
  updateIdentity(userId: string, patch: { name?: string; target_role?: string }, expected: SyncProfileBasis): void
  chooseBaseline(userId: string, baselineId: string, expected: SyncProfileBasis): void
  appendHistory(userId: string, capsule: SyncProfileHistoryCapsule): string
  preserveArtifact(userId: string, artifactId: string, expected: SyncProfileBasis, body: SyncProfileArtifactBody, meta: Pick<SyncProfileArtifactPayload, 'input_manifest_hash' | 'accepted_at' | 'model_identity' | 'review_input' | 'history_input'>): ProfileSourceArtifact
  appendEvent(userId: string, eventId: string, expected: SyncProfileBasis, body: SyncProfileEventBody, occurredAt: string): void
  viewed(userId: string, marker: ProfileViewMarker): void
  memorySource(userId: string): ProfileMemorySourceSnapshot
  reviewState(userId: string, sessionId: string): ProfileReviewState
  artifact(userId: string, artifactId: string): ProfileSourceArtifact | undefined
  event(userId: string, eventId: string): ProfileSourceEvent | undefined
  captureFence(userId: string): SourceWriterFence
  allowsFence(userId: string, fence: SourceWriterFence, token: string): boolean
}

export type ProfileMemoryEntry = {
  chunkType: 'session_summary' | 'insight' | 'weak_point'
  content: string
  topic?: string
  sessionId?: string
  metadata?: Record<string, unknown>
  embedding: Float32Array
  createdAt: string
}

export type ProfileMemorySearchResult = Omit<ProfileMemoryEntry, 'embedding' | 'metadata'> & { score: number }
export type ProfileMemorySourceEntry = Omit<ProfileMemoryEntry, 'embedding'> & { source_id: string }
export type ProfileMemorySourceSnapshot = { source_hash: string; basis: SyncProfileBasis; entries: ProfileMemorySourceEntry[] }
export type ProfileReviewInputSnapshot = { session: InterviewSession; source_hash: string; source: SyncContent; revision: string }
export interface ProfileReviewInputs {
  captureProfileInput(userId: string, sessionId: string): ProfileReviewInputSnapshot
  readProfileInput(userId: string, sessionId: string, revision: string, source: SyncContent): ProfileReviewInputSnapshot
  assertProfileInput(userId: string, input: ProfileReviewInputSnapshot): void
  captureTopicProfileInputs(userId: string, topic: string): ProfileReviewInputSnapshot[]
  assertTopicProfileInputs(userId: string, topic: string, inputs: readonly ProfileReviewInputSnapshot[]): void
}
export type ProfileIndexFence = { generation: string; operation_id: string; source_hash: string; configuration_hash: string }
export type ProfileMemoryIndexStatus = { status: 'missing' | 'building' | 'ready' | 'stale' | 'error'; source_hash: string | null; configuration_hash: string | null; index_version: number; dimension: number | null; entry_count: number; error: string | null }
export interface ProfileMemoryIndexStore {
  begin(userId: string, sourceHash: string, configurationHash: string): ProfileIndexFence
  finish(userId: string, fence: ProfileIndexFence, entries: readonly (ProfileMemorySourceEntry & { embedding: Float32Array })[]): void
  fail(userId: string, fence: ProfileIndexFence, error: string): boolean
  invalidate(userId: string): void
  status(userId: string, sourceHash: string, configurationHash: string): ProfileMemoryIndexStatus
  read(userId: string, sourceHash: string, configurationHash: string): Array<ProfileMemorySourceEntry & { embedding: Float32Array }>
}

export interface ProfileVectorMemoryPort {
  appendProfileMemories(input: { userId: string; entries: readonly ProfileMemoryEntry[] }): Promise<void>
  replaceSessionMemories(input: { userId: string; sessionId: string; entries: readonly ProfileMemoryEntry[] }): Promise<void>
  listProfileMemories(input: { userId: string; chunkTypes?: readonly ProfileMemoryEntry['chunkType'][]; topic?: string }): Promise<ProfileMemoryEntry[]>
}

export interface ProfileUseCases {
  get(context: RequestContext): Promise<CandidateProfile>
  inferTargetRole(context: RequestContext): Promise<{ target_role: string }>
  viewed(context: RequestContext): Promise<ProfileViewMarker>
  feedback(context: RequestContext, point: string, verdict: string): Promise<WeakPoint>
  dueReviews(context: RequestContext, topic?: string): Promise<WeakPoint[]>
  topicHistory(context: RequestContext, topic: string): Promise<InterviewSession[]>
  retrospective(context: RequestContext, topic: string): Promise<{ task_id: string; status: 'pending' }>
  runRetrospectiveTask(task: TaskRecord, execution?: TaskExecution): Promise<RetrospectiveResult>
}

export type ProfileDependencies = {
  context(userId: string, operation: string): RequestContext
  sourceTaskToken(): string | undefined
  topicName(userId: string, topic: string): string | undefined
  repository: ProfileSourceRepository
  reviewInputs: ProfileReviewInputs
  memories: { memories(context: RequestContext): Promise<Array<ProfileMemorySourceEntry & { embedding: Float32Array }>> }
  sessions: InterviewSessionRepository
  tasks: PersistentTaskDispatcher
  ai: TextGenerationUseCases
  embeddings: EmbeddingUseCases
  resume: ResumeUseCases
  knowledgeStore: KnowledgeStore
}
