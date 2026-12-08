import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { CopilotPrepService, CopilotRealtimeService, SyncWorkspaceService, type CopilotDependencies, type CopilotRealtimeConnection, type CopilotSessionState, type SourceWriterFence } from '@techspar/core'
import { BunCopilotRepository, BunCopilotSourceRepository, BunSyncBlobRepository, BunSyncRepository, BunUserRepository } from '@techspar/db'
import { AsyncSourceMutationScope } from '@techspar/platform'
import { blobTransport } from './helpers/blob-transport.ts'
import { copilotAcceptedResult, copilotSourceAt as at } from '../helpers/copilot-source-data.ts'
import { dependencyStub } from '../contracts/real-service-harness.ts'
import { unavailable } from '../contracts/test-app.ts'

const databases: Database[] = []
afterEach(() => { for (const database of databases.splice(0).reverse()) database.close() })
async function fixture(mode: 'server' | 'replica' = 'replica', accountId = 'owner') {
  const database = new Database(':memory:'); databases.push(database)
  const users = new BunUserRepository(database, `${accountId}@example.test`); users.initialize(); await users.create({ id: accountId, email: `${accountId}@example.test`, password: 'unused', name: '合成 Copilot 账户' })
  const scope = new AsyncSourceMutationScope(id => users.authorizationVersion(id)); let allowed = true, lateRevoke = false, fences: readonly SourceWriterFence[] | undefined, token: string | null = null
  const blobs: BunSyncBlobRepository = new BunSyncBlobRepository(database, { accountByteLimit: 100 * 1024 * 1024, serverEpoch: () => sync.info().epoch, authorizeSource: id => allowed && scope.permits(id), authorizeDevice: principal => allowed && principal.accountId === accountId })
  const repository: BunCopilotSourceRepository = new BunCopilotSourceRepository(database, blobs, { run: (id, keys, action) => sync.sourceTransaction(id, keys, action) }, () => sync.info().instanceId, id => allowed && scope.permits(id), () => false, () => token, () => fences)
  const adapters = repository.sources.map(source => ({ ...source, validateReferences(db: Database, account: string) { source.validateReferences?.(db, account); if (lateRevoke) allowed = false } }))
  const sync: BunSyncRepository = new BunSyncRepository(database, adapters, mode === 'server' ? { mode, authorize: principal => allowed && principal.accountId === accountId, authorizeSource: id => allowed && scope.permits(id), validateAttachment: (id, ref) => blobs.requireReference(id, ref) } : { mode, authorizeSource: id => allowed && scope.permits(id), validateAttachment: (id, ref) => blobs.requireReference(id, ref) })
  database.query('INSERT INTO source_migrations VALUES (?,?,?,?,?)').run('copilot', 1, '{}', '', at)
  const edit = <T>(action: () => T) => scope.run({ accountId, authVersion: 0, expiresAt: Date.now() + 600000, guard: () => allowed }, action)
  const ready = async (id = crypto.randomUUID()) => { await edit(() => repository.createPrep({ prepId: id, userId: accountId, company: '合成公司', position: '合成岗位', jdText: '合成原 JD' })); await edit(() => repository.completePrep(id, accountId, copilotAcceptedResult())); return id }
  return { database, users, scope, accountId, blobs, repository, sync, edit, ready, revoke: () => { allowed = false }, revokeBeforeCommit: () => { lateRevoke = true }, task: (value: string | null, expected?: readonly SourceWriterFence[]) => { token = value; fences = expected } }
}
const state = (userId: string, prepId: string, id = crypto.randomUUID()): CopilotSessionState => ({ session_id: id, user_id: userId, prep_id: prepId, conversation: [{ role: 'hr', text: '原问题', at }], last_node_id: 'root', turn_count: 1, status: 'active', created_at: at, updated_at: at })
function realtime(f: Awaited<ReturnType<typeof fixture>>) {
  const calls = { embedding: 0, asr: 0 }, deps: CopilotDependencies = { repository: f.repository, tasks: { get: async () => undefined, enqueue: unavailable as never }, ids: unavailable as never,
    ai: { async complete() { return JSON.stringify({ phase: 'technical', last_answer_feedback: '合成完整分析', covered_topics: [], uncovered_topics: [], strategy_tip: '原策略' }) }, async *stream() { yield '合成已保存答案' } },
    embeddings: { async signature() { return 'synthetic-model-v1' }, async embed(_context, texts) { calls.embedding++; return texts.map(() => new Float32Array([1, 0])) }, reset() {} },
    profile: unavailable as never, resume: unavailable as never, search: unavailable as never,
    settings: dependencyStub<CopilotDependencies['settings']>({ async loadProvider() { return { services: { dashscope_api_key: 'synthetic-asr', tavily_api_key: '', oss_access_key_id: '', oss_access_key_secret: '', oss_bucket: '', oss_endpoint: '' } } } }),
    asr: { create() { calls.asr++; return { async start() {}, async stop() {}, sendAudio() { return true } } } } }
  return { calls, deps }
}
async function waitFor(action: () => Promise<boolean>) { const deadline = Date.now() + 2000; while (!await action()) { if (Date.now() > deadline) throw new Error('Realtime result did not settle'); await new Promise(resolve => setTimeout(resolve, 2)) } }
async function manual(connection: CopilotRealtimeConnection, f: Awaited<ReturnType<typeof fixture>>, sessionId: string, text: string) {
  const current = await f.repository.loadSession(sessionId, f.accountId)
  return connection.handle({ type: 'manual', text, message_id: crypto.randomUUID(), parent_message_id: current?.conversation.at(-1)?.message_id ?? null })
}
function connect(server: Awaited<ReturnType<typeof fixture>>, desktop: Awaited<ReturnType<typeof fixture>>) {
  const info = server.sync.info(), identity = { localAccountId: desktop.accountId, cloudAccountId: server.accountId, origin: 'https://sync.example.test', serverInstanceId: info.instanceId, epoch: info.epoch, generation: '1', deviceId: '1509325e-b438-4f0f-8ab5-7b67dc7166f4' }
  const service = new SyncWorkspaceService(desktop.sync, (_id, guard) => blobTransport(server, desktop, guard), async () => {})
  return () => service.synchronize(identity)
}

test('Copilot source writes SQL and checkpoint together, and activated legacy writers are rejected', async () => {
  const f = await fixture(), id = await f.ready(), session = state(f.accountId, id)
  await f.edit(() => f.repository.saveSession(session))
  expect(session.conversation[0]!.message_id).toBeString()
  expect(await f.repository.loadSession(session.session_id, f.accountId)).toMatchObject({ conversation: session.conversation, source_revision: '1', read_only: false })
  const old = new BunCopilotRepository(f.database); old.initialize()
  await expect(old.completePrep(id, f.accountId, {})).rejects.toThrow('copilot_source_write_required')
  await expect(old.saveSession({ ...session, conversation: [] })).rejects.toThrow('copilot_source_write_required')
  expect(await f.repository.getPrep(id, f.accountId)).toMatchObject({ status: 'done', result: copilotAcceptedResult(), source_revision: '2' })
})

test('private Copilot progress/failure does not change the public source, and accepted results survive an explicit local error', async () => {
  const f = await fixture(), id = await f.ready(), before = f.sync.workspaceStatus(f.accountId).localSequence
  await f.edit(() => f.repository.updatePrepProgress(id, f.accountId, '本机正在绑定'))
  await f.edit(() => f.repository.failPrep(id, f.accountId, '本机绑定失败'))
  expect(await f.repository.getPrep(id, f.accountId)).toMatchObject({ status: 'error', error: '本机绑定失败', result: copilotAcceptedResult() })
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
  await f.edit(() => f.repository.completePrep(id, f.accountId, copilotAcceptedResult()))
  expect(await f.repository.getPrep(id, f.accountId)).toMatchObject({ status: 'done', error: '' })
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
})

test('accepted preparation generation requests and raw replies remain exact across replicas, while contradictory raw output is rejected', async () => {
  const s = await fixture('server', 'cloud'), a = await fixture(), b = await fixture('replica', 'second-owner'), syncA = connect(s, a), syncB = connect(s, b)
  await syncA(); await syncB()
  const id = crypto.randomUUID(), base = copilotAcceptedResult(), result = { ...base, generation_materials: { jd: { messages: [{ role: 'system' as const, content: '原系统请求' }, { role: 'user' as const, content: '合成原 JD' }], raw: JSON.stringify(base.jd_analysis), options: { jsonMode: true, reasoningEffort: 'low' as const } } } }
  await a.edit(() => a.repository.createPrep({ prepId: id, userId: a.accountId, company: '', position: '', jdText: '合成原 JD' }))
  const before = a.sync.workspaceStatus(a.accountId).localSequence
  await expect(a.edit(() => a.repository.completePrep(id, a.accountId, { ...result, generation_materials: { jd: { ...result.generation_materials.jd, raw: JSON.stringify({ ...base.jd_analysis, role_title: '不同原文结果' }) } } }))).rejects.toThrow('原文与已接受成果不一致')
  expect(a.sync.workspaceStatus(a.accountId).localSequence).toBe(before)
  expect((await a.repository.getPrep(id, a.accountId))!.result).toBeNull()
  await a.edit(() => a.repository.completePrep(id, a.accountId, result)); await syncA(); await syncB()
  expect((await b.repository.getPrep(id, b.accountId))!.result).toEqual(result)
})

test('contradictory accepted realtime raw text rolls back SQL, blobs and source publication', async () => {
  const f = await fixture(), id = await f.ready(), session = state(f.accountId, id)
  await f.edit(() => f.repository.saveSession(session))
  const before = f.sync.workspaceStatus(f.accountId).localSequence, blobs = f.database.query('SELECT 1 FROM sync_blobs').all().length, original = structuredClone(session)
  session.outputs = [{ kind: 'answer', output_id: crypto.randomUUID(), input_message_id: session.conversation[0]!.message_id!, input_manifest_hash: 'a'.repeat(64), raw_model_output: '原模型答案', text: '不同的已接受文本', accepted_at: at }]
  await expect(f.edit(() => f.repository.saveSession(session))).rejects.toThrow('原文与已接受成果不一致')
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before); expect(f.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(blobs)
  expect((await f.repository.loadSession(session.session_id, f.accountId))!.conversation).toEqual(original.conversation)
  expect((await f.repository.loadSession(session.session_id, f.accountId))!.outputs).toHaveLength(0)
})

test('three Copilot replicas copy accepted prep and conversation without claiming remote execution rights or producing echoes', async () => {
  const s = await fixture('server', 'cloud'), a = await fixture(), b = await fixture('replica', 'other-owner'), syncA = connect(s, a), syncB = connect(s, b)
  await syncA(); await syncB()
  const id = await a.ready(), session = state(a.accountId, id)
  await a.edit(() => a.repository.saveSession(session))
  const before = session.source_revision
  await syncA(); expect((await a.repository.loadSession(session.session_id, a.accountId))!.source_revision).toBe(before)
  await syncB()
  expect(await b.repository.getPrep(id, b.accountId)).toMatchObject({ status: 'done', result: copilotAcceptedResult(), read_only: true })
  const remote = (await b.repository.loadSession(session.session_id, b.accountId))!
  expect(remote).toMatchObject({ conversation: session.conversation, read_only: true, status: 'active' })
  await expect(b.edit(() => b.repository.saveSession(remote))).rejects.toThrow('其他设备')
  await expect(b.edit(() => b.repository.updatePrepProgress(id, b.accountId, '不得领取远端执行权'))).rejects.toThrow('其他设备')
  expect(await syncB()).toMatchObject({ edits: 0, conflicts: 0 })
  const live = realtime(b), events: Array<{ type: string; message?: string }> = []
  const connection = new CopilotRealtimeService(live.deps).connect({ userId: b.accountId, requestId: 'remote-realtime', signal: new AbortController().signal }, remote.session_id, async event => { events.push(event) })
  try {
    await b.edit(() => connection.handle({ type: 'start', prep_id: id }))
    expect(events.some(event => event.type === 'error' && event.message?.includes('只读'))).toBe(true)
    expect(events.some(event => event.type === 'started')).toBe(false); expect(live.calls).toEqual({ embedding: 0, asr: 0 })
  } finally { await connection.close() }
})

test('realtime source authorization is checked before any embedding or ASR startup', async () => {
  const f = await fixture(), id = await f.ready(), live = realtime(f), events: Array<{ type: string }> = []
  const connection = new CopilotRealtimeService(live.deps).connect({ userId: f.accountId, requestId: 'revoked-realtime', signal: new AbortController().signal }, crypto.randomUUID(), async event => { events.push(event) })
  f.revoke()
  try {
    await f.edit(() => connection.handle({ type: 'start', prep_id: id }))
    expect(events.some(event => event.type === 'error')).toBe(true); expect(events.some(event => event.type === 'started')).toBe(false)
    expect(live.calls).toEqual({ embedding: 0, asr: 0 }); expect(f.database.query('SELECT 1 FROM copilot_realtime_sessions').all()).toHaveLength(0)
  } finally { await connection.close() }
})

test('a concurrent real session change during strategy embedding prevents ASR startup and further utterance costs', async () => {
  const f = await fixture(), id = await f.ready(), live = realtime(f), sessionId = crypto.randomUUID(), events: Array<{ type: string; message?: string }> = []
  live.deps.embeddings.embed = async (_context, texts) => {
    live.calls.embedding++
    const changed = (await f.repository.loadSession(sessionId, f.accountId))!
    changed.conversation.push({ role: 'hr', text: '另一个操作保存的输入', at }); changed.turn_count++
    await f.repository.saveSession(changed)
    return texts.map(() => new Float32Array([1, 0]))
  }
  const connection = new CopilotRealtimeService(live.deps).connect({ userId: f.accountId, requestId: 'changed-realtime', signal: new AbortController().signal }, sessionId, async event => { events.push(event) })
  try {
    await f.edit(() => connection.handle({ type: 'start', prep_id: id }))
    expect(events.some(event => event.type === 'error' && event.message?.includes('版本已变化'))).toBe(true)
    expect(events.some(event => event.type === 'started')).toBe(false); expect(live.calls).toEqual({ embedding: 1, asr: 0 })
    await f.edit(() => manual(connection, f, sessionId, '初始化失败后的输入'))
    expect(live.calls).toEqual({ embedding: 1, asr: 0 })
    expect((await f.repository.loadSession(sessionId, f.accountId))?.conversation.map(turn => turn.text)).toEqual(['另一个操作保存的输入'])
  } finally { await connection.close() }
})

test('complete realtime answers and analyses persist their original input manifests before events and survive three replicas', async () => {
  const s = await fixture('server', 'cloud'), a = await fixture(), b = await fixture('replica', 'second-owner'), syncA = connect(s, a), syncB = connect(s, b)
  await syncA(); await syncB()
  const prepId = await a.ready(), live = realtime(a), sessionId = crypto.randomUUID(), events: Array<{ type: string }> = []
  const connection = new CopilotRealtimeService(live.deps).connect({ userId: a.accountId, requestId: 'real-source-result', signal: new AbortController().signal }, sessionId, async event => {
    if (event.type === 'answer_done') expect((await a.repository.loadSession(sessionId, a.accountId))!.outputs!.some(output => output.kind === 'answer')).toBe(true)
    events.push(event)
  })
  try {
    await a.edit(() => connection.handle({ type: 'start', prep_id: prepId })); await a.edit(() => manual(connection, a, sessionId, '原输入提问'))
    await waitFor(async () => (await a.repository.loadSession(sessionId, a.accountId))!.outputs!.length === 2)
    const accepted = (await a.repository.loadSession(sessionId, a.accountId))!, outputs = accepted.outputs!
    expect(outputs.map(output => output.kind).sort()).toEqual(['answer', 'monitor'])
    expect(outputs.every(output => output.input_message_id === accepted.conversation[0]!.message_id)).toBe(true)
    expect(outputs.find(output => output.kind === 'answer')).toMatchObject({ text: '合成已保存答案', raw_model_output: '合成已保存答案', input_manifest: { conversation: [{ text: '原输入提问' }], prep_id: prepId, messages: [{ role: 'system' }, { role: 'user', content: expect.stringContaining('原输入提问') }] } })
    expect(events.filter(event => event.type === 'answer_done')).toHaveLength(1)
    await syncA(); await syncB()
    expect((await b.repository.loadSession(sessionId, b.accountId))!.outputs).toEqual(outputs)
  } finally { await connection.close() }
})

test('a partial provider failure preserves original realtime materials and never publishes answer completion', async () => {
  const f = await fixture(), prepId = await f.ready(), live = realtime(f), sessionId = crypto.randomUUID(), events: Array<{ type: string }> = []
  live.deps.ai.stream = async function* () { yield '原部分答案'; throw new Error('synthetic stream failure') }
  const connection = new CopilotRealtimeService(live.deps).connect({ userId: f.accountId, requestId: 'partial-source-result', signal: new AbortController().signal }, sessionId, async event => { events.push(event) })
  try {
    await f.edit(() => connection.handle({ type: 'start', prep_id: prepId }))
    await expect(f.edit(() => manual(connection, f, sessionId, '原部分失败输入'))).rejects.toThrow('synthetic stream failure')
    expect(events.some(event => event.type === 'answer_done')).toBe(false)
    const original = (await f.repository.loadSession(sessionId, f.accountId))!
    expect(original.outputs?.some(output => output.kind === 'answer')).toBe(false)
    const materials = f.database.query<{ result: string }, []>('SELECT result FROM task_result_candidates').all().map(row => JSON.parse(row.result)).find(row => row.operation === 'answer')
    expect(materials).toMatchObject({ raw_model_output: '原部分答案', input_manifest: { conversation: [{ message_id: original.conversation[0]!.message_id, text: '原部分失败输入' }], prep_id: prepId } })
  } finally { await connection.close() }
})

test('an empty model answer retains the actual request and empty raw response without accepting an answer', async () => {
  const f = await fixture(), prepId = await f.ready(), live = realtime(f), sessionId = crypto.randomUUID(), events: Array<{ type: string }> = []
  live.deps.ai.stream = async function* () {}
  const connection = new CopilotRealtimeService(live.deps).connect({ userId: f.accountId, requestId: 'empty-source-result', signal: new AbortController().signal }, sessionId, async event => { events.push(event) })
  try {
    await f.edit(() => connection.handle({ type: 'start', prep_id: prepId }))
    await expect(f.edit(() => manual(connection, f, sessionId, '原空结果输入'))).rejects.toMatchObject({ code: 'copilot_empty_answer' })
    expect(events.some(event => event.type === 'answer_done')).toBe(false)
    const materials = f.database.query<{ result: string }, []>('SELECT result FROM task_result_candidates').all().map(row => JSON.parse(row.result)).find(row => row.operation === 'answer')
    expect(materials).toMatchObject({ raw_model_output: '', input_manifest: { messages: [{ role: 'system' }, { role: 'user', content: expect.stringContaining('原空结果输入') }] } })
  } finally { await connection.close() }
})

test('a changed real session retains a late complete answer under the original input and cannot report done', async () => {
  const f = await fixture(), prepId = await f.ready(), live = realtime(f), sessionId = crypto.randomUUID(), entered = Promise.withResolvers<void>(), provider = Promise.withResolvers<void>(), events: Array<{ type: string }> = []
  live.deps.ai.stream = async function* () { yield '原答案第一段'; entered.resolve(); await provider.promise; yield '原答案最后一段' }
  const connection = new CopilotRealtimeService(live.deps).connect({ userId: f.accountId, requestId: 'late-source-result', signal: new AbortController().signal }, sessionId, async event => { events.push(event) })
  try {
    await f.edit(() => connection.handle({ type: 'start', prep_id: prepId })); const running = f.edit(() => manual(connection, f, sessionId, '原先提问')); await entered.promise
    const original = (await f.repository.loadSession(sessionId, f.accountId))!, changed = structuredClone(original)
    changed.conversation.push({ role: 'candidate', text: '其他操作的新输入', at }); await f.edit(() => f.repository.saveSession(changed))
    provider.resolve(); await expect(running).rejects.toMatchObject({ code: 'copilot_input_changed' })
    expect(events.some(event => event.type === 'answer_done')).toBe(false)
    expect((await f.repository.loadSession(sessionId, f.accountId))!.conversation).toEqual(changed.conversation)
    const materials = f.database.query<{ result: string }, []>('SELECT result FROM task_result_candidates').all().map(row => JSON.parse(row.result)).find(row => row.operation === 'answer')
    expect(materials.raw_model_output).toBe('原答案第一段原答案最后一段'); expect(materials.input_manifest.conversation).toEqual(original.conversation)
  } finally { provider.resolve(); await connection.close() }
})

test('malformed background model output is explicit and preserves its complete raw reply and original request', async () => {
  const f = await fixture(), prepId = await f.ready(), live = realtime(f), sessionId = crypto.randomUUID(), raw = '{"original_model_reply":"未完成结构"', events: Array<{ type: string }> = []
  live.deps.ai.complete = async () => raw
  const connection = new CopilotRealtimeService(live.deps).connect({ userId: f.accountId, requestId: 'bad-background-result', signal: new AbortController().signal }, sessionId, async event => { events.push(event) })
  try {
    await f.edit(() => connection.handle({ type: 'start', prep_id: prepId })); await f.edit(() => manual(connection, f, sessionId, '原监控输入'))
    await waitFor(async () => !!f.database.query('SELECT 1 FROM task_result_candidates').get())
    expect(events.some(event => event.type === 'error')).toBe(true); expect(events.some(event => event.type === 'monitor_update')).toBe(false)
    const materials = JSON.parse(f.database.query<{ result: string }, []>('SELECT result FROM task_result_candidates').get()!.result)
    expect(materials).toMatchObject({ operation: 'monitor', raw_model_output: raw, input_manifest: { conversation: [{ text: '原监控输入' }], messages: [{ role: 'system' }, { role: 'user', content: expect.stringContaining('原监控输入') }] } })
  } finally { await connection.close() }
})

test('realtime publication and material storage failures report both original errors and do not emit completion', async () => {
  const f = await fixture(), prepId = await f.ready(), live = realtime(f), sessionId = crypto.randomUUID(), sourceError = new Error('synthetic output SQL failure'), storageError = new Error('synthetic material storage failure'), save = f.repository.saveSession.bind(f.repository), events: Array<{ type: string }> = []
  f.repository.saveSession = async state => { if (state.outputs?.some(output => output.kind === 'answer')) throw sourceError; await save(state) }
  f.repository.preserveRealtimeCandidate = async () => { throw storageError }
  const connection = new CopilotRealtimeService(live.deps).connect({ userId: f.accountId, requestId: 'failed-result-storage', signal: new AbortController().signal }, sessionId, async event => { events.push(event) })
  try {
    await f.edit(() => connection.handle({ type: 'start', prep_id: prepId }))
    let error: unknown
    try { await f.edit(() => manual(connection, f, sessionId, '原失败保存输入')) } catch (failure) { error = failure }
    expect(error).toBeInstanceOf(AggregateError); expect((error as AggregateError).errors).toEqual([sourceError, storageError])
    expect(events.some(event => event.type === 'answer_done')).toBe(false)
    expect((await f.repository.loadSession(sessionId, f.accountId))!.outputs!.some(output => output.kind === 'answer')).toBe(false)
  } finally { await connection.close() }
})

test('a duplicate realtime request neither cancels the original stream nor repeats any provider call', async () => {
  const f = await fixture(), prepId = await f.ready(), live = realtime(f), sessionId = crypto.randomUUID(), entered = Promise.withResolvers<void>(), provider = Promise.withResolvers<void>(), events: Array<{ type: string }> = []
  let streams = 0, analyses = 0, aborted = false
  live.deps.ai.stream = async function* (context) { streams++; context.signal.addEventListener('abort', () => { aborted = true }, { once: true }); entered.resolve(); await provider.promise; yield '原请求完整答案' }
  const complete = live.deps.ai.complete.bind(live.deps.ai); live.deps.ai.complete = async (...args) => { analyses++; return complete(...args) }
  const connection = new CopilotRealtimeService(live.deps).connect({ userId: f.accountId, requestId: 'deduplicated-source-input', signal: new AbortController().signal }, sessionId, async event => { events.push(event) })
  const message = { type: 'manual' as const, text: '原请求', message_id: crypto.randomUUID(), parent_message_id: null }
  try {
    await f.edit(() => connection.handle({ type: 'start', prep_id: prepId }))
    const first = f.edit(() => connection.handle(message)); await entered.promise
    const duplicate = f.edit(() => connection.handle(message)); expect(aborted).toBe(false)
    provider.resolve(); await Promise.all([first, duplicate])
    expect(streams).toBe(1); expect(analyses).toBe(1); expect(live.calls.embedding).toBe(2)
    expect(events.filter(event => event.type === 'answer_done')).toHaveLength(1); expect(events.filter(event => event.type === 'answer_restored')).toHaveLength(1)
    expect((await f.repository.loadSession(sessionId, f.accountId))!.conversation).toHaveLength(1)
    await expect(f.edit(() => connection.handle({ ...message, text: '改变原请求' }))).rejects.toMatchObject({ code: 'copilot_request_conflict' })
    expect(streams).toBe(1)
  } finally { provider.resolve(); await connection.close() }
})

test('confirmation of an already saved failed realtime input remains explicit and does not call the model again', async () => {
  const f = await fixture(), prepId = await f.ready(), live = realtime(f), sessionId = crypto.randomUUID(); let streams = 0
  live.deps.ai.stream = async function* () { streams++; throw new Error('synthetic failed model') }
  const connection = new CopilotRealtimeService(live.deps).connect({ userId: f.accountId, requestId: 'failed-input-confirmation', signal: new AbortController().signal }, sessionId, async () => {})
  const message = { type: 'manual' as const, text: '原失败请求', message_id: crypto.randomUUID(), parent_message_id: null }
  try {
    await f.edit(() => connection.handle({ type: 'start', prep_id: prepId }))
    await expect(f.edit(() => connection.handle(message))).rejects.toThrow('synthetic failed model')
    await expect(f.edit(() => connection.handle(message))).rejects.toMatchObject({ code: 'copilot_result_unconfirmed' })
    expect(streams).toBe(1); expect((await f.repository.loadSession(sessionId, f.accountId))!.conversation).toHaveLength(1)
    await expect(f.edit(() => connection.handle({ type: 'manual', text: '缺少身份' }))).rejects.toMatchObject({ code: 'copilot_client_upgrade_required' })
    await expect(f.edit(() => connection.handle({ ...message, message_id: crypto.randomUUID(), parent_message_id: null }))).rejects.toMatchObject({ code: 'copilot_input_changed' })
    expect(streams).toBe(1)
  } finally { await connection.close() }
})

test('Copilot stale snapshots and altered accepted history are rejected atomically, while original messages and outputs remain', async () => {
  const f = await fixture(), id = await f.ready(), original = state(f.accountId, id)
  await f.edit(() => f.repository.saveSession(original))
  const stale = structuredClone(original), output = { output_id: crypto.randomUUID(), input_message_id: original.conversation[0]!.message_id!, input_manifest_hash: 'a'.repeat(64), accepted_at: at, kind: 'answer' as const, text: '已接受原答案' }
  original.outputs = [output]; await f.edit(() => f.repository.saveSession(original))
  const before = f.sync.workspaceStatus(f.accountId).localSequence
  await expect(f.edit(() => f.repository.saveSession(stale))).rejects.toThrow('版本已变化')
  await expect(f.edit(() => f.repository.saveSession({ ...original, outputs: [] }))).rejects.toThrow('不可覆盖或移除')
  await expect(f.edit(() => f.repository.saveSession({ ...original, conversation: [{ ...original.conversation[0]!, text: '覆盖原问题' }] }))).rejects.toThrow('原输入不可覆盖')
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
  expect(await f.repository.loadSession(original.session_id, f.accountId)).toMatchObject({ outputs: [output], conversation: [{ text: '原问题' }] })
})

test('completed Copilot prep cannot be overwritten and source deletion does not allow the old identity to revive', async () => {
  const f = await fixture(), id = await f.ready(), before = f.sync.workspaceStatus(f.accountId).localSequence
  await expect(f.edit(() => f.repository.completePrep(id, f.accountId, { ...copilotAcceptedResult(), resume_context: '其他输入' }))).rejects.toThrow('不可覆盖')
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
  const session = state(f.accountId, id); await f.edit(() => f.repository.saveSession(session))
  expect(await f.edit(() => f.repository.deletePrep(id, f.accountId))).toBeTrue()
  expect(await f.repository.loadSession(session.session_id, f.accountId)).toBeUndefined()
  await expect(f.edit(() => f.repository.completePrep(id, f.accountId, copilotAcceptedResult()))).rejects.toThrow('已删除')
  await expect(f.edit(() => f.repository.createPrep({ prepId: id, userId: f.accountId, company: '', position: '', jdText: '合成原 JD' }))).rejects.toThrow('new identity')
})

test('a registered Copilot fence rejects another writer revision, and revoked source authorization cannot publish', async () => {
  const f = await fixture(), id = crypto.randomUUID()
  await f.edit(() => f.repository.createPrep({ prepId: id, userId: f.accountId, company: '', position: '', jdText: '合成原 JD' }))
  const fence = f.edit(() => f.repository.captureFence(f.accountId, 'copilot_prep', id))
  await f.edit(() => f.repository.completePrep(id, f.accountId, copilotAcceptedResult()))
  f.task('worker-one', [fence])
  await expect(f.edit(() => f.repository.updatePrepProgress(id, f.accountId, '旧任务执行'))).rejects.toThrow('源版本或 writer 代际已变化')
  f.task(null); f.revoke()
  await expect(f.edit(() => f.repository.createPrep({ prepId: crypto.randomUUID(), userId: f.accountId, company: '', position: '', jdText: '合成原 JD' }))).rejects.toThrow()
})

test('a final source authorization failure rolls back SQL, blob and queue without mutating the caller checkpoint', async () => {
  const f = await fixture(), id = await f.ready(), session = state(f.accountId, id), original = structuredClone(session), before = f.sync.workspaceStatus(f.accountId).localSequence, blobs = f.database.query('SELECT 1 FROM sync_blobs').all().length
  f.revokeBeforeCommit()
  await expect(f.edit(() => f.repository.saveSession(session))).rejects.toThrow()
  expect(session).toEqual(original)
  expect(f.database.query('SELECT 1 FROM copilot_realtime_sessions').all()).toEqual([])
  expect(f.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(blobs)
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
})

test('Copilot list and source inventory read committed headers, and corrupted SQL cannot be hidden by the checkpoint blob', async () => {
  const f = await fixture(), id = await f.ready(), read = f.blobs.read.bind(f.blobs)
  f.blobs.read = () => { throw new Error('Listing must not read checkpoint bodies') }
  try {
    expect(await f.repository.listPreps(f.accountId)).toMatchObject([{ prep_id: id, jd_excerpt: '合成原 JD', status: 'done' }])
    expect(f.repository.sources.flatMap(source => [...source.list(f.database, f.accountId)])).toHaveLength(1)
  } finally { f.blobs.read = read }
  f.database.exec('DROP TRIGGER copilot_preps_source_update')
  f.database.query('UPDATE copilot_preps SET result=? WHERE prep_id=?').run('{broken raw SQL', id)
  await expect(f.repository.getPrep(id, f.accountId)).rejects.toThrow('原记录 JSON 无效')
})

test('Copilot parent deletion uses bounded groups and a final SQL failure rolls back all 125 child deletions', async () => {
  const f = await fixture(), id = await f.ready()
  for (let index = 0; index < 125; index++) await f.edit(() => f.repository.saveSession(state(f.accountId, id)))
  const before = f.sync.workspaceStatus(f.accountId).localSequence
  f.database.exec("CREATE TRIGGER synthetic_parent_delete_failure BEFORE DELETE ON copilot_preps BEGIN SELECT RAISE(ABORT,'synthetic final parent delete failure'); END")
  await expect(f.edit(() => f.repository.deletePrep(id, f.accountId))).rejects.toThrow('synthetic final parent delete failure')
  expect(f.database.query('SELECT 1 FROM copilot_realtime_sessions').all()).toHaveLength(125)
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
  f.database.exec('DROP TRIGGER synthetic_parent_delete_failure')
  expect(await f.edit(() => f.repository.deletePrep(id, f.accountId))).toBeTrue()
  expect(f.database.query('SELECT 1 FROM copilot_realtime_sessions').all()).toEqual([])
})

test('an incomplete remote preparation never inherits another device running/error state', async () => {
  const s = await fixture('server', 'cloud'), d = await fixture(), synchronize = connect(s, d), id = crypto.randomUUID()
  await synchronize()
  await d.edit(() => d.repository.createPrep({ prepId: id, userId: d.accountId, company: '', position: '', jdText: '未完成原输入' }))
  await d.edit(() => d.repository.failPrep(id, d.accountId, '本机未知执行结果'))
  await synchronize()
  expect(await s.repository.getPrep(id, s.accountId)).toMatchObject({ status: 'prepared', progress: '', error: '', result: null, read_only: true })
  expect(await d.repository.getPrep(id, d.accountId)).toMatchObject({ status: 'error', error: '本机未知执行结果', read_only: false })
})


test('ASR final callbacks outside the HTTP scope retain the original source writer and reject its revocation', async () => {
  const f = await fixture(), prepId = await f.ready(), live = realtime(f), sessionId = crypto.randomUUID(), events: Array<{ type: string }> = []
  let asr: Parameters<CopilotDependencies['asr']['create']>[0] | undefined
  live.deps.sourceScope = f.scope
  live.deps.asr.create = input => { asr = input; return { async start() {}, async stop() {}, sendAudio() { return true } } }
  expect(() => new CopilotRealtimeService(live.deps).connect({ userId: f.accountId, requestId: 'missing-scope', signal: new AbortController().signal }, sessionId, async () => {})).toThrow('源写授权')
  const connection = f.edit(() => new CopilotRealtimeService(live.deps).connect({ userId: f.accountId, requestId: 'asr-scope', signal: new AbortController().signal }, sessionId, async event => { events.push(event) }))
  try {
    await connection.handle({ type: 'start', prep_id: prepId })
    expect(f.scope.current()).toBeUndefined()
    await asr!.onFinal('原 ASR 回调输入', 'hr')
    await waitFor(async () => (await f.repository.loadSession(sessionId, f.accountId))!.outputs!.length === 2)
    expect((await f.repository.loadSession(sessionId, f.accountId))!.conversation[0]!.text).toBe('原 ASR 回调输入')
    const calls = live.calls.embedding
    f.revoke()
    await expect(Promise.resolve().then(() => asr!.onFinal('撤销后的输入', 'hr'))).rejects.toThrow('授权已失效')
    expect((await f.repository.loadSession(sessionId, f.accountId))!.conversation).toHaveLength(1)
    expect(live.calls.embedding).toBe(calls)
  } finally { await connection.close() }
})

test('a stale new parent cannot cancel another valid realtime answer', async () => {
  const f = await fixture(), prepId = await f.ready(), live = realtime(f), sessionId = crypto.randomUUID(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  live.deps.ai.stream = async function* () { entered.resolve(); await release.promise; yield '有效原答案' }
  const connection = new CopilotRealtimeService(live.deps).connect({ userId: f.accountId, requestId: 'bad-parent', signal: new AbortController().signal }, sessionId, async () => {})
  try {
    await f.edit(() => connection.handle({ type: 'start', prep_id: prepId }))
    const first = f.edit(() => manual(connection, f, sessionId, '有效问题')); await entered.promise
    await expect(f.edit(() => connection.handle({ type: 'manual', text: '错误父节点', message_id: crypto.randomUUID(), parent_message_id: null }))).rejects.toThrow('会话已变化')
    release.resolve(); await first
    expect((await f.repository.loadSession(sessionId, f.accountId))!.outputs!.find(output => output.kind === 'answer')).toMatchObject({ text: '有效原答案' })
  } finally { release.resolve(); await connection.close() }
})


test('synchronized Copilot histories expose exact accepted materials over the read use case without granting execution rights', async () => {
  const server = await fixture('server','cloud'), desktop = await fixture(), other = await fixture('replica','other-owner'), syncA = connect(server,desktop), syncB = connect(server,other)
  await syncA(); await syncB()
  const prepId = await desktop.ready(), session = state(desktop.accountId,prepId)
  await desktop.edit(() => desktop.repository.saveSession(session))
  session.outputs = [{kind:'answer',output_id:crypto.randomUUID(),input_message_id:session.conversation[0]!.message_id!,input_manifest_hash:'a'.repeat(64),text:'原已保存答案',raw_model_output:'原已保存答案',accepted_at:at}]
  await desktop.edit(() => desktop.repository.saveSession(session));await syncA();await syncB()
  const live = realtime(other), service = new CopilotPrepService(live.deps), context = {userId:other.accountId,requestId:'history-read',signal:new AbortController().signal}
  expect(await service.sessions(context,prepId)).toEqual([{session_id:session.session_id,prep_id:prepId,status:'active',created_at:at,updated_at:at,turn_count:1,read_only:true}])
  const view = await service.session(context,session.session_id)
  expect(view).toMatchObject({read_only:true,conversation:session.conversation,outputs:session.outputs})
  expect(view).not.toHaveProperty('user_id');expect(live.calls).toEqual({embedding:0,asr:0})
  await expect(service.session({...context,userId:'foreign'},session.session_id)).rejects.toThrow('不存在')
})


test('explicit realtime answer retries preserve the original input and repeat one stable paid request only once', async () => {
  const f = await fixture(), prepId = await f.ready(), live = realtime(f), sessionId = crypto.randomUUID(), events: Array<{type:string}> = []
  let streams = 0
  live.deps.ai.stream = async function* () { streams++; if(streams===1){yield '原部分答案';throw new Error('原模型中断')} yield '显式重试完整答案' }
  const connection = new CopilotRealtimeService(live.deps).connect({userId:f.accountId,requestId:'stable-answer-retry',signal:new AbortController().signal},sessionId,async event=>{events.push(event)})
  try {
    await f.edit(()=>connection.handle({type:'start',prep_id:prepId}))
    await expect(f.edit(()=>manual(connection,f,sessionId,'原提问'))).rejects.toThrow('原模型中断')
    await waitFor(async()=>(await f.repository.loadSession(sessionId,f.accountId))!.outputs!.some(output=>output.kind==='monitor'))
    const original=(await f.repository.loadSession(sessionId,f.accountId))!, retry={type:'retry_answer' as const,request_id:crypto.randomUUID(),input_message_id:original.conversation[0]!.message_id!,expected_revision:original.source_revision!}
    await f.edit(()=>connection.handle(retry));expect(streams).toBe(2)
    const accepted=(await f.repository.loadSession(sessionId,f.accountId))!
    expect(accepted.conversation).toEqual(original.conversation);expect(accepted.turn_count).toBe(1)
    expect(accepted.outputs!.find(output=>output.kind==='answer')).toMatchObject({output_id:retry.request_id,input_message_id:retry.input_message_id,text:'显式重试完整答案'})
    const embeddings=live.calls.embedding;await f.edit(()=>connection.handle(retry));expect(streams).toBe(2);expect(live.calls.embedding).toBe(embeddings)
    expect(events.filter(event=>event.type==='answer_restored')).toHaveLength(1)
    await expect(f.edit(()=>connection.handle({...retry,expected_revision:accepted.source_revision!}))).rejects.toThrow('版本已变化')
    expect(f.database.query<{status:string},[]>('SELECT status FROM copilot_answer_requests ORDER BY created_at').all().map(row=>row.status)).toEqual(['error','done'])
  } finally { await connection.close() }
})

test('an in-flight explicit retry rejects repeated generation without cancelling its original stream', async () => {
  const f=await fixture(),prepId=await f.ready(),live=realtime(f),sessionId=crypto.randomUUID(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
  let streams=0
  live.deps.ai.stream=async function*(){streams++;if(streams===1)throw new Error('原失败');entered.resolve();await release.promise;yield '原重试答案'}
  const connection=new CopilotRealtimeService(live.deps).connect({userId:f.accountId,requestId:'inflight-retry',signal:new AbortController().signal},sessionId,async()=>{})
  try{
    await f.edit(()=>connection.handle({type:'start',prep_id:prepId}));await expect(f.edit(()=>manual(connection,f,sessionId,'原问题'))).rejects.toThrow('原失败')
    await waitFor(async()=>(await f.repository.loadSession(sessionId,f.accountId))!.outputs!.length===1)
    const state=(await f.repository.loadSession(sessionId,f.accountId))!,retry={type:'retry_answer' as const,request_id:crypto.randomUUID(),input_message_id:state.conversation[0]!.message_id!,expected_revision:state.source_revision!}
    const pending=f.edit(()=>connection.handle(retry));await entered.promise
    await expect(f.edit(()=>connection.handle(retry))).rejects.toThrow('仍在执行');release.resolve();await pending
    expect(streams).toBe(2);expect((await f.repository.loadSession(sessionId,f.accountId))!.outputs!.find(output=>output.kind==='answer')).toMatchObject({text:'原重试答案'})
  }finally{release.resolve();await connection.close()}
})

test('host restart keeps unknown answer executions explicit and cannot repeat their original request identity', async()=>{
  const f=await fixture(),prepId=await f.ready(),session=state(f.accountId,prepId);await f.edit(()=>f.repository.saveSession(session))
  const request={userId:f.accountId,sessionId:session.session_id,requestId:crypto.randomUUID(),inputMessageId:session.conversation[0]!.message_id!,expectedRevision:session.source_revision!,inputHash:'a'.repeat(64),owner:crypto.randomUUID()}
  expect(f.edit(()=>f.repository.prepareAnswer(request))).toEqual({claimed:true,status:'running'})
  f.repository.recoverAnswerRequests();expect(f.edit(()=>f.repository.prepareAnswer(request))).toEqual({claimed:false,status:'unknown'})
  const live=realtime(f);let streams=0;live.deps.ai.stream=async function*(){streams++;yield '新显式请求答案'}
  const connection=new CopilotRealtimeService(live.deps).connect({userId:f.accountId,requestId:'restart-answer',signal:new AbortController().signal},session.session_id,async()=>{})
  try{
    await f.edit(()=>connection.handle({type:'start',prep_id:prepId}));await expect(f.edit(()=>connection.handle({type:'retry_answer',request_id:request.requestId,input_message_id:request.inputMessageId,expected_revision:request.expectedRevision}))).rejects.toThrow('unknown');expect(streams).toBe(0)
    f.database.query("UPDATE copilot_answer_requests SET status='done' WHERE request_id=?").run(request.requestId)
    await expect(f.edit(()=>connection.handle({type:'retry_answer',request_id:request.requestId,input_message_id:request.inputMessageId,expected_revision:request.expectedRevision}))).rejects.toThrow('缺少已接受答案');expect(streams).toBe(0)
    f.database.query("UPDATE copilot_answer_requests SET status='unknown' WHERE request_id=?").run(request.requestId)
    const current=(await f.repository.loadSession(session.session_id,f.accountId))!
    await f.edit(()=>connection.handle({type:'retry_answer',request_id:crypto.randomUUID(),input_message_id:request.inputMessageId,expected_revision:current.source_revision!}));expect(streams).toBe(1)
  }finally{await connection.close()}
})
