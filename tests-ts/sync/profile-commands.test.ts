import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AppError, ProfileSourceCommands, defaultProfile, encodeSessionSource, profileCommandId, type ProfileReviewInputSnapshot, type TaskExecution } from '@techspar/core'
import { BunProfileSourceRepository, BunSyncBlobRepository, BunSyncRepository, BunUserRepository } from '@techspar/db'
import { AsyncSourceMutationScope } from '@techspar/platform'
import { activateProfileSource } from '../../apps/api/src/boot/profile-source.ts'
import { SyncProfileHistoryCapsuleSchema } from '@techspar/contracts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
const at = '2026-12-07T00:00:00.000Z', accepted = { session_summary: '已接受的 GIL 复盘', weak_points: [{ point: 'GIL 机制', topic: 'python', confidence: 0 }], strong_points: [], behavior_signals: [] }
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'techspar-profile-commands-')), database = new Database(join(directory, 'db.sqlite'))
  cleanups.push(async () => { database.close(); await rm(directory, { recursive: true }) })
  const users = new BunUserRepository(database, 'owner@example.test'); users.initialize()
  await users.create({ id: 'owner', email: 'owner@example.test', password: 'unused', name: '合成账户' })
  const scope = new AsyncSourceMutationScope(() => 0), context = { userId: 'owner', requestId: 'commands-test', signal: new AbortController().signal }
  const run = <T>(action: () => T) => scope.run({ accountId: 'owner', authVersion: 0, expiresAt: Date.now() + 600000, signal: context.signal, guard: () => true }, action)
  const blobs: BunSyncBlobRepository = new BunSyncBlobRepository(database, { accountByteLimit: 100 * 1024 * 1024, serverEpoch: () => sync.info().epoch, authorizeSource: id => scope.permits(id), authorizeDevice: () => false })
  const sources: BunProfileSourceRepository = new BunProfileSourceRepository(database, blobs, { run: (id, keys, action) => sync.sourceTransaction(id, keys, action) }, () => sync.info().instanceId)
  const sync = new BunSyncRepository(database, sources.sources, { mode: 'replica', authorizeSource: id => scope.permits(id), validateAttachment: (id, ref) => blobs.requireReference(id, ref) })
  await activateProfileSource({ dataDir: directory, repository: sources, sync, allowLegacyMigration: false })
  let embeddingCalls = 0, failure: unknown, changed = false
  const commands = new ProfileSourceCommands(sources, { async embed(context, texts) { embeddingCalls++; context.signal.throwIfAborted(); if (failure) throw failure; return texts.map(() => new Float32Array([1, 0])) }, async signature() { return 'a'.repeat(64) }, reset() {} })
  const assertInput = () => { if (changed) throw new AppError('合成会话输入已修改', 409, 'profile_source_stale') }
  const checkpoint = { meta: {}, questions: [{ id: 1, question: '解释 GIL', focus_area: 'GIL', difficulty: 2 }], transcript: [], scores: [{ question_id: 1, score: 3 }], weak_points: [], overall: {}, reference_answers: {}, review: '需要解释原理', resume_state: null }
  const source = run(() => encodeSessionSource({ mode: 'topic_drill', topic: 'python', status: 'reviewed', created_at: at, updated_at: at, writer: { instance_id: sync.info().instanceId, generation: '1' } }, checkpoint, (bytes, media) => blobs.put('owner', bytes, media)))
  const input: ProfileReviewInputSnapshot = { source, source_hash: source.blobs[0]!.hash, revision: '1', session: { session_id: 'review-session', user_id: 'owner', mode: 'topic_drill', topic: 'python', status: 'reviewed', created_at: at, updated_at: at, ...checkpoint } }
  const preserve = (extraction: unknown = accepted) => run(() => commands.preserve(context, crypto.randomUUID(), sources.snapshot('owner').basis, commands.reviewBody(input, extraction, at), { input_manifest_hash: input.source_hash, accepted_at: at, review_input: { session_id: input.session.session_id, revision: input.revision, source: input.source } }, assertInput))
  return { directory, database, blobs, sources, sync, commands, context, run, input, assertInput, preserve, calls: () => embeddingCalls, fail: (error: unknown) => { failure = error }, change: () => { changed = true } }
}

test('source review saves the original material before embedding and retries binding after restart without applying statistics twice', async () => {
  const f = await fixture(), artifact = await f.preserve()
  expect(f.sources.snapshot('owner').pending_artifacts).toHaveLength(1)
  expect(f.sources.snapshot('owner').profile.stats.total_sessions).toBe(0)
  const failure = new Error('合成 embedding 服务失败'); f.fail(failure)
  await expect(f.run(() => f.commands.bindReview(f.context, artifact, f.input, f.assertInput))).rejects.toBe(failure)
  expect(f.sources.artifact('owner', artifact.id)).toEqual(artifact)
  expect(f.sources.snapshot('owner').profile.weak_points).toEqual([])
  expect(f.sources.snapshot('owner').pending_artifacts).toHaveLength(1)
  f.fail(undefined)
  await f.run(() => f.commands.bindReview(f.context, artifact, f.input, f.assertInput))
  expect(f.sources.snapshot('owner').profile).toMatchObject({ stats: { total_sessions: 1, avg_score: 3 }, weak_points: [{ confidence: 0, times_seen: 1, sr: { last_score: 3 } }] })
  expect(f.sources.snapshot('owner').pending_artifacts).toEqual([])
  const before = f.sync.workspaceStatus('owner').localSequence, calls = f.calls()
  f.change()
  const reconnected = new Database(join(f.directory, 'db.sqlite'))
  cleanups.push(async () => reconnected.close())
  const blobs = new BunSyncBlobRepository(reconnected, { accountByteLimit: 100 * 1024 * 1024, serverEpoch: () => f.sync.info().epoch, authorizeSource: () => false, authorizeDevice: () => false })
  const repository = new BunProfileSourceRepository(reconnected, blobs, { run() { throw new Error('重复绑定不应写源') } }, () => f.sync.info().instanceId)
  const restarted = new ProfileSourceCommands(repository, { async embed() { throw new Error('重复绑定不应调用 embedding') }, async signature() { return 'a'.repeat(64) }, reset() {} })
  await f.run(() => restarted.bindReview(f.context, artifact, f.input, f.assertInput))
  expect(f.sync.workspaceStatus('owner').localSequence).toBe(before)
  expect(f.calls()).toBe(calls)
})

test('a stale profile or changed session input refuses a paid binding before embedding, retaining accepted material', async () => {
  for (const change of ['profile', 'session']) {
    const f = await fixture(), artifact = await f.preserve()
    if (change === 'profile') f.run(() => f.commands.identity(f.context, { name: '修改后的姓名' }, artifact.meta.profile_basis))
    else f.change()
    await expect(f.run(() => f.commands.bindReview(f.context, artifact, f.input, f.assertInput))).rejects.toThrow('已')
    expect(f.calls()).toBe(0)
    expect(f.sources.snapshot('owner').pending_artifacts).toHaveLength(1)
    expect(f.sources.snapshot('owner').profile.stats.total_sessions).toBe(0)
  }
})

test('forged or foreign material cannot bind, and partial embedding output never becomes a successful exact-only match', async () => {
  const f = await fixture(), artifact = await f.preserve()
  await expect(f.run(() => f.commands.bindReview(f.context, { ...artifact, body: { ...artifact.body, kind: 'review', extraction: { ...accepted, session_summary: '被改写的材料' }, session: f.commands.reviewBody(f.input, accepted, at).session, memory: [] } }, f.input, f.assertInput))).rejects.toThrow('原成果')
  await expect(f.run(() => f.commands.bindReview({ ...f.context, userId: 'foreign' }, artifact, f.input, f.assertInput))).rejects.toThrow('不一致')
  const commands = new ProfileSourceCommands(f.sources, { async embed() { return [] }, async signature() { return 'a'.repeat(64) }, reset() {} })
  await expect(f.run(() => commands.bindReview(f.context, artifact, f.input, f.assertInput))).rejects.toThrow('无效向量')
  expect(f.sources.snapshot('owner').profile.stats.total_sessions).toBe(0)
  expect(f.sources.snapshot('owner').pending_artifacts).toHaveLength(1)
})

test('a late accepted artifact uses the real task candidate port and reports both failures if preservation fails', async () => {
  const f = await fixture(), basis = f.sources.snapshot('owner').basis, candidates: unknown[] = [], reason = new AppError('合成任务租约已失效', 409, 'task_lease_lost')
  const execution: TaskExecution = { owner: 'worker', attempt: 1, signal: f.context.signal, assertActive() { throw reason }, addGuard() {}, async preserveCandidate(candidate) { candidates.push(candidate) } }
  const body = f.commands.reviewBody(f.input, accepted, at), meta = { input_manifest_hash: f.input.source_hash, accepted_at: at, review_input: { session_id: f.input.session.session_id, revision: f.input.revision, source: f.input.source } }
  await expect(f.run(() => f.commands.preserve(f.context, crypto.randomUUID(), basis, body, meta, f.assertInput, execution))).rejects.toBe(reason)
  expect(candidates).toHaveLength(1)
  expect(candidates[0]).toMatchObject({ kind: 'profile_artifact', body, meta })
  expect(f.sources.snapshot('owner').pending_artifacts).toEqual([])
  const brokenExecution = { ...execution, async preserveCandidate() { throw new Error('合成候选存储失败') } }
  try { await f.run(() => f.commands.preserve(f.context, crypto.randomUUID(), basis, body, meta, f.assertInput, brokenExecution)); throw new Error('must fail') }
  catch (error) { expect(error).toBeInstanceOf(AggregateError); expect((error as AggregateError).errors).toEqual([reason, expect.objectContaining({ message: '合成候选存储失败' })]) }
})

test('prediction and retrospective retries reuse their immutable event rather than updating counts or producing replication echoes', async () => {
  const f = await fixture(), basis = f.sources.snapshot('owner').basis
  const predicted = await f.run(() => f.commands.preserve(f.context, crypto.randomUUID(), basis, { kind: 'predicted', prep_id: 'original-prep', source_hash: 'b'.repeat(64), topic: 'python', points: ['GIL 机制'] }, { input_manifest_hash: 'b'.repeat(64), accepted_at: at }, f.assertInput))
  await f.run(() => f.commands.bindPredicted(f.context, predicted, f.assertInput))
  const retrospective = await f.run(() => f.commands.preserve(f.context, crypto.randomUUID(), f.sources.snapshot('owner').basis, { kind: 'retrospective', topic: 'python', topic_name: 'Python', text: '已接受回顾', session_ids: ['review-session'], session_count: 1 }, { input_manifest_hash: 'c'.repeat(64), accepted_at: at }, f.assertInput))
  await f.run(() => f.commands.bindRetrospective(f.context, retrospective, f.assertInput))
  const before = f.sync.workspaceStatus('owner').localSequence
  await f.run(() => f.commands.bindPredicted(f.context, predicted, f.assertInput)); await f.run(() => f.commands.bindRetrospective(f.context, retrospective, f.assertInput))
  expect(f.sources.snapshot('owner').profile).toMatchObject({ weak_points: [{ point: 'GIL 机制', times_seen: 1 }], topic_mastery: { python: { retrospective: '已接受回顾' } }, stats: { total_sessions: 0 } })
  expect(f.sync.workspaceStatus('owner').localSequence).toBe(before)
})

test('old colon-separated attempt IDs have stable valid UUID command identities', async () => {
  const first = await profileCommandId('drill-event', 'old:session:question:attempt')
  expect(first).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  expect(await profileCommandId('drill-event', 'old:session:question:attempt')).toBe(first)
  expect(await profileCommandId('drill-fact', 'old:session:question:attempt')).not.toBe(first)
})

test('consolidation binds captured cross-topic facts and feedback changes only that explicit derived fact', async () => {
  const f = await fixture(), { name: _, target_role: __, ...profile } = defaultProfile()
  const active = [{ fact_id: crypto.randomUUID(), point: '事务机制', topic: 'database', source: 'observed', times_seen: 2 }, { fact_id: crypto.randomUUID(), point: '缓存机制', topic: 'distributed', source: 'observed', times_seen: 3 }]
  profile.weak_points = active
  const baselineId = f.run(() => f.sources.appendHistory('owner', SyncProfileHistoryCapsuleSchema.parse({ profile, covered_sessions: [], unproven_sessions: [], covered_drill_attempts: [], accepted_extractions: {}, accepted_memory_text: {} })))
  f.run(() => f.sources.chooseBaseline('owner', baselineId, f.sources.snapshot('owner').basis))
  const artifact = await f.run(() => f.commands.preserve(f.context, crypto.randomUUID(), f.sources.snapshot('owner').basis, { kind: 'consolidation', supporting_facts: active, patterns: [{ statement: '机制解释缺乏边界', supporting_wp_indices: [0, 1], confidence: 0 }] }, { input_manifest_hash: 'b'.repeat(64), accepted_at: at }, f.assertInput))
  await f.run(() => f.commands.bindConsolidation(f.context, artifact, f.assertInput))
  const derived = f.sources.snapshot('owner').profile.weak_points.find(point => point.source === 'consolidated')!
  expect(derived).toMatchObject({ confidence: 0, times_seen: 5, consolidates: ['事务机制', '缓存机制'] })
  expect(f.sources.snapshot('owner').profile.weak_points.filter(point => point.archived)).toHaveLength(2)
  const nonce = crypto.randomUUID(), basis = f.sources.snapshot('owner').basis
  await f.run(() => f.commands.feedback(f.context, derived.fact_id as string, 'accurate', nonce, at, basis))
  const before = f.sync.workspaceStatus('owner').localSequence
  await f.run(() => f.commands.feedback(f.context, derived.fact_id as string, 'accurate', nonce, at, basis))
  await f.run(() => f.commands.bindConsolidation(f.context, artifact, f.assertInput))
  expect(f.sync.workspaceStatus('owner').localSequence).toBe(before)
  expect(f.sources.snapshot('owner').profile.weak_points.find(point => point.fact_id === derived.fact_id)).toMatchObject({ confidence: 0.1, user_acknowledged: true })
})

test('drill commands require saved original evidence and deduplicate legacy attempt IDs', async () => {
  const f = await fixture()
  const question = { id: 'q1', question: '解释锁的范围', focus_area: '锁', difficulty: 2, kind: 'scenario' as const, options: [], review_point: '锁的范围', primed: false }
  const attempt = { id: 'old:session:q1:attempt', answer: '合成答案', reason: null, at, assistance: 'independent' as const, outcome: 'independent_correct' as const, feedback: { score: 8, correct_points: [], missing_points: [], misconceptions: [], short_answer: '已掌握', detailed_answer: '合成反馈' } }
  const meta = { drill_learning: { version: 1, revision: 1, source: 'new' as const, questions: [question], progress: { q1: { hints: [], attempt } } } }
  const source = f.run(() => encodeSessionSource({ mode: 'topic_drill', topic: 'python', status: 'reviewed', created_at: at, updated_at: at, writer: { instance_id: f.sync.info().instanceId, generation: '1' } },
    { meta, questions: [question], transcript: [], scores: [], weak_points: [], overall: {}, reference_answers: {}, review: '合成带教', resume_state: null }, (bytes, media) => f.blobs.put('owner', bytes, media)))
  const input = { ...f.input, source, source_hash: source.blobs[0]!.hash, session: { ...f.input.session, meta, questions: [question], scores: [], review: '合成带教' } }
  const observation = { session_id: input.session.session_id, topic: 'python', question, attempt }
  await expect(f.run(() => f.commands.drill(f.context, f.input, observation, f.assertInput))).rejects.toThrow('已保存')
  await f.run(() => f.commands.drill(f.context, input, observation, f.assertInput))
  const before = f.sync.workspaceStatus('owner').localSequence
  await f.run(() => f.commands.drill(f.context, input, observation, f.assertInput))
  expect(f.sync.workspaceStatus('owner').localSequence).toBe(before)
  expect(f.sources.snapshot('owner').profile.weak_points[0]).toMatchObject({ point: '锁的范围', times_seen: 1, sr: { last_score: 8 } })
})
