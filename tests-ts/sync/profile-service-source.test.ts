import { afterEach, expect, test } from 'bun:test'
import { ProfileService, type InterviewSession, type TaskExecution } from '@techspar/core'
import { profileSourceFixture } from '../helpers/profile-source-fixture.ts'
import { SyncSessionPayloadSchema } from '@techspar/contracts'

const fixtures: Array<Awaited<ReturnType<typeof profileSourceFixture>>> = []
afterEach(() => { for (const fixture of fixtures.splice(0).reverse()) fixture.close() })
const accepted = { session_summary: '已接受的原提取', weak_points: [{ point: 'GIL 原理', topic: 'python', confidence: 0 }], strong_points: [], behavior_signals: [] }
const reviewed = (id = 'review-session'): InterviewSession => ({ session_id: id, user_id: 'user-a', mode: 'topic_drill', topic: 'python', meta: {}, questions: [{ id: 1, question: '解释 GIL', difficulty: 2 }], transcript: [], scores: [{ question_id: 1, score: 3 }], overall: {}, weak_points: [], reference_answers: {}, review: '原复盘', status: 'reviewed', created_at: '2026-12-07T00:00:00.000Z', updated_at: '2026-12-07T00:00:00.000Z' })
async function fixture(options: Parameters<typeof profileSourceFixture>[0] = {}) { const f = await profileSourceFixture(options); fixtures.push(f); await f.seedSession(reviewed()); return f }
function gate() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve }); return { promise, release } }
async function execution(f: Awaited<ReturnType<typeof fixture>>, type = 'drill_review') {
  const taskId = type === 'retrospective' ? 'task' : 'review-session'
  await f.run(() => f.taskRepository.upsert({ taskId, userId: 'user-a', type, payload: type === 'retrospective' ? { topic: 'python' } : {} }))
  const task = (await f.taskRepository.claim(taskId, 'user-a', { owner: 'worker', durationMs: 600000 }))!, guards: Array<() => void> = []
  const value: TaskExecution = { owner: 'worker', attempt: task.attempts, signal: f.context.signal, assertActive() { f.context.signal.throwIfAborted(); if (!f.taskRepository.ownsLease(taskId, 'user-a', 'worker', task.attempts)) throw new Error('Lease lost'); for (const guard of guards) guard() },
    addGuard(guard) { guards.push(guard); guard() }, preserveCandidate: (candidate, reason) => f.taskRepository.preserveCandidate(task, candidate, reason) }
  return { value, run: <T extends Record<string, unknown> | undefined>(action: () => Promise<T>) => f.taskAuthority.run(task, value, action) as Promise<T> }
}

test('the actual profile service retains model material before a failed binding and retries from the source without another LLM call', async () => {
  let llmCalls = 0, embeddingCalls = 0, fail = true
  const f = await fixture({ ai: { async complete() { llmCalls++; return JSON.stringify(accepted) }, async *stream() {} }, embeddings: { async embed(_context, texts) { embeddingCalls++; if (fail) throw new Error('合成 embedding 不可用'); return texts.map(() => new Float32Array([1, 0])) }, async signature() { return 'a'.repeat(64) }, reset() {} } })
  await expect(f.run(() => f.service.afterReview({ userId: 'user-a', session: reviewed() }))).rejects.toThrow('合成 embedding 不可用')
  expect(f.repository.snapshot('user-a')).toMatchObject({ profile: { stats: { total_sessions: 0 }, weak_points: [] }, pending_artifacts: [{ body: { extraction: accepted }, meta: { review_input: { session_id: 'review-session' } } }] })
  fail = false
  const restarted = new ProfileService(f.deps)
  expect(await f.run(() => restarted.afterReview({ userId: 'user-a', session: reviewed() }))).toEqual(accepted)
  expect(f.repository.snapshot('user-a').profile).toMatchObject({ stats: { total_sessions: 1, avg_score: 3 }, weak_points: [{ confidence: 0, source: 'observed', times_seen: 1 }] })
  const sequence = f.sync.workspaceStatus('user-a').localSequence
  await f.run(() => restarted.afterReview({ userId: 'user-a', session: reviewed() }))
  expect(llmCalls).toBe(1); expect(embeddingCalls).toBe(2)
  expect(f.sync.workspaceStatus('user-a').localSequence).toBe(sequence)
  expect(f.database.query('SELECT 1 FROM profile_memory_index_entries').all()).toEqual([])
})

test('malformed model output makes one call and is preserved through the actual task candidate repository', async () => {
  const raw = '{"session_summary":"缺少必要数组", "unknown_provider_material":"原文本"}'; let calls = 0
  const f = await fixture({ ai: { async complete() { calls++; return raw }, async *stream() {} } }), task = await execution(f)
  await expect(task.run(() => f.service.afterReview({ userId: 'user-a', session: reviewed(), execution: task.value }))).rejects.toThrow()
  expect(calls).toBe(1)
  expect(f.repository.snapshot('user-a').profile.stats.total_sessions).toBe(0)
  expect(f.repository.snapshot('user-a').pending_artifacts).toEqual([])
  const rows = f.database.query<{ result: string }, []>('SELECT result FROM task_result_candidates').all()
  expect(rows).toHaveLength(1)
  expect(JSON.parse(rows[0]!.result)).toMatchObject({ kind: 'profile_model_raw', raw, input: { review_input: { session_id: 'review-session' } } })
})

for (const change of ['profile', 'session'] as const) test(`a late extraction after ${change} changes preserves its candidate and cannot update current profile facts`, async () => {
  const entered = gate(), provider = gate()
  const f = await fixture({ ai: { async complete() { entered.release(); await provider.promise; return JSON.stringify(accepted) }, async *stream() {} } }), task = await execution(f)
  const running = task.run(() => f.service.afterReview({ userId: 'user-a', session: reviewed(), execution: task.value }))
  await entered.promise
  if (change === 'profile') f.run(() => f.repository.updateIdentity('user-a', { name: '新的用户输入' }, f.repository.snapshot('user-a').basis))
  else await f.run(() => f.sessions.saveReview({ sessionId: 'review-session', userId: 'user-a', review: '新的复盘', scores: [{ question_id: 1, score: 9 }] }))
  provider.release()
  await expect(running).rejects.toThrow('已变化')
  expect(f.repository.snapshot('user-a').profile.stats.total_sessions).toBe(0)
  expect(f.database.query('SELECT 1 FROM task_result_candidates').all()).toHaveLength(1)
})

test('accepted extraction failure to bind cannot be retried against another live session version', async () => {
  let calls = 0
  const f = await fixture({ ai: { async complete() { calls++; return JSON.stringify(accepted) }, async *stream() {} }, embeddings: { async embed() { throw new Error('合成绑定失败') }, async signature() { return 'a'.repeat(64) }, reset() {} } })
  await expect(f.run(() => f.service.afterReview({ userId: 'user-a', session: reviewed() }))).rejects.toThrow('合成绑定失败')
  await f.run(() => f.sessions.saveReview({ sessionId: 'review-session', userId: 'user-a', review: '后来的复盘', scores: [{ question_id: 1, score: 9 }] }))
  await expect(f.run(() => f.service.afterReview({ userId: 'user-a', session: reviewed() }))).rejects.toThrow('源版本已变化')
  expect(calls).toBe(1)
  expect(f.repository.snapshot('user-a').pending_artifacts).toHaveLength(1)
})

test('an applied review cannot silently reuse old extraction metrics after the stored review changes', async () => {
  let calls = 0
  const f = await fixture({ ai: { async complete() { calls++; return JSON.stringify(accepted) }, async *stream() {} } })
  await f.run(() => f.service.afterReview({ userId: 'user-a', session: reviewed() }))
  await f.run(() => f.sessions.saveReview({ sessionId: 'review-session', userId: 'user-a', review: '修改后的复盘', scores: [{ question_id: 1, score: 9 }], overall: { avg_score: 9 } }))
  await expect(f.run(() => f.service.afterReview({ userId: 'user-a', session: reviewed() }))).rejects.toThrow('会话输入已变化')
  expect(calls).toBe(1)
  expect(f.repository.snapshot('user-a').profile.stats.avg_score).toBe(3)
  expect(await f.sessions.get('review-session', 'user-a')).toMatchObject({ overall: { avg_score: 9 } })
})

test('retrospective owns the complete 50-session input and reads a saved pending result without another model call', async () => {
  let calls = 0
  const f = await profileSourceFixture({ ai: { async complete() { calls++; return '# 原来的训练回顾' }, async *stream() {} } }); fixtures.push(f)
  for (let index = 0; index < 50; index++) await f.seedSession({ ...reviewed(`session-${String(index).padStart(2, '0')}`), review: `原复盘 ${index}` })
  f.names.set('python', 'Python 原领域名')
  const task = await execution(f, 'retrospective')
  const result = await task.run(() => f.service.runRetrospectiveTask({ task_id: 'task', user_id: 'user-a', type: 'retrospective', payload: { topic: 'python' }, status: 'running', result: null, error: null, attempts: 1, created_at: '', updated_at: '' }, task.value))
  expect(result).toMatchObject({ session_count: 50, topic_name: 'Python 原领域名', retrospective: '# 原来的训练回顾' })
  expect(calls).toBe(1)
  const source = f.repository.sources.find(source => source.type === 'profile_artifact')!.list(f.database, 'user-a')
  const artifactSource = [...source][0]!.content
  expect(artifactSource.blobs).toHaveLength(51)
  const artifact = f.repository.artifact('user-a', [...f.repository.sources.find(source => source.type === 'profile_artifact')!.list(f.database, 'user-a')][0]!.key.id)!
  expect(artifact.meta.history_input!.sessions).toHaveLength(50)
  await f.run(() => f.sessions.delete('session-00', 'user-a'))
  expect(f.sessionSources.readProfileInput('user-a', 'session-00', artifact.meta.history_input!.sessions[0]!.revision, artifact.meta.history_input!.sessions[0]!.source).session.review).toBe('原复盘 0')
})

test('semantic history requires an explicitly rebuilt local index instead of swallowing an unavailable index', async () => {
  const f = await fixture({ ai: { async complete() { return JSON.stringify(accepted) }, async *stream() {} } })
  await f.run(() => f.service.afterReview({ userId: 'user-a', session: reviewed() }))
  await expect(f.run(() => f.service.semanticHistory('user-a', 'python', 'GIL'))).rejects.toThrow('未就绪')
  await f.run(() => f.index.rebuild(f.context))
  expect((await f.run(() => f.service.semanticHistory('user-a', 'python', 'GIL'))).length).toBeGreaterThan(0)
})

for (const type of ['drill_review', 'copilot_prep', 'retrospective']) test(`${type}: a queued task cannot adopt a profile version changed after durable registration`, async () => {
  const f = await fixture(), task = await execution(f, type)
  f.run(() => f.repository.updateIdentity('user-a', { target_role: '排队后修改的岗位' }, f.repository.snapshot('user-a').basis))
  let called = false
  await expect(task.run(async () => { called = true; return {} })).rejects.toThrow('源版本或 writer 代际已变化')
  expect(called).toBeFalse()
  const row = f.database.query<{ content: string }, []>('SELECT content FROM task_source_authorizations').get()!
  expect(JSON.parse(row.content).fences).toContainEqual(expect.objectContaining({ key: { type: 'profile_baseline', id: 'selection' } }))
})

test('embedding configuration changes cannot bind saved material using stale semantic vectors', async () => {
  let signature = 'a'.repeat(64), calls = 0, change = true
  const f = await fixture({ ai: { async complete() { calls++; return JSON.stringify(accepted) }, async *stream() {} }, embeddings: {
    async embed(_context, texts) { if (change) signature = 'b'.repeat(64); return texts.map(() => new Float32Array([1, 0])) }, async signature() { return signature }, reset() {} } })
  await expect(f.run(() => f.service.afterReview({ userId: 'user-a', session: reviewed() }))).rejects.toThrow('embedding 配置已变化')
  expect(f.repository.snapshot('user-a').profile.stats.total_sessions).toBe(0)
  expect(f.repository.snapshot('user-a').pending_artifacts).toHaveLength(1)
  change = false
  await f.run(() => f.service.afterReview({ userId: 'user-a', session: reviewed() }))
  expect(calls).toBe(1)
  expect(f.repository.snapshot('user-a').profile.stats.total_sessions).toBe(1)
})

test('verified identical checkpoint bytes arriving under a new attachment handle preserve the input fence and pending profile binding', async () => {
  let calls = 0, fail = true
  const f = await fixture({ ai: { async complete() { calls++; return JSON.stringify(accepted) }, async *stream() {} }, embeddings: { async embed(_context, texts) { if (fail) throw new Error('合成绑定失败'); return texts.map(() => new Float32Array([1, 0])) }, async signature() { return 'a'.repeat(64) }, reset() {} } })
  await expect(f.run(() => f.service.afterReview({ userId: 'user-a', session: reviewed() }))).rejects.toThrow('合成绑定失败')
  const original = f.sessionSources.captureProfileInput('user-a', 'review-session'), reference = { ...original.source.blobs[0]!, handle: crypto.randomUUID() }, bytes = f.blobs.read('user-a', original.source.blobs[0]!)
  const sink = f.blobs.replicaSink('user-a', () => f.context.signal.throwIfAborted())
  sink.begin(reference); sink.write({ handle: reference.handle, offset: 0, data: Buffer.from(bytes).toString('base64') }); sink.finish(reference.handle)
  const content = { ...original.source, payload: { ...SyncSessionPayloadSchema.parse(original.source.payload), checkpoint: { $blob: reference.handle } }, blobs: [reference] }
  f.run(() => f.sync.sourceTransaction('user-a', [{ type: 'interview_session', id: 'review-session' }], () => f.sessionSources.sources[0]!.write(f.database, 'user-a', 'review-session', content)))
  expect(f.sessionSources.captureProfileInput('user-a', 'review-session').revision).toBe(original.revision)
  expect(f.sessionSources.captureProfileInput('user-a', 'review-session').source.blobs[0]!.handle).toBe(reference.handle)
  f.sessionSources.assertProfileInput('user-a', original)
  fail = false
  await f.run(() => f.service.afterReview({ userId: 'user-a', session: reviewed() }))
  expect(calls).toBe(1)
  expect(f.repository.snapshot('user-a').profile.stats.total_sessions).toBe(1)
})

for (const change of ['review', 'new-session', 'topic-name'] as const) test(`queued retrospective checks its persisted original history after ${change} changes`, async () => {
  const f = await fixture(), task = await execution(f, 'retrospective')
  if (change === 'review') await f.run(() => f.sessions.saveReview({ sessionId: 'review-session', userId: 'user-a', review: '排队后改变的原复盘' }))
  else if (change === 'new-session') await f.seedSession(reviewed('new-session'))
  else f.names.set('python', '排队后改变的领域名称')
  let called = false
  await expect(task.run(async () => { called = true; return {} })).rejects.toThrow('已变化')
  expect(called).toBeFalse()
  const row = f.database.query<{ content: string }, []>('SELECT content FROM task_source_authorizations').get()!
  expect(JSON.parse(row.content).profile_history.input.sessions).toHaveLength(1)
})
