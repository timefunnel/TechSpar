import { ProfileFactIdSchema, ProfileIndexDigestSchema, SyncProfileArtifactBodySchema, SyncProfileEventBodySchema, SyncProfileExtractionSchema, SyncProfileWeakPointSchema,
  type SyncProfileArtifactBody, type SyncProfileArtifactPayload, type SyncProfileBasis, type SyncProfileEventBody } from '@techspar/contracts'
import type { RequestContext } from '../kernel/context.ts'
import { AppError, AuthenticationError } from '../kernel/errors.ts'
import type { TaskExecution } from '../interview/ports.ts'
import type { DrillProfileObservation } from '../interview/drill-model.ts'
import type { EmbeddingUseCases } from '../provider/ports.ts'
import { canonicalSyncJson, sameSyncEntityContent } from '../sync/model.ts'
import type { ProfileReviewInputSnapshot, ProfileSourceRepository } from './ports.ts'
import type { ProfileSourceArtifact } from './source-projection.ts'
import { profileMatchingVectors, profileReviewEmbeddingTexts, profileReviewEvent, profileReviewMemory } from './review-evidence.ts'
import { masteryInput, object, profileConceptKey, statsInput } from './rules.ts'

const canonical = (value: unknown) => canonicalSyncJson(value as Parameters<typeof canonicalSyncJson>[0])
function account(context: RequestContext): string { if (!context.userId) throw new AuthenticationError(); context.signal.throwIfAborted(); return context.userId }
export async function profileCommandDigest(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)))
  return [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, '0')).join('')
}
/** Operation identities remain stable when an accepted command is retried, including old attempt IDs containing colons. */
export async function profileCommandId(namespace: string, identity: string): Promise<string> {
  const digest = await profileCommandDigest({ namespace, identity }), value = digest.slice(0, 32)
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-5${value.slice(13, 16)}-${((parseInt(value[16]!, 16) & 3) | 8).toString(16)}${value.slice(17, 20)}-${value.slice(20)}`
}

/** Explicit source commands used by the profile service; derived profile values are never written back. */
export class ProfileSourceCommands {
  constructor(private readonly sources: ProfileSourceRepository, private readonly embeddings: EmbeddingUseCases) {}

  identity(context: RequestContext, patch: { name?: string; target_role?: string }, basis: SyncProfileBasis): void {
    this.sources.updateIdentity(account(context), patch, basis)
  }
  async feedback(context: RequestContext, factId: string, verdict: 'accurate' | 'inaccurate' | 'acknowledged', nonce: string, at: string, basis: SyncProfileBasis): Promise<void> {
    const userId = account(context), eventId = await profileCommandId('feedback', nonce)
    context.signal.throwIfAborted()
    this.sources.appendEvent(userId, eventId, basis, { kind: 'feedback', fact_id: ProfileFactIdSchema.parse(factId), verdict }, at)
  }
  async drill(context: RequestContext, input: ProfileReviewInputSnapshot, observation: DrillProfileObservation, assertInput: () => void): Promise<void> {
    const userId = account(context)
    if (input.session.user_id !== userId || input.session.session_id !== observation.session_id || input.session.topic !== observation.topic) throw new AppError('带教画像观察与源会话不一致', 409, 'profile_input_mismatch')
    const state = object(input.session.meta.drill_learning), questions = Array.isArray(state.questions) ? state.questions : [], progress = object(object(state.progress)[observation.question.id])
    const attempts = [progress.attempt, progress.recall, ...(Array.isArray(progress.recall_history) ? progress.recall_history : [])]
    if (!questions.some(question => canonical(question) === canonical(observation.question)) || !attempts.some(attempt => attempt !== undefined && canonical(attempt) === canonical(observation.attempt))) throw new AppError('画像练习没有对应的已保存题目和作答证据', 409, 'profile_drill_evidence_missing')
    assertInput()
    const snapshot = this.sources.snapshot(userId)
    if (Object.hasOwn(object(snapshot.profile._drill_applied_attempts), observation.attempt.id)) return
    const eventId = await profileCommandId('drill-event', `${observation.session_id}/${observation.attempt.id}`), factId = await profileCommandId('drill-fact', `${observation.session_id}/${observation.attempt.id}`)
    context.signal.throwIfAborted(); assertInput()
    const body = SyncProfileEventBodySchema.parse({ kind: 'drill', fact_id: factId, session_id: observation.session_id, source_hash: input.source_hash, topic: observation.topic,
      question: { id: observation.question.id, kind: observation.question.kind, question: observation.question.question, review_point: observation.question.review_point, difficulty: observation.question.difficulty,
        ...(observation.question.resume_context ? { resume_context: { stage: observation.question.resume_context.stage } } : {}) },
      attempt: { id: observation.attempt.id, at: observation.attempt.at, assistance: observation.attempt.assistance, outcome: observation.attempt.outcome, feedback: { score: observation.attempt.feedback.score } } })
    this.sources.appendEvent(userId, eventId, snapshot.basis, body, observation.attempt.at)
  }

  async preserve(context: RequestContext, artifactId: string, basis: SyncProfileBasis, body: SyncProfileArtifactBody,
    meta: Pick<SyncProfileArtifactPayload, 'input_manifest_hash' | 'accepted_at' | 'model_identity' | 'review_input' | 'history_input'>, assertInput: () => void, execution?: TaskExecution): Promise<ProfileSourceArtifact> {
    if (!context.userId) throw new AuthenticationError()
    const userId = context.userId
    try {
      context.signal.throwIfAborted()
      execution?.assertActive(); assertInput()
      return this.sources.preserveArtifact(userId, artifactId, basis, body, meta)
    } catch (error) {
      if (execution) {
        try { await execution.preserveCandidate({ kind: 'profile_artifact', artifact_id: artifactId, basis, body, meta }, error instanceof AppError && error.code ? error.code : 'profile_artifact_save_failed') }
        catch (recordError) { throw new AggregateError([error, recordError], '画像成果保存和候选保全均失败') }
      }
      throw error
    }
  }

  reviewBody(input: ProfileReviewInputSnapshot, extraction: unknown, at: string): Extract<SyncProfileArtifactBody, { kind: 'review' }> {
    const accepted = SyncProfileExtractionSchema.parse(extraction), session = input.session
    return SyncProfileArtifactBodySchema.parse({ kind: 'review', session: { ...statsInput(session, accepted), source_hash: input.source_hash, mastery: masteryInput(session, accepted) }, extraction: accepted, memory: profileReviewMemory(accepted, session, at).entries }) as Extract<SyncProfileArtifactBody, { kind: 'review' }>
  }
  async bindReview(context: RequestContext, artifact: ProfileSourceArtifact, input: ProfileReviewInputSnapshot, assertInput: () => void, execution?: TaskExecution): Promise<void> {
    const userId = account(context), body = artifact.body
    if (body.kind !== 'review' || input.session.user_id !== userId || body.session.session_id !== input.session.session_id || body.session.source_hash !== input.source_hash ||
      !artifact.meta.review_input || artifact.meta.review_input.session_id !== input.session.session_id || artifact.meta.review_input.revision !== input.revision ||
      !sameSyncEntityContent({ type: 'interview_session', id: input.session.session_id }, artifact.meta.review_input.source, input.source)) throw new AppError('画像绑定与已保全的原会话输入不一致', 409, 'profile_input_mismatch')
    if (await this.applied(context, artifact)) return
    context.signal.throwIfAborted(); assertInput(); this.sources.assertBasis(userId, artifact.meta.profile_basis)
    const profile = this.sources.snapshot(userId).profile, texts = profileReviewEmbeddingTexts(profile, body.extraction, input.session)
    const configuration = texts.length ? ProfileIndexDigestSchema.parse(await this.embeddings.signature(context)) : null
    execution?.assertActive()
    const values = texts.length ? await this.embeddings.embed(context, texts) : [], vectors = profileMatchingVectors(texts, values)
    context.signal.throwIfAborted(); execution?.assertActive(); assertInput()
    if (configuration !== null && await this.embeddings.signature(context) !== configuration) throw new AppError('画像绑定期间 embedding 配置已变化，已接受成果保留', 409, 'profile_binding_configuration_changed')
    const identities = await Promise.all([...body.extraction.weak_points.map((_, index) => profileCommandId('review-weak', `${artifact.id}/${index}`)), ...body.extraction.strong_points.map((_, index) => profileCommandId('review-strong', `${artifact.id}/${index}`))])
    const event = profileReviewEvent({ artifactId: artifact.id, sourceHash: input.source_hash, profile, session: input.session, extraction: body.extraction, now: artifact.meta.accepted_at, vectors,
      factId: (kind, index) => identities[(kind === 'weak' ? 0 : body.extraction.weak_points.length) + index]! })
    await this.apply(context, artifact, event, assertInput, execution)
  }

  async bindConsolidation(context: RequestContext, artifact: ProfileSourceArtifact, assertInput: () => void, execution?: TaskExecution): Promise<void> {
    account(context)
    if (artifact.body.kind !== 'consolidation') throw new AppError('不是画像归纳材料', 422, 'invalid_profile_source')
    if (await this.applied(context, artifact)) return
    const { supporting_facts: active, patterns } = artifact.body, at = artifact.meta.accepted_at
    const commands: Extract<SyncProfileEventBody, { kind: 'consolidation' }>['patterns'] = []
    for (let index = 0; index < patterns.length; index++) {
      const pattern = patterns[index]!, indexes = pattern.supporting_wp_indices
      if (indexes.length < 2 || new Set(indexes).size !== indexes.length || indexes.some(value => !active[value])) throw new AppError('画像归纳引用的原观察无效', 422, 'invalid_profile_consolidation')
      const supporting = indexes.map(value => active[value]!)
      if (new Set(supporting.map(value => value.topic).filter(Boolean)).size < 2 || supporting.some(point => (point.source ?? 'observed') !== 'observed' || point.axis === 'performance' || point.improved || point.archived)) throw new AppError('画像归纳没有活跃跨领域证据', 422, 'invalid_profile_consolidation')
      const point = SyncProfileWeakPointSchema.parse({ fact_id: await profileCommandId('consolidated-fact', `${artifact.id}/${index}`), point: pattern.statement, topic: pattern.topic || 'cross_cutting', source: 'consolidated',
        first_seen: at, last_seen: at, times_seen: supporting.reduce((sum, point) => sum + (point.times_seen ?? 1), 0), improved: false, archived: false, confidence: pattern.confidence ?? 0.7,
        consolidates: supporting.map(point => point.point), user_acknowledged: false })
      commands.push({ point, supporting_ids: supporting.map(point => point.fact_id) })
    }
    await this.apply(context, artifact, { kind: 'consolidation', artifact_id: artifact.id, patterns: commands }, assertInput, execution)
  }
  async bindRetrospective(context: RequestContext, artifact: ProfileSourceArtifact, assertInput: () => void, execution?: TaskExecution): Promise<void> {
    if (artifact.body.kind !== 'retrospective') throw new AppError('不是画像回顾材料', 422, 'invalid_profile_source')
    if (await this.applied(context, artifact)) return
    await this.apply(context, artifact, { kind: 'retrospective', artifact_id: artifact.id, topic: artifact.body.topic }, assertInput, execution)
  }
  async bindPredicted(context: RequestContext, artifact: ProfileSourceArtifact, assertInput: () => void, execution?: TaskExecution): Promise<void> {
    const userId = account(context)
    if (artifact.body.kind !== 'predicted') throw new AppError('不是画像预测材料', 422, 'invalid_profile_source')
    if (await this.applied(context, artifact)) return
    const points: Extract<SyncProfileEventBody, { kind: 'predicted' }>['points'] = [], profile = this.sources.snapshot(userId).profile
    for (let index = 0; index < artifact.body.points.length; index++) {
      const point = artifact.body.points[index]!.trim(), topic = artifact.body.topic
      if (!point) throw new AppError('预测薄弱点不能为空', 422, 'invalid_profile_source')
      const targets = profile.weak_points.filter(value => profileConceptKey(value.point) === profileConceptKey(point) && value.topic === topic && !value.archived)
      if (targets.length > 1) throw new AppError('预测观察对应多个独立事实，需要明确选择', 409, 'profile_fact_choice_required')
      const target = targets[0]
      const create = target ? null : SyncProfileWeakPointSchema.parse({ fact_id: await profileCommandId('predicted-fact', `${artifact.id}/${index}`), point, topic, source: 'predicted', first_seen: artifact.meta.accepted_at, last_seen: artifact.meta.accepted_at, times_seen: 1, improved: false })
      points.push({ target_id: target ? ProfileFactIdSchema.parse(target.fact_id) : null, create })
      if (create) profile.weak_points.push(create)
    }
    await this.apply(context, artifact, { kind: 'predicted', artifact_id: artifact.id, points }, assertInput, execution)
  }
  private async apply(context: RequestContext, artifact: ProfileSourceArtifact, body: SyncProfileEventBody, assertInput: () => void, execution?: TaskExecution): Promise<void> {
    const userId = account(context), eventId = await profileCommandId('artifact-event', artifact.id)
    context.signal.throwIfAborted(); execution?.assertActive(); assertInput()
    this.sources.appendEvent(userId, eventId, artifact.meta.profile_basis, body, artifact.meta.accepted_at)
  }
  private async applied(context: RequestContext, artifact: ProfileSourceArtifact): Promise<boolean> {
    const userId = account(context), stored = this.sources.artifact(userId, artifact.id)
    if (!stored || canonical(stored) !== canonical(artifact)) throw new AppError('画像绑定材料不是该账户已保存的原成果', 409, 'profile_material_mismatch')
    const eventId = await profileCommandId('artifact-event', artifact.id), event = this.sources.event(userId, eventId)
    if (!event) return false
    if (event.meta.artifact_id !== artifact.id || event.body.kind !== artifact.body.kind) throw new AppError('画像命令身份对应其他材料', 409, 'profile_nonce_reused')
    const snapshot = this.sources.snapshot(userId)
    if (snapshot.basis.baseline_id !== artifact.meta.baseline_id) throw new AppError('画像成果属于其他历史分支，不能报告当前画像已应用', 409, 'profile_baseline_choice_required')
    if (snapshot.conflicts.some(conflict => conflict.event_id === eventId)) throw new AppError('画像成果存在未决投影冲突，不能报告应用成功', 409, 'profile_projection_conflict')
    return true
  }
}
