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
