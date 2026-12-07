import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SyncSessionPayloadSchema } from '@techspar/contracts'
import { commitTaskResult, DataMigrationService, decodeSessionSource, deletedSyncContent, encodeSessionSource, PersistentTaskQueue, ResumeInterviewEngine, SyncWorkspaceService, type SessionArchiveRecord, type SyncPrincipal } from '@techspar/core'
import { BunDataMigrationRepository, BunInterviewSessionRepository, BunResumeInterviewStateRepository, BunSessionSourceRepository, BunSyncBlobRepository, BunSyncRepository, BunTaskRepository, BunTaskSourceAuthority, BunUserRepository, BunWebSessionRepository } from '@techspar/db'
import { AsyncSourceMutationScope, FileCandidateProfileRepository, FileMigrationStore, TarGzipArchiveCodec } from '@techspar/platform'
import { activateSessionSource } from '../../apps/api/src/boot/session-source.ts'
import { blobTransport } from './helpers/blob-transport.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const action of cleanup.splice(0).reverse()) await action() })
async function fixture(mode: 'server' | 'replica' = 'replica', accountId = 'local-user') {
  const directory = await mkdtemp(join(tmpdir(), 'techspar-session-source-')), path = join(directory, 'source.sqlite'), database = new Database(path, { create: true })
  cleanup.push(async () => { database.close(); await rm(directory, { recursive: true }) })
  const users = new BunUserRepository(database, `${accountId}@example.test`); users.initialize()
  await users.create({ id: accountId, email: `${accountId}@example.test`, name: '合成会话账户', password: 'unused' })
  const scope = new AsyncSourceMutationScope(id => users.authorizationVersion(id))
  let permitted = true, token: string | null = null, revokeBeforeCommit = false
  const blobs: BunSyncBlobRepository = new BunSyncBlobRepository(database, { accountByteLimit: 100 * 1024 * 1024, serverEpoch: () => sync.info().epoch,
    authorizeSource: id => permitted && scope.permits(id), authorizeDevice: principal => permitted && principal.accountId === accountId })
  const repository: BunSessionSourceRepository = new BunSessionSourceRepository(database, blobs, { run: (id, keys, action) => sync.sourceTransaction(id, keys, action) },
    () => sync.info().instanceId, () => scope.current()?.task?.token ?? token, id => permitted && scope.permits(id), id => sync.workspaceStatus(id).phase === 'aligning', () => scope.current()?.task?.fences)
  const adapters = repository.sources.map(source => ({ ...source, validateReferences(db: Database, id: string) { source.validateReferences?.(db, id); if (revokeBeforeCommit) permitted = false } }))
  const sync: BunSyncRepository = new BunSyncRepository(database, adapters, mode === 'server'
    ? { mode, authorize: principal => permitted && principal.accountId === accountId, authorizeSource: id => permitted && scope.permits(id), validateAttachment: (id, ref) => blobs.requireReference(id, ref) }
    : { mode, authorizeSource: id => permitted && scope.permits(id), validateAttachment: (id, ref) => blobs.requireReference(id, ref) })
  const sessions = new BunInterviewSessionRepository(database, repository), states = new BunResumeInterviewStateRepository(database, repository)
  const legacy = new BunInterviewSessionRepository(database), legacyStates = new BunResumeInterviewStateRepository(database)
  const tasks = new BunTaskRepository(path); tasks.initialize(); cleanup.push(async () => tasks.close())
  const taskAuthority = new BunTaskSourceAuthority(database, scope, repository), scopedTasks = new BunTaskRepository(database, () => new Date(), taskAuthority); scopedTasks.initialize()
  const edit = <T>(action: () => T) => scope.run({ accountId, authVersion: 0, expiresAt: Date.now() + 600_000, guard: () => true }, action)
  return { accountId, directory, database, instanceId: sync.info().instanceId, users, repository, sessions, states, legacy, legacyStates, tasks, scopedTasks, taskAuthority, scope, sync, blobs, edit,
    activate: (allowLegacyMigration = true) => activateSessionSource({ dataDir: directory, repository, sync, allowLegacyMigration }),
    revokeBeforeCommit: () => { revokeBeforeCommit = true }, token: (value: string | null) => { token = value },
    content: (id: string) => repository.sources[0]!.read(database, accountId, id)!,
    meta: (id: string) => database.query<{ revision: number; last_writer_token: string | null }, [string, string]>('SELECT revision,last_writer_token FROM session_source_state WHERE user_id=? AND session_id=?').get(accountId, id)!,
  }
}
const resumeState = () => ({ messages: [{ role: 'assistant' as const, content: '合成开场' }], phase: 'self_intro' as const, target_role: '合成岗位', job_description: '', resume_context: '合成简历',
  questions_asked: [], phase_question_count: 0, is_finished: false, last_eval: {}, eval_history: [] })

test('SQL migration leaves old rows unchanged until atomic activation, and preserves the backup, stable messages and local-only execution state', async () => {
  const f = await fixture(), id = 'old-session'
  await f.legacy.create({ sessionId: id, userId: f.accountId, mode: 'resume', meta: { target_role: '合成岗位', profile_extract_failed: true } })
  await f.legacy.appendMessage(id, f.accountId, 'assistant', '合成开场'); await f.legacyStates.save(id, f.accountId, resumeState())
  await f.legacy.updateStatus(id, f.accountId, 'reviewing', { reviewError: '旧运行错误' })
  await f.tasks.upsert({ taskId: id, userId: f.accountId, type: 'resume_review', payload: { session_id: id } })
  const oldRows = f.database.query('SELECT * FROM sessions').all(), oldState = f.database.query('SELECT * FROM resume_interview_state').all()
  await expect(f.activate(false)).rejects.toThrow('显式允许')
  const stage = f.repository.stageLegacy.bind(f.repository)
  f.repository.stageLegacy = (...args) => { stage(...args); throw new Error('synthetic stage interruption') }
  await expect(f.activate()).rejects.toThrow('stage interruption')
  expect(f.database.query('SELECT * FROM sessions').all()).toEqual(oldRows); expect(f.database.query('SELECT * FROM resume_interview_state').all()).toEqual(oldState)
  expect(f.database.query('SELECT 1 FROM session_source_staging').all()).toEqual([]); expect(f.sync.pending(f.accountId).edits).toBe(0)
  f.repository.stageLegacy = stage
  const seed = f.sync.seed.bind(f.sync); f.sync.seed = account => { seed(account); throw new Error('synthetic activation interruption') }
  await expect(f.activate()).rejects.toThrow('activation interruption')
  expect(f.database.query('SELECT * FROM sessions').all()).toEqual(oldRows); expect(f.database.query('SELECT * FROM resume_interview_state').all()).toEqual(oldState)
  expect(f.database.query('SELECT 1 FROM session_source_staging').all()).toHaveLength(1); expect(f.sync.pending(f.accountId).edits).toBe(0)
  const staged = f.database.query<{ content: string }, []>('SELECT content FROM session_source_staging').get()!.content
  f.sync.seed = seed; await f.activate()
  expect(await f.sessions.get(id, f.accountId)).toMatchObject({ read_only: false, status: 'review_failed', review_error: '旧复盘执行状态未知，请确认是否重新生成', meta: { profile_extract_failed: true } })
  expect(f.content(id)).toEqual(JSON.parse(staged)); expect(f.content(id).payload).toMatchObject({ status: 'ended' })
  expect(JSON.stringify(f.content(id))).not.toContain('profile_extract_failed')
  expect((await f.tasks.get(id, f.accountId))?.status).toBe('error')
  const checkpoint = decodeSessionSource(f.content(id), ref => f.blobs.read(f.accountId, ref)).checkpoint
  expect(checkpoint.transcript[0]!.message_id).toBeString(); expect(checkpoint.resume_state!.messages[0]!.message_id).toBeString()
  expect(checkpoint.resume_state!.messages[0]!.message_id).toBe(checkpoint.transcript[0]!.message_id)
  await expect(f.legacy.get(id, f.accountId)).rejects.toThrow('旧 SQL writer'); await expect(f.legacyStates.save(id, f.accountId, resumeState())).rejects.toThrow('旧恢复状态 writer')
  const backup = f.database.query<{ backup_path: string }, []>("SELECT backup_path FROM source_migrations WHERE module='interview_sessions'").get()!.backup_path
  const saved = new Database(join(backup, 'database.sqlite'), { readonly: true })
  try { expect(saved.query('SELECT * FROM sessions').all()).toEqual(oldRows); expect(saved.query('SELECT * FROM resume_interview_state').all()).toEqual(oldState) } finally { saved.close() }
  expect(await readdir(join(f.directory, '.source-backups'))).toHaveLength(1)
  await f.activate(); expect(f.sync.pending(f.accountId).edits).toBe(1)
})

test('malformed JSON, unknown metadata, orphan state and changed SQL backup block activation without changing old records', async () => {
  const f = await fixture(), id = 'bad-session'
  await f.legacy.create({ sessionId: id, userId: f.accountId, mode: 'topic_drill', meta: { unknown_extension: true } })
  await expect(f.activate()).rejects.toThrow('字段'); expect(f.database.query('SELECT 1 FROM session_source_staging').all()).toEqual([])
  f.database.query('UPDATE sessions SET meta=? WHERE session_id=?').run('{', id)
  await expect(f.activate()).rejects.toThrow('JSON 损坏')
  f.database.query('UPDATE sessions SET meta=? WHERE session_id=?').run('{}', id)
  await f.legacyStates.save('missing-parent', f.accountId, resumeState())
  await expect(f.activate()).rejects.toThrow('父会话'); await f.legacyStates.delete('missing-parent', f.accountId)
  const seed = f.sync.seed.bind(f.sync); f.sync.seed = () => { throw new Error('interrupt') }
  await expect(f.activate()).rejects.toThrow('interrupt')
  const originalUpdatedAt=f.database.query<{updated_at:string},[string]>('SELECT updated_at FROM sessions WHERE session_id=?').get(id)!.updated_at
  await f.legacy.updateMeta(id, f.accountId, { target_role: 'changed' }); await expect(f.activate()).rejects.toThrow('旧资料发生变化')
  f.database.query('UPDATE sessions SET meta=?,updated_at=? WHERE session_id=?').run('{}',originalUpdatedAt,id)
  const backup = f.database.query<{ backup_path: string }, []>('SELECT backup_path FROM source_migration_runs').get()!.backup_path
  const altered = new Database(join(backup, 'database.sqlite'))
  altered.query('UPDATE sessions SET topic=? WHERE session_id=?').run('altered', id); altered.close()
  f.sync.seed = seed; await expect(f.activate()).rejects.toThrow('备份与迁移清单不一致')
  expect(f.database.query('SELECT 1 FROM source_migrations').all()).toEqual([])
})

test('legacy SQL migration and personal archive import retain the same stable messages across account mappings and workspaces', async () => {
  const a = await fixture(), b = await fixture('replica', 'mapped-account'), id = 'shared-legacy-history'
  for (const f of [a, b]) await f.legacy.createResumeCheckpoint({ sessionId: id, userId: f.accountId, meta: {}, state: resumeState(), opening: '合成开场' })
  const oldPath = join(a.directory, 'old-archive.sqlite'), old = new BunInterviewSessionRepository(oldPath); old.initialize()
  await old.createResumeCheckpoint({ sessionId: id, userId: a.accountId, meta: {}, state: resumeState(), opening: '合成开场' }); old.close()
  const archive = (await new BunDataMigrationRepository(oldPath).exportSystem())!
  const portable = (await new BunDataMigrationRepository(join(b.directory, 'source.sqlite')).sessionSnapshot(archive, a.accountId)).get(a.accountId)!.sessions[0]!.checkpoint
  await a.activate(); await b.activate()
  for (const f of [a, b]) {
    const migrated = decodeSessionSource(f.content(id), ref => f.blobs.read(f.accountId, ref)).checkpoint
    const identity = (messages: typeof migrated.transcript) => messages.map(({ message_id, parent_message_id }) => ({ message_id, parent_message_id }))
    expect(identity(migrated.transcript)).toEqual(identity(portable.transcript))
    expect(identity(migrated.resume_state!.messages)).toEqual(identity(portable.resume_state!.messages))
  }
})

test('public checkpoints and blobs commit atomically with drafts; private runtime updates do not advance revisions or enqueue replication', async () => {
  const f = await fixture(); await f.activate(false); const id = crypto.randomUUID()
  await f.edit(() => f.sessions.createResumeCheckpoint({ sessionId: id, userId: f.accountId, meta: { target_role: '合成岗位' }, state: resumeState(), opening: '合成开场' }))
  const initial = f.content(id), ids = decodeSessionSource(initial, ref => f.blobs.read(f.accountId, ref)).checkpoint.transcript.map(message => message.message_id)
  const sequence = f.sync.workspaceStatus(f.accountId).localSequence, revision = f.meta(id).revision, blobCount = f.database.query('SELECT 1 FROM sync_blobs').all().length
  await f.edit(() => f.sessions.updateMeta(id, f.accountId, { profile_extract_failed: true }))
  await f.edit(() => f.sessions.updateStatus(id, f.accountId, 'reviewing', { clearError: true }))
  expect(f.content(id)).toEqual(initial); expect(f.meta(id).revision).toBe(revision); expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(sequence)
  expect(f.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(blobCount)
  expect(await f.sessions.get(id, f.accountId)).toMatchObject({ status: 'reviewing', meta: { profile_extract_failed: true } })
  await f.edit(() => f.sessions.updateStatus(id, f.accountId, 'ongoing', { clearError: true }))
  expect(await f.sessions.get(id, f.accountId)).toMatchObject({ status: 'ongoing' })
  f.token('current-worker'); await f.edit(() => f.sessions.appendMessage(id, f.accountId, 'user', '合成回答'))
  expect(f.meta(id)).toMatchObject({ revision: revision + 1, last_writer_token: 'current-worker' })
  expect(decodeSessionSource(f.content(id), ref => f.blobs.read(f.accountId, ref)).checkpoint.transcript[0]!.message_id).toBe(ids[0])
  const before = f.content(id), beforeBlobs = f.database.query('SELECT 1 FROM sync_blobs').all().length
  f.revokeBeforeCommit()
  await expect(f.edit(() => f.sessions.saveReview({ sessionId: id, userId: f.accountId, review: '迟到结果' }))).rejects.toThrow('authorization changed')
  expect(f.content(id)).toEqual(before); expect(f.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(beforeBlobs)
})

test('a remote session is readable with its recovery state but cannot be edited locally, and accepted echo leaves local worker revision/token unchanged', async () => {
  const s = await fixture('server', 'cloud-user'), d = await fixture(), other = await fixture('replica', 'other-local-user')
  await s.activate(false); await d.activate(false); await other.activate(false)
  const info = s.sync.info(), identity = (f: typeof d) => ({ localAccountId: f.accountId, cloudAccountId: s.accountId, origin: 'https://sync.example.test', serverInstanceId: info.instanceId,
    epoch: info.epoch, generation: '1', deviceId: '1509325e-b438-4f0f-8ab5-7b67dc7166f4' })
  const service = (f: typeof d) => new SyncWorkspaceService(f.sync, (_id, guard) => blobTransport(s, f, guard), async () => {})
  await service(d).synchronize(identity(d)); await service(other).synchronize(identity(other))
  const id = crypto.randomUUID(); d.token('worker-one')
  await d.edit(() => d.sessions.createResumeCheckpoint({ sessionId: id, userId: d.accountId, meta: {}, state: resumeState(), opening: '合成开场' }))
  const before = d.meta(id); expect(await service(d).synchronize(identity(d))).toMatchObject({ edits: 0, conflicts: 0 }); expect(d.meta(id)).toEqual(before)
  expect(await s.sessions.get(id, s.accountId)).toMatchObject({ read_only: true })
  expect(await service(other).synchronize(identity(other))).toMatchObject({ edits: 0, conflicts: 0 })
  expect(await other.states.load(id, other.accountId)).toMatchObject({ resume_context: '合成简历' })
  expect(await other.sessions.list({ userId: other.accountId, limit: 10, offset: 0 })).toMatchObject({ items: [expect.objectContaining({ read_only: true })] })
  await expect(other.edit(() => other.sessions.appendMessage(id, other.accountId, 'user', '远端写入'))).rejects.toThrow('其他设备')
  await other.edit(() => other.sessions.delete(id, other.accountId)); await service(other).synchronize(identity(other)); await service(d).synchronize(identity(d))
  expect(await d.sessions.get(id, d.accountId)).toBeUndefined()
  await expect(d.edit(() => d.sessions.saveReview({ sessionId: id, userId: d.accountId, review: '迟到结果' }))).rejects.toThrow('迟到写入')
  await expect(d.edit(() => d.sessions.create({ sessionId: id, userId: d.accountId, mode: 'resume' }))).rejects.toThrow('new identity')
})

test('direct legacy SQL mutation after activation is detected instead of silently becoming a second source', async () => {
  const f = await fixture(); await f.activate(false); const id = crypto.randomUUID()
  await f.edit(() => f.sessions.create({ sessionId: id, userId: f.accountId, mode: 'recording', meta: { source_transcript: '合成录音文字' } }))
  expect(SyncSessionPayloadSchema.parse(f.content(id).payload).writer.instance_id).toBe(f.instanceId)
  const before = f.content(id)
  expect(() => f.database.query('UPDATE sessions SET transcript=? WHERE session_id=?').run(JSON.stringify([{ role: 'user', content: '绕过事务' }]), id)).toThrow('session_source_write_required')
  expect(() => f.database.query('DELETE FROM sessions WHERE session_id=?').run(id)).toThrow('session_source_write_required')
  expect(f.content(id)).toEqual(before)
  await f.edit(() => f.sessions.updateStatus(id, f.accountId, 'ended'))
  expect(await f.sessions.get(id, f.accountId)).toMatchObject({ status: 'ended' })
  expect(f.database.query<{ depth: number }, []>('SELECT depth FROM session_source_write_gate').get()!.depth).toBe(0)
})

test('resume state and the matching assistant transcript publish one atomic checkpoint with shared stable message identities', async () => {
  const f = await fixture(); await f.activate(false); const id = crypto.randomUUID()
  await f.edit(() => f.sessions.createResumeCheckpoint({ sessionId: id, userId: f.accountId, meta: {}, state: resumeState(), opening: '合成开场' }))
  const state = (await f.states.load(id, f.accountId))!
  await f.edit(() => f.sessions.appendMessage(id, f.accountId, 'user', '合成回答'))
  const before = decodeSessionSource(f.content(id), ref => f.blobs.read(f.accountId, ref)).checkpoint
  state.messages.push({ role: 'user', content: '合成回答' }, { role: 'assistant', content: '合成追问' }); state.phase_question_count = 1
  const revision = f.meta(id).revision
  await f.edit(() => f.states.save(id, f.accountId, state))
  const after = decodeSessionSource(f.content(id), ref => f.blobs.read(f.accountId, ref)).checkpoint
  expect(f.meta(id).revision).toBe(revision + 1)
  expect(after.transcript.map(message => message.message_id)).toEqual(after.resume_state!.messages.map(message => message.message_id))
  expect(after.transcript.map(message => message.message_id).slice(0, 2)).toEqual(before.transcript.map(message => message.message_id))
  expect(after.transcript.map(message => message.content)).toEqual(['合成开场', '合成回答', '合成追问'])
})

for (const streaming of [false, true]) test(`failed resume provider input survives retry with stable identities and only role/content reach the provider (stream=${streaming})`, async () => {
  const f = await fixture(); await f.activate(false); const id = crypto.randomUUID()
  await f.edit(() => f.sessions.createResumeCheckpoint({ sessionId: id, userId: f.accountId, meta: {}, state: resumeState(), opening: '合成开场' }))
  const initial = f.content(id), calls: unknown[] = []
  let fail = true
  const complete = async (_context: unknown, messages: unknown) => { calls.push(messages); if (fail) throw new Error('合成模型失败'); return '重试后的追问' }
  const engine = new ResumeInterviewEngine({ complete, async *stream(context, messages) { yield await complete(context, messages) } }, f.states, { summary: async () => '', targetRole: async () => '', updateTargetRole: async () => undefined })
  const context = { requestId: 'resume-provider-test', userId: f.accountId, signal: new AbortController().signal }
  const turn = (message: string) => f.edit(async () => {
    const state = (await f.states.load(id, f.accountId))!
    await f.sessions.appendMessage(id, f.accountId, 'user', message)
    if (streaming) { const events = []; for await (const event of engine.stream(context, id, state, message)) events.push(event); return events }
    return engine.turn(context, id, state, message)
  })
  await expect(turn('第一次保存的回答')).rejects.toThrow('合成模型失败')
  const failed = decodeSessionSource(f.content(id), ref => f.blobs.read(f.accountId, ref)).checkpoint
  expect(failed.transcript.map(message => message.content)).toEqual(['合成开场', '第一次保存的回答'])
  expect(failed.resume_state!.messages).toEqual(decodeSessionSource(initial, ref => f.blobs.read(f.accountId, ref)).checkpoint.resume_state!.messages)
  fail = false; await turn('再次提交的回答')
  const after = decodeSessionSource(f.content(id), ref => f.blobs.read(f.accountId, ref)).checkpoint
  expect(after.transcript.map(message => message.content)).toEqual(['合成开场', '第一次保存的回答', '再次提交的回答', '重试后的追问'])
  expect(after.resume_state!.messages).toEqual(after.transcript)
  expect(after.transcript.slice(0, 2)).toEqual(failed.transcript)
  expect(calls[1]).toEqual([{ role: 'system', content: expect.any(String) }, { role: 'assistant', content: '合成开场' }, { role: 'user', content: '第一次保存的回答' }, { role: 'user', content: '再次提交的回答' }])
  expect(JSON.stringify(after)).not.toContain('source_base_hash')
})

for (const change of ['input', 'state', 'deletion', 'revoke'] as const) test(`a late resume result after ${change} preserves the authoritative checkpoint and saves a local candidate`, async () => {
  const f = await fixture(); await f.activate(false); const id = crypto.randomUUID()
  await f.edit(() => f.sessions.createResumeCheckpoint({ sessionId: id, userId: f.accountId, meta: {}, state: resumeState(), opening: '合成开场' }))
  const stale = (await f.states.load(id, f.accountId))!
  await f.edit(() => f.sessions.appendMessage(id, f.accountId, 'user', '原输入'))
  stale.messages.push({ role: 'user', content: '原输入' }, { role: 'assistant', content: '迟到成果' })
  if (change === 'input') await f.edit(() => f.sessions.appendMessage(id, f.accountId, 'user', '另一次输入'))
  if (change === 'state') {
    const newer = (await f.states.load(id, f.accountId))!
    newer.messages.push({ role: 'assistant', content: '已提交的新成果' }); newer.phase_question_count++
    await f.edit(() => f.states.save(id, f.accountId, newer))
  }
  if (change === 'deletion') await f.edit(() => f.sessions.delete(id, f.accountId))
  if (change === 'revoke') f.database.query('UPDATE users SET auth_version=auth_version+1 WHERE id=?').run(f.accountId)
  const before = f.repository.sources[0]!.read(f.database, f.accountId, id), sequence = f.sync.workspaceStatus(f.accountId).localSequence
  await expect(f.edit(() => f.states.save(id, f.accountId, stale))).rejects.toThrow('只读恢复材料')
  expect(f.repository.sources[0]!.read(f.database, f.accountId, id)).toEqual(before)
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(sequence)
  const candidates = f.database.query<{ content: string }, []>('SELECT content FROM resume_state_candidates').all()
  expect(candidates).toHaveLength(1); expect(JSON.parse(candidates[0]!.content).messages.at(-1).content).toBe('迟到成果')
  expect(candidates[0]!.content).not.toContain('source_base_hash')
})

test('malformed saved resume state or transcript is reported explicitly without replacing the original material', async () => {
  const f = await fixture(), id = 'corrupt-resume'
  await f.legacy.createResumeCheckpoint({ sessionId: id, userId: f.accountId, meta: {}, state: resumeState(), opening: '合成开场' })
  for (const content of ['{', 'null', '{"messages":[]}']) {
    f.database.query('UPDATE resume_interview_state SET state=? WHERE session_id=?').run(content, id)
    await expect(f.legacyStates.load(id, f.accountId)).rejects.toThrow('损坏')
    await expect(f.legacyStates.save(id, f.accountId, resumeState())).rejects.toThrow('损坏')
    expect(f.database.query<{ state: string }, [string]>('SELECT state FROM resume_interview_state WHERE session_id=?').get(id)!.state).toBe(content)
  }
  f.database.query('UPDATE resume_interview_state SET state=? WHERE session_id=?').run(JSON.stringify(resumeState()), id)
  for (const content of ['{', '{}', '[null]']) {
    f.database.query('UPDATE sessions SET transcript=? WHERE session_id=?').run(content, id)
    await expect(f.legacyStates.save(id, f.accountId, resumeState())).rejects.toThrow('损坏')
    expect(f.database.query<{ transcript: string }, [string]>('SELECT transcript FROM sessions WHERE session_id=?').get(id)!.transcript).toBe(content)
  }
})

test('a checkpoint publication quota failure can retain a smaller resume proposal within the same account budget', async () => {
  const f = await fixture(); await f.activate(false); const id = crypto.randomUUID(), limit = f.blobs.storageByteLimit
  await f.edit(() => f.sessions.createResumeCheckpoint({ sessionId: id, userId: f.accountId, meta: { job_description: '合成大岗位说明'.repeat(10000) }, state: resumeState(), opening: '合成开场' }))
  const state = (await f.states.load(id, f.accountId))!
  await f.edit(() => f.sessions.appendMessage(id, f.accountId, 'user', '已保存输入'))
  state.messages.push({ role: 'user', content: '已保存输入' }, { role: 'assistant', content: '待恢复的模型成果' })
  const principal = { accountId: f.accountId, deviceId: crypto.randomUUID(), generation: '1', authVersion: 0 }
  const reserve = (size: number) => f.blobs.begin(principal, f.sync.info().epoch, { handle: crypto.randomUUID(), hash: '0'.repeat(64), size, media_type: 'application/pdf' })
  reserve(50 * 1024 * 1024)
  const usage = f.database.query<{ bytes: number }, []>('SELECT sum(size) AS bytes FROM sync_blobs').get()!.bytes
  reserve(limit - usage - 5000)
  const before = f.content(id)
  await expect(f.edit(() => f.states.save(id, f.accountId, state))).rejects.toThrow('只读恢复材料')
  expect(f.content(id)).toEqual(before)
  const candidate = f.database.query<{ content: string }, []>('SELECT content FROM resume_state_candidates').get()!.content
  expect(JSON.parse(candidate).messages.at(-1).content).toBe('待恢复的模型成果')
  const bytes = f.database.query<{ bytes: number }, []>('SELECT sum(size) AS bytes FROM sync_blobs').get()!.bytes + new TextEncoder().encode(candidate).byteLength
  expect(bytes).toBeLessThanOrEqual(limit)
})

const gate = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done }); return { promise, resolve } }
async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const until = Date.now() + 2000
  while (!await predicate()) { if (Date.now() > until) throw new Error('task source timeout'); await new Promise(done => setTimeout(done, 5)) }
}
test('review submission commits answers, source status, drafts and durable task authority together; a registration failure rolls all of them back', async () => {
  const f = await fixture(); await f.activate(false); const id = crypto.randomUUID()
  await f.edit(() => f.sessions.create({ sessionId: id, userId: f.accountId, mode: 'topic_drill', topic: 'java', questions: [{ id: 'q1', question: '合成原题' }] }))
  await f.edit(() => f.sessions.saveAnswers(id, f.accountId, [{ question_id: 'q1', answer: '已保存的原回答' }]))
  const session = (await f.sessions.get(id, f.accountId))!, before = f.content(id), meta = f.meta(id), sequence = f.sync.workspaceStatus(f.accountId).localSequence
  const blobs = f.database.query('SELECT 1 FROM sync_blobs').all().length, drafts = f.database.query('SELECT * FROM sync_drafts').all()
  const input = { taskId: id, userId: f.accountId, type: 'drill_review', payload: { session_id: id }, prepareSource: () => f.sessions.prepareReview(session, [{ question_id: 'q1', answer: '本次最终回答' }]) }
  f.database.exec("CREATE TRIGGER reject_review_authority BEFORE INSERT ON task_source_authorizations BEGIN SELECT RAISE(ABORT,'synthetic registration failure'); END;")
  await expect(f.edit(() => f.scopedTasks.upsert(input))).rejects.toThrow('synthetic registration failure')
  expect(f.content(id)).toEqual(before); expect(f.meta(id)).toEqual(meta)
  expect(await f.sessions.get(id, f.accountId)).toMatchObject({ status: 'ongoing' })
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(sequence); expect(f.database.query('SELECT * FROM sync_drafts').all()).toEqual(drafts)
  expect(f.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(blobs)
  expect(f.database.query('SELECT 1 FROM tasks').all()).toHaveLength(0); expect(f.database.query('SELECT 1 FROM task_source_authorizations').all()).toHaveLength(0)
  f.database.exec('DROP TRIGGER reject_review_authority')
  await f.edit(() => f.scopedTasks.upsert(input))
  expect(await f.sessions.get(id, f.accountId)).toMatchObject({ status: 'reviewing', transcript: [{ role: 'assistant', content: '合成原题' }, { role: 'user', content: '本次最终回答' }] })
  expect(f.content(id).payload).toMatchObject({ status: 'ended' })
  const authority = f.database.query<{ content: string }, []>('SELECT content FROM task_source_authorizations').get()!.content
  expect(JSON.parse(authority).fences[0].revision).toBe(String(f.meta(id).revision))
  expect(authority).not.toContain('prepareSource')
})

test('editing a batch answer starts a new descendant message chain; unchanged saved answers keep their identities and original times', async () => {
  const f = await fixture(); await f.activate(false); const id = crypto.randomUUID()
  await f.edit(() => f.sessions.create({ sessionId: id, userId: f.accountId, mode: 'topic_drill', questions: [{ id: 'q1', question: '合成第一题' }, { id: 'q2', question: '合成第二题' }] }))
  const initialAnswers = [{ question_id: 'q1', answer: '原回答' }, { question_id: 'q2', answer: '第二题回答' }]
  await f.edit(() => f.sessions.saveAnswers(id, f.accountId, initialAnswers))
  const before = (await f.sessions.get(id, f.accountId))!.transcript
  await new Promise(done => setTimeout(done, 5))
  await f.edit(() => f.sessions.saveAnswers(id, f.accountId, initialAnswers))
  expect((await f.sessions.get(id, f.accountId))!.transcript).toEqual(before)
  await f.edit(() => f.sessions.saveAnswers(id, f.accountId, [{ question_id: 'q1', answer: '修改后的回答' }, initialAnswers[1]!]))
  const after = (await f.sessions.get(id, f.accountId))!.transcript
  expect(after[0]).toEqual(before[0])
  for (let index = 1; index < after.length; index++) {
    expect(after[index]!.message_id).not.toBe(before[index]!.message_id)
    expect(after[index]!.parent_message_id).toBe(after[index - 1]!.message_id)
  }
})

for (const change of ['source changed', 'another task running'] as const) test(`review source preparation refuses ${change} without changing the existing task or source`, async () => {
  const f = await fixture(); await f.activate(false); const id = crypto.randomUUID()
  await f.edit(() => f.sessions.create({ sessionId: id, userId: f.accountId, mode: 'resume' }))
  const session = (await f.sessions.get(id, f.accountId))!
  if (change === 'source changed') await f.edit(() => f.sessions.appendMessage(id, f.accountId, 'user', '另一个输入'))
  else {
    await f.edit(() => f.scopedTasks.upsert({ taskId: id, userId: f.accountId, type: 'resume_review', payload: {} }))
    await f.scopedTasks.claim(id, f.accountId, { owner: 'existing-worker', durationMs: 30000 })
  }
  const before = f.content(id), task = await f.scopedTasks.get(id, f.accountId), authorization = f.database.query('SELECT * FROM task_source_authorizations').all()
  await expect(f.edit(() => f.scopedTasks.upsert({ taskId: id, userId: f.accountId, type: 'resume_review', payload: { session_id: id }, prepareSource: () => f.sessions.prepareReview(session) }))).rejects.toThrow(change === 'source changed' ? '内容或状态已变化' : '任务仍在运行')
  expect(f.content(id)).toEqual(before); expect(await f.scopedTasks.get(id, f.accountId)).toEqual(task)
  expect(f.database.query('SELECT * FROM task_source_authorizations').all()).toEqual(authorization)
})

test('an asynchronous task source callback is rejected and its synchronous SQL effects are rolled back', async () => {
  const f = await fixture(), id = 'legacy-task-callback'
  await f.legacy.create({ sessionId: id, userId: f.accountId, mode: 'resume' })
  const plain = new BunTaskRepository(f.database); plain.initialize()
  await expect(plain.upsert({ taskId: id, userId: f.accountId, type: 'resume_review', payload: {}, prepareSource: (() => {
    f.database.query("UPDATE sessions SET status='ended' WHERE session_id=?").run(id)
    return Promise.resolve()
  }) as unknown as () => undefined })).rejects.toThrow('同步事务操作')
  expect(await f.legacy.get(id, f.accountId)).toMatchObject({ status: 'ongoing' })
  expect(await plain.get(id, f.accountId)).toBeUndefined()
})

test('recovered pending tasks use their durable authorization and source fence, allowing their own sequential source commits', async () => {
  const f = await fixture(); await f.activate(false); const id = crypto.randomUUID()
  await f.edit(() => f.sessions.create({ sessionId: id, userId: f.accountId, mode: 'topic_drill', topic: 'java' }))
  await f.edit(() => f.scopedTasks.upsert({ taskId: id, userId: f.accountId, type: 'drill_review', payload: { session_id: id } }))
  await expect(f.tasks.upsert({ taskId: id, userId: f.accountId, type: 'drill_review', payload: {} })).rejects.toThrow('旧任务登记 writer')
  const queue = new PersistentTaskQueue(f.scopedTasks, { runWithContext: (task, execution, action) => f.taskAuthority.run(task, execution, action), recoveryPolicy: () => 'unknown' })
  cleanup.push(async () => queue.stop())
  queue.register('drill_review', async (task, execution) => {
    expect(f.scope.current()?.signal).toBe(execution.signal)
    await commitTaskResult(execution, { questions: ['合成问题'] }, () => f.sessions.saveQuestions(id, f.accountId, [{ id: 1, question: '合成问题' }]))
    await commitTaskResult(execution, { review: '合成复盘' }, () => f.sessions.saveReview({ sessionId: task.task_id, userId: task.user_id, review: '合成复盘' }))
    return { session_id: id, status: 'done' }
  })
  await queue.start(); await waitFor(async () => (await f.scopedTasks.get(id, f.accountId))?.status === 'done')
  expect(await f.sessions.get(id, f.accountId)).toMatchObject({ status: 'reviewed', review: '合成复盘' })
  expect(f.meta(id).revision).toBe(3); expect(f.meta(id).last_writer_token).toBeString()
  expect(f.database.query('SELECT 1 FROM task_result_candidates').all()).toEqual([])
})

test('profile input capture is a verified public checkpoint that remains readable after the live review changes', async () => {
  const f=await fixture();await f.activate(false);const id=crypto.randomUUID()
  await f.edit(()=>f.sessions.create({sessionId:id,userId:f.accountId,mode:'topic_drill',topic:'java',questions:[{id:1,question:'原问题'}]}))
  await f.edit(()=>f.sessions.saveReview({sessionId:id,userId:f.accountId,review:'原复盘',scores:[{question_id:1,score:7}]}))
  await f.edit(()=>f.sessions.updateMeta(id,f.accountId,{profile_extract_failed:true}))
  const captured=f.repository.captureProfileInput(f.accountId,id)
  expect(captured.session).toMatchObject({session_id:id,user_id:f.accountId,status:'reviewed',review:'原复盘',questions:[{question:'原问题'}],scores:[{score:7}]})
  expect(captured.session.meta).not.toHaveProperty('profile_extract_failed')
  expect(captured.source_hash).toBe(captured.source.blobs[0]!.hash)
  expect(()=>f.repository.assertProfileInput(f.accountId,captured)).not.toThrow()
  expect(()=>f.repository.assertProfileInput(f.accountId,{...captured,session:{...captured.session,review:'伪造的快照'}})).toThrow('快照不一致')
  expect(()=>f.repository.assertProfileInput('foreign',captured)).toThrow('账户不一致')
  await f.edit(()=>f.sessions.saveReview({sessionId:id,userId:f.accountId,review:'新复盘',scores:[{question_id:1,score:9}]}))
  expect(f.repository.captureProfileInput(f.accountId,id).source_hash).not.toBe(captured.source_hash)
  expect(()=>f.repository.assertProfileInput(f.accountId,captured)).toThrow('源版本已变化')
  expect(decodeSessionSource(captured.source,ref=>f.blobs.read(f.accountId,ref)).checkpoint.review).toBe('原复盘')
  expect(f.repository.readProfileInput(f.accountId,id,captured.revision,captured.source)).toEqual(captured)
  await f.edit(()=>f.sessions.delete(id,f.accountId))
  expect(f.repository.readProfileInput(f.accountId,id,captured.revision,captured.source)).toEqual(captured)
  expect(()=>f.repository.assertProfileInput(f.accountId,captured)).toThrow('已删除')
  expect(()=>f.repository.readProfileInput('foreign',id,captured.revision,captured.source)).toThrow('当前账户的附件不存在')
})

for (const invalidation of ['source edit', 'source deletion', 'account revoke'] as const) test(`${invalidation} while a provider is pending fences the task and preserves its generated candidate`, async () => {
  const f = await fixture(); await f.activate(false); const id = crypto.randomUUID()
  await f.edit(() => f.sessions.create({ sessionId: id, userId: f.accountId, mode: 'topic_drill', topic: 'java' }))
  await f.edit(() => f.scopedTasks.upsert({ taskId: id, userId: f.accountId, type: 'drill_review', payload: { session_id: id } }))
  const entered = gate(), provider = gate(), finished = gate(), errors: unknown[] = []
  const queue = new PersistentTaskQueue(f.scopedTasks, { runWithContext: (task, execution, action) => f.taskAuthority.run(task, execution, action), recoveryPolicy: () => 'unknown', onError: error => errors.push(error) })
  cleanup.push(async () => queue.stop())
  queue.register('drill_review', async (_task, execution) => {
    entered.resolve(); await provider.promise
    try { await commitTaskResult(execution, { kind: 'interview_review', sessionId: id, review: '必须保全的迟到成果' }, () => f.sessions.saveReview({ sessionId: id, userId: f.accountId, review: '必须保全的迟到成果' })) }
    finally { finished.resolve() }
    return { session_id: id, status: 'done' }
  })
  await queue.start(); await entered.promise
  if (invalidation === 'source edit') await f.edit(() => f.sessions.appendMessage(id, f.accountId, 'user', '其他操作修改了源'))
  else if (invalidation === 'source deletion') await f.edit(() => f.sessions.delete(id, f.accountId))
  else f.database.query('UPDATE users SET auth_version=auth_version+1 WHERE id=?').run(f.accountId)
  const before = f.repository.sources[0]!.read(f.database, f.accountId, id), sequence = f.sync.workspaceStatus(f.accountId).localSequence
  provider.resolve(); await finished.promise
  await waitFor(() => f.database.query('SELECT 1 FROM task_result_candidates').all().length > 0)
  if (invalidation !== 'source deletion') await waitFor(async () => (await f.scopedTasks.get(id, f.accountId))?.status === 'error')
  else await waitFor(() => errors.length > 0)
  expect(f.repository.sources[0]!.read(f.database, f.accountId, id)).toEqual(before); expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(sequence)
  expect(f.database.query<{ result: string }, []>('SELECT result FROM task_result_candidates').all().map(row => JSON.parse(row.result))).toEqual([expect.objectContaining({ review: '必须保全的迟到成果' })])
})

test('a revoked original web session prevents recovered task execution without another paid provider call', async () => {
  const f = await fixture(); await f.activate(false); const id = crypto.randomUUID()
  await f.edit(() => f.sessions.create({ sessionId: id, userId: f.accountId, mode: 'recording' }))
  const auth = new BunWebSessionRepository(f.database), token = 'a'.repeat(64)
  const session = auth.create({ id: crypto.randomUUID(), accountId: f.accountId, token, csrf: 'b'.repeat(64), authenticatedAt: Date.now(), expiresAt: Date.now() + 600000 })
  await f.scope.run({ accountId: f.accountId, authVersion: 0, expiresAt: session.expiresAt, webSessionId: session.id, guard: () => auth.valid(session) }, () => f.scopedTasks.upsert({ taskId: id, userId: f.accountId, type: 'recording_review', payload: {} }))
  auth.revoke(token); let calls = 0
  const errors: unknown[] = []
  const queue = new PersistentTaskQueue(f.scopedTasks, { runWithContext: (task, execution, action) => f.taskAuthority.run(task, execution, action), onError: error => errors.push(error) })
  cleanup.push(async () => queue.stop()); queue.register('recording_review', async () => { calls++; return {} })
  await queue.start(); await waitFor(async () => (await f.scopedTasks.get(id, f.accountId))?.status === 'error')
  expect(calls).toBe(0); expect((await f.scopedTasks.get(id, f.accountId))?.error).toContain('源授权已失效')
  expect(errors).toHaveLength(1)
})

test('history and unchanged source inventory stay bounded to committed headers instead of loading every checkpoint body', async () => {
  const f = await fixture(); await f.activate(false)
  const sourceIds: string[] = []
  for (let index = 0; index < 32; index++) {
    const id = crypto.randomUUID(); sourceIds.push(id)
    await f.edit(() => f.sessions.createResumeCheckpoint({ sessionId: id, userId: f.accountId, meta: {}, state: { ...resumeState(), resume_context: '合成大上下文'.repeat(32768) }, opening: `合成开场 ${index}` }))
  }
  let checkpointReads = 0; const read = f.blobs.read.bind(f.blobs)
  f.blobs.read = (...args) => { checkpointReads++; return read(...args) }
  expect((await f.sessions.list({ userId: f.accountId, limit: 20, offset: 0 })).total).toBe(32)
  expect([...f.repository.sources[0]!.list(f.database, f.accountId)]).toHaveLength(32); expect(checkpointReads).toBe(0)
  await f.edit(() => f.sessions.appendMessage(sourceIds[0]!, f.accountId, 'user', '只修改一份源'))
  expect(checkpointReads).toBeLessThanOrEqual(2)
})

const context = (userId: string) => ({ userId, requestId: 'session-archive', signal: new AbortController().signal })
function migration(f: Awaited<ReturnType<typeof fixture>>) {
  const database = new BunDataMigrationRepository(join(f.directory, 'source.sqlite'))
  return new DataMigrationService({ database, users: f.users, codec: new TarGzipArchiveCodec(), files: new FileMigrationStore(f.directory), profiles: new FileCandidateProfileRepository(f.directory),
    sessions: { import: (user, value, overwrite) => f.repository.importArchive(user, value, overwrite) } })
}
test('personal session export includes the complete resume checkpoint and referenced blob without exporting runtime, leases or authority', async () => {
  const s = await fixture(), d = await fixture('replica', 'destination-user'); await s.activate(false); await d.activate(false); const id = crypto.randomUUID()
  await s.edit(() => s.sessions.createResumeCheckpoint({ sessionId: id, userId: s.accountId, meta: { target_role: '合成岗位' }, state: resumeState(), opening: '合成开场' }))
  await s.edit(() => s.sessions.saveReview({ sessionId: id, userId: s.accountId, review: '合成复盘', scores: [{ score: 8 }], overall: { avg_score: 8 } }))
  await s.edit(() => s.sessions.saveReferenceAnswer(id, s.accountId, '1', '合成参考'))
  await s.edit(() => s.sessions.updateMeta(id, s.accountId, { profile_extract_failed: true })); await s.edit(() => s.sessions.updateStatus(id, s.accountId, 'reviewing'))
  const exported = await migration(s).exportPersonal(context(s.accountId), false), archive = await new TarGzipArchiveCodec().unpack(exported.bytes)
  expect(archive.manifest!.source_modules).toEqual(['interview_sessions'])
  const snapshotPath = join(s.directory, 'portable.sqlite'); await Bun.write(snapshotPath, archive.database!)
  const snapshot = new Database(snapshotPath, { readonly: true })
  try {
    expect(snapshot.query('SELECT 1 FROM session_archive_sources').all()).toHaveLength(1)
    for (const table of ['session_source_state', 'session_local_runtime', 'task_source_authorizations', 'tasks', 'web_auth_sessions']) expect(snapshot.query("SELECT 1 FROM sqlite_master WHERE name=?").get(table)).toBeNull()
    expect(snapshot.query<{ meta: string; status: string }, []>('SELECT meta,status FROM sessions').get()).toMatchObject({ status: 'reviewed' })
    expect(snapshot.query<{ state: string }, []>('SELECT state FROM resume_interview_state').get()!.state).toContain('合成简历')
  } finally { snapshot.close() }
  expect(await d.edit(() => migration(d).importPersonal(context(d.accountId), exported.filename, exported.bytes, { dbStrategy: 'skip', overwriteFiles: false }))).toMatchObject({ db_inserted: 0, source_imported: 1 })
  expect(await d.sessions.get(id, d.accountId)).toMatchObject({ read_only: true, status: 'reviewed', review: '合成复盘', reference_answers: { '1': '合成参考' } })
  expect((await d.sessions.get(id, d.accountId))!.meta).not.toHaveProperty('profile_extract_failed')
  expect(await d.states.load(id, d.accountId)).toMatchObject({ resume_context: '合成简历' })
  const sequence = d.sync.workspaceStatus(d.accountId).localSequence
  expect(await d.edit(() => migration(d).importPersonal(context(d.accountId), exported.filename, exported.bytes, { dbStrategy: 'skip', overwriteFiles: false }))).toMatchObject({ source_imported: 0, source_skipped: 1 })
  expect(d.sync.workspaceStatus(d.accountId).localSequence).toBe(sequence)
})

test('legacy v1/v2 session archives get deterministic message identities and source commits without replaying worker state', async () => {
  for (const version of [1, 2]) {
    const f = await fixture(); await f.activate(false)
    const oldPath = join(f.directory, `legacy-${version}.sqlite`), old = new BunInterviewSessionRepository(oldPath)
    old.initialize(); await old.create({ sessionId: 'legacy-history', userId: 'old-owner', mode: 'recording', meta: { recording_mode: 'solo', profile_extract_failed: true } })
    await old.appendMessage('legacy-history', 'old-owner', 'user', '合成旧录音文字'); await old.updateStatus('legacy-history', 'old-owner', 'reviewing'); old.close()
    const codec = new TarGzipArchiveCodec(), bytes = await codec.pack({ manifest: { schema_version: version, exported_at: '', user_id: 'old-owner', backup_kind: 'personal', includes_sensitive_credentials: false }, database: (await new BunDataMigrationRepository(oldPath).exportPersonal('old-owner'))!, files: new Map() })
    expect(await f.edit(() => migration(f).importPersonal(context(f.accountId), 'legacy.tgz', bytes, { dbStrategy: 'skip', overwriteFiles: false }))).toMatchObject({ source_imported: 1, db_inserted: 0 })
    const stored = (await f.sessions.get('legacy-history', f.accountId))!
    expect(stored).toMatchObject({ read_only: false, status: 'ended', transcript: [expect.objectContaining({ content: '合成旧录音文字', message_id: expect.any(String) })] })
    expect(stored.meta).not.toHaveProperty('profile_extract_failed')
    const before = f.sync.workspaceStatus(f.accountId).localSequence
    expect(await f.edit(() => migration(f).importPersonal(context(f.accountId), 'legacy.tgz', bytes, { dbStrategy: 'overwrite', overwriteFiles: false }))).toMatchObject({ source_imported: 0, source_skipped: 1 })
    expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
  }
})

test('archive source imports cannot overwrite a remote writer or revive a tombstone, and a late group failure rolls back all earlier sources', async () => {
  const f = await fixture(); await f.activate(false); const foreignId = crypto.randomUUID()
  const record = (id: string): SessionArchiveRecord => ({ id, header: { mode: 'topic_drill', topic: 'java', status: 'ended', created_at: '', updated_at: '' }, checkpoint: { meta: {}, questions: [], transcript: [], scores: [], weak_points: [], overall: {}, reference_answers: {}, review: null, resume_state: null } })
  const foreign = record(foreignId); foreign.header.writer = { instance_id: crypto.randomUUID(), generation: '1' }
  await f.edit(() => f.repository.importArchive(f.accountId, { sessions: [foreign] }, true))
  const before = f.sync.workspaceStatus(f.accountId).localSequence, blobs = f.database.query('SELECT 1 FROM sync_blobs').all().length
  const group = Array.from({ length: 125 }, () => record(crypto.randomUUID()))
  await expect(f.edit(() => f.repository.importArchive(f.accountId, { sessions: [...group, { ...foreign, checkpoint: { ...foreign.checkpoint, review: '不得覆盖远端' } }] }, true))).rejects.toThrow('只读')
  expect([...f.repository.sources[0]!.list(f.database, f.accountId)]).toHaveLength(1); expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before); expect(f.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(blobs)
  await f.edit(() => f.sessions.delete(foreignId, f.accountId))
  await expect(f.edit(() => f.repository.importArchive(f.accountId, { sessions: [foreign] }, true))).rejects.toThrow('new identity')
  expect(await f.sessions.get(foreignId, f.accountId)).toBeUndefined()
})

test('malformed session source or a corrupted checkpoint fails archive preflight before another SQL table can be imported', async () => {
  const s = await fixture(), d = await fixture('replica', 'destination-user'); await s.activate(false); await d.activate(false)
  const id = crypto.randomUUID(); await s.edit(() => s.sessions.createResumeCheckpoint({ sessionId: id, userId: s.accountId, meta: {}, state: resumeState(), opening: '合成开场' }))
  const exported = await migration(s).exportPersonal(context(s.accountId), false), codec = new TarGzipArchiveCodec(), archive = await codec.unpack(exported.bytes)
  const path = join(s.directory, 'corrupt.sqlite'); await Bun.write(path, archive.database!); const db = new Database(path)
  db.exec("INSERT INTO personal_conversations(conversation_id,user_id,title,messages) VALUES ('must-not-import','local-user','不得半导入','[]')")
  db.query('UPDATE sync_blob_chunks SET bytes=?').run(new Uint8Array([0xff])); db.close()
  archive.database = await Bun.file(path).bytes()
  const broken = await codec.pack({ manifest: archive.manifest!, database: archive.database, files: archive.files })
  await expect(d.edit(() => migration(d).importPersonal(context(d.accountId), exported.filename, broken, { dbStrategy: 'overwrite', overwriteFiles: true }))).rejects.toThrow('附件')
  expect(d.database.query("SELECT 1 FROM sqlite_master WHERE name='personal_conversations'").get()).toBeNull(); expect(d.sync.pending(d.accountId).edits).toBe(0)
})

test('native push can update only its bound session writer, cannot forge the server or writer generation, and still permits explicit account deletion', async () => {
  const s = await fixture('server', 'cloud-user'); await s.activate(false)
  const replica = crypto.randomUUID(), principal: SyncPrincipal = { accountId: s.accountId, deviceId: crypto.randomUUID(), generation: '1', authVersion: 0, replicaInstanceId: replica }
  const id = crypto.randomUUID(), value: SessionArchiveRecord['checkpoint'] = { meta: {}, questions: [], transcript: [], scores: [], weak_points: [], overall: {}, reference_answers: {}, review: null, resume_state: null }
  const source = (writer: string = replica, generation = '1', review: string | null = null) => s.edit(() => encodeSessionSource({ mode: 'topic_drill', topic: 'java', status: 'ended', created_at: '', updated_at: '', writer: { instance_id: writer, generation } }, { ...value, review }, (data, media) => s.blobs.put(s.accountId, data, media)))
  const initial = source(), info = s.sync.info()
  const push = (actor: SyncPrincipal, key: string, content: ReturnType<typeof source>, base: ReturnType<typeof source> | null = null, revision = '0') => s.sync.push(actor, { protocol_version: 1, epoch: info.epoch, group_id: crypto.randomUUID(), replica_generation: actor.generation,
    operations: [{ op_id: crypto.randomUUID(), key: { type: 'interview_session', id: key }, content, base_content: base, base_revision: revision, resolves: [] }] })
  expect(push(principal, id, initial).receipts[0]!.status).toBe('accepted')
  const before = s.content(id), watermark = s.sync.highWater(s.accountId)
  expect(() => push(principal, id, source(info.instanceId, '1', '伪造服务器 writer'), before, '1')).toThrow('冒用')
  expect(() => push({ ...principal, replicaInstanceId: crypto.randomUUID() }, id, source(replica, '1', '其他设备写入'), before, '1')).toThrow('冒用')
  expect(() => push(principal, id, source(replica, '2', '隐式交接'), before, '1')).toThrow('隐式交接')
  expect(() => push({ ...principal, replicaInstanceId: undefined }, crypto.randomUUID(), source())).toThrow('尚未绑定')
  expect(s.content(id)).toEqual(before); expect(s.sync.highWater(s.accountId)).toBe(watermark)
  expect(push({ ...principal, replicaInstanceId: crypto.randomUUID() }, id, deletedSyncContent(), before, '1').receipts[0]!.status).toBe('accepted')
  expect(await s.sessions.get(id, s.accountId)).toBeUndefined()
})

test('a received checkpoint that cannot round-trip to the authoritative SQL rolls back source, changes and receipts together', async () => {
  const s = await fixture('server', 'cloud-user'); await s.activate(false)
  const principal: SyncPrincipal = { accountId: s.accountId, deviceId: crypto.randomUUID(), generation: '1', authVersion: 0, replicaInstanceId: crypto.randomUUID() }, id = crypto.randomUUID()
  const checkpoint = { meta: {}, questions: [], transcript: [], scores: [], weak_points: [], overall: {}, reference_answers: {}, review: null, resume_state: null }
  const ref = s.edit(() => s.blobs.put(s.accountId, new TextEncoder().encode(JSON.stringify(checkpoint, null, 2)), 'application/json'))
  expect(() => s.sync.push(principal, { protocol_version: 1, epoch: s.sync.info().epoch, group_id: crypto.randomUUID(), replica_generation: '1', operations: [{ op_id: crypto.randomUUID(), key: { type: 'interview_session', id }, base_revision: '0', base_content: null, resolves: [],
    content: { schema_version: 1, deleted: false, payload: { mode: 'topic_drill', topic: 'java', status: 'ended', created_at: '', updated_at: '', writer: { instance_id: principal.replicaInstanceId!, generation: '1' }, checkpoint: { $blob: ref.handle } }, blobs: [ref] } }] })).toThrow('checkpoint 不一致')
  expect(await s.sessions.get(id, s.accountId)).toBeUndefined(); expect(s.sync.highWater(s.accountId)).toBe('0')
  expect(s.database.query('SELECT 1 FROM sync_receipts').all()).toEqual([])
})
