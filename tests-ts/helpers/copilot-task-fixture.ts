import { Database } from 'bun:sqlite'
import { type TaskExecution } from '@techspar/core'
import { BunCopilotSourceRepository, BunInterviewSessionRepository, BunProfileSourceRepository, BunResumeInterviewStateRepository, BunResumeSourceRepository, BunSessionSourceRepository, BunSyncBlobRepository, BunSyncRepository, BunTaskRepository, BunTaskSourceAuthority, BunUserRepository } from '@techspar/db'
import { AsyncSourceMutationScope } from '@techspar/platform'
import { copilotSourceAt as at } from './copilot-source-data.ts'

const account = 'owner', pdf = new TextEncoder().encode('%PDF-1.7\nsynthetic original PDF\n%%EOF')
export async function copilotTaskFixture(withPdf = true) {
  const database = new Database(':memory:')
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
  const sessionBusiness = new BunInterviewSessionRepository(database, sessions); sessionBusiness.initialize()
  new BunResumeInterviewStateRepository(database, sessions).initialize()
  for (const module of ['profile', 'interview_sessions', 'resume', 'copilot']) database.query('INSERT INTO source_migrations VALUES (?,?,?,?,?)').run(module, 1, '{}', '', at)
  if (withPdf) await run(() => resumes.replace(account, 'original.pdf', pdf))
  const prepId = crypto.randomUUID()
  const taskId = `copilot_prep:${prepId}`
  await run(() => tasks.upsert({ taskId, userId: account, type: 'copilot_prep', payload: { prep_id: prepId }, prepareSource: () => copilot.preparePrep({ prepId, userId: account, company: '', position: '', jdText: '合成原 JD' }) }))
  const task = (await tasks.claim(taskId, account, { owner: 'worker-one', durationMs: 600000 }))!, guards: Array<() => void> = [], controller = new AbortController()
  let retained: Record<string, unknown> | undefined
  const execution: TaskExecution = { owner: 'worker-one', attempt: task.attempts, signal: controller.signal,
    assertActive() { controller.signal.throwIfAborted(); if (!tasks.ownsLease(taskId, account, 'worker-one', task.attempts)) throw new Error('Lease lost'); for (const guard of guards) guard() },
    addGuard(guard) { guards.push(guard); guard() }, retainInput(input) { retained = structuredClone(input) }, preserveCandidate: (candidate, reason) => tasks.preserveCandidate(task, retained ? { ...candidate, original_task_input: retained } : candidate, reason) }
  return { database, account, scope, sessions, sessionBusiness, run, sync, blobs, profile, copilot, resumes, authority, tasks, task, taskId, prepId, execution, execute: (action: () => Promise<Record<string, unknown> | undefined>) => authority.run(task, execution, action) }
}
