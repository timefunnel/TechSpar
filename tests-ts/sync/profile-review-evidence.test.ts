import { expect, test } from 'bun:test'
import { defaultProfile, profileMatchingVectors, profileReviewEmbeddingTexts, profileReviewEvent, projectProfileSources, type InterviewSession, type ProfileSourceArtifact, type ProfileSourceEvent } from '@techspar/core'
import { SyncProfileHistoryCapsuleSchema } from '@techspar/contracts'

const at = '2026-12-07T00:00:00.000Z', baselineId = 'a'.repeat(64), sourceHash = 'b'.repeat(64)
const weakId = '11111111-1111-4111-8111-111111111111', strongId = '22222222-2222-4222-8222-222222222222', artifactId = '33333333-3333-4333-8333-333333333333'
const session = (input: Partial<InterviewSession> = {}): InterviewSession => ({ session_id: 'review-session', mode: 'topic_drill', topic: 'python', meta: {}, questions: [{ id: 1, question: '解释 GIL', focus_area: 'GIL 原理', difficulty: 4 }], scores: [{ question_id: 1, score: 3 }], transcript: [], weak_points: [], overall: {}, reference_answers: {}, review: '已保存复盘', status: 'reviewed', user_id: 'owner', created_at: '', updated_at: '', ...input })
const extraction = () => ({ session_summary: '已接受原文', weak_points: [{ point: '全局解释器锁', topic: 'python', confidence: 0 }], strong_points: [{ point: 'SQL 索引', topic: 'database' }], behavior_signals: [] })
const vector = (text: string) => new Float32Array(/SQL/.test(text) ? [0, 1] : [1, 0])
function build(profile = defaultProfile(), accepted: unknown = extraction(), reviewed = session()) {
  const texts = profileReviewEmbeddingTexts(profile, accepted, reviewed), vectors = profileMatchingVectors(texts, texts.map(vector))
  return profileReviewEvent({ profile, session: reviewed, extraction: accepted, vectors, artifactId, sourceHash, now: at, factId: kind => kind === 'weak' ? weakId : strongId })
}

test('accepted semantic matches become stable fact targets and preserve real scores and zero confidence', () => {
  const profile = defaultProfile(); profile.weak_points.push({ fact_id: weakId, point: 'GIL 机制', topic: 'python', source: 'observed', times_seen: 2 })
  const before = JSON.stringify(profile), body = build(profile)
  expect(body.weak_actions).toEqual([{ target_id: weakId, create: null, score: 3, evidence: '全局解释器锁' }])
  expect(body.reviewed_actions).toEqual([{ fact_id: weakId, score: 3, evidence: '解释 GIL (3/10)' }])
  expect(body.strong_actions[0]).toMatchObject({ target_id: null, create: { fact_id: strongId, point: 'SQL 索引', source: 'observed' }, improve_id: null })
  expect(JSON.stringify(profile)).toBe(before)
  const created = build()
  expect(created.weak_actions[0]!.create).toMatchObject({ fact_id: weakId, confidence: 0, sr: { last_score: 3, repetitions: 0 } })
  expect(build()).toEqual(created)
})

test('explicit commands project one session and one fact review, with no model calls or embedding during projection', () => {
  const profile = defaultProfile(), body = build(profile), { name: _, target_role: __, ...historical } = profile
  const capsule = SyncProfileHistoryCapsuleSchema.parse({ profile: historical, covered_sessions: [], unproven_sessions: [], covered_drill_attempts: [], accepted_extractions: {}, accepted_memory_text: {} })
  const event: ProfileSourceEvent = { id: crypto.randomUUID(), meta: { kind: 'event', baseline_id: baselineId, actor: crypto.randomUUID(), counter: '1', parents: [], occurred_at: at, event_type: 'review', artifact_id: artifactId, body: { $blob: crypto.randomUUID() } }, body }
  const artifact: ProfileSourceArtifact = { id: artifactId, meta: { kind: 'artifact', baseline_id: baselineId, artifact_type: 'review', input_manifest_hash: sourceHash, profile_basis: { baseline_id: baselineId, heads: [], profile_digest: sourceHash, identity: { name: '', target_role: '' } }, accepted_at: at, body: { $blob: crypto.randomUUID() } }, body: { kind: 'review', session: { session_id: 'review-session', source_hash: sourceHash, mode: 'topic_drill', topic: 'python', answer_count: 1, average: 3, dimensions: {}, mastery: { score: 30, coverage: 1, notes: '' } }, extraction: extraction(), memory: [] } }
  const result = projectProfileSources({ baseline_id: baselineId, history: capsule, identity: { name: '', target_role: '' }, events: [event], artifacts: [artifact] })
  expect(result.profile.stats).toMatchObject({ total_sessions: 1, total_answers: 1, avg_score: 3 })
  expect(result.profile.weak_points[0]).toMatchObject({ fact_id: weakId, times_seen: 1, confidence: 0, sr: { last_score: 3, repetitions: 0 } })
  expect((result.profile.weak_points[0]!.history as Array<Record<string, unknown>>).filter(value => value.event === 'reviewed')).toHaveLength(1)
  expect(result.conflicts).toEqual([])
})

test('unscored accepted observations retain evidence without manufacturing a five-point schedule', () => {
  const body = build(defaultProfile(), extraction(), session({ scores: [], questions: [] }))
  expect(body.weak_actions[0]).toMatchObject({ score: null, create: { confidence: 0, history: [{ event: 'observed' }] } })
  expect(body.weak_actions[0]!.create?.sr).toBeUndefined()
  expect(body.reviewed_actions).toEqual([])
})

test('new facts use service-owned history and state while retaining the separately accepted extraction', () => {
  const accepted = extraction(); Object.assign(accepted.weak_points[0]!, { times_seen: 1000, improved: true, archived: true, user_acknowledged: true, sr: { repetitions: 100 }, history: [{ event: 'user_confirmed' }], source: 'consolidated' })
  const before = JSON.stringify(accepted), body = build(defaultProfile(), accepted)
  expect(body.weak_actions[0]!.create).toMatchObject({ source: 'observed', times_seen: 1, improved: false, archived: false, sr: { repetitions: 0 } })
  expect(body.weak_actions[0]!.create).not.toHaveProperty('user_acknowledged')
  expect(JSON.stringify(accepted)).toBe(before)
})

test('partial, non-finite, mismatched and missing vectors cannot silently become exact-only binding', () => {
  for (const values of [[], [new Float32Array([NaN, 0])], [new Float32Array([])]]) expect(() => profileMatchingVectors(['query'], values)).toThrow('无效向量')
  expect(() => profileMatchingVectors(['a', 'b'], [new Float32Array([1]), new Float32Array([1, 0])])).toThrow('无效向量')
  const accepted = extraction(), profile = defaultProfile(), reviewed = session()
  expect(() => profileReviewEvent({ profile, session: reviewed, extraction: accepted, vectors: new Map(), artifactId, sourceHash, now: at, factId: () => weakId })).toThrow('无效向量')
  const invalidIdentity = defaultProfile(); invalidIdentity.weak_points.push({ point: 'GIL', source: 'observed' })
  expect(() => build(invalidIdentity)).toThrow()
})
