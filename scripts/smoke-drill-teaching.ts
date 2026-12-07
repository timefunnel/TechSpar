import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { strict as assert } from 'node:assert'
import { DrillSessionSchema, DrillQuickAnswerResponseSchema, LlmSettingsSchema } from '@techspar/contracts'
import { DrillLearningService, ProfileService, type ChatCompleteOptions, type ChatMessage, type DrillSessionView, type ProfileDependencies, type RequestContext, type TextGenerationUseCases } from '@techspar/core'
import { BunInterviewSessionRepository } from '@techspar/db'
import { FileCandidateProfileRepository } from '@techspar/platform'
import { OpenAiChatDriverFactory } from '@techspar/providers'

// Opt-in, paid integration test. Never runs as part of CI. The config is an
// existing provider.json containing { llm: ... }; no production data is loaded.
const args = parseArgs({ options: { config: { type: 'string' }, bridge: { type: 'string' }, output: { type: 'string' }, case: { type: 'string', default: 'all' }, retries: { type: 'string', default: '0' } } }).values
const retries = Number(args.retries)
if (![0, 1].includes(retries)) throw new Error('--retries 只接受 0 或 1；重试仍计入 18 次请求上限')
if ((!args.config === !args.bridge) || !args.output) throw new Error('用法：bun run smoke:drill-teaching (--config <私有provider.json> | --bridge <本机Node模型桥接.mjs>) --output <临时报告.json> [--case all|sequence|flow|state|structure|workflow]')
const config = args.config ? LlmSettingsSchema.parse(JSON.parse(await readFile(resolve(args.config), 'utf8')).llm) : undefined
if (config && (!config.api_base || !config.api_key || !config.model || config.use_platform)) throw new Error('测试配置必须显式填写 api_base、api_key、model，并使用自己的测试凭据')
const cases = {
  sequence: {
    question: '请用时序图解释 Redis 锁的有效期结束后，旧持有者为何必须核对唯一标识才能释放锁。',
    reference: '本例讨论单个 Redis 实例上的互斥锁，不讨论 Redis 集群故障转移。获取使用 SET key uniqueValue NX PX milliseconds，将唯一持有者标识与租约一起原子写入。A 执行过慢导致租约到期后，B 可以获得新锁，值变成 B 的唯一标识。此时 A 不能直接 DEL key；必须原子地比较锁值是否仍等于 A 的标识，匹配才删除。可用 Lua 脚本将比较和删除合并为原子操作。该机制避免误删其他持有者的锁，但不会自动阻止 A 在租约到期后继续执行业务；必要时需要 fencing token 或业务层校验。',
  },
  flow: {
    question: '请用流程图解释一次 Cache Aside 读取：缓存命中与未命中分别走哪条路径。',
    reference: '本例只讨论缓存数据与数据库保持可接受一致性的读取路径，省略异常处理、并发回填和失效策略。客户端先按 key 查询缓存。命中时直接返回缓存值，不读取数据库。未命中时读取数据库，再将得到的值回填缓存并设置过期时间，最后向客户端返回该值。命中与未命中是互斥分支，不能把数据库查询画成所有读取都必经的步骤。',
  },
  state: {
    question: '请用状态图解释 Java 线程竞争 synchronized 监视器锁，以及执行结束时的状态变化。',
    reference: '只展示相关的部分 Java Thread.State。RUNNABLE 表示线程可运行，可能正在执行。线程进入 synchronized 同步区域但没有取得所需监视器锁时进入 BLOCKED；取得锁后可回到 RUNNABLE。线程执行结束进入 TERMINATED，不能重新 start 同一个线程对象。BLOCKED 等待的是监视器锁，不能与等待条件的 WAITING 或 TIMED_WAITING 混为一谈。',
  },
  structure: {
    question: '请用结构图区分线程栈里的局部引用与堆对象：哪些是包含关系，哪些是引用关系。',
    reference: '采用简化的 Java 内存示意，不讨论逃逸分析、栈上分配和实际物理内存布局。进程地址空间中包含堆与线程栈等区域。当前方法栈帧中的局部变量可以保存对堆对象的引用。堆包含该对象；栈帧包含局部引用，引用通过一条连接指向对象。不能把被引用对象画成局部变量内部的子对象，也不能把引用自身说成业务对象。',
  },
}
type Kind = keyof typeof cases
const selected = args.case!
if (!['all', 'workflow', ...Object.keys(cases)].includes(selected)) throw new Error('未知验收样例：' + selected)
const root = await mkdtemp(join(tmpdir(), 'techspar-model-smoke-'))
const sessions = new BunInterviewSessionRepository(join(root, 'test.db'))
sessions.initialize()
const context: RequestContext = { userId: 'model-smoke', requestId: 'real-model-smoke', signal: new AbortController().signal }
const report: { model: string; provider?: string; transport: string; started_at: string; passed: string[]; calls: Array<Record<string, unknown>>; attempt_failures: Array<{ stage: string; attempt: number; error: string }>; sessions: Record<string, DrillSessionView>; error?: string; finished_at?: string } = { model: config?.model ?? 'native-bridge', transport: config ? 'openai-compatible' : 'native-bridge', started_at: new Date().toISOString(), passed: [], calls: [], attempt_failures: [], sessions: {} }
let stage = 'initialization'; let requests = 0
const countedFetch: typeof fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  if (++requests > 18) throw new Error('达到本次验收的 18 次网络请求上限')
  return fetch(input, init)
}, { preconnect: fetch.preconnect })
const driver = config ? new OpenAiChatDriverFactory({ fetch: countedFetch }).create({ ...config, source: 'user' }) : undefined
const ai: TextGenerationUseCases = {
  async complete(callContext: RequestContext, messages: readonly ChatMessage[], options?: ChatCompleteOptions) {
    const started = Date.now()
    console.log('MODEL_CALL', stage)
    let result: { text: string; promptTokens?: number; completionTokens?: number; model?: string; provider?: string }
    const budget = options?.maxTokens ?? 16384
    if (budget > 16384) throw new Error('单次输出预算不得超过 16384 token')
    if (driver) result = await driver.complete(messages, AbortSignal.any([callContext.signal, AbortSignal.timeout(180000)]), { ...options, maxTokens: budget })
    else {
      if (++requests > 18) throw new Error('达到本次验收的 18 次模型调用上限')
      const child = Bun.spawn(['node', resolve(args.bridge!)], { stdin: new Blob([JSON.stringify({ messages, options: { ...options, maxTokens: budget } })]), stdout: 'pipe', stderr: 'pipe' })
      const timer = setTimeout(() => child.kill('SIGTERM'), 180000)
      try {
        const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
        if (status !== 0) throw new Error('本机模型桥接失败：' + stderr.slice(-1500))
        result = JSON.parse(stdout)
        if (!result.text?.trim() || !result.model) throw new Error('模型桥接必须返回非空 text 和真实 model')
        report.model = result.model
        report.provider = result.provider
      } finally { clearTimeout(timer) }
    }
    report.calls.push({ stage, elapsed_ms: Date.now() - started, prompt_tokens: result.promptTokens, completion_tokens: result.completionTokens, response: result.text })
    await writeFile(resolve(args.output!), JSON.stringify(report, null, 2), { mode: 0o600 })
    console.log('MODEL_RESULT', stage, 'ms=' + (Date.now() - started), 'tokens=' + result.completionTokens)
    return result.text
  },
  async *stream() { throw new Error('此验收只允许非流式教学调用') },
}
const repository = new FileCandidateProfileRepository(root)
const forbidden = new Proxy({}, { get() { return () => { throw new Error('验收不允许额外调用资料或向量模型') } } })
const profile = new ProfileService({ repository, sessions, ai, embeddings: forbidden, vectors: forbidden, tasks: forbidden, resume: forbidden, knowledgeStore: forbidden } as unknown as ProfileDependencies)
let reference: string = cases.sequence.reference
const knowledgeStore: ProfileDependencies['knowledgeStore'] = {
  async loadTopics() { return { java: { name: '合成知识验收', icon: '', dir: 'java' } } }, async sourceRevision() { return undefined }, async saveTopics() {}, async createTopic() {}, async updateTopic() {}, async removeTopic() { return false }, async ensureTopic() {}, async listCore() { return [] }, async writeCore() {}, async deleteCore() { return false }, async readHighFrequency() { return '' }, async writeHighFrequency() {},
}
const service = new DrillLearningService({ sessions, profile, ai, ids: { next: () => crypto.randomUUID() }, knowledge: { async context() { return reference } }, knowledgeStore })
const pass = (name: string) => { report.passed.push(name); console.log('PASS', name) }
// Explicitly opt-in to simulating the user's retry after a visible failure.
// Never repair a response, replace the channel, or erase the failed attempt.
async function perform<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await operation() }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      report.attempt_failures.push({ stage, attempt: attempt+1, error: config ? message.replaceAll(config.api_key, '[REDACTED]') : message })
      await writeFile(resolve(args.output!), JSON.stringify(report, null, 2), { mode: 0o600 })
      if (attempt >= retries) throw error
      console.error('MODEL_EXPLICIT_RETRY', stage, 'after=' + message)
    }
  }
}
const fail = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  const failure = stage + '：' + (config ? message.replaceAll(config.api_key, '[REDACTED]') : message)
  report.error = report.error ? report.error + '\n' + failure : failure
  console.error('MODEL_SMOKE_FAILED', failure)
  process.exitCode = 1
}
const act = async (session: DrillSessionView, action: 'diagram' | 'redraw' | 'answer' | 'recall' | 'explain', answer?: string) => {
  const result = await perform(async () => {
    try { return await service.act(context, session.session_id, { revision: session.state.revision, question_id: 'q', action, ...(answer ? { answer } : {}) }) }
    catch (error) { assert.deepEqual((await service.session(context, session.session_id)).state, session.state, '失败不得修改原记录'); throw error }
  })
  DrillSessionSchema.parse(result)
  assert.deepEqual(await service.session(context, result.session_id), result, '刷新后记录必须一致')
  return result
}
async function seed(kind: Kind): Promise<DrillSessionView> {
  const question = { id: 'q', question: cases[kind].question, focus_area: cases[kind].question, difficulty: 2, kind: 'scenario' as const, options: [], review_point: cases[kind].question, primed: false }
  const id = crypto.randomUUID()
  await sessions.create({ sessionId: id, userId: context.userId!, mode: 'topic_drill', topic: 'java', questions: [question], meta: { drill_learning: { version: 1, revision: 0, source: 'new', questions: [question], progress: { q: { hints: [] } } } } })
  return service.session(context, id)
}
try {
  for (const kind of Object.keys(cases) as Kind[]) {
    if (selected !== 'all' && selected !== 'workflow' && selected !== kind) continue
    if (selected === 'workflow' && kind !== 'sequence') continue
    try {
    reference = cases[kind].reference; stage = 'diagram-' + kind
    let session = await act(await seed(kind), 'diagram')
    const teaching = session.state.progress.q!.explanation!.teaching!
    assert.equal(teaching.mode, 'diagram')
    assert(teaching.mode === 'diagram' && teaching.diagram.kind === kind, '模型没有按题意选择所需图形')
    assert.equal(session.state.progress.q!.basis!.knowledge, reference)
    const calls = report.calls.length
    session = await act(session, 'diagram')
    assert.equal(report.calls.length, calls, '已有图解不应重复请求模型')
    report.sessions[kind] = session
    pass(kind + '：图解协议、资料快照、持久化与缓存')
    } catch (error) { fail(error) }
  }
  if (selected === 'all' || selected === 'workflow') {
    assert(report.sessions.sequence, '连续学习验收需要已通过的时序图解')
    reference = cases.sequence.reference
    stage = 'generate-questions'
    const generated = await perform(() => service.start(context, { topic: 'java', source: 'new' }))
    DrillSessionSchema.parse(generated)
    assert.deepEqual(generated.state.questions.map(question => question.kind), ['judgment', 'choice', 'code', 'scenario'])
    pass('真实模型生成四类训练题')

    let session = report.sessions.sequence!
    const answer = 'A 的锁到期以后，A 的业务结束就能直接删除锁，不需要核对 value，因为最初是 A 获得的锁。'
    stage = 'grade-answer'; session = await act(session, 'answer', answer)
    const originalAttempt = structuredClone(session.state.progress.q!.attempt!)
    const before = await profile.get(context)
    const teaching = session.state.progress.q!.explanation!.teaching!
    assert(teaching.mode === 'diagram')
    const element = teaching.diagram.nodes.find(node => /锁|Redis/i.test(node.label)) ?? teaching.diagram.nodes[0]!
    const selection = element.label + '：' + element.description
    const anchor = { source: 'explanation' as const, element_id: element.id, step: element.step }
    stage = 'follow-up-first'
    const first = await perform(() => service.quickAnswer(context, session.session_id, { revision: session.state.revision, question_id: 'q', selection, intent: 'explain', anchor, request_id: crypto.randomUUID() }))
    DrillQuickAnswerResponseSchema.parse(first)
    stage = 'follow-up-continuation'
    const second = await perform(() => service.quickAnswer(context, session.session_id, { revision: first.session.state.revision, question_id: 'q', selection, intent: 'custom', question: '结合刚才的解释，为什么核对 value 和删除锁必须是原子操作？', thread_id: first.thread_id, anchor, request_id: crypto.randomUUID() }))
    DrillQuickAnswerResponseSchema.parse(second)
    assert.equal(second.session.state.progress.q!.quick_threads![0]!.turns.length, 2)
    session = second.session
    pass('真实模型两轮追问与刷新后的连续历史')

    stage = 'recall-correction'; session = await act(session, 'recall', answer)
    const review = session.state.progress.q!.recall!.feedback.recall_review!
    assert(review.statements.some(statement => statement.verdict === 'incorrect'), '必须识别直接删除其他持有者锁的错误')
    assert(review.learner_diagram, '明确的关系错误应还原用户模型')
    assert.equal(session.state.progress.q!.recall!.feedback.teaching!.mode, 'diagram')
    assert.deepEqual(session.state.progress.q!.attempt, originalAttempt, '追问和复述不得覆盖原题评分')
    assert.deepEqual(await profile.get(context), before, '追问和复述不得增加独立掌握证据')
    report.sessions.workflow = session
    pass('真实模型引用原句纠错、模型对照、原评分与掌握度保持不变')
    stage = 'explicit-redraw'
    const originalRecall = structuredClone(session.state.progress.q!.recall!)
    const diagram = originalRecall.feedback.teaching!
    session = await act(session, 'redraw')
    const redrawn = session.state.progress.q!.recall!
    assert.equal(redrawn.feedback.score, originalRecall.feedback.score)
    assert.deepEqual(redrawn.feedback.recall_review!.statements.map(({ model_ids: _ids, ...statement }) => statement), review.statements.map(({ model_ids: _ids, ...statement }) => statement))
    assert(diagram.mode === 'diagram' && redrawn.feedback.teaching!.mode === 'diagram')
    if (diagram.mode === 'diagram' && redrawn.feedback.teaching!.mode === 'diagram') assert.deepEqual({ ...redrawn.feedback.teaching!.diagram, svg: '' }, { ...diagram.diagram, svg: '' }, '重绘不得修改修正模型的关系或文案')
    assert.deepEqual(session.state.progress.q!.attempt, originalAttempt)
    assert.deepEqual(await profile.get(context), before)
    report.sessions.workflow = session
    pass('真实模型显式重绘、原句提取与原评分隔离')
  }
} catch (error) {
  fail(error)
} finally {
  report.finished_at = new Date().toISOString()
  await writeFile(resolve(args.output), JSON.stringify(report, null, 2), { mode: 0o600 })
  sessions.close()
  await rm(root, { recursive: true })
  console.log('MODEL_SMOKE_COMPLETE', JSON.stringify({ passed: report.passed.length, calls: report.calls.length, requests, success: !report.error }))
}
