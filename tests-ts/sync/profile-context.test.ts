import { expect, test } from 'bun:test'
import { defaultProfile, ProfileService, type CandidateProfileRepository, type InterviewSession, type ProfileDependencies } from '@techspar/core'
import { AsyncSourceMutationScope } from '@techspar/platform'
import { sourceWriterResolver } from '../../apps/api/src/http/source-writer.ts'
import { boundaryApp, unavailable } from '../contracts/test-app.ts'

const session: InterviewSession = { session_id: 'session', user_id: 'owner', mode: 'topic_drill', topic: 'python', meta: {}, questions: [], transcript: [], scores: [], weak_points: [], overall: {}, reference_answers: {}, review: '已保存复盘', status: 'reviewed', created_at: '', updated_at: '' }
const accepted = { session_summary: '已接受原文', weak_points: [{ point: '知识边界' }], strong_points: [], behavior_signals: [] }
function fixture(controller: AbortController, ai: ProfileDependencies['ai'], embeddings?: ProfileDependencies['embeddings']) {
  let stored = defaultProfile()
  const repository: CandidateProfileRepository = { async load() { return structuredClone(stored) }, async save(_user, profile) { stored = structuredClone(profile) }, async update(_user, mutate) { const profile = structuredClone(stored); const result = await mutate(profile); stored = profile; return result } }
  const context: ProfileDependencies['context'] = (userId, operation) => ({ userId, requestId: `profile:${operation}:${userId}`, signal: controller.signal })
  const deps: ProfileDependencies = { repository, context, ai, embeddings: embeddings ?? { async embed(_context, texts) { return texts.map(() => new Float32Array([1, 0])) }, async signature() { return 'synthetic' }, reset() {} }, vectors: { async replaceSessionMemories() {}, async appendProfileMemories() {}, async listProfileMemories() { return [] } }, sessions: unavailable as ProfileDependencies['sessions'], tasks: unavailable as ProfileDependencies['tasks'], resume: unavailable as ProfileDependencies['resume'], knowledgeStore: unavailable as ProfileDependencies['knowledgeStore'] }
  return { repository, deps, service: new ProfileService(deps) }
}

test('profile extraction and embeddings receive the caller signal instead of unrelated controllers', async () => {
  const controller = new AbortController(), signals: AbortSignal[] = []
  const f = fixture(controller, { async complete(context) { signals.push(context.signal); return JSON.stringify(accepted) }, async *stream() {} }, { async embed(context, texts) { signals.push(context.signal); return texts.map(() => new Float32Array([1, 0])) }, async signature() { return 'synthetic' }, reset() {} })
  await f.service.afterReview({ userId: 'owner', session })
  expect(signals.length).toBeGreaterThan(1)
  expect(signals.every(signal => signal === controller.signal)).toBe(true)
})

test('an aborted extraction keeps its real reason, makes one provider call and writes no profile facts', async () => {
  const controller = new AbortController(), reason = new Error('synthetic caller cancelled'); let calls = 0
  const f = fixture(controller, { async complete(context) { calls++; expect(context.signal).toBe(controller.signal); controller.abort(reason); throw reason }, async *stream() {} })
  await expect(f.service.afterReview({ userId: 'owner', session })).rejects.toBe(reason)
  expect(calls).toBe(1)
  expect((await f.repository.load('owner')).stats.total_sessions).toBe(0)
})

test('aborted embedding cannot silently become empty matching vectors and commit a fact', async () => {
  const controller = new AbortController(), reason = new Error('synthetic task lease lost')
  const f = fixture(controller, { async complete() { return JSON.stringify(accepted) }, async *stream() {} }, { async embed(context) { expect(context.signal).toBe(controller.signal); controller.abort(reason); throw reason }, async signature() { return 'synthetic' }, reset() {} })
  await expect(f.service.afterReview({ userId: 'owner', session })).rejects.toBe(reason)
  expect((await f.repository.load('owner')).weak_points).toEqual([])
})

test('profile context with another account is rejected before any model call', async () => {
  const controller = new AbortController(); let calls = 0
  const f = fixture(controller, { async complete() { calls++; return JSON.stringify(accepted) }, async *stream() {} })
  f.deps.context = (_userId, operation) => ({ userId: 'other', requestId: operation, signal: controller.signal })
  await expect(f.service.afterReview({ userId: 'owner', session })).rejects.toThrow('账户不一致')
  expect(calls).toBe(0)
})

test('HTTP source context keeps its actual request signal and cancellation withdraws source permission', async () => {
  const scope = new AsyncSourceMutationScope(() => 0), resolver = sourceWriterResolver({ mode: 'bearer', tokens: { async principal() { return { accountId: 'owner', authVersion: 0, expiresAt: Date.now() + 60000 } } } })
  const app = boundaryApp()
  app.get('/context', async c => {
    const writer = await resolver(c)
    if (!writer) throw new Error('missing source writer')
    return scope.run(writer, () => c.json({ same: scope.current()?.signal === c.req.raw.signal, allowed: scope.permits('owner') }))
  })
  expect(await (await app.request('/context', { headers: { authorization: 'Bearer synthetic' } })).json()).toEqual({ same: true, allowed: true })
  const controller = new AbortController()
  scope.run({ accountId: 'owner', authVersion: 0, expiresAt: Date.now() + 60000, signal: controller.signal, guard: () => true }, () => {
    expect(scope.permits('owner')).toBe(true); controller.abort(); expect(scope.permits('owner')).toBe(false)
  })
})
