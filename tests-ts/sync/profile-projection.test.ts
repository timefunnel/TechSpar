import { expect, test } from 'bun:test'
import { defaultProfile, projectProfileSources, type ProfileSourceArtifact, type ProfileSourceEvent } from '@techspar/core'
import type { SyncProfileArtifactBody, SyncProfileEventBody, SyncProfileHistoryCapsule } from '@techspar/contracts'
import { SyncHistoricalProfileSchema } from '@techspar/contracts'

const baseline = 'a'.repeat(64), sourceHash = 'b'.repeat(64)
const actorA = '11111111-1111-4111-8111-111111111111', actorB = '22222222-2222-4222-8222-222222222222'
const at = '2026-12-07T00:00:00.000Z', later = '2026-12-08T00:00:00.000Z'
const uuid = () => crypto.randomUUID()
type Weak = SyncProfileHistoryCapsule['profile']['weak_points'][number]
function history(points: Weak[] = []): SyncProfileHistoryCapsule {
  const { name: _, target_role: __, ...profile } = defaultProfile()
  return { profile: SyncHistoricalProfileSchema.parse({ ...profile, weak_points: points }), covered_sessions: [], unproven_sessions: [], covered_drill_attempts: [], accepted_extractions: {}, accepted_memory_text: {} }
}
function event(body: SyncProfileEventBody, input: { id?: string; actor?: string; counter?: string; parents?: string[]; at?: string } = {}): ProfileSourceEvent {
  return { id: input.id ?? uuid(), meta: { kind: 'event', baseline_id: baseline, actor: input.actor ?? actorA, counter: input.counter ?? '1', parents: input.parents ?? [], occurred_at: input.at ?? at, event_type: body.kind, ...('artifact_id' in body ? { artifact_id: body.artifact_id } : {}), body: { $blob: uuid() } }, body }
}
function artifact(body: SyncProfileArtifactBody, heads: string[] = []): ProfileSourceArtifact {
  return { id: uuid(), meta: { kind: 'artifact', baseline_id: baseline, artifact_type: body.kind, input_manifest_hash: sourceHash, profile_basis: { baseline_id: baseline, heads, profile_digest: sourceHash, identity: { name: '', target_role: '' } }, accepted_at: at, body: { $blob: uuid() } }, body }
}
function review(sessionId: string, points: Weak[] = [], targets: Array<{ id: string; score: number | null }> = []) {
  const accepted = artifact({ kind: 'review', session: { session_id: sessionId, source_hash: sourceHash, mode: 'topic_drill', topic: 'python', answer_count: 2, average: 7, dimensions: { technical_depth: 7 }, mastery: { score: 70, coverage: 1, notes: '合成训练证据' } }, extraction: { session_summary: '已接受复盘成果', weak_points: [], strong_points: [], behavior_signals: [] }, memory: [] })
  const observed = event({ kind: 'review', artifact_id: accepted.id, session_id: sessionId, source_hash: sourceHash, weak_actions: [...points.map(point => ({ target_id: null, create: point, score: null, evidence: point.point })), ...targets.map(target => ({ target_id: target.id, create: null, score: target.score, evidence: '真实观察' }))], strong_actions: [], reviewed_actions: [] })
  return { accepted, observed }
}
function project(capsule: SyncProfileHistoryCapsule, events: ProfileSourceEvent[], artifacts: ProfileSourceArtifact[] = []) {
  return projectProfileSources({ baseline_id: baseline, history: capsule, identity: { name: '合成用户', target_role: '工程师' }, events, artifacts })
}

test('feedback preserves a real zero confidence and every delivery order gives the same causal result', () => {
  const fact = uuid(), capsule = history([{ fact_id: fact, point: '跨领域规律', source: 'consolidated', confidence: 0 }])
  const confirmed = event({ kind: 'feedback', fact_id: fact, verdict: 'accurate' }), refuted = event({ kind: 'feedback', fact_id: fact, verdict: 'inaccurate' }, { counter: '2', parents: [confirmed.id], at: later })
  const first = project(capsule, [confirmed, refuted]), reversed = project(capsule, [refuted, confirmed])
  expect(first.profile).toEqual(reversed.profile)
  expect(first.profile.weak_points[0]).toMatchObject({ confidence: 0, user_acknowledged: true, archived_reason: 'user_refuted' })
  expect(first.conflicts).toEqual([])
})

test('concurrent new observations alias the same concept, count both sessions once and preserve all material', () => {
  const firstId = uuid(), secondId = uuid(), first = review('session-a', [{ fact_id: firstId, point: 'Python 字典', source: 'observed', times_seen: 1 }]), second = review('session-b', [{ fact_id: secondId, point: 'python字典', source: 'observed', times_seen: 1 }])
  second.observed.meta.actor = actorB
  for (const values of [[first.observed, second.observed], [second.observed, first.observed]]) {
    const result = project(history(), values, [second.accepted, first.accepted])
    expect(result.profile.weak_points).toHaveLength(1)
    expect(result.profile.weak_points[0]!.times_seen).toBe(2)
    expect(result.aliases.get(secondId)).toBe(firstId)
    expect(result.profile.stats.total_sessions).toBe(2)
    expect(result.profile.stats.total_answers).toBe(4)
    expect(Object.keys(result.profile.session_extractions as object).sort()).toEqual(['session-a', 'session-b'])
    expect(result.conflicts).toEqual([])
  }
})

test('old independent facts and expression observations retain separate identities even with the same wording', () => {
  const first = uuid(), second = uuid(), third = uuid(), capsule = history([{ fact_id: first, point: '解释边界', source: 'observed' }, { fact_id: second, point: '解释边界', source: 'observed' }])
  const a = review('new-a', [{ fact_id: third, point: '解释边界', source: 'observed' }]), b = review('new-b', [{ fact_id: uuid(), point: '解释边界', source: 'observed', axis: 'performance' }])
  b.observed.meta.actor = actorB
  const result = project(capsule, [b.observed, a.observed], [a.accepted, b.accepted])
  expect(result.profile.weak_points).toHaveLength(4)
  expect(result.aliases.get(first)).toBe(first); expect(result.aliases.get(second)).toBe(second); expect(result.aliases.get(third)).toBe(third)
})

test('an unscored observation records evidence without inventing a spaced repetition score', () => {
  const fact = uuid(), r = review('session', [], [{ id: fact, score: null }])
  const result = project(history([{ fact_id: fact, point: '缺少评分的观察', source: 'observed', times_seen: 0 }]), [r.observed], [r.accepted])
  expect(result.profile.weak_points[0]!.times_seen).toBe(1)
  expect(result.profile.weak_points[0]!.sr).toBeUndefined()
  expect(result.profile.weak_points[0]!.history).toEqual([{ date: at, event: 'observed', evidence: '真实观察' }])
})

test('same-session competing reviews preserve an explicit conflict and never count stats twice', () => {
  const a = review('same'), b = review('same'); b.observed.meta.actor = actorB
  const result = project(history(), [b.observed, a.observed], [b.accepted, a.accepted])
  expect(result.profile.stats.total_sessions).toBe(1)
  expect(result.profile.stats.score_history).toHaveLength(1)
  expect(result.conflicts).toEqual([{ event_id: b.observed.id, artifact_ids: [b.accepted.id], code: 'profile_historical_boundary' }])
})

test('known and unproven historical boundaries keep original stats and accepted text without replay', () => {
  const capsule = history(); capsule.covered_sessions = ['old']; capsule.unproven_sessions = ['uncertain']; capsule.profile.stats.total_sessions = 11
  capsule.accepted_extractions.old = { session_summary: '旧成果', weak_points: [], strong_points: [], behavior_signals: [] }
  capsule.accepted_memory_text.old = { createdAt: at, entries: [{ chunkType: 'session_summary', content: '尚未投影的原文' }] }
  const a = review('old'), b = review('uncertain'); b.observed.meta.actor = actorB
  const result = project(capsule, [a.observed, b.observed], [a.accepted, b.accepted])
  expect(result.profile.stats.total_sessions).toBe(11)
  expect((result.profile.session_extractions as Record<string, unknown>).old).toEqual(capsule.accepted_extractions.old)
  expect(result.conflicts.map(item => item.code)).toEqual(['profile_historical_boundary', 'profile_historical_boundary'])
  expect(capsule.accepted_memory_text.old.entries[0]!.content).toBe('尚未投影的原文')
})

test('missing artifacts or facts cannot apply partial reviews or report successful projection', () => {
  const a = review('missing-artifact'), b = review('missing-fact', [], [{ id: uuid(), score: 3 }]); b.observed.meta.actor = actorB
  const result = project(history(), [a.observed, b.observed], [b.accepted])
  expect(result.profile.stats.total_sessions).toBe(0)
  expect(result.profile.weak_points).toHaveLength(0)
  expect(result.conflicts.map(item => item.code)).toEqual(['profile_material_missing', 'profile_fact_missing'])
})

test('facts created earlier within one event can receive later evidence without a second review', () => {
  const fact = uuid(), strongId = uuid(), r = review('single-event', [{ fact_id: fact, point: '新知识点', source: 'observed', times_seen: 1 }])
  if (r.observed.body.kind !== 'review') throw new Error('fixture')
  r.observed.body.reviewed_actions.push({ fact_id: fact, score: 8, evidence: '真实答题改善' })
  r.observed.body.strong_actions.push({ target_id: null, create: { fact_id: strongId, point: '掌握新知识点' }, improve_id: fact, evidence: '真实强项证据' })
  const result = project(history(), [r.observed], [r.accepted])
  expect(result.profile.weak_points[0]!.improved).toBe(true)
  expect(result.profile.weak_points[0]!.times_seen).toBe(1)
  expect(result.profile.strong_points[0]!.fact_id).toBe(strongId)
  expect(result.conflicts).toEqual([])
})

test('accepted consolidation cannot archive supporting facts changed by a concurrent observation', () => {
  const a = { fact_id: uuid(), point: 'Python 边界', topic: 'python', source: 'observed' }, b = { fact_id: uuid(), point: 'SQL 边界', topic: 'sql', source: 'observed' }
  const accepted = artifact({ kind: 'consolidation', supporting_facts: [a, b], patterns: [{ statement: '边界意识不足', supporting_wp_indices: [0, 1] }] })
  const c = event({ kind: 'consolidation', artifact_id: accepted.id, patterns: [{ point: { fact_id: uuid(), point: '边界意识不足', source: 'consolidated' }, supporting_ids: [a.fact_id, b.fact_id] }] }, { actor: actorB })
  const observation = review('change', [], [{ id: a.fact_id, score: 8 }])
  const result = project(history([a, b]), [c, observation.observed], [accepted, observation.accepted])
  expect(result.conflicts).toEqual([{ event_id: c.id, artifact_ids: [accepted.id], code: 'profile_support_changed' }])
  expect(result.profile.weak_points).toHaveLength(2)
  expect(result.profile.weak_points.some(point => point.archived)).toBe(false)
})

test('valid consolidation archives its captured supporting facts once and keeps user feedback as a causal event', () => {
  const a = { fact_id: uuid(), point: 'Python 边界', topic: 'python', source: 'observed' }, b = { fact_id: uuid(), point: 'SQL 边界', topic: 'sql', source: 'observed' }, newId = uuid()
  const accepted = artifact({ kind: 'consolidation', supporting_facts: [a, b], patterns: [{ statement: '边界意识不足', supporting_wp_indices: [0, 1] }] })
  const c = event({ kind: 'consolidation', artifact_id: accepted.id, patterns: [{ point: { fact_id: newId, point: '边界意识不足', source: 'consolidated', confidence: 0.8 }, supporting_ids: [a.fact_id, b.fact_id] }] })
  const feedback = event({ kind: 'feedback', fact_id: newId, verdict: 'inaccurate' }, { counter: '2', parents: [c.id], at: later })
  const result = project(history([a, b]), [feedback, c], [accepted])
  expect(result.profile.weak_points.slice(0, 2).every(point => point.archived)).toBe(true)
  expect(result.profile.weak_points[2]).toMatchObject({ confidence: 0.5, user_acknowledged: true })
  expect(result.conflicts).toEqual([])
})

test('concurrent retrospectives keep baseline text until a new event explicitly descends from every candidate', () => {
  const capsule = history(); capsule.profile.topic_mastery.python = { retrospective: '旧回顾', retrospective_at: at }
  const a = artifact({ kind: 'retrospective', topic: 'python', topic_name: 'Python', text: '端 A 回顾', session_ids: ['a'], session_count: 1 }), b = artifact({ kind: 'retrospective', topic: 'python', topic_name: 'Python', text: '端 B 回顾', session_ids: ['b'], session_count: 1 })
  const ea = event({ kind: 'retrospective', artifact_id: a.id, topic: 'python' }), eb = event({ kind: 'retrospective', artifact_id: b.id, topic: 'python' }, { actor: actorB })
  const unresolved = project(capsule, [eb, ea], [b, a])
  expect(unresolved.profile.topic_mastery.python!.retrospective).toBe('旧回顾')
  expect(unresolved.conflicts).toEqual([{ event_id: eb.id, artifact_ids: [a.id, b.id], code: 'profile_concurrent_retrospective' }])
  const c = artifact({ kind: 'retrospective', topic: 'python', topic_name: 'Python', text: '联合回顾', session_ids: ['a', 'b'], session_count: 2 }, [ea.id, eb.id])
  const ec = event({ kind: 'retrospective', artifact_id: c.id, topic: 'python' }, { counter: '2', parents: [ea.id, eb.id], at: later })
  const resolved = project(capsule, [ec, eb, ea], [c, b, a])
  expect(resolved.profile.topic_mastery.python!.retrospective).toBe('联合回顾')
  expect(resolved.conflicts).toEqual([])
})

test('projection never mutates source inputs and rejects a review for another source version', () => {
  const capsule = history(), r = review('session'), events = [r.observed], artifacts = [r.accepted]
  const before = JSON.stringify({ capsule, events, artifacts })
  const result = project(capsule, events, artifacts); result.profile.name = 'changed'; result.profile.stats.total_sessions = 100
  expect(JSON.stringify({ capsule, events, artifacts })).toBe(before)
  if (r.accepted.body.kind !== 'review') throw new Error('fixture')
  r.accepted.body.session.source_hash = 'c'.repeat(64)
  expect(() => project(capsule, events, artifacts)).toThrow('会话身份不一致')
})

test('punctuation that identifies a language or code expression cannot alias distinct concurrent facts', () => {
  const a = review('cpp', [{ fact_id: uuid(), point: 'C++ 引用', source: 'observed' }]), b = review('csharp', [{ fact_id: uuid(), point: 'C# 引用', source: 'observed' }])
  b.observed.meta.actor = actorB
  const result = project(history(), [b.observed, a.observed], [a.accepted, b.accepted])
  expect(result.profile.weak_points).toHaveLength(2)
  expect(result.conflicts).toEqual([])
})
