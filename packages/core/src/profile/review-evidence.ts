import { ProfileFactIdSchema, SyncProfileEventBodySchema, SyncProfileExtractionSchema, SyncProfileStrongPointSchema, SyncProfileWeakPointSchema, type SyncProfileEventBody } from '@techspar/contracts'
import { AppError } from '../kernel/errors.ts'
import type { InterviewSession } from '../interview/model.ts'
import type { CandidateProfile, PendingProfileMemory } from './model.ts'
import { number, object, observedStrongPoint, observedWeakPoint, profileTextMatch as match, roundedAverage, text } from './rules.ts'

type Observation = { text: string; score: number; evidence: string }
type ReviewEvent = Extract<SyncProfileEventBody, { kind: 'review' }>
export const PROFILE_WEAK_SIMILARITY = 0.75, PROFILE_REVIEW_SIMILARITY = 0.6, PROFILE_STRONG_SIMILARITY = 0.8

export function profileReviewMemory(extraction: Record<string, unknown>, session: { session_id: string; topic?: string | null; mode?: string }, createdAt: string): PendingProfileMemory {
  const weak = (Array.isArray(extraction.weak_points) ? extraction.weak_points : []).map(object).filter(item => text(item.point))
  const strong = (Array.isArray(extraction.strong_points) ? extraction.strong_points : []).map(object).filter(item => text(item.point))
  const summary = text(extraction.session_summary)
  const insight = [summary, weak.length ? `薄弱点：${weak.map(item => text(item.point)).join('、')}` : '', strong.length ? `强项：${strong.map(item => text(item.point)).join('、')}` : ''].filter(Boolean).join('\n').slice(0, 2000)
  const entries: PendingProfileMemory['entries'] = [], metadata = session.mode ? { mode: session.mode } : undefined
  if (summary) entries.push({ chunkType: 'session_summary', content: summary, ...(session.topic ? { topic: session.topic } : {}), ...(metadata ? { metadata } : {}) })
  if (insight) entries.push({ chunkType: 'insight', content: insight, ...(session.topic ? { topic: session.topic } : {}), ...(metadata ? { metadata } : {}) })
  for (const item of weak) {
    const topic = text(item.topic) || session.topic
    entries.push({ chunkType: 'weak_point', content: text(item.point), ...(topic ? { topic } : {}), metadata: { source: 'observed' } })
  }
  return { createdAt, entries }
}

export function profileScoreObservations(session: InterviewSession): Observation[] {
  const questions = new Map(session.questions.map(question => [String(question.id), question]))
  return session.scores.flatMap(raw => {
    const score = number(raw.score); if (score === undefined) return []
    const question = questions.get(String(raw.question_id)), weak = typeof raw.weak_point === 'string' ? raw.weak_point : text(object(raw.weak_point).point)
    const point = text(weak) || text(question?.focus_area) || text(question?.question)
    return point ? [{ text: point, score, evidence: `${question?.question || point} (${score}/10)` }] : []
  })
}
export function profileReviewEmbeddingTexts(profile: CandidateProfile, extraction: unknown, session: InterviewSession): string[] {
  const accepted = SyncProfileExtractionSchema.parse(extraction)
  return [...new Set([...profile.weak_points, ...profile.strong_points, ...accepted.weak_points, ...accepted.strong_points].map(point => point.point.trim()).concat(profileScoreObservations(session).map(item => item.text.trim())).filter(Boolean))]
}
/** A semantic binding must have complete vectors; a failed provider is never an exact-only fallback. */
export function profileMatchingVectors(texts: readonly string[], values: readonly Float32Array[]): Map<string, Float32Array> {
  const dimension = values[0]?.length ?? 0
  if (values.length !== texts.length || values.some(value => !(value instanceof Float32Array) || !dimension || value.length !== dimension || !value.every(Number.isFinite))) throw new AppError('画像语义绑定返回无效向量，已接受成果保留', 502, 'profile_binding_vectors_invalid')
  return new Map(texts.map((value, index) => [value.trim(), values[index]!]))
}
/** Converts accepted observations to stable commands. Fact changes and statistics are applied only by the source projection. */
export function profileReviewEvent(input: {
  artifactId: string; sourceHash: string; profile: CandidateProfile; session: InterviewSession; extraction: unknown
  now: string; vectors: ReadonlyMap<string, Float32Array>; factId(kind: 'weak' | 'strong', index: number): string
}): ReviewEvent {
  const accepted = SyncProfileExtractionSchema.parse(input.extraction), profile = structuredClone(input.profile)
  const requiredTexts = profileReviewEmbeddingTexts(profile, accepted, input.session)
  profileMatchingVectors(requiredTexts, requiredTexts.map(value => input.vectors.get(value)!))
  for (const point of [...profile.weak_points, ...profile.strong_points]) ProfileFactIdSchema.parse(point.fact_id)
  const observations = profileScoreObservations(input.session), overall = number(object(input.session.overall).avg_score) ?? accepted.avg_score ?? roundedAverage(input.session.scores.flatMap(raw => number(raw.score) === undefined ? [] : [number(raw.score)!]))
  const output: ReviewEvent = { kind: 'review', artifact_id: input.artifactId, session_id: input.session.session_id, source_hash: input.sourceHash, weak_actions: [], strong_actions: [], reviewed_actions: [] }
  for (let index = 0; index < accepted.weak_points.length; index++) {
    const item = accepted.weak_points[index]!, point = item.point.trim(), topic = item.topic?.trim() || input.session.topic || ''
    const candidates = profile.weak_points.filter(value => value.source !== 'consolidated' && value.axis !== 'performance')
    const target = match(point, candidates.map(value => value.point), input.vectors, PROFILE_WEAK_SIMILARITY)
    const scoreMatch = match(point, observations.map(value => value.text), input.vectors, PROFILE_REVIEW_SIMILARITY)
    const score = item.score ?? (scoreMatch === undefined ? overall : observations[scoreMatch]!.score) ?? null
    if (target !== undefined) {
      const current = candidates[target]!
      output.weak_actions.push({ target_id: ProfileFactIdSchema.parse(current.fact_id), create: null, score, evidence: point })
      current.archived = false
    } else {
      const created = SyncProfileWeakPointSchema.parse(observedWeakPoint({ point, topic, now: input.now, confidence: item.confidence, score: score ?? undefined, factId: input.factId('weak', index) }))
      profile.weak_points.push(created)
      output.weak_actions.push({ target_id: null, create: created, score, evidence: point })
    }
  }
  for (const observation of observations) {
    const candidates = profile.weak_points.filter(point => point.source !== 'consolidated' && point.axis !== 'performance' && (!input.session.topic || point.topic === input.session.topic))
    const target = match(observation.text, candidates.map(point => point.point), input.vectors, PROFILE_REVIEW_SIMILARITY)
    if (target !== undefined) output.reviewed_actions.push({ fact_id: ProfileFactIdSchema.parse(candidates[target]!.fact_id), score: observation.score, evidence: observation.evidence })
  }
  for (let index = 0; index < accepted.strong_points.length; index++) {
    const item = accepted.strong_points[index]!, point = item.point.trim(), topic = item.topic?.trim() || input.session.topic || ''
    const candidates = profile.weak_points.filter(value => value.source !== 'consolidated' && !value.archived && (!topic || value.topic === topic))
    const improved = match(point, candidates.map(value => value.point), input.vectors, PROFILE_REVIEW_SIMILARITY)
    const target = match(point, profile.strong_points.map(value => value.point), input.vectors, PROFILE_STRONG_SIMILARITY)
    const create = target === undefined ? SyncProfileStrongPointSchema.parse(observedStrongPoint({ point, topic, now: input.now, confidence: item.confidence, factId: input.factId('strong', index) })) : null
    output.strong_actions.push({ target_id: target === undefined ? null : ProfileFactIdSchema.parse(profile.strong_points[target]!.fact_id), create, improve_id: improved === undefined ? null : ProfileFactIdSchema.parse(candidates[improved]!.fact_id), evidence: point })
    if (create) profile.strong_points.push(create)
  }
  return SyncProfileEventBodySchema.parse(output) as ReviewEvent
}
