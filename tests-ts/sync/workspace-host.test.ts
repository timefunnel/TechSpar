import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { AuthService, WebSessionService, SettingsService, SourcedProviderSettingsRepository, SyncWorkspaceService, InterviewService, PersistentTaskQueue, DrillLearningService,
  type AuthUseCases, type InterviewDependencies, type KnowledgeUseCases, type QuotaUseCases, type ResumeUseCases, type SettingsUseCases } from '@techspar/core'
import { BunSyncRepository, BunSyncBlobRepository, BunTrainingPreferencesRepository, trainingPreferencesSource, BunUserRepository, BunWebSessionRepository, BunNativeGrantRepository, BunInterviewSessionRepository, BunResumeInterviewStateRepository, BunSessionSourceRepository, BunTaskRepository, BunTaskSourceAuthority } from '@techspar/db'
import { AsyncSourceMutationScope, FileProviderSettingsRepository, NativeOAuthProtocol, JoseDeviceProofVerifier, AesGcmSyncSecretCodec, SidecarSyncTransport } from '@techspar/platform'
import { NativeAuthHost } from '../../apps/desktop/src/sync/native-auth.ts'
import { NativeHttpError, type NativeNetwork } from '../../apps/desktop/src/sync/native-oauth-client.ts'
import type { NativeCredential, NativeCredentialStore } from '../../apps/desktop/src/sync/credential-store.ts'
import { startProtectedSidecarBridge } from '../../apps/desktop/src/sync/sidecar-bridge.ts'
import { SyncSidecarClient } from '../../apps/desktop/src/sync/sidecar-client.ts'
import { createApp } from '../../apps/api/src/app.ts'
import { sourceWriterResolver } from '../../apps/api/src/http/source-writer.ts'
import { backupAlignmentSources } from '../../apps/api/src/boot/sync-alignment-backup.ts'
import { activateSessionSource } from '../../apps/api/src/boot/session-source.ts'
import { dependencyStub } from '../contracts/real-service-harness.ts'
import { fixtureAdapter } from './helpers/replica-harness.ts'
import type { SyncContent, SyncEntityKey } from '@techspar/contracts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
class Credentials implements NativeCredentialStore {
  value?: NativeCredential
  load() { return this.value ? structuredClone(this.value) : undefined }
  save(value: NativeCredential) { this.value = structuredClone(value) }
  clear() { this.value = undefined }
}
const origin = 'https://sync.example.test'
const passwords = { async hash(value: string) { return `synthetic:${value}` }, async verify(value: string, encoded: string) { return encoded === `synthetic:${value}` } }
async function source(mode: 'replica' | 'server', accountId: string) {
  const directory = await mkdtemp(join(tmpdir(), 'techspar-sync-host-')), database = new Database(join(directory, 'source.sqlite'), { create: true })
  cleanup.push(async () => { database.close(); await rm(directory, { recursive: true }) })
  const users = new BunUserRepository(database, `${accountId}@example.test`); users.initialize()
  await users.create({ id: accountId, email: `${accountId}@example.test`, name: '合成账户', password: 'synthetic:password' })
  const scope = new AsyncSourceMutationScope(id => users.authorizationVersion(id))
  database.exec('CREATE TABLE fixture_source(account TEXT,type TEXT,id TEXT,content TEXT,PRIMARY KEY(account,type,id))')
  const documents = fixtureAdapter('knowledge_document')
  const training = new BunTrainingPreferencesRepository(database, { run: (account, keys, action) => sync.sourceTransaction(account, keys, action) })
  let grants: BunNativeGrantRepository
  const blobs: BunSyncBlobRepository = new BunSyncBlobRepository(database, { accountByteLimit: 50 * 1024 * 1024, serverEpoch: () => sync.info().epoch,
    authorizeSource: account => scope.permits(account), authorizeDevice: principal => grants.validPrincipal(principal) })
  const sessionSource: BunSessionSourceRepository = new BunSessionSourceRepository(database, blobs, { run: (account, keys, action) => sync.sourceTransaction(account, keys, action) },
    () => sync.info().instanceId, () => scope.current()?.task?.token ?? null, account => scope.permits(account), account => sync.workspaceStatus(account).phase === 'aligning', () => scope.current()?.task?.fences)
  const authority = new BunTaskSourceAuthority(database, scope, sessionSource), tasks = new BunTaskRepository(database, () => new Date(), authority); tasks.initialize()
  const sync: BunSyncRepository = new BunSyncRepository(database, [trainingPreferencesSource, documents, ...sessionSource.sources], mode === 'replica' ? { mode, authorizeSource: account => scope.permits(account), validateAttachment: (account, reference) => blobs.requireReference(account, reference) }
    : { mode, authorizeSource: account => scope.permits(account), authorize: principal => grants.validPrincipal(principal), validateAttachment: (account, reference) => blobs.requireReference(account, reference) })
  grants = new BunNativeGrantRepository(database, new AesGcmSyncSecretCodec(randomBytes(32).toString('base64url')), () => sync.info())
  training.activateLegacy({ records: [], manifest: [], backupPath: '' }, () => sync.seed(accountId))
  await activateSessionSource({ dataDir: directory, repository: sessionSource, sync, allowLegacyMigration: false })
  const sessionRows = new BunInterviewSessionRepository(database, sessionSource), states = new BunResumeInterviewStateRepository(database, sessionSource)
  const save = (num_questions: number, divergence: number) => scope.run({ accountId, authVersion: 0, expiresAt: Date.now() + 600000, guard: () => true },
    () => training.saveTraining(accountId, { num_questions, divergence }))
  const edit = <T>(action: () => T) => scope.run({ accountId, authVersion: 0, expiresAt: Date.now() + 600000, guard: () => true }, action)
  const document = (key: SyncEntityKey, content: SyncContent) => edit(() => sync.sourceTransaction(accountId, [key], () => documents.write(database, accountId, key.id, content)))
  return { directory, database, users, scope, training, sync, grants, save, blobs, document, edit, documents, sessionRows, states, authority, tasks }
}
async function cloud() {
  const f = await source('server', 'server-owner'), sessions = new WebSessionService(f.users, new BunWebSessionRepository(f.database))
  const settingsRepository = new SourcedProviderSettingsRepository(new FileProviderSettingsRepository(f.directory, 'disabled'), f.training)
  const settings = new SettingsService(settingsRepository, f.users,
    { async invalidateUser() {}, resetEmbeddingClient() {} }, { llm: { api_base: '', api_key: '', model: '' }, embedding: { api_base: '', api_key: '', api_model: '' },
      dailyCallLimit: 0, tokenLimit: 0, tokenWindow: 'day' }, { allowRegistration: false })
  let providerCalls = 0
  const queue = new PersistentTaskQueue(f.tasks, { runWithContext: (task, execution, action) => f.authority.run(task, execution, action), recoveryPolicy: () => 'unknown' })
  cleanup.push(async () => queue.stop())
  const dependencies: InterviewDependencies = { sessions: f.sessionRows, states: f.states, tasks: queue, ids: { next: () => crypto.randomUUID() }, settings: settingsRepository,
    ai: { async complete() { providerCalls++; return '合成面试问题' }, async *stream() { providerCalls++; yield '合成面试追问' } },
    resume: dependencyStub<InterviewDependencies['resume']>({ async text() { return '' } }), knowledge: dependencyStub<InterviewDependencies['knowledge']>({}), knowledgeStore: dependencyStub<InterviewDependencies['knowledgeStore']>({}),
    profile: { async summary() { return '' }, async targetRole() { return '合成岗位' }, async updateTargetRole() {} } }
  const interview = new InterviewService(dependencies)
  const drill = new DrillLearningService({ ...dependencies, profile: dependencyStub<ConstructorParameters<typeof DrillLearningService>[0]['profile']>({}) })
  const app = createApp({ auth: new AuthService(f.users, passwords, sessions, { next: () => crypto.randomUUID() }, { allowRegistration: false }), registration: { allowRegistration: false },
    tokens: sessions, browserAuthentication: { sessions, origin }, nativeAuthorization: new NativeOAuthProtocol(f.grants, new JoseDeviceProofVerifier(), origin),
    syncServer: f.sync, syncBlobs: f.blobs, sourceMutation: { scope: f.scope, writer: sourceWriterResolver({ mode: 'cookie', sessions }) }, settings,
    knowledge: {} as KnowledgeUseCases, resume: {} as ResumeUseCases, quota: {} as QuotaUseCases, interview, drill })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch }); cleanup.push(async () => { await server.stop(true) })
  let online = true
  let dropWrite = false
  const chunkWrites: number[] = []
  // Explicit test network maps the approved synthetic HTTPS issuer to this real local HTTP server.
  // The production host has no such mapping or TLS bypass.
  const network: NativeNetwork = async (input, init) => {
    if (!online) throw new TypeError('synthetic connection refused')
    const url = new URL(String(input)); if (url.origin !== origin) throw new Error('Test cloud origin mismatch')
    const headers = new Headers(init?.headers); headers.set('host', new URL(origin).host)
    const response = await fetch(`http://127.0.0.1:${server.port}${url.pathname}${url.search}`, { ...init, headers })
    if (url.pathname.endsWith('/blob_write') && response.ok) {
      chunkWrites.push(JSON.parse(String(init?.body)).chunk.offset)
      if (dropWrite) { dropWrite = false; await response.body?.cancel(); throw new TypeError('synthetic lost response after chunk commit') }
    }
    return response
  }
  const login = await network(`${origin}/api/auth/login`, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'server-owner@example.test', password: 'password' }) })
  expect(login.status).toBe(200)
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!, csrf = (await login.json()).csrf_token
  const browser = (path: string, method = 'GET', body?: unknown) => network(`${origin}${path}`, { method,
    headers: { cookie, origin, 'x-csrf-token': csrf, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'manual' })
  return { ...f, network, browser, online: (value: boolean) => { online = value }, dropChunkResponse: () => { dropWrite = true }, chunkWrites, providerCalls: () => providerCalls }
}
async function desktop(c: Awaited<ReturnType<typeof cloud>>, accountId: string) {
  const f = await source('replica', accountId), credentials = new Credentials()
  const auth = new NativeAuthHost(credentials, async url => {
    const authorization = new URL(url), begun = await c.browser(`${authorization.pathname}${authorization.search}`)
    expect(begun.status).toBe(302)
    const request = new URL(begun.headers.get('location')!, origin).searchParams.get('request')!
    const approval = await c.browser(`/api/auth/requests/${request}/approve`, 'POST'), callback = (await approval.json()).redirect_uri
    expect(approval.status).toBe(200); expect((await fetch(callback)).status).toBe(200)
  }, c.network)
  const identity = await auth.connect({ origin, localAccountId: accountId, replicaInstanceId: f.sync.info().instanceId, deviceName: '合成桌面' })
  const bridge = await startProtectedSidecarBridge(auth, c.network); cleanup.push(() => bridge.stop())
  const workspace = new SyncWorkspaceService(f.sync, (input, guard) => new SidecarSyncTransport(bridge, input, fetch, f.blobs.replicaSink(accountId, guard)), async input => { backupAlignmentSources(f.database, f.directory, input) })
  let port = 0
  const app = createApp({ auth: {} as AuthUseCases, registration: { allowRegistration: false }, tokens: { async create() { return '' }, async decode() { return undefined } },
    settings: {} as SettingsUseCases, quota: {} as QuotaUseCases, knowledge: {} as KnowledgeUseCases, resume: {} as ResumeUseCases,
    privateSync: { workspace, capability: bridge.capability, expectedHost: () => `127.0.0.1:${port}` } })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch }); port = server.port!; cleanup.push(async () => { await server.stop(true) })
  const client = new SyncSidecarClient(`http://127.0.0.1:${port}`, bridge.capability)
  return { ...f, auth, identity, credentials, bridge, workspace, client, origin: `http://127.0.0.1:${port}` }
}
test('web settings and two native desktops synchronize through the constrained main/sidecar hosts and retain offline edits', async () => {
  const c = await cloud(); await c.save(10, 3)
  const d1 = await desktop(c, 'desktop-one'), d2 = await desktop(c, 'desktop-two')
  const run = (d: typeof d1) => d.client.execute({ kind: 'synchronize', identity: d.identity })
  expect(await run(d1)).toMatchObject({ phase: 'bound', edits: 0 }); await run(d2)
  expect(await d1.training.loadTraining('desktop-one')).toEqual({ num_questions: 10, divergence: 3 })
  c.online(false); await d1.save(10, 5)
  await expect(run(d1)).rejects.toThrow('network is unavailable')
  expect(d1.sync.pending('desktop-one')).toEqual({ edits: 1, conflicts: 0 })
  expect(await d1.training.loadTraining('desktop-one')).toEqual({ num_questions: 10, divergence: 5 })
  c.online(true)
  const view = await (await c.browser('/api/settings')).json()
  expect((await c.browser('/api/settings', 'PUT', { ...view, training: { num_questions: 15, divergence: 3 } })).status).toBe(200)
  expect(await run(d1)).toMatchObject({ phase: 'bound', edits: 0, conflicts: 0 }); await run(d2)
  for (const [f, account] of [[c, 'server-owner'], [d1, 'desktop-one'], [d2, 'desktop-two']] as const)
    expect(await f.training.loadTraining(account)).toEqual({ num_questions: 15, divergence: 5 })
  const publicStatus = JSON.stringify(await d1.client.execute({ kind: 'status', account_id: 'desktop-one' }))
  expect(publicStatus).not.toContain(d1.credentials.value!.tokens!.refresh_token); expect(publicStatus).not.toContain(d1.credentials.value!.key.d)
  const ack = c.database.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM sync_device_cursors').get()!
  expect(ack.count).toBe(2)
  await d1.save(20, 5); expect((await c.browser(`/api/auth/devices/${d1.identity.deviceId}`, 'DELETE')).status).toBe(200)
  const failed = await run(d1).then(() => undefined, error => error)
  expect(failed).toBeInstanceOf(NativeHttpError); expect(failed.code).toBe('device_revoked')
  expect(d1.sync.pending('desktop-one').edits).toBe(1)
}, 15000)
test('the sidecar control rejects browser requests, wrong launch capabilities and untyped commands before source access', async () => {
  const c = await cloud(), d = await desktop(c, 'desktop-one')
  const request = (body: unknown, extra: HeadersInit = {}) => fetch(`${d.origin}/private/sync/workspace`, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-techspar-sync-capability': d.bridge.capability, ...extra }, body: JSON.stringify(body) })
  const command = { kind: 'status', account_id: 'desktop-one' }
  const denied: HeadersInit[] = [{ origin: 'https://attacker.example' }, { cookie: 'stolen-browser' }, { authorization: 'Bearer synthetic' },
    { 'x-techspar-sync-capability': randomBytes(32).toString('base64url') }, { host: 'attacker.example' }]
  for (const headers of denied) expect((await request(command, headers)).status).toBe(401)
  expect((await request({ kind: 'fetch', url: 'http://127.0.0.1/' })).status).toBe(422)
  expect((await request({ ...command, headers: { authorization: 'synthetic' } })).status).toBe(422)
  expect(d.sync.binding('desktop-one')).toBeUndefined()
  expect((await fetch(`${d.origin}/private/sync/workspace`)).status).toBe(401)
}, 15000)
test('chunk commit response loss resumes upload and the second desktop applies a source only after verified attachment download', async () => {
  const c = await cloud(), d1 = await desktop(c, 'desktop-one'), d2 = await desktop(c, 'desktop-two')
  const bytes = new Uint8Array(1024 * 1024 + 19).fill(37), key: SyncEntityKey = { type: 'knowledge_document', id: crypto.randomUUID() }
  const reference = d1.edit(() => d1.blobs.put('desktop-one', bytes, 'application/pdf'))
  const content: SyncContent = { schema_version: 1, deleted: false, payload: { text: '合成附件源' }, blobs: [reference] }
  d1.document(key, content); c.dropChunkResponse()
  await expect(d1.client.execute({ kind: 'synchronize', identity: d1.identity })).rejects.toThrow('network is unavailable')
  expect(c.documents.read(c.database, 'server-owner', key.id)).toBeNull()
  expect(d1.sync.pending('desktop-one').edits).toBe(1)
  expect(c.database.query<{ complete: number; received_bytes: number }, []>('SELECT complete,received_bytes FROM sync_blobs').get()).toEqual({ complete: 0, received_bytes: 512 * 1024 })
  expect(await d1.client.execute({ kind: 'synchronize', identity: d1.identity })).toMatchObject({ phase: 'bound', edits: 0 })
  expect(c.chunkWrites).toEqual([0, 512 * 1024, 1024 * 1024])
  expect(await d2.client.execute({ kind: 'synchronize', identity: d2.identity })).toMatchObject({ phase: 'bound', edits: 0 })
  expect(d2.documents.read(d2.database, 'desktop-two', key.id)).toEqual(content)
  expect(d2.blobs.read('desktop-two', reference)).toEqual(bytes)
  expect(c.blobs.read('server-owner', reference)).toEqual(bytes)
}, 15000)

test('browser sessions and offline desktop checkpoints converge through bound OAuth grants, and foreign sessions reject continuation before a provider call', async () => {
  const c = await cloud(), d1 = await desktop(c, 'desktop-one'), d2 = await desktop(c, 'desktop-two')
  const run = (d: typeof d1) => d.client.execute({ kind: 'synchronize', identity: d.identity })
  const start = await c.browser('/api/interview/start', 'POST', { mode: 'resume', target_role: '合成岗位' })
  expect(start.status).toBe(200)
  const webId = (await start.json()).session_id as string
  expect(webId).toMatch(/^[a-f0-9-]{36}$/)
  const streamed = await c.browser('/api/interview/chat/stream', 'POST', { session_id: webId, message: '网页回答' })
  expect(streamed.status).toBe(200); expect(await streamed.text()).toContain('"done":true')
  await run(d1); await run(d2)
  for (const d of [d1, d2]) {
    expect(await d.sessionRows.get(webId, d.identity.localAccountId)).toMatchObject({ read_only: true, transcript: [{ content: '合成面试问题' }, { content: '网页回答' }, { content: '合成面试追问' }] })
    const state = (await d.states.load(webId, d.identity.localAccountId))!
    await expect(d.edit(() => d.states.save(webId, d.identity.localAccountId, state))).rejects.toThrow('其他设备')
  }
  c.online(false)
  const localId = crypto.randomUUID(), state = { messages: [{ role: 'assistant' as const, content: '离线开场' }], phase: 'self_intro' as const, target_role: '离线岗位', job_description: '', resume_context: '', questions_asked: [], phase_question_count: 0, is_finished: false, last_eval: {}, eval_history: [] }
  await d1.edit(() => d1.sessionRows.createResumeCheckpoint({ sessionId: localId, userId: 'desktop-one', meta: { target_role: '离线岗位' }, state, opening: '离线开场' }))
  const answerState = (await d1.states.load(localId, 'desktop-one'))!
  await d1.edit(() => d1.sessionRows.appendMessage(localId, 'desktop-one', 'user', '离线回答'))
  answerState.messages.push({ role: 'user', content: '离线回答' }, { role: 'assistant', content: '离线追问' })
  await d1.edit(() => d1.states.save(localId, 'desktop-one', answerState))
  await expect(run(d1)).rejects.toThrow('network is unavailable')
  c.online(true); expect(await run(d1)).toMatchObject({ edits: 0 }); await run(d2)
  const remote = await c.browser(`/api/interview/session/${localId}/resume`)
  expect(remote.status).toBe(200); expect(await remote.json()).toMatchObject({ read_only: true, can_continue: false, transcript: [{ content: '离线开场' }, { content: '离线回答' }, { content: '离线追问' }] })
  const calls = c.providerCalls()
  const denied = await c.browser('/api/interview/chat', 'POST', { session_id: localId, message: '冒用远端 writer' })
  expect(denied.status).toBe(409); expect(c.providerCalls()).toBe(calls)
  expect(await d1.sessionRows.get(localId, 'desktop-one')).toMatchObject({ read_only: false })
  expect(await d2.sessionRows.get(localId, 'desktop-two')).toMatchObject({ read_only: true })
  const headers = (await (await c.browser('/api/interview/history')).json()).items
  expect(headers).toEqual(expect.arrayContaining([expect.objectContaining({ session_id: webId, read_only: false }), expect.objectContaining({ session_id: localId, read_only: true })]))
}, 15000)

test('foreign batch and guided sessions expose cached material without triggering a new provider call or profile mutation', async () => {
  const c = await cloud(), d = await desktop(c, 'desktop-one'), batchId = crypto.randomUUID(), jdId = crypto.randomUUID(), guidedId = crypto.randomUUID()
  const question = { id: 'q1', question: '合成事务问题', focus_area: '事务', difficulty: 3, kind: 'scenario' as const, options: [], review_point: '事务', primed: false }
  await d.edit(() => d.sessionRows.create({ sessionId: batchId, userId: 'desktop-one', mode: 'topic_drill', topic: 'java', questions: [question, { ...question, id: 'q2' }] }))
  await d.edit(() => d.sessionRows.saveReferenceAnswer(batchId, 'desktop-one', 'q1', '原设备已保存的参考答案'))
  const jd = '合成岗位要求数据库事务、并发控制与分布式服务开发能力。'.repeat(4)
  await d.edit(() => d.sessionRows.create({ sessionId: jdId, userId: 'desktop-one', mode: 'jd_prep', status: 'prepared', meta: { jd_text: jd, use_resume: false, preview: {} } }))
  await d.edit(() => d.sessionRows.create({ sessionId: guidedId, userId: 'desktop-one', mode: 'topic_drill', topic: 'java', questions: [question],
    meta: { drill_learning: { version: 1, revision: 0, source: 'new', questions: [question], progress: {} } } }))
  await d.client.execute({ kind: 'synchronize', identity: d.identity })
  const calls = c.providerCalls()
  const cached = await c.browser('/api/interview/reference-answer', 'POST', { session_id: batchId, question_id: 'q1' })
  expect(cached.status).toBe(200); expect(await cached.json()).toMatchObject({ cached: true, reference_answer: '原设备已保存的参考答案' })
  expect((await c.browser('/api/interview/reference-answer', 'POST', { session_id: batchId, question_id: 'q2' })).status).toBe(409)
  expect((await c.browser('/api/job-prep/start', 'POST', { session_id: jdId, jd_text: jd })).status).toBe(409)
  const guided = await c.browser(`/api/drill/session/${guidedId}`)
  expect(guided.status).toBe(200); expect(await guided.json()).toMatchObject({ read_only: true, state: { revision: 0 } })
  expect((await c.browser(`/api/drill/session/${guidedId}/action`, 'POST', { revision: 0, question_id: 'q1', action: 'hint' })).status).toBe(409)
  expect(c.providerCalls()).toBe(calls)
  expect(c.database.query('SELECT 1 FROM resume_state_candidates').all()).toHaveLength(0)
}, 15000)
