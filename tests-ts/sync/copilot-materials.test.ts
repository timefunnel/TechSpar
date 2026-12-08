import { afterEach, expect, test } from 'bun:test'
import { CopilotPrepService, PersistentTaskQueue, ProfileService, ProfileMemoryIndexService, ResumeService, type CopilotDependencies, type TaskRecord } from '@techspar/core'
import { BunProfileMemoryIndexRepository } from '@techspar/db'
import { copilotTaskFixture } from '../helpers/copilot-task-fixture.ts'
import { copilotAcceptedResult } from '../helpers/copilot-source-data.ts'
import { unavailable } from '../contracts/test-app.ts'
import { dependencyStub } from '../contracts/real-service-harness.ts'

const cleanups: Array<() => void> = []
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close() })
function gate() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve }); return { promise, release } }
async function fixture() {
  const f = await copilotTaskFixture(), errors: unknown[] = []
  cleanups.push(() => f.database.close())
  await f.tasks.fail(f.taskId, f.account, 'worker-one', '合成队列准备')
  const queue = new PersistentTaskQueue(f.tasks, { runWithContext: (task, execution, action) => f.authority.run(task, execution, action), onError: error => errors.push(error), recoveryPolicy: () => 'unknown' })
  cleanups.push(() => queue.stop())
  const context = { userId: f.account, requestId: 'copilot-materials', signal: new AbortController().signal }, embeddings: CopilotDependencies['embeddings'] = { async embed(_context, texts) { return texts.map(() => new Float32Array([1, 0])) }, async signature() { return 'a'.repeat(64) }, reset() {} }
  const indexStore = new BunProfileMemoryIndexRepository(f.database, { current: account => f.profile.memorySource(account), authorize: account => f.scope.permits(account) }), index = new ProfileMemoryIndexService(f.profile, indexStore, embeddings)
  const resume = new ResumeService({ store: f.resumes, extractor: { async extract() { return '合成原简历输入' } }, index: { async invalidate() {} }, ai: unavailable as never, transcription: unavailable as never })
  const profile = new ProfileService({ repository: f.profile, reviewInputs: f.sessions, sessions: f.sessionBusiness, memories: index, tasks: queue, ai: unavailable as never, embeddings, resume, knowledgeStore: unavailable as never,
    context(userId, operation) { const signal = f.scope.current()?.signal; if (!signal) throw new Error('Missing real task context'); return { userId, requestId: operation, signal } }, sourceTaskToken: () => f.scope.current()?.task?.token, topicName: () => undefined })
  let calls = 0
  const result = copilotAcceptedResult()
  const ai: CopilotDependencies['ai'] = { async complete(_context, messages) {
    calls++
    const system = messages[0]?.content ?? ''
    if (system.includes('面试情报分析师')) return result.company_report
    if (system.includes('JD 分析引擎')) return JSON.stringify(result.jd_analysis)
    if (system.includes('匹配分析引擎')) return JSON.stringify(result.fit_report)
    if (system.includes('面试策略引擎')) return JSON.stringify(result.question_strategy_tree)
    throw new Error('Unexpected Copilot model step')
  }, async *stream() {} }
  const deps: CopilotDependencies = { repository: f.copilot, tasks: queue, ids: { next: () => crypto.randomUUID() }, ai, embeddings, profile, resume,
    settings: dependencyStub<CopilotDependencies['settings']>({ async loadProvider() { return { services: { tavily_api_key: 'synthetic-search', dashscope_api_key: '', oss_access_key_id: '', oss_access_key_secret: '', oss_bucket: '', oss_endpoint: '' } } } }),
    search: { async search() { return [{ title: '合成原公司材料', content: '合成原文', url: 'https://example.test' }] } }, asr: unavailable as never }
  const service = new CopilotPrepService(deps)
  queue.register('copilot_prep', (task, execution) => service.runPrepTask(task, execution))
  const enqueue = () => f.run(() => queue.enqueue({ taskId: f.taskId, userId: f.account, type: 'copilot_prep', payload: { prep_id: f.prepId } }))
  const settled = async (): Promise<TaskRecord> => {
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) { const task = (await queue.get(f.taskId, f.account))!; if (!['pending', 'running'].includes(task.status)) return task; await new Promise(resolve => setTimeout(resolve, 2)) }
    throw new Error('Copilot task did not settle')
  }
  return { ...f, context, queue, deps, service, enqueue, settled, errors, calls: () => calls }
}

test('the real queue preserves every returned model step and original task PDF after a malformed later step', async () => {
  const f = await fixture(), original = f.deps.ai.complete.bind(f.deps.ai), raw = '{"raw_later_output":"未完成结构"'
  let modelCalls = 0
  f.deps.ai.complete = async (context, messages, options) => { modelCalls++; return messages[0]?.content.includes('面试策略引擎') ? raw : original(context, messages, options) }
  await f.enqueue(); expect((await f.settled()).status).toBe('error')
  expect(await f.copilot.getPrep(f.prepId, f.account)).toMatchObject({ result: null })
  const rows = f.database.query<{ result: string }, []>('SELECT result FROM task_result_candidates').all()
  expect(rows).toHaveLength(1)
  expect(JSON.parse(rows[0]!.result)).toMatchObject({ kind: 'copilot_preparation_materials', steps: { strategy: { raw }, company: { raw: expect.any(String) }, jd: { raw: expect.any(String) }, fit: { raw: expect.any(String) } }, original_task_input: { task_type: 'copilot_prep', copilot_input: { prep_id: f.prepId, pdf: { key: { id: 'pdf' } } } } })
  expect(f.calls()).toBe(3)
  expect(modelCalls).toBe(4)
})

test('late partial Copilot output after changing the PDF is retained under the original input and visible as a task failure', async () => {
  const f = await fixture(), entered = gate(), provider = gate(), original = f.deps.ai.complete.bind(f.deps.ai), pdf = f.resumes.capturePdfInput(f.account)!
  f.deps.ai.complete = async (context, messages, options) => { if (messages[0]?.content.includes('面试策略引擎')) { entered.release(); await provider.promise } return original(context, messages, options) }
  await f.enqueue(); await entered.promise
  await f.run(() => f.resumes.replace(f.account, 'later.pdf', new TextEncoder().encode('%PDF-1.7\nchanged after model input\n%%EOF')))
  provider.release(); expect((await f.settled()).status).toBe('error')
  expect(await f.service.get(f.context, f.prepId)).toMatchObject({ status: 'error' })
  expect(await f.copilot.getPrep(f.prepId, f.account)).toMatchObject({ result: null })
  const candidate = JSON.parse(f.database.query<{ result: string }, []>('SELECT result FROM task_result_candidates').get()!.result)
  expect(candidate.steps.strategy.raw).toBe(JSON.stringify(copilotAcceptedResult().question_strategy_tree))
  expect(candidate.original_task_input.copilot_input.pdf).toEqual(pdf)
  expect(f.calls()).toBe(4)
})

for (const dependency of ['resume', 'profile', 'search'] as const) test(`a real ${dependency} failure is reported instead of fabricating empty input or a successful prep`, async () => {
  const f = await fixture(), error = new Error(`synthetic ${dependency} failure`)
  if (dependency === 'resume') f.deps.resume.text = async () => { throw error }
  else if (dependency === 'profile') f.deps.profile.get = async () => { throw error }
  else f.deps.search.search = async () => { throw error }
  await f.enqueue(); expect(await f.settled()).toMatchObject({ status: 'error', error: error.message })
  expect(await f.service.get(f.context, f.prepId)).toMatchObject({ status: 'error', error: error.message })
  expect(await f.copilot.getPrep(f.prepId, f.account)).toMatchObject({ result: null })
  expect(f.calls()).toBe(dependency === 'search' ? 2 : 0)
})

test('a saved prep stays processing during binding and retry reuses the original result and prediction identity without more model calls', async () => {
  const f = await fixture(), originalAi = f.deps.ai.complete.bind(f.deps.ai), entered = gate(), binding = gate()
  let modelCalls = 0
  f.deps.ai.complete = async (context, messages, options) => {
    modelCalls++
    if (messages[0]?.content.includes('匹配分析引擎')) return JSON.stringify({ ...copilotAcceptedResult().fit_report, gaps: [{ point: '原始预测证据', risk: 'high', mitigation: '' }] })
    return originalAi(context, messages, options)
  }
  const append = f.profile.appendEvent.bind(f.profile)
  f.profile.appendEvent = (...args) => { if (args[3].kind === 'predicted') throw new Error('synthetic binding failure'); return append(...args) }
  const add = f.deps.profile.addPredictedWeakPoints!.bind(f.deps.profile), hashes: string[] = []
  let first = true
  f.deps.profile.addPredictedWeakPoints = async input => { hashes.push(input.sourceHash); if (first) { entered.release(); await binding.promise }; await add(input) }
  await f.enqueue(); await entered.promise
  expect(await f.service.get(f.context, f.prepId)).toMatchObject({ status: 'running', progress: '正在完成准备…' })
  expect(await f.service.list(f.context)).toMatchObject([{ status: 'running' }])
  binding.release(); expect((await f.settled()).status).toBe('error')
  expect(await f.service.get(f.context, f.prepId)).toMatchObject({ status: 'error', fit_report: { gaps: [{ point: '原始预测证据' }] } })
  first = false; f.profile.appendEvent = append
  const calls = f.calls(), totalCalls = modelCalls, stored = (await f.copilot.getPrep(f.prepId, f.account))!.result
  expect(totalCalls).toBe(4)
  expect(stored).toMatchObject({ generation_materials: { company: { raw: expect.any(String) }, jd: { raw: expect.any(String), options: { jsonMode: true, reasoningEffort: 'low' } }, fit: { messages: [{ role: 'system' }, { role: 'user', content: expect.stringContaining('合成原简历输入') }] }, strategy: { raw: expect.any(String) } } })
  await f.enqueue(); expect((await f.settled()).status).toBe('done')
  expect(f.calls()).toBe(calls); expect(hashes).toHaveLength(2); expect(hashes[0]).toBe(hashes[1])
  expect(modelCalls).toBe(totalCalls)
  expect((await f.copilot.getPrep(f.prepId, f.account))!.result).toEqual(stored)
  expect(f.profile.snapshot(f.account).profile.weak_points).toMatchObject([{ point: '原始预测证据', times_seen: 1 }])
  expect(f.database.query('SELECT 1 FROM profile_artifacts').all()).toHaveLength(1)
  expect(f.database.query('SELECT 1 FROM profile_events').all()).toHaveLength(1)
  await f.enqueue(); expect((await f.settled()).status).toBe('done'); expect(f.calls()).toBe(calls)
  expect(modelCalls).toBe(totalCalls)
  expect(f.profile.snapshot(f.account).profile.weak_points[0]!.times_seen).toBe(1)
})

async function waitTask(f: Awaited<ReturnType<typeof fixture>>, prepId: string): Promise<TaskRecord> {
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) { const task = (await f.queue.get(`copilot_prep:${prepId}`, f.account))!; if (!['pending', 'running'].includes(task.status)) return task; await new Promise(resolve => setTimeout(resolve, 2)) }
  throw new Error('Copilot task did not settle')
}

test('concurrent submission and confirmation after a lost response return the same original prep without repeating model calls or authorization', async () => {
  const f = await fixture(), request = { jd_text: '同一份合成 JD', company: '公司', position: '岗位', request_id: crypto.randomUUID() }, entered = gate(), provider = gate(), complete = f.deps.ai.complete.bind(f.deps.ai)
  f.deps.ai.complete = async (...args) => { entered.release(); await provider.promise; return complete(...args) }
  const results = await f.run(() => Promise.all([f.service.start(f.context, request), f.service.start(f.context, request)]))
  expect(results[0]).toEqual(results[1]); const prepId = results[0]!.prep_id
  await entered.promise
  const authority = f.database.query<{ content: string }, [string]>('SELECT content FROM task_source_authorizations WHERE task_id=?').get(`copilot_prep:${prepId}`)!.content
  expect(await f.run(() => f.service.start(f.context, request))).toEqual({ prep_id: prepId })
  expect(f.database.query<{ content: string }, [string]>('SELECT content FROM task_source_authorizations WHERE task_id=?').get(`copilot_prep:${prepId}`)!.content).toBe(authority)
  provider.release(); expect((await waitTask(f, prepId)).status).toBe('done')
  const calls = f.calls()
  expect(await f.run(() => f.service.start(f.context, request))).toEqual({ prep_id: prepId }); expect(f.calls()).toBe(calls)
  await expect(f.run(() => f.service.start(f.context, { ...request, jd_text: '改变同请求的输入' }))).rejects.toMatchObject({ code: 'task_request_conflict' })
  expect((await f.copilot.listPreps(f.account)).filter(value => value.prep_id === prepId)).toHaveLength(1)
  await f.run(() => f.copilot.deletePrep(prepId, f.account))
  await expect(f.run(() => f.service.start(f.context, request))).rejects.toMatchObject({ code: 'copilot_source_deleted' })
  expect(f.calls()).toBe(calls)
})

test('a failed prep confirmation does not regenerate; explicit saved-result binding retries are atomic, monotonic and idempotent', async () => {
  const f = await fixture(), entered = gate(), binding = gate(), request = { jd_text: '合成稳定请求', request_id: crypto.randomUUID() }
  const complete = f.deps.ai.complete.bind(f.deps.ai)
  f.deps.ai.complete = async (context, messages, options) => messages[0]?.content.includes('匹配分析引擎') ? JSON.stringify({ ...copilotAcceptedResult().fit_report, gaps: [{ point: '稳定预测', risk: 'high', mitigation: '' }] }) : complete(context, messages, options)
  const add = f.deps.profile.addPredictedWeakPoints!.bind(f.deps.profile)
  f.deps.profile.addPredictedWeakPoints = async () => { throw new Error('合成绑定失败') }
  const { prep_id: prepId } = await f.run(() => f.service.start(f.context, request))
  const failed = await waitTask(f, prepId); expect(failed.status).toBe('error')
  const calls = f.calls()
  expect(await f.run(() => f.service.start(f.context, request))).toEqual({ prep_id: prepId }); expect((await waitTask(f, prepId)).attempts).toBe(failed.attempts)
  expect(await f.service.get(f.context, prepId)).toMatchObject({ can_retry_binding: true, task_attempt: failed.attempts })
  f.deps.profile.addPredictedWeakPoints = async input => { entered.release(); await binding.promise; await add(input) }
  const retry = { request_id: crypto.randomUUID(), expected_attempt: failed.attempts }
  await f.run(() => f.service.retry(f.context, prepId, retry)); await entered.promise
  expect(await f.run(() => f.service.retry(f.context, prepId, retry))).toEqual({ prep_id: prepId })
  await expect(f.run(() => f.service.retry(f.context, prepId, { ...retry, request_id: crypto.randomUUID() }))).rejects.toMatchObject({ code: 'task_retry_conflict' })
  binding.release(); const done = await waitTask(f, prepId); expect(done.status).toBe('done'); expect(done.attempts).toBe(failed.attempts + 1)
  expect(await f.run(() => f.service.retry(f.context, prepId, retry))).toEqual({ prep_id: prepId })
  expect(await f.run(() => f.service.start(f.context, request))).toEqual({ prep_id: prepId }); expect(f.calls()).toBe(calls)
  expect(f.profile.snapshot(f.account).profile.weak_points[0]!.times_seen).toBe(1)
})

test('binding retries reject changed original PDF input without resetting the failed task or discarding saved results', async () => {
  const f = await fixture(), request = { jd_text: '合成原始准备', request_id: crypto.randomUUID() }
  f.deps.profile.addPredictedWeakPoints = async () => { throw new Error('合成绑定失败') }
  const complete = f.deps.ai.complete.bind(f.deps.ai)
  f.deps.ai.complete = async (context, messages, options) => messages[0]?.content.includes('匹配分析引擎') ? JSON.stringify({ ...copilotAcceptedResult().fit_report, gaps: [{ point: '原预测', risk: 'high', mitigation: '' }] }) : complete(context, messages, options)
  const { prep_id: prepId } = await f.run(() => f.service.start(f.context, request)), failed = await waitTask(f, prepId), original = (await f.copilot.getPrep(prepId, f.account))!.result
  await f.run(() => f.resumes.replace(f.account, 'later.pdf', new TextEncoder().encode('%PDF-1.7\nlater PDF\n%%EOF')))
  await expect(f.run(() => f.service.retry(f.context, prepId, { request_id: crypto.randomUUID(), expected_attempt: failed.attempts }))).rejects.toMatchObject({ code: 'copilot_input_changed' })
  expect(await f.queue.get(`copilot_prep:${prepId}`, f.account)).toEqual(failed)
  expect((await f.copilot.getPrep(prepId, f.account))!.result).toEqual(original)
})
