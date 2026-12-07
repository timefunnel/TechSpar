import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DrillLearningService, ProfileService, type ChatCompleteOptions, type ChatMessage, type DrillSessionView, type ProfileDependencies, type RequestContext, type TextGenerationUseCases } from '@techspar/core'
import { BunInterviewSessionRepository } from '@techspar/db'
import { FileCandidateProfileRepository } from '@techspar/platform'
import { DrillQuickAnswerResponseSchema, DrillSessionSchema, ResumeDrillPlanSchema } from '@techspar/contracts'
import { teachingDiagrams, learnerDiagram } from './fixtures/teaching-diagrams.ts'
import { boundaryApp, jsonHeaders } from './contracts/test-app.ts'

const context: RequestContext = { userId: 'user-a', requestId: 'test', signal: new AbortController().signal }
const roots: string[] = []
const repositories: BunInterviewSessionRepository[] = []
afterEach(async () => { for (const repo of repositories.splice(0)) repo.close(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
const generated = (count = 4, code = true) => JSON.stringify({ questions: Array.from({ length: count }, (_, index) => ({ question: code ? '分析消息重复处理：\n```java\nconsume(message);\n```' : '分析消息重复处理', focus_area: '消息幂等', difficulty: 2, options: count === 4 && index === 1 ? ['数据库约束', '进程内标记'] : [] })) })
const textTeaching = { version: 1 as const, mode: 'text' as const, terms: [], assumptions: [] }
const feedback = (score = 9, extra: Record<string, unknown> = {}) => JSON.stringify({ teaching: textTeaching, ...extra, score, correct_points: ['识别重复风险'], missing_points: score < 8 ? ['失败边界'] : [], misconceptions: [], short_answer: '核心答法示例', detailed_answer: '原理和边界的合成讲解' })
const recallFeedback = (quote: string) => feedback(9, { recall_review: { version: 1, statements: [{ quote, verdict: 'correct', explanation: '复述对应参考资料', model_ids: [] }], clarification: null, learner_diagram: null } })
class FakeAi implements TextGenerationUseCases {
  calls: readonly ChatMessage[][] = []
  options: Array<ChatCompleteOptions | undefined> = []
  delay: (() => Promise<void>) | undefined
  constructor(public replies: string[] = []) {}
  async complete(_context: RequestContext, messages: readonly ChatMessage[], options?: ChatCompleteOptions) { this.calls = [...this.calls, [...messages]]; this.options.push(options); if (this.delay) await this.delay(); const result = this.replies.shift(); if (result === undefined) throw new Error('unexpected model call'); return result }
  async *stream() {}
}
async function fixture(replies: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'techspar-drill-')); roots.push(root)
  const sessions = new BunInterviewSessionRepository(join(root, 'test.db')); sessions.initialize(); repositories.push(sessions)
  const repository = new FileCandidateProfileRepository(root)
  const ai = new FakeAi(replies)
  const forbidden = new Proxy({}, { get() { return () => { throw new Error('unexpected profile provider call') } } })
  const profile = new ProfileService({ repository, sessions, ai, context: (userId: string, operation: string) => ({ ...context, userId, requestId: `profile:${operation}:${userId}` }), embeddings: forbidden, vectors: forbidden, tasks: forbidden, resume: forbidden, knowledgeStore: forbidden } as unknown as ProfileDependencies)
  let date = new Date('2026-10-13T10:00:00Z'); let counter = 0; let knowledge = '合成测试资料：讨论消息幂等、并发与失败边界。'
  const knowledgeStore: ProfileDependencies['knowledgeStore'] = { async loadTopics() { return { java: { name: 'Java 后端', icon: '', dir: 'java' } } }, async sourceRevision() { return undefined }, async saveTopics() {}, async createTopic() {}, async updateTopic() {}, async removeTopic() { return false }, async ensureTopic() {}, async listCore() { return [] }, async writeCore() {}, async deleteCore() { return false }, async readHighFrequency() { return '' }, async writeHighFrequency() {} }
  const service = new DrillLearningService({ sessions, profile, ai, ids: { next() { return 'learning-' + ++counter } }, knowledge: { async context() { return knowledge } }, knowledgeStore, clock: () => date })
  return { service, sessions, repository, profile, ai, setDate(value: string) { date = new Date(value) }, setKnowledge(value: string) { knowledge = value } }
}
async function action(f: Awaited<ReturnType<typeof fixture>>, session: DrillSessionView, input: { action: 'hint' | 'explain' | 'diagram' | 'redraw' | 'expose' | 'answer' | 'recall' | 'variant'; question_id?: string; answer?: string; reason?: 'forgot' }) {
  return f.service.act(context, session.session_id, { revision: session.state.revision, question_id: '1', ...input })
}

describe('guided learning, canonical evidence and review schedule', () => {
  test('every JSON-mode generation, hint, explanation, grading, recall and variant explicitly requests JSON', async () => {
    const f = await fixture([generated(), '{"hint":"提示"}', JSON.stringify({ short_answer: '核心答法', detailed_answer: '展开讲解', teaching: textTeaching }), feedback(), recallFeedback('隐藏答案后的复述'), generated(1)])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    s = await action(f, s, { action: 'hint', question_id: '3' })
    s = await action(f, s, { action: 'explain', question_id: '3' })
    s = await action(f, s, { action: 'answer', question_id: '3', answer: '带解释的回答' })
    s = await action(f, s, { action: 'recall', question_id: '3', answer: '隐藏答案后的复述' })
    await action(f, s, { action: 'variant', question_id: '3' })
    expect(f.ai.calls).toHaveLength(6)
    expect(f.ai.options.every(options => options?.jsonMode === true)).toBeTrue()
    expect(f.ai.options[1]?.maxTokens).toBeUndefined()
    for (const index of [2, 3, 4]) expect(f.ai.options[index]?.maxTokens).toBe(16384)
    expect(f.ai.calls.every(messages => messages.some(message => /json/i.test(message.content)))).toBeTrue()
  })
  test('generates all four kinds without leaking an answer; persists refresh and rejects cross-account access', async () => {
    const f = await fixture([generated()])
    const s = await f.service.start(context, { topic: 'java', source: 'new' })
    expect(s.state.questions.map(q => q.kind)).toEqual(['judgment', 'choice', 'code', 'scenario'])
    expect(Object.values(s.state.progress)).toEqual(Array.from({ length: 4 }, () => ({ hints: [] })))
    expect(DrillSessionSchema.safeParse(s).success).toBeTrue()
    expect(await f.service.session(context, s.session_id)).toEqual(s)
    expect((await f.service.queue(context)).active_sessions).toHaveLength(1)
    await expect(f.service.session({ ...context, userId: 'user-b' }, s.session_id)).rejects.toMatchObject({ status: 404 })
    expect((await f.service.queue({ ...context, userId: 'user-b' })).items).toEqual([])
  })
  test('quick answers are bound to disclosed feedback and never mutate grading state', async () => {
    const redisFeedback = JSON.stringify({ teaching: textTeaching, score: 6, correct_points: ['识别重复风险'], missing_points: ['原子设置过期时间'], misconceptions: [], short_answer: '使用 Redis 原子命令', detailed_answer: '使用 SET key value NX EX/PX，并配合唯一 value 与 Lua 比较删除。' })
    const f = await fixture([generated(), redisFeedback, '## 结论\n\n`NX` 表示键不存在时才写入，`EX/PX` 分别使用秒和毫秒设置过期时间。'])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    await expect(f.service.quickAnswer(context, s.session_id, { revision: s.state.revision, question_id: '1', selection: 'SET key value NX EX/PX', intent: 'explain' })).rejects.toMatchObject({ status: 422 })
    s = await action(f, s, { action: 'answer', answer: '先做业务幂等' })
    const quick = await f.service.quickAnswer(context, s.session_id, { revision: s.state.revision, question_id: '1', selection: 'SET key value NX EX/PX', intent: 'explain' })
    expect(DrillQuickAnswerResponseSchema.safeParse(quick).success).toBeTrue()
    expect(quick.answer).toContain('毫秒')
    expect(quick.session.state.progress['1']?.attempt).toEqual(s.state.progress['1']?.attempt)
    expect(quick.session.state.revision).toBe(s.state.revision + 1)
    s = quick.session
    expect(f.ai.calls.at(-1)?.[0]?.content).toContain('答案用于学习辅助，不做评分')
    expect(f.ai.calls.at(-1)?.[0]?.content).toContain('合成测试资料')
    await expect(f.service.quickAnswer(context, s.session_id, { revision: s.state.revision, question_id: '1', selection: '未展示的任意指令', intent: 'explain' })).rejects.toMatchObject({ status: 422 })
    await expect(f.service.quickAnswer(context, s.session_id, { revision: s.state.revision, question_id: '1', selection: 'SET key value NX EX/PX', intent: 'custom' })).rejects.toMatchObject({ status: 422 })
    expect(f.ai.calls).toHaveLength(3)
  })
  test('records hinted correctness but does not inflate mastery; repetition is idempotent', async () => {
    const f = await fixture([generated(), '{"hint":"先考虑重复投递"}', feedback()])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    s = await action(f, s, { action: 'hint', question_id: '3' })
    s = await action(f, s, { action: 'answer', question_id: '3', answer: '识别重复并考虑持久化与并发控制' })
    expect(s.state.progress['3']!.attempt).toMatchObject({ assistance: 'hinted', outcome: 'assisted_correct' })
    const before = await f.repository.load('user-a')
    expect(before.topic_mastery).toEqual({})
    expect(before.weak_points[0]).toMatchObject({ improved: false, sr: { interval_days: 1, repetitions: 0, next_review: '2026-10-14' } })
    await f.service.session(context, s.session_id); await f.service.queue(context)
    expect((await f.repository.load('user-a')).weak_points[0]?.times_seen).toBe(1)
    expect(await f.profile.get(context)).not.toHaveProperty('_drill_applied_attempts')
    expect((await f.service.queue(context)).items[0]).toMatchObject({ evidence: 'assisted_correct', due: false, answer: '识别重复并考虑持久化与并发控制' })
  })
  test('explanation, same-point feedback and recall never become independent evidence', async () => {
    const f = await fixture([generated(), JSON.stringify({ short_answer: '答案示例', detailed_answer: '讲解示例', teaching: textTeaching }), feedback(), recallFeedback('用自己的话重新解释'), feedback()])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    s = await action(f, s, { action: 'explain', question_id: '3' })
    s = await action(f, s, { action: 'answer', question_id: '3', answer: '讲解后的理解' })
    expect(s.state.progress['3']!.attempt?.assistance).toBe('explained')
    s = await action(f, s, { action: 'recall', question_id: '3', answer: '用自己的话重新解释' })
    expect(s.state.progress['3']!.recall).toMatchObject({ assistance: 'explained', outcome: 'assisted_correct' })
    s = await action(f, s, { action: 'answer', question_id: '4', answer: '同知识点的场景迁移' })
    expect(s.state.progress['4']!.attempt?.assistance).toBe('after_feedback')
    expect((await f.repository.load('user-a')).topic_mastery).toEqual({})
    expect((await f.repository.load('user-a')).weak_points[0]?.times_seen).toBe(2)
  })
  test('recognition correctness does not certify mastery', async () => {
    const f = await fixture([generated(), feedback()])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    s = await action(f, s, { action: 'answer', answer: '判断与解释' })
    expect(s.state.progress['1']!.attempt?.outcome).toBe('independent_correct')
    const p = await f.repository.load('user-a')
    expect(p.topic_mastery).toEqual({}); expect(p.weak_points[0]?.improved).toBeFalse()
  })
  test('delayed independent application uses existing SM-2 and clears weakness only on a later day', async () => {
    const f = await fixture([generated(), feedback(3), generated(1), feedback(), generated(1), feedback(), generated(1)])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    s = await action(f, s, { action: 'answer', question_id: '4', answer: '首次回答尚不完整' })
    f.setDate('2026-10-14T10:00:00Z')
    expect((await f.service.queue(context)).items[0]?.due).toBeTrue()
    s = await f.service.start(context, { topic: 'java', source: 'due' }); s = await action(f, s, { action: 'answer', answer: '次日独立分析原理与失败边界' })
    expect(s.state.progress['1']!.attempt?.outcome).toBe('independent_correct')
    expect((await f.repository.load('user-a')).weak_points[0]).toMatchObject({ improved: false, sr: { next_review: '2026-10-15', repetitions: 1 } })
    expect((await f.service.queue(context)).items[0]).toMatchObject({ evidence: 'needs_review', answer: '首次回答尚不完整', improved: false })
    f.setDate('2026-10-15T10:00:00Z')
    s = await f.service.start(context, { topic: 'java', source: 'due' }); s = await action(f, s, { action: 'answer', answer: '再次独立解释并应用' })
    expect((await f.repository.load('user-a')).weak_points[0]).toMatchObject({ improved: true, sr: { interval_days: 3, next_review: '2026-10-18' } })
    f.setDate('2026-10-18T10:00:00Z')
    expect((await f.service.queue(context)).items[0]).toMatchObject({ improved: true, due: true })
    expect((await f.service.start(context, { topic: 'java', source: 'due' })).state.source).toBe('due')
  })
  test('same-day review and immediate variants remain practice', async () => {
    const f = await fixture([generated(), feedback(2), generated(1), feedback(), generated(1), feedback()])
    let s = await f.service.start(context, { topic: 'java', source: 'new' }); s = await action(f, s, { action: 'answer', question_id: '4', answer: '首次失败' })
    const second = await f.service.start(context, { topic: 'java', source: 'mistakes' })
    expect(second.state.questions[0]?.primed).toBeTrue()
    const reviewed = await action(f, second, { action: 'answer', answer: '同日复习答案' })
    expect(reviewed.state.progress['1']!.attempt?.assistance).toBe('after_feedback')
    s = await action(f, s, { action: 'variant', question_id: '4' }); s = await action(f, s, { action: 'answer', question_id: '5', answer: '变式答案' })
    expect(s.state.progress['5']!.attempt?.assistance).toBe('after_feedback')
    expect((await f.repository.load('user-a')).weak_points[0]?.sr?.repetitions).toBe(0)
  })
  test('hint exposure in another open session is persisted and checked again at answer time', async () => {
    const f = await fixture([generated(), generated(), '{"hint":"来自另一轮的提示"}', feedback(), generated()])
    let first = await f.service.start(context, { topic: 'java', source: 'new' })
    let second = await f.service.start(context, { topic: 'java', source: 'new' })
    expect(second.state.questions[3]?.primed).toBeFalse()
    first = await action(f, first, { action: 'hint', question_id: '3' })
    expect(first.state.progress['3']?.exposure_at).toBe('2026-10-13T10:00:00.000Z')
    second = await action(f, second, { action: 'answer', question_id: '4', answer: '已看过另一轮提示的回答' })
    expect(second.state.progress['4']!.attempt).toMatchObject({ assistance: 'after_feedback', outcome: 'assisted_correct' })
    expect((await f.repository.load('user-a')).topic_mastery).toEqual({})
    expect((await f.sessions.get(second.session_id, 'user-a'))?.transcript[1]?.content).toBe('已看过另一轮提示的回答')
    const third = await f.service.start(context, { topic: 'java', source: 'new' })
    expect(third.state.questions.every(question => question.primed)).toBeTrue()
  })
  test('late synchronization cannot regress a more recent schedule or inflate mastery', async () => {
    const f = await fixture([generated(), feedback(), generated(), feedback(2)])
    let recent = await f.service.start(context, { topic: 'java', source: 'new' })
    recent = await action(f, recent, { action: 'answer', question_id: '4', answer: '较新独立回答' })
    const before = await f.repository.load('user-a')
    f.setDate('2026-10-12T10:00:00Z')
    let old = await f.service.start(context, { topic: 'java', source: 'new' })
    old = await action(f, old, { action: 'answer', question_id: '4', answer: '延迟同步的旧回答' })
    const after = await f.repository.load('user-a')
    expect(after.weak_points[0]?.sr).toEqual(before.weak_points[0]?.sr)
    expect(after.topic_mastery).toEqual(before.topic_mastery)
    expect(after.weak_points[0]?.history).toEqual(expect.arrayContaining([expect.objectContaining({ affects_schedule: false })]))
  })
  test('archived canonical weaknesses are not resurrected by old wrong-question evidence', async () => {
    const f = await fixture([generated(), feedback(2)])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    s = await action(f, s, { action: 'answer', answer: '旧错题' })
    await f.repository.update('user-a', profile => { profile.weak_points[0]!.archived = true })
    expect((await f.service.queue(context)).items).toEqual([])
  })
  test('a bare choice letter remains incomplete even if the provider over-scores it', async () => {
    const f = await fixture([generated(), feedback(9)])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    s = await action(f, s, { action: 'answer', question_id: '2', answer: 'A' })
    expect(s.state.progress['2']!.attempt).toMatchObject({ outcome: 'needs_review', feedback: { score: 4 } })
  })
  test('historical mistakes retain original answer and unknown assistance, including old records beyond 50 sessions', async () => {
    const f = await fixture()
    await f.sessions.create({ sessionId: 'legacy', userId: 'user-a', mode: 'topic_drill', topic: 'java', questions: [{ id: 2, question: '旧题', focus_area: '事务传播' }] })
    await f.sessions.saveAnswers('legacy', 'user-a', [{ question_id: 2, answer: '原始错误回答' }])
    await f.sessions.saveReview({ sessionId: 'legacy', userId: 'user-a', review: '旧复盘', scores: [{ question_id: 2, score: 3, assessment: '遗漏边界' }], overall: { avg_score: 3 } })
    for (let i = 0; i < 51; i++) await f.sessions.create({ sessionId: 'empty-' + i, userId: 'user-a', mode: 'topic_drill', topic: 'java' })
    const queue = await f.service.queue(context, 'java')
    expect(queue.items[0]).toMatchObject({ question: '旧题', answer: '原始错误回答', assessment: '遗漏边界', evidence: 'historical_unknown', due: true })
    await expect(f.service.start(context, { topic: 'java', source: 'mistakes', points: ['伪造薄弱点'] })).rejects.toMatchObject({ status: 409 })
  })
  test('stale concurrent operations cannot overwrite evidence or deliver an unrecorded hint', async () => {
    const f = await fixture([generated(), '{"hint":"提示一"}', '{"hint":"提示二"}'])
    const s = await f.service.start(context, { topic: 'java', source: 'new' })
    const results = await Promise.allSettled([action(f, s, { action: 'hint' }), action(f, s, { action: 'hint' })])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find(r => r.status === 'rejected') as PromiseRejectedResult
    expect(rejected.reason.status).toBe(409)
    expect((await f.service.session(context, s.session_id)).state.progress['1']!.hints).toHaveLength(1)
  })
  test('cannot finish untouched, evaluate twice, or edit ended state; final scores retain assistance', async () => {
    const f = await fixture([generated(), feedback()])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    await expect(f.service.finish(context, s.session_id, 0)).rejects.toMatchObject({ status: 422 })
    s = await action(f, s, { action: 'answer', answer: '独立判断与理由' })
    await expect(action(f, s, { action: 'answer', answer: '重复提交' })).rejects.toMatchObject({ status: 409 })
    s = await f.service.finish(context, s.session_id, s.state.revision)
    expect(s.status).toBe('reviewed')
    expect((await f.sessions.get(s.session_id, 'user-a'))?.overall).toMatchObject({ answered_count: 1, independent_avg_score: null })
    await expect(action(f, s, { action: 'hint' })).rejects.toMatchObject({ status: 409 })
    expect((await f.service.queue(context)).active_sessions).toEqual([])
  })
  test('explicitly reports profile sync failure after durable answer; reload safely recovers without repeating grading', async () => {
    const f = await fixture([generated(), feedback()])
    const s = await f.service.start(context, { topic: 'java', source: 'new' })
    const original = f.profile.recordDrillAttempt.bind(f.profile)
    f.profile.recordDrillAttempt = async () => { throw new Error('disk failure') }
    await expect(action(f, s, { action: 'answer', question_id: '4', answer: '回答已保存' })).rejects.toMatchObject({ status: 503, code: 'drill_profile_sync_failed' })
    expect((await f.sessions.get(s.session_id, 'user-a'))?.meta.drill_learning).toMatchObject({ revision: 1 })
    f.profile.recordDrillAttempt = original
    expect((await f.service.session(context, s.session_id)).state.progress['4']!.attempt).toBeDefined()
    expect(f.ai.calls).toHaveLength(2)
    expect((await f.repository.load('user-a')).weak_points[0]?.times_seen).toBe(1)
  })
  test('no knowledge, malformed JSON, incorrect kinds, or invalid scores never silently become success', async () => {
    const f = await fixture(); f.setKnowledge('')
    await expect(f.service.start(context, { topic: 'java', source: 'new' })).rejects.toMatchObject({ status: 422 })
    expect(f.ai.calls).toHaveLength(0)
    f.setKnowledge('合成参考资料'); f.ai.replies.push('{broken')
    await expect(f.service.start(context, { topic: 'java', source: 'new' })).rejects.toMatchObject({ status: 502 })
    f.ai.replies.push(generated(4, false))
    await expect(f.service.start(context, { topic: 'java', source: 'new' })).rejects.toMatchObject({ status: 502 })
    f.ai.replies.push(generated(), feedback(99))
    const s = await f.service.start(context, { topic: 'java', source: 'new' })
    await expect(action(f, s, { action: 'answer', answer: '无效评分' })).rejects.toMatchObject({ status: 502 })
    expect((await f.service.session(context, s.session_id)).state.revision).toBe(0)
  })
  test('accepting unknown reason produces real zero-score practice evidence, not empty-answer success', async () => {
    const f = await fixture([generated(), feedback(9)])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    s = await action(f, s, { action: 'answer', reason: 'forgot' })
    expect(s.state.progress['1']!.attempt).toMatchObject({ reason: 'forgot', outcome: 'needs_review', feedback: { score: 0 } })
    expect(s.state.progress['1']!.attempt?.feedback.correct_points).toEqual([])
    expect(s.state.progress['1']!.attempt?.feedback.misconceptions).toEqual([])
  })
})

describe('drill HTTP boundary', () => {
  test('documents all endpoints, authenticates, validates limits, and returns contract-checked learning state', async () => {
    const f = await fixture([generated()]); const app = boundaryApp({ drill: f.service })
    expect((await app.request('/api/drill/queue')).status).toBe(401)
    expect((await app.request('/api/drill/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topic: 'java' }) })).status).toBe(401)
    const tooLong = await app.request('/api/drill/start', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ topic: 'java', points: Array.from({ length: 5 }, () => 'a') }) }); expect(tooLong.status).toBe(422)
    const start = await app.request('/api/drill/start', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ topic: 'java', source: 'new' }) })
    expect(start.status).toBe(200); expect(DrillSessionSchema.safeParse(await start.json()).success).toBeTrue()
    const spec = await (await app.request('/openapi.json')).json()
    expect(Object.keys(spec.paths).filter(path => path.startsWith('/api/drill/'))).toHaveLength(11)
    expect((await app.request('/api/drill/session/learning-1/action', { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ revision: 0, question_id: '1', action: 'answer' }) })).status).toBe(422)
  })
})

const resumeSource = { id: 'resume-supply', title: '合成供应链版', text: '## 合成融资项目\n时间：待补\n负责合同状态机与合同编号幂等控制，通过 RabbitMQ 事件同步合同状态，解决重复回调与重复消费问题。效率提升约30%，统计口径待确认。' }
const outline = (override: Record<string, unknown> = {}) => JSON.stringify({ points: [{ topic: 'java', point: '消息幂等', project: '合成融资项目', evidence: '负责合同状态机与合同编号幂等控制，通过 RabbitMQ 事件同步合同状态，解决重复回调与重复消费问题。', pending_facts: ['项目时间待补', '效率提升的基线、样本与统计口径待确认'], ...override }] })
async function confirmedPlan(f: Awaited<ReturnType<typeof fixture>>) {
  const plan = await f.service.previewResume(context, resumeSource)
  return f.service.confirmResume(context, plan.plan_id, { revision: 0, source: resumeSource, selected: ['1'] })
}

describe('resume-driven outline and the existing learning pipeline', () => {
  test('persists an account-owned preview with exact source quotes and missing facts, without inventing another source', async () => {
    const f = await fixture([outline()])
    const plan = await f.service.previewResume(context, resumeSource)
    expect(ResumeDrillPlanSchema.safeParse(plan).success).toBeTrue()
    expect(plan).toMatchObject({ source: resumeSource, confirmed: false, selected: [], warnings: ['时间：待补', '负责合同状态机与合同编号幂等控制，通过 RabbitMQ 事件同步合同状态，解决重复回调与重复消费问题。效率提升约30%，统计口径待确认。'] })
    expect(await f.service.resumePlans(context)).toEqual([plan])
    expect(await f.service.resumePlans({ ...context, userId: 'user-b' })).toEqual([])
    expect((await f.service.queue(context)).active_sessions).toEqual([])
    expect((await f.sessions.get(plan.plan_id, 'user-a'))?.status).toBe('prepared')
    expect(f.ai.calls[0]![0]!.content).toContain(JSON.stringify(resumeSource.text))
    expect(f.ai.calls[0]![0]!.content).toContain('业务金额不能当成 QPS')
  })
  test('rejects projects from another version, rewritten quotes, unknown topics, duplicate points and invalid model structures without saving', async () => {
    for (const response of [outline({ project: '另一个版本的数据平台' }), outline({ evidence: '根据模型总结添加的架构与吞吐量，不在原文中' }), outline({ topic: 'unknown' }), '{"points":[]}', '{"points":"invalid"}']) {
      const f = await fixture([response])
      await expect(f.service.previewResume(context, resumeSource)).rejects.toMatchObject({ status: 502 })
      expect(await f.service.resumePlans(context)).toEqual([])
    }
    const point = JSON.parse(outline()).points[0]
    const f = await fixture([JSON.stringify({ points: [point, point] })])
    await expect(f.service.previewResume(context, resumeSource)).rejects.toMatchObject({ status: 502 })
  })
  test('requires unchanged source and selected server-owned IDs; confirmation is atomic and cross-account safe', async () => {
    const f = await fixture([outline()]); const plan = await f.service.previewResume(context, resumeSource)
    await expect(f.service.startResume(context, { plan_id: plan.plan_id, point_id: '1', stage: 'foundation' })).rejects.toMatchObject({ status: 409 })
    await expect(f.service.confirmResume(context, plan.plan_id, { revision: 0, source: { ...resumeSource, text: resumeSource.text + '修改' }, selected: ['1'] })).rejects.toMatchObject({ status: 409 })
    for (const selected of [[], ['unknown'], ['1', '1']]) await expect(f.service.confirmResume(context, plan.plan_id, { revision: 0, source: resumeSource, selected })).rejects.toMatchObject({ status: 422 })
    await expect(f.service.confirmResume({ ...context, userId: 'user-b' }, plan.plan_id, { revision: 0, source: resumeSource, selected: ['1'] })).rejects.toMatchObject({ status: 404 })
    const results = await Promise.allSettled([1, 2].map(() => f.service.confirmResume(context, plan.plan_id, { revision: 0, source: resumeSource, selected: ['1'] })))
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect((results.find(result => result.status === 'rejected') as PromiseRejectedResult).reason.status).toBe(409)
    expect((await f.service.resumePlans(context))[0]).toMatchObject({ confirmed: true, revision: 1, selected: ['1'] })
  })
  test('binds quotes to their project section and keeps two resume versions separate, even beyond the recent-list limit', async () => {
    const f = await fixture([outline()])
    const first = await confirmedPlan(f)
    const secondSource = { id: 'backend', title: '合成通用后端版', text: resumeSource.text.replace('合成融资项目', '合成数据平台') }
    f.ai.replies.push(outline({ project: '合成数据平台' }))
    const second = await f.service.previewResume(context, secondSource)
    expect(second.source).toEqual(secondSource)
    expect(f.ai.calls.at(-1)![0]!.content).not.toContain('合成融资项目')
    const mixedSource = { ...resumeSource, text: '## 合成数据平台\n负责报表查询、权限校验与字段治理，维护多模块后台接口。\n' + resumeSource.text }
    f.ai.replies.push(outline({ project: '合成数据平台' }))
    await expect(f.service.previewResume(context, mixedSource)).rejects.toMatchObject({ status: 502 })
    for (let i = 0; i < 20; i++) {
      f.ai.replies.push(outline()); await f.service.previewResume(context, { ...resumeSource, id: 'later-' + i })
    }
    expect((await f.service.resumePlans(context)).some(plan => plan.plan_id === first.plan_id)).toBeFalse()
    expect(await f.service.resumePlan(context, first.plan_id)).toEqual(first)
    await expect(f.service.resumePlan({ ...context, userId: 'user-b' }, first.plan_id)).rejects.toMatchObject({ status: 404 })
  })
  test('only selected outline points can start training', async () => {
    const data = JSON.parse(outline()); data.points.push({ ...data.points[0], point: '状态机并发控制' })
    const f = await fixture([JSON.stringify(data)])
    const plan = await confirmedPlan(f)
    await expect(f.service.startResume(context, { plan_id: plan.plan_id, point_id: '2', stage: 'application' })).rejects.toMatchObject({ status: 409 })
    expect(f.ai.calls).toHaveLength(1)
  })
  test('offers all three stages using the confirmed snapshot; variants and refresh retain the same project evidence', async () => {
    const f = await fixture([outline(), generated(), generated(2), generated(2), feedback(3), generated(1)])
    const plan = await confirmedPlan(f)
    const foundation = await f.service.startResume(context, { plan_id: plan.plan_id, point_id: '1', stage: 'foundation' })
    expect(foundation.state.questions.map(question => question.kind)).toEqual(['judgment', 'choice', 'code', 'scenario'])
    const application = await f.service.startResume(context, { plan_id: plan.plan_id, point_id: '1', stage: 'application' })
    expect(application.state.questions.map(question => question.kind)).toEqual(['scenario', 'code'])
    let expression = await f.service.startResume(context, { plan_id: plan.plan_id, point_id: '1', stage: 'expression' })
    expect(expression.state.questions.map(question => question.kind)).toEqual(['scenario', 'scenario'])
    expression = await action(f, expression, { action: 'answer', answer: '我的项目贡献尚未说清' })
    expression = await action(f, expression, { action: 'variant' })
    expect(expression.state.questions[2]).toMatchObject({ kind: 'scenario', primed: true, resume_context: { source_id: resumeSource.id, project: '合成融资项目', stage: 'expression' } })
    expect(await f.service.session(context, expression.session_id)).toEqual(expression)
    expect(DrillSessionSchema.safeParse(expression).success).toBeTrue()
    await expect(f.service.startResume({ ...context, userId: 'user-b' }, { plan_id: plan.plan_id, point_id: '1', stage: 'foundation' })).rejects.toMatchObject({ status: 404 })
    expect(f.ai.calls.every(messages => /JSON/i.test(messages[0]!.content))).toBeTrue()
    expect(f.ai.options.every(options => options?.jsonMode)).toBeTrue()
  })
  test('expression mistakes reuse canonical spacing while expression scores never enter technical mastery or technical averages', async () => {
    const f = await fixture([outline(), generated(2), feedback(3), generated(1), feedback(9), generated(1), feedback(9)])
    const plan = await confirmedPlan(f)
    let s = await f.service.startResume(context, { plan_id: plan.plan_id, point_id: '1', stage: 'expression' })
    s = await action(f, s, { action: 'answer', answer: '缺少个人贡献与数据依据' })
    const queue = await f.service.queue(context)
    expect(queue.items[0]).toMatchObject({ evidence: 'needs_review', next_review: '2026-10-14', resume_context: { stage: 'expression', source_id: resumeSource.id } })
    expect((await f.repository.load('user-a')).weak_points[0]?.axis).toBe('performance')
    expect((await f.repository.load('user-a')).topic_mastery).toEqual({})
    s = await f.service.finish(context, s.session_id, s.state.revision)
    expect((await f.sessions.get(s.session_id, 'user-a'))?.overall).toMatchObject({ avg_score: null, independent_avg_score: null, project_expression_avg_score: 3 })
    for (const day of ['2026-10-14', '2026-10-15']) {
      f.setDate(day + 'T10:00:00Z')
      s = await f.service.start(context, { topic: 'java', source: 'due' })
      expect(s.state.questions[0]).toMatchObject({ kind: 'scenario', resume_context: { project: '合成融资项目', stage: 'expression' } })
      s = await action(f, s, { action: 'answer', answer: '独立讲清贡献、方案取舍与尚待验证的指标' })
    }
    const profile = await f.repository.load('user-a')
    expect(profile.weak_points[0]).toMatchObject({ axis: 'performance', improved: true, sr: { interval_days: 3, next_review: '2026-10-18' } })
    expect(profile.topic_mastery).toEqual({})
    expect(f.ai.calls.at(-2)![0]!.content).toContain('合成融资项目')
  })
  test('technical application mistakes preserve the source through due review and independent answers update technical mastery', async () => {
    const f = await fixture([outline(), generated(2), feedback(2), generated(1), feedback(9)])
    const plan = await confirmedPlan(f)
    let s = await f.service.startResume(context, { plan_id: plan.plan_id, point_id: '1', stage: 'application' })
    s = await action(f, s, { action: 'answer', answer: '第一次遗漏事务边界' })
    f.setDate('2026-10-14T10:00:00Z')
    s = await f.service.start(context, { topic: 'java', source: 'due' })
    expect(s.state.questions[0]?.resume_context?.evidence).toBe(plan.points[0]?.evidence)
    s = await action(f, s, { action: 'answer', answer: '独立说明原理与失败边界' })
    expect((await f.repository.load('user-a')).topic_mastery.java).toBeDefined()
    expect((await f.service.queue(context)).items[0]).toMatchObject({ answer: '第一次遗漏事务边界', resume_context: { source_title: resumeSource.title } })
  })
  test('deleting the original expression session cannot silently turn performance review into technical scoring', async () => {
    const f = await fixture([outline(), generated(2), feedback(3)])
    const plan = await confirmedPlan(f)
    let s = await f.service.startResume(context, { plan_id: plan.plan_id, point_id: '1', stage: 'expression' })
    s = await action(f, s, { action: 'answer', answer: '遗漏表达依据' })
    await f.sessions.delete(s.session_id, 'user-a')
    f.setDate('2026-10-14T10:00:00Z')
    expect((await f.service.queue(context)).items[0]).toMatchObject({ axis: 'performance', question: null, due: true })
    await expect(f.service.start(context, { topic: 'java', source: 'due' })).rejects.toMatchObject({ status: 422 })
    expect(f.ai.calls).toHaveLength(3)
    expect((await f.repository.load('user-a')).topic_mastery).toEqual({})
  })
  test('no technical reference is an explicit error; expression feedback requires only source facts and does not invent technical knowledge', async () => {
    const f = await fixture([outline(), generated(2), feedback(9)]); const plan = await confirmedPlan(f); f.setKnowledge('')
    await expect(f.service.startResume(context, { plan_id: plan.plan_id, point_id: '1', stage: 'application' })).rejects.toMatchObject({ status: 422 })
    let s = await f.service.startResume(context, { plan_id: plan.plan_id, point_id: '1', stage: 'expression' })
    s = await action(f, s, { action: 'answer', answer: '说明个人职责边界与待确认成果证据' })
    expect(s.state.progress['1']?.attempt?.feedback.score).toBe(9)
    expect(f.ai.calls.at(-1)![0]!.content).toContain('score 是表达分，不是技术分')
    expect((await f.repository.load('user-a')).topic_mastery).toEqual({})
  })
  test('resume HTTP routes enforce authentication, source size and server-owned selection', async () => {
    const f = await fixture([outline(), generated(2)]); const app = boundaryApp({ drill: f.service })
    const post = (path: string, input: unknown) => app.request(path, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(input) })
    expect((await app.request('/api/drill/resume/plans')).status).toBe(401)
    expect((await post('/api/drill/resume/preview', { ...resumeSource, text: 'x'.repeat(20001) })).status).toBe(422)
    const response = await post('/api/drill/resume/preview', resumeSource)
    expect(response.status).toBe(200)
    const plan = ResumeDrillPlanSchema.parse(await response.json())
    expect((await app.request(`/api/drill/resume/plan/${plan.plan_id}`, { headers: jsonHeaders })).status).toBe(200)
    expect((await post(`/api/drill/resume/plan/${plan.plan_id}/confirm`, { revision: 0, source: resumeSource, selected: ['1'] })).status).toBe(200)
    expect((await post('/api/drill/resume/start', { plan_id: plan.plan_id, point_id: '1', stage: 'application', project: '伪造来源' })).status).toBe(422)
    const start = await post('/api/drill/resume/start', { plan_id: plan.plan_id, point_id: '1', stage: 'application' })
    expect(start.status).toBe(200); expect(DrillSessionSchema.safeParse(await start.json()).success).toBeTrue()
  })
  test('quick-answer HTTP route validates authentication, strict input and disclosed selection', async () => {
    const redisFeedback = JSON.stringify({ teaching: textTeaching, score: 7, correct_points: [], missing_points: ['过期单位'], misconceptions: [], short_answer: '使用 SET NX', detailed_answer: '使用 SET key value NX EX/PX 原子设置。' })
    const f = await fixture([generated(), redisFeedback, 'NX 控制仅在键不存在时写入。']); const app = boundaryApp({ drill: f.service })
    const post = (path: string, input: unknown, authenticated = true) => app.request(path, { method: 'POST', headers: authenticated ? jsonHeaders : { 'content-type': 'application/json' }, body: JSON.stringify(input) })
    const started = DrillSessionSchema.parse(await (await post('/api/drill/start', { topic: 'java', source: 'new' })).json())
    const answered = DrillSessionSchema.parse(await (await post(`/api/drill/session/${started.session_id}/action`, { revision: 0, question_id: '1', action: 'answer', answer: '业务幂等' })).json())
    const input = { revision: answered.state.revision, question_id: '1', selection: 'SET key value NX EX/PX', intent: 'explain' }
    expect((await post(`/api/drill/session/${started.session_id}/quick-answer`, input, false)).status).toBe(401)
    expect((await post(`/api/drill/session/${started.session_id}/quick-answer`, { ...input, extra: true })).status).toBe(422)
    const response = await post(`/api/drill/session/${started.session_id}/quick-answer`, input)
    expect(response.status).toBe(200)
    expect(DrillQuickAnswerResponseSchema.safeParse(await response.json()).success).toBeTrue()
  })
})

const diagramTeaching = (kind: keyof typeof teachingDiagrams = 'sequence') => ({ ...textTeaching, mode: 'diagram' as const, diagram: teachingDiagrams[kind] })
const explanation = (teaching: unknown = diagramTeaching()) => JSON.stringify({ short_answer: '先核对持有者标识，再决定是否释放锁。', detailed_answer: '讲解只依据本次资料快照。', teaching })

describe('diagram learning and persistent, grounded follow-up', () => {
  test('floating connectors are rejected on generation and redraw without replacing saved content', async () => {
    const bad = { ...teachingDiagrams.flow, svg: teachingDiagrams.flow.svg.replace('M140 84V170', 'M140 95V155') }
    const f = await fixture([generated(), explanation({ ...diagramTeaching('flow'), diagram: bad }), explanation(diagramTeaching('flow')), JSON.stringify({ svg: bad.svg })])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    await expect(action(f, s, { action: 'diagram' })).rejects.toThrow('起终点未接到')
    expect((await f.service.session(context, s.session_id)).state).toEqual(s.state)
    s = await action(f, s, { action: 'diagram' })
    await expect(action(f, s, { action: 'redraw' })).rejects.toThrow('起终点未接到')
    expect((await f.service.session(context, s.session_id)).state).toEqual(s.state)
  })
  test('unrenderable generated diagrams are rejected before saving and an explicit retry calls the model again', async () => {
    const tiny = structuredClone(learnerDiagram)
    tiny.svg = tiny.svg.replace('height="70"', 'height="10"').replace('y="82"', 'y="45"')
    const f = await fixture([generated(), explanation({ ...diagramTeaching('flow'), diagram: tiny }), explanation(diagramTeaching('flow'))])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    await expect(action(f, s, { action: 'diagram' })).rejects.toThrow('文字区域过小')
    expect((await f.service.session(context, s.session_id)).state).toEqual(s.state)
    s = await action(f, s, { action: 'diagram' })
    expect(s.state.progress['1']?.explanation?.teaching?.mode).toBe('diagram')
    expect(f.ai.calls).toHaveLength(3)
  })
  test('explicit redraw bypasses the cache without changing grades, reference, diagram objects or reviewed status', async () => {
    const f = await fixture([generated(), feedback(6, { teaching: diagramTeaching('flow') }), JSON.stringify({ svg: teachingDiagrams.flow.svg }), JSON.stringify({ svg: '<svg/>' })])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    s = await action(f, s, { action: 'answer', answer: '独立回答' })
    s = await f.service.finish(context, s.session_id, s.state.revision)
    const original = structuredClone(s.state.progress['1']); const record = await f.sessions.get(s.session_id, 'user-a'); const profile = await f.profile.get(context)
    f.setKnowledge('后来变更的资料')
    s = await action(f, s, { action: 'redraw' })
    expect(f.ai.calls).toHaveLength(3)
    expect(s.status).toBe('reviewed')
    expect(s.state.progress['1']).toEqual({ ...original, exposure_at: '2026-10-13T10:00:00.000Z' })
    expect(await f.profile.get(context)).toEqual(profile)
    expect((await f.sessions.get(s.session_id, 'user-a'))?.scores).toEqual(record?.scores)
    expect(f.ai.calls.at(-1)![0]!.content).not.toContain('后来变更的资料')
    await expect(action(f, s, { action: 'redraw' })).rejects.toMatchObject({ status: 502 })
    expect((await f.service.session(context, s.session_id)).state).toEqual(s.state)
  })
  test('redrawing a saved learner model preserves its original judgments and only replaces the model bindings and drawings', async () => {
    const review = { version: 1, statements: [{ quote: '先发起读取请求', verdict: 'incorrect', explanation: '还未说出分支条件', model_ids: ['request'] }], clarification: null, learner_diagram: learnerDiagram }
    const f = await fixture([generated(), feedback(), feedback(4, { teaching: diagramTeaching('flow'), recall_review: review }), JSON.stringify({ svg: teachingDiagrams.flow.svg, learner_diagram: learnerDiagram, statement_models: [['request']] }), JSON.stringify({ svg: teachingDiagrams.flow.svg, learner_diagram: { ...learnerDiagram, nodes: [{ ...learnerDiagram.nodes[0], label: 'SET NX PX A-ID' }] }, statement_models: [['request']] })])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    s = await action(f, s, { action: 'answer', answer: '原回答' }); s = await action(f, s, { action: 'recall', answer: '先发起读取请求' })
    const original = structuredClone(s.state.progress['1'])
    s = await action(f, s, { action: 'redraw' })
    expect(s.state.progress['1']).toEqual(original)
    await expect(action(f, s, { action: 'redraw' })).rejects.toThrow('原句之外')
    expect((await f.service.session(context, s.session_id)).state).toEqual(s.state)
  })
  test('fabricated learner concepts are rejected even when their model IDs link to a real quote', async () => {
    const learner = structuredClone(learnerDiagram); learner.nodes[0]!.label = 'SET NX PX A-ID'
    const review = { version: 1, statements: [{ quote: '先发起读取请求', verdict: 'incorrect', explanation: '原句判定', model_ids: ['request'] }], clarification: null, learner_diagram: learner }
    const f = await fixture([generated(), feedback(), feedback(4, { teaching: diagramTeaching('flow'), recall_review: review })])
    let s = await f.service.start(context, { topic: 'java', source: 'new' }); s = await action(f, s, { action: 'answer', answer: '原回答' })
    await expect(action(f, s, { action: 'recall', answer: '先发起读取请求' })).rejects.toThrow('原句之外')
    expect((await f.service.session(context, s.session_id)).state).toEqual(s.state)
  })
  test('cancelled or stale redraws never replace the saved diagram', async () => {
    const f = await fixture([generated(), explanation(diagramTeaching('flow')), JSON.stringify({ svg: teachingDiagrams.flow.svg }), JSON.stringify({ svg: teachingDiagrams.flow.svg })])
    let s = await f.service.start(context, { topic: 'java', source: 'new' }); s = await action(f, s, { action: 'diagram' })
    const controller = new AbortController(); f.ai.delay = async () => { controller.abort() }
    await expect(f.service.act({ ...context, signal: controller.signal }, s.session_id, { action: 'redraw', revision: s.state.revision, question_id: '1' })).rejects.toMatchObject({ status: 499 })
    expect((await f.service.session(context, s.session_id)).state).toEqual(s.state)
    let entered!: () => void; let release!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve }); const gate = new Promise<void>(resolve => { release = resolve })
    f.ai.delay = () => { entered(); return gate }
    const pending = action(f, s, { action: 'redraw' }); await waiting
    f.setDate('2026-10-14T10:00:00Z'); s = await action(f, s, { action: 'expose' }); release()
    await expect(pending).rejects.toMatchObject({ status: 409 })
    expect((await f.service.session(context, s.session_id)).state).toEqual(s.state)
  })
  test('persists all four diagram types with their reference snapshot and reuses cached diagrams without provider calls', async () => {
    for (const kind of Object.keys(teachingDiagrams) as Array<keyof typeof teachingDiagrams>) {
      const f = await fixture([generated(), explanation(diagramTeaching(kind))])
      let s = await f.service.start(context, { topic: 'java', source: 'new' })
      s = await action(f, s, { action: 'diagram' })
      expect(DrillSessionSchema.safeParse(s).success).toBeTrue()
      expect(s.state.progress['1']?.explanation?.teaching).toEqual(diagramTeaching(kind))
      expect(s.state.progress['1']?.basis?.knowledge).toContain('合成测试资料')
      const calls = f.ai.calls.length
      s = await action(f, s, { action: 'diagram' })
      expect(f.ai.calls).toHaveLength(calls)
      expect(await f.service.session(context, s.session_id)).toEqual(s)
    }
  })
  test('adding a diagram retains the original grade and uses the same reference even after knowledge changes', async () => {
    const f = await fixture([generated(), feedback(), JSON.stringify({ teaching: diagramTeaching() })])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    s = await action(f, s, { action: 'answer', question_id: '4', answer: '我的独立解释与边界' })
    const attempt = structuredClone(s.state.progress['4']!.attempt!)
    const profile = await f.profile.get(context)
    f.setKnowledge('替换后的另一份资料，不属于原讲解')
    s = await action(f, s, { action: 'diagram', question_id: '4' })
    expect(s.state.progress['4']?.attempt).toEqual({ ...attempt, feedback: { ...attempt.feedback, teaching: diagramTeaching() } })
    expect(await f.profile.get(context)).toEqual(profile)
    expect(f.ai.calls.at(-1)![0]!.content).toContain('合成测试资料')
    expect(f.ai.calls.at(-1)![0]!.content).not.toContain('替换后的另一份资料')
  })
  test('diagram selection is bound to a saved object and follow-up history survives refresh and idempotent retries', async () => {
    const f = await fixture([generated(), explanation(), '唯一标识用于核对锁的持有者。', '原子核对与删除避免两个操作之间被插入其他请求。'])
    let s = await f.service.start(context, { topic: 'java', source: 'new' }); s = await action(f, s, { action: 'explain' })
    const request = { revision: s.state.revision, question_id: '1', selection: '锁服务：保存锁的持有者标识和有效期', intent: 'explain' as const, anchor: { source: 'explanation' as const, element_id: 'lock', step: 1 }, request_id: 'first-request' }
    await expect(f.service.quickAnswer(context, s.session_id, { ...request, anchor: { ...request.anchor, element_id: 'notDisplayed' } })).rejects.toMatchObject({ status: 422 })
    const first = await f.service.quickAnswer(context, s.session_id, request)
    expect(DrillQuickAnswerResponseSchema.safeParse(first).success).toBeTrue()
    const duplicate = await f.service.quickAnswer(context, s.session_id, request)
    expect(duplicate).toEqual(first)
    expect(f.ai.calls).toHaveLength(3)
    const second = await f.service.quickAnswer(context, s.session_id, { ...request, revision: first.session.state.revision, intent: 'custom', question: '为什么核对和删除要原子执行？', thread_id: first.thread_id, request_id: 'second-request' })
    expect(second.session.state.progress['1']?.quick_threads?.[0]?.turns).toHaveLength(2)
    expect(f.ai.calls.at(-1)![0]!.content).toContain(first.answer)
    expect(f.ai.calls.at(-1)![0]!.content).toContain('为什么核对和删除要原子执行')
    expect((await f.service.session(context, s.session_id)).state).toEqual(second.session.state)
    expect((await f.profile.get(context)).topic_mastery).toEqual({})
    await expect(f.service.quickAnswer({ ...context, userId: 'user-b' }, s.session_id, request)).rejects.toMatchObject({ status: 404 })
  })
  test('reopening an ended lesson records new-day exposure without reopening the session or changing its scores', async () => {
    const f = await fixture([generated(), feedback(), generated(), feedback(), '补充讲解'])
    let old = await f.service.start(context, { topic: 'java', source: 'new' })
    old = await action(f, old, { action: 'answer', question_id: '4', answer: '首次独立应用' })
    old = await f.service.finish(context, old.session_id, old.state.revision)
    const original = await f.sessions.get(old.session_id, 'user-a')
    f.setDate('2026-10-14T10:00:00Z')
    let current = await f.service.start(context, { topic: 'java', source: 'new' })
    expect(current.state.questions[3]?.primed).toBeFalse()
    old = await action(f, old, { action: 'expose', question_id: '4' })
    expect(old.status).toBe('reviewed')
    current = await action(f, current, { action: 'answer', question_id: '4', answer: '刚回看旧讲解后的回答' })
    expect(current.state.progress['4']?.attempt?.outcome).toBe('assisted_correct')
    const quick = await f.service.quickAnswer(context, old.session_id, { revision: old.state.revision, question_id: '4', selection: '核心答法示例', intent: 'explain' })
    expect(quick.session.status).toBe('reviewed')
    expect((await f.sessions.get(old.session_id, 'user-a'))?.overall).toEqual(original?.overall)
    expect((await f.sessions.get(old.session_id, 'user-a'))?.scores).toEqual(original?.scores)
    await expect(action(f, quick.session, { action: 'answer', question_id: '4', answer: '试图重评' })).rejects.toMatchObject({ status: 409 })
  })
  test('a cancelled answer is not persisted and a concurrent finish cannot be overwritten by late follow-up', async () => {
    const f = await fixture([generated(), feedback(), '被取消的回答', '迟到的回答'])
    let s = await f.service.start(context, { topic: 'java', source: 'new' }); s = await action(f, s, { action: 'answer', answer: '我的回答' })
    const request = { revision: s.state.revision, question_id: '1', selection: '核心答法示例', intent: 'explain' as const }
    const controller = new AbortController()
    f.ai.delay = async () => { controller.abort() }
    await expect(f.service.quickAnswer({ ...context, signal: controller.signal }, s.session_id, request)).rejects.toMatchObject({ status: 499 })
    expect((await f.service.session(context, s.session_id)).state).toEqual(s.state)
    let entered!: () => void; let release!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    f.ai.delay = () => { entered(); return gate }
    const pending = f.service.quickAnswer(context, s.session_id, request)
    await waiting
    s = await f.service.finish(context, s.session_id, s.state.revision)
    release()
    await expect(pending).rejects.toMatchObject({ status: 409 })
    expect((await f.service.session(context, s.session_id)).state.progress['1']?.quick_threads).toBeUndefined()
    expect((await f.service.session(context, s.session_id)).status).toBe('reviewed')
  })
  test('invalid diagrams and omitted teaching remain explicit provider errors, preserving the prior valid lesson', async () => {
    const bad = structuredClone(teachingDiagrams.sequence); bad.edges[0]!.to = 'missing'
    const f = await fixture([generated(), '{"short_answer":"只有文字","detailed_answer":"未声明表达方式"}', explanation(), JSON.stringify({ teaching: { ...diagramTeaching(), diagram: bad } })])
    let s = await f.service.start(context, { topic: 'java', source: 'new' })
    await expect(action(f, s, { action: 'explain' })).rejects.toMatchObject({ status: 502 })
    expect((await f.service.session(context, s.session_id)).state.revision).toBe(0)
    s = await action(f, s, { action: 'explain' })
    // A separate untouched question requests a new diagram; the first stays intact.
    await expect(action(f, s, { action: 'diagram', question_id: '2' })).rejects.toMatchObject({ status: 502 })
    expect((await f.service.session(context, s.session_id)).state).toEqual(s.state)
  })
  test('recall feedback cites actual expressions, asks for clarification and retains the earlier recall on supplementation', async () => {
    const unclear = { version: 1, statements: [{ quote: '这里会等待', verdict: 'unclear', explanation: '没有说明等待的对象', model_ids: [] }], clarification: '哪个请求在等待什么？', learner_diagram: null }
    const clear = { version: 1, statements: [{ quote: '请求B等待锁', verdict: 'correct', explanation: '补充了等待者与等待对象', model_ids: [] }], clarification: null, learner_diagram: null }
    const f = await fixture([generated(), feedback(), feedback(4, { recall_review: unclear }), feedback(9, { recall_review: clear }), feedback(9, { recall_review: { ...clear, statements: [{ ...clear.statements[0], quote: '用户从未说过的内容' }] } })])
    let s = await f.service.start(context, { topic: 'java', source: 'new' }); s = await action(f, s, { action: 'answer', answer: '我还没讲清楚' })
    s = await action(f, s, { action: 'recall', answer: '这里会等待' })
    expect(s.state.progress['1']?.recall?.feedback.recall_review?.clarification).toBe('哪个请求在等待什么？')
    s = await action(f, s, { action: 'recall', answer: '请求B等待锁' })
    expect(s.state.progress['1']?.recall_history?.[0]?.answer).toBe('这里会等待')
    expect(s.state.progress['1']?.recall?.outcome).toBe('assisted_correct')
    expect(f.ai.calls.at(-1)![0]!.content).toContain('这里会等待')
    expect((await f.profile.get(context)).weak_points[0]?.times_seen).toBe(1)
    await expect(action(f, s, { action: 'recall', answer: '重复提交' })).rejects.toMatchObject({ status: 409 })
    // A different question permits recall, but a fabricated quote still fails.
    f.ai.replies.unshift(feedback())
    s = await action(f, s, { action: 'answer', question_id: '2', answer: '另一个解释' })
    await expect(action(f, s, { action: 'recall', question_id: '2', answer: '我的真实复述' })).rejects.toMatchObject({ status: 502 })
    expect((await f.service.session(context, s.session_id)).state.progress['2']?.recall).toBeUndefined()
  })
})

test('a clear diagram recall cannot silently omit the learner model or overwrite the previous record', async () => {
  const review = { version: 1, statements: [{ quote: '请求会直接读取数据库', verdict: 'incorrect', explanation: '命中缓存时无需读取数据库', model_ids: [] }], clarification: null, learner_diagram: null }
  const f = await fixture([generated(), feedback(), feedback(4, { teaching: diagramTeaching('flow'), recall_review: review })])
  let s = await f.service.start(context, { topic: 'java', source: 'new' })
  s = await action(f, s, { action: 'answer', answer: '原来的回答' })
  await expect(action(f, s, { action: 'recall', answer: '请求会直接读取数据库' })).rejects.toThrow('缺少用户理解图')
  expect((await f.service.session(context, s.session_id)).state).toEqual(s.state)
})

test('a learner-model object can be questioned using its actual quoted model rather than an inferred corrected object', async () => {
  const learner = learnerDiagram
  const review = { version: 1, statements: [{ quote: '先发起读取请求', verdict: 'correct', explanation: '这一点准确', model_ids: ['request'] }], clarification: null, learner_diagram: learner }
  const f = await fixture([generated(), feedback(), feedback(6, { teaching: diagramTeaching('flow'), recall_review: review }), '可以继续说明请求如何选择数据来源。'])
  let s = await f.service.start(context, { topic: 'java', source: 'new' })
  s = await action(f, s, { action: 'answer', answer: '原来的回答' })
  s = await action(f, s, { action: 'recall', answer: '先发起读取请求' })
  const result = await f.service.quickAnswer(context, s.session_id, { revision: s.state.revision, question_id: '1', selection: '读取请求：先发起读取请求', intent: 'explain', anchor: { source: 'learner', element_id: 'request', step: 1 } })
  expect(DrillQuickAnswerResponseSchema.safeParse(result).success).toBeTrue()
  const modelLine = f.ai.calls.at(-1)![0]!.content.split('\n').find(line => line.startsWith('当前图形模型（包含关系与连线端点）：'))!
  expect(JSON.parse(modelLine.slice(modelLine.indexOf('：') + 1))).toEqual(learner)
  expect(result.session.state.progress['1']?.recall?.answer).toBe('先发起读取请求')
})
