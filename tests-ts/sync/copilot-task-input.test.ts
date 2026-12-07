import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { commitTaskResult, type TaskExecution } from '@techspar/core'
import { BunCopilotSourceRepository, BunInterviewSessionRepository, BunProfileSourceRepository, BunResumeInterviewStateRepository, BunResumeSourceRepository, BunSessionSourceRepository, BunSyncBlobRepository, BunSyncRepository, BunTaskRepository, BunTaskSourceAuthority, BunUserRepository } from '@techspar/db'
import { AsyncSourceMutationScope } from '@techspar/platform'
import { copilotAcceptedResult, copilotSourceAt as at } from '../helpers/copilot-source-data.ts'

const databases: Database[] = []
afterEach(() => { for (const database of databases.splice(0).reverse()) database.close() })
const account = 'owner', pdf = new TextEncoder().encode('%PDF-1.7\nsynthetic original PDF\n%%EOF')
async function fixture(withPdf = true) {
  const database = new Database(':memory:'); databases.push(database)
  const users = new BunUserRepository(database, 'owner@example.test'); users.initialize(); await users.create({ id: account, email: 'owner@example.test', password: 'unused', name: '合成任务账户' })
  const scope = new AsyncSourceMutationScope(id => users.authorizationVersion(id)), run = <T>(action: () => T) => scope.run({ accountId: account, authVersion: 0, expiresAt: Date.now() + 600000, signal: new AbortController().signal, guard: () => true }, action)
  const token = () => scope.current()?.task?.token ?? null, fences = () => scope.current()?.task?.fences
  const unit = { run: <T>(id: string, keys: Parameters<BunSyncRepository['sourceTransaction']>[1], action: () => T): T => sync.sourceTransaction(id, keys, action) }
  const blobs: BunSyncBlobRepository = new BunSyncBlobRepository(database, { accountByteLimit: 100 * 1024 * 1024, serverEpoch: () => sync.info().epoch, authorizeSource: id => scope.permits(id), authorizeDevice: () => false })
  const profile: BunProfileSourceRepository = new BunProfileSourceRepository(database, blobs, unit, () => sync.info().instanceId, token)
  const sessions = new BunSessionSourceRepository(database, blobs, unit, () => sync.info().instanceId, token, id => scope.permits(id), () => false, fences)
  const resumes = new BunResumeSourceRepository(database, blobs, unit)
  const copilot = new BunCopilotSourceRepository(database, blobs, unit, () => sync.info().instanceId, id => scope.permits(id), () => false, token, fences)
  const sync: BunSyncRepository = new BunSyncRepository(database, [...profile.sources, ...sessions.sources, ...resumes.sources, ...copilot.sources], { mode: 'replica', authorizeSource: id => scope.permits(id), validateAttachment: (id, ref) => blobs.requireReference(id, ref) })
  const authority = new BunTaskSourceAuthority(database, scope, sessions, profile, () => undefined, { copilot, resumes }), tasks = new BunTaskRepository(database, () => new Date(), authority); tasks.initialize()
  new BunInterviewSessionRepository(database, sessions).initialize()
  new BunResumeInterviewStateRepository(database, sessions).initialize()
  for (const module of ['profile', 'interview_sessions', 'resume', 'copilot']) database.query('INSERT INTO source_migrations VALUES (?,?,?,?,?)').run(module, 1, '{}', '', at)
  if (withPdf) await run(() => resumes.replace(account, 'original.pdf', pdf))
  const prepId = crypto.randomUUID()
  const taskId = `copilot_prep:${prepId}`
  await run(() => tasks.upsert({ taskId, userId: account, type: 'copilot_prep', payload: { prep_id: prepId }, prepareSource: () => copilot.preparePrep({ prepId, userId: account, company: '', position: '', jdText: '合成原 JD' }) }))
  const task = (await tasks.claim(taskId, account, { owner: 'worker-one', durationMs: 600000 }))!, guards: Array<() => void> = [], controller = new AbortController()
  const execution: TaskExecution = { owner: 'worker-one', attempt: task.attempts, signal: controller.signal,
    assertActive() { controller.signal.throwIfAborted(); if (!tasks.ownsLease(taskId, account, 'worker-one', task.attempts)) throw new Error('Lease lost'); for (const guard of guards) guard() },
    addGuard(guard) { guards.push(guard); guard() }, preserveCandidate: (candidate, reason) => tasks.preserveCandidate(task, candidate, reason) }
  return { database, account, run, sync, blobs, profile, copilot, resumes, authority, tasks, task, taskId, prepId, execution, execute: (action: () => Promise<Record<string, unknown> | undefined>) => authority.run(task, execution, action) }
}

test('Copilot task registration retains the actual prep fence and selected PDF source, and own progress/completion remain authorized', async () => {
  const f = await fixture(), row = f.database.query<{ content: string }, []>('SELECT content FROM task_source_authorizations').get()!, authority = JSON.parse(row.content)
  expect(authority.copilot_input).toMatchObject({ prep_id: f.prepId, pdf: { key: { type: 'resume_pdf', id: 'pdf' } } })
  expect(authority.fences).toContainEqual(expect.objectContaining({ key: { type: 'copilot_prep', id: f.prepId }, revision: '1' }))
  await f.execute(async () => { await f.copilot.updatePrepProgress(f.prepId, f.account, '执行原任务'); await f.copilot.completePrep(f.prepId, f.account, copilotAcceptedResult()); f.execution.assertActive(); return { prep_id: f.prepId } })
  expect(await f.copilot.getPrep(f.prepId, f.account)).toMatchObject({ status: 'done' })
})

for (const change of ['pdf-content', 'pdf-delete', 'pdf-identity', 'prep-delete', 'prep-result', 'profile'] as const) test(`queued Copilot cannot adopt changed ${change} input before starting a paid action`, async () => {
  const f = await fixture()
  if (change === 'pdf-content') await f.run(() => f.resumes.replace(f.account, 'changed.pdf', new TextEncoder().encode('%PDF-1.7\nchanged synthetic bytes\n%%EOF')))
  else if (change === 'pdf-delete') await f.run(() => f.resumes.delete(f.account))
  else if (change === 'pdf-identity') { await f.run(() => f.resumes.delete(f.account)); await f.run(() => f.resumes.replace(f.account, 'original.pdf', pdf)) }
  else if (change === 'prep-delete') await f.run(() => f.copilot.deletePrep(f.prepId, f.account))
  else if (change === 'prep-result') await f.run(() => f.copilot.completePrep(f.prepId, f.account, copilotAcceptedResult()))
  else f.run(() => f.profile.updateIdentity(f.account, { target_role: '排队后改岗位' }, f.profile.snapshot(f.account).basis))
  let calls = 0
  await expect(f.execute(async () => { calls++; return {} })).rejects.toThrow('已变化')
  expect(calls).toBe(0)
})

test('a Copilot task registered without a PDF cannot silently adopt a later uploaded resume', async () => {
  const f = await fixture(false)
  expect(JSON.parse(f.database.query<{ content: string }, []>('SELECT content FROM task_source_authorizations').get()!.content).copilot_input.pdf).toBeNull()
  await f.run(() => f.resumes.replace(f.account, 'new.pdf', pdf))
  await expect(f.execute(async () => ({}))).rejects.toThrow('原 PDF 输入')
})

test('late Copilot output after PDF replacement is retained as a private candidate and does not update the original prep', async () => {
  const f = await fixture()
  let entered!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve }), gate = new Promise<void>(resolve => { release = resolve })
  const action = f.execute(async () => {
    entered(); await gate
    const result = copilotAcceptedResult()
    await commitTaskResult(f.execution, { kind: 'copilot_prep', prepId: f.prepId, result }, () => f.copilot.completePrep(f.prepId, f.account, result))
    return { prep_id: f.prepId }
  })
  await started; await f.run(() => f.resumes.replace(f.account, 'changed.pdf', new TextEncoder().encode('%PDF-1.7\nchanged late source\n%%EOF'))); release()
  await expect(action).rejects.toThrow('原 PDF 输入')
  expect(await f.copilot.getPrep(f.prepId, f.account)).toMatchObject({ result: null })
  const candidates = f.database.query<{ result: string }, []>('SELECT result FROM task_result_candidates').all()
  expect(candidates).toHaveLength(1)
  expect(JSON.parse(candidates[0]!.result)).toMatchObject({ kind: 'copilot_prep', result: copilotAcceptedResult() })
})

test('legacy Copilot authorities without persisted input are rejected instead of generating a new input authorization', async () => {
  const f = await fixture(), row = f.database.query<{ content: string }, []>('SELECT content FROM task_source_authorizations').get()!, authority = JSON.parse(row.content)
  delete authority.copilot_input
  f.database.query('UPDATE task_source_authorizations SET content=?').run(JSON.stringify(authority))
  await expect(f.execute(async () => ({}))).rejects.toThrow('缺少持久原准备或 PDF 输入')
})

test('identical verified PDF bytes under a different attachment handle keep the original task input valid', async () => {
  const f = await fixture(), original = f.resumes.capturePdfInput(f.account)!, ref = { ...original.content.blobs[0]!, handle: crypto.randomUUID() }, sink = f.blobs.replicaSink(f.account, () => f.execution.signal.throwIfAborted())
  sink.begin(ref); sink.write({ handle: ref.handle, offset: 0, data: Buffer.from(f.blobs.read(f.account, original.content.blobs[0]!)).toString('base64') }); sink.finish(ref.handle)
  const payload = original.content.payload as { filename: string; file: { $blob: string } }, content = { ...original.content, payload: { ...payload, file: { $blob: ref.handle } }, blobs: [ref] }
  f.run(() => f.sync.sourceTransaction(f.account, [original.key], () => f.resumes.sources[1]!.write(f.database, f.account, original.key.id, content)))
  expect(f.resumes.capturePdfInput(f.account)!.content.blobs[0]!.handle).toBe(ref.handle)
  expect(await f.execute(async () => ({ accepted_original_input: true }))).toEqual({ accepted_original_input: true })
})

test('a failed durable task authorization insert rolls back new prep SQL, checkpoint, blobs and outbox atomically', async () => {
  const f = await fixture(), id = crypto.randomUUID(), before = f.sync.workspaceStatus(f.account).localSequence, blobs = f.database.query('SELECT 1 FROM sync_blobs').all().length
  f.database.exec("CREATE TRIGGER synthetic_authority_failure BEFORE INSERT ON task_source_authorizations BEGIN SELECT RAISE(ABORT,'synthetic task authority failure'); END")
  await expect(f.run(() => f.tasks.upsert({ taskId: `copilot_prep:${id}`, userId: f.account, type: 'copilot_prep', payload: { prep_id: id }, prepareSource: () => f.copilot.preparePrep({ prepId: id, userId: f.account, company: '', position: '', jdText: '合成原 JD' }) }))).rejects.toThrow('synthetic task authority failure')
  expect(await f.copilot.getPrep(id, f.account)).toBeUndefined()
  expect(await f.tasks.get(`copilot_prep:${id}`, f.account)).toBeUndefined()
  expect(f.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(blobs)
  expect(f.sync.workspaceStatus(f.account).localSequence).toBe(before)
})
