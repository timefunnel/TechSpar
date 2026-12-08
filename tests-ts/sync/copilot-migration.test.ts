import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BunCopilotRepository, BunCopilotSourceRepository, BunSyncBlobRepository, BunSyncRepository, BunUserRepository } from '@techspar/db'
import { AsyncSourceMutationScope } from '@techspar/platform'
import { activateCopilotSource } from '../../apps/api/src/boot/copilot-source.ts'
import { copilotAcceptedResult, copilotSourceAt as at } from '../helpers/copilot-source-data.ts'
import { profileCommandDigest } from '@techspar/core'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
async function fixture(accountId = 'owner') {
  const directory = await mkdtemp(join(tmpdir(), 'techspar-copilot-migration-')), database = new Database(join(directory, 'source.sqlite'), { create: true })
  cleanup.push(async () => { database.close(); await rm(directory, { recursive: true }) })
  const users = new BunUserRepository(database, `${accountId}@example.test`); users.initialize(); await users.create({ id: accountId, email: `${accountId}@example.test`, password: 'unused', name: '合成旧 Copilot 账户' })
  const scope = new AsyncSourceMutationScope(id => users.authorizationVersion(id)), old = new BunCopilotRepository(database); old.initialize()
  const blobs: BunSyncBlobRepository = new BunSyncBlobRepository(database, { accountByteLimit: 100 * 1024 * 1024, serverEpoch: () => sync.info().epoch, authorizeSource: id => scope.permits(id), authorizeDevice: () => false })
  const repository: BunCopilotSourceRepository = new BunCopilotSourceRepository(database, blobs, { run: (id, keys, action) => sync.sourceTransaction(id, keys, action) }, () => sync.info().instanceId, id => scope.permits(id), () => false)
  const sync: BunSyncRepository = new BunSyncRepository(database, repository.sources, { mode: 'server', authorize: () => false, authorizeSource: id => scope.permits(id), validateAttachment: (id, ref) => blobs.requireReference(id, ref) })
  const edit = <T>(action: () => T) => scope.run({ accountId, authVersion: 0, expiresAt: Date.now() + 600000, guard: () => true }, action)
  const seed = async (running = false) => {
    await old.createPrep({ prepId: 'old-prep', userId: accountId, company: '合成公司', position: '合成岗位', jdText: '合成原 JD' })
    if (!running) await old.completePrep('old-prep', accountId, { ...copilotAcceptedResult(), user_id: accountId, status: 'done', progress: '完成', error: '', profile: { ...copilotAcceptedResult().profile, view_marker: { at }, due_reviews: [] } })
    if (!running) database.query('INSERT INTO copilot_realtime_sessions VALUES (?,?,?,?,?,?,?,?,?)').run('old-session', accountId, 'old-prep', JSON.stringify([{ role: 'hr', text: '原 HR 问题', at }, { role: 'candidate', text: '原候选人回答', at }]), 'root', 1, 'active', at, at)
  }
  return { directory, database, accountId, old, repository, blobs, sync, edit, seed, activate: (allowLegacyMigration = true) => activateCopilotSource({ dataDir: directory, repository, sync, allowLegacyMigration }) }
}

test('Copilot stopped migration retains original SQL in backup and activates stable checkpoints without restarting old execution', async () => {
  const f = await fixture(); await f.seed()
  const original = f.database.query('SELECT * FROM copilot_preps').get()
  await expect(f.activate(false)).rejects.toThrow('显式允许')
  expect(f.database.query('SELECT * FROM copilot_preps').get()).toEqual(original)
  await f.activate()
  expect(await f.repository.getPrep('old-prep', f.accountId)).toMatchObject({ result: copilotAcceptedResult(), status: 'done', read_only: false })
  const session = (await f.repository.loadSession('old-session', f.accountId))!
  expect(session).toMatchObject({ status: 'active', turn_count: 1, outputs: [], read_only: false, conversation: [{ text: '原 HR 问题', message_id: expect.any(String), parent_message_id: null }, { text: '原候选人回答', parent_message_id: session.conversation[0]!.message_id }] })
  const row = f.database.query<{ backup_path: string }, []>("SELECT backup_path FROM source_migrations WHERE module='copilot'").get()!, snapshot = new Database(join(row.backup_path, 'database.sqlite'), { readonly: true })
  try { expect(snapshot.query('SELECT * FROM copilot_preps').get()).toEqual(original) } finally { snapshot.close() }
  const sequence = f.sync.highWater(f.accountId); await f.activate(); expect(f.sync.highWater(f.accountId)).toBe(sequence)
  await expect(f.old.completePrep('old-prep', f.accountId, {})).rejects.toThrow('copilot_source_write_required')
})

test('Copilot migration stops unknown running work and never publishes a remote running task', async () => {
  const f = await fixture(); await f.seed(true); await f.activate()
  expect(await f.repository.getPrep('old-prep', f.accountId)).toMatchObject({ status: 'error', error: '旧 Copilot 执行结果未知，请确认后重新发起', result: null })
  const source = f.repository.sources[0]!.read(f.database, f.accountId, 'old-prep')!
  expect(source.payload).toMatchObject({ status: 'prepared' })
  expect(JSON.stringify(source)).not.toContain('旧 Copilot 执行结果未知')
})

test('pre-source accepted realtime outputs and exact original manifests survive stopped migration and its database backup', async () => {
  const f = await fixture(); await f.seed()
  const session = (await f.old.loadSession('old-session', f.accountId))!, messageId = crypto.randomUUID(), manifest = { version: 1, messages: [{ role: 'user', content: '原始请求全文' }], conversation: [{ role: 'hr', text: '原 HR 问题' }] }
  session.conversation[0]!.message_id = messageId
  const output = { kind: 'answer' as const, output_id: crypto.randomUUID(), input_message_id: messageId, input_manifest: manifest, input_manifest_hash: await profileCommandDigest(manifest), raw_model_output: '完整原答案', text: '完整原答案', accepted_at: at }
  session.outputs = [output]; await f.old.saveSession(session)
  await f.activate()
  expect((await f.repository.loadSession('old-session', f.accountId))!.outputs).toEqual([output])
  const row = f.database.query<{ backup_path: string }, []>("SELECT backup_path FROM source_migrations WHERE module='copilot'").get()!, snapshot = new Database(join(row.backup_path, 'database.sqlite'), { readonly: true })
  try { expect(JSON.parse(snapshot.query<{ content: string }, []>('SELECT content FROM copilot_session_outputs').get()!.content)).toEqual(output) } finally { snapshot.close() }
})

test('orphan, corrupted and mismatched original output manifests stop migration before staging or source activation', async () => {
  for (const kind of ['orphan', 'utf8', 'manifest'] as const) {
    const f = await fixture(); await f.seed()
    const session = (await f.old.loadSession('old-session', f.accountId))!, messageId = crypto.randomUUID(), manifest = { original: '原输入' }
    session.conversation[0]!.message_id = messageId
    session.outputs = [{ kind: 'answer', output_id: crypto.randomUUID(), input_message_id: messageId, input_manifest: manifest, input_manifest_hash: await profileCommandDigest(manifest), raw_model_output: '原答案', text: '原答案', accepted_at: at }]
    await f.old.saveSession(session)
    if (kind === 'orphan') f.database.query('UPDATE copilot_session_outputs SET session_id=?').run('missing-original-session')
    else if (kind === 'utf8') f.database.exec("UPDATE copilot_session_outputs SET content=CAST(x'ff' AS TEXT)")
    else { const row = f.database.query<{ content: string }, []>('SELECT content FROM copilot_session_outputs').get()!, output = JSON.parse(row.content); output.input_manifest.original = '篡改输入'; f.database.query('UPDATE copilot_session_outputs SET content=?').run(JSON.stringify(output)) }
    await expect(f.activate()).rejects.toThrow()
    expect(f.database.query('SELECT 1 FROM copilot_source_staging').all()).toHaveLength(0); expect(f.database.query("SELECT 1 FROM source_migrations WHERE module='copilot'").get()).toBeNull()
    expect(f.database.query('SELECT 1 FROM copilot_session_outputs').all()).toHaveLength(1)
  }
})

test('Copilot interrupted staging stays invisible, detects an old writer change, and resumes from the same backup', async () => {
  const f = await fixture(); await f.seed(); const original = f.repository.stageLegacy.bind(f.repository)
  f.repository.stageLegacy = (record, guard) => { if (record.kind === 'copilot_session') throw new Error('synthetic stage interruption'); original(record, guard) }
  await expect(f.activate()).rejects.toThrow('synthetic stage interruption')
  const backup = f.database.query<{ backup_path: string }, []>('SELECT backup_path FROM source_migration_runs').get()!.backup_path
  expect(f.database.query('SELECT 1 FROM copilot_source_staging').all()).toHaveLength(1)
  expect(f.repository.sources.flatMap(source => [...source.list(f.database, f.accountId)])).toEqual([])
  expect((await f.old.loadSession('old-session', f.accountId))!.conversation[0]).not.toHaveProperty('message_id')
  expect(f.sync.highWater(f.accountId)).toBe('0')
  f.repository.stageLegacy = original
  f.database.query('UPDATE copilot_preps SET company=?').run('旧 writer 修改')
  await expect(f.activate()).rejects.toThrow('旧资料发生变化')
  f.database.query('UPDATE copilot_preps SET company=?').run('合成公司')
  await f.activate()
  expect(f.database.query<{ backup_path: string }, []>("SELECT backup_path FROM source_migrations WHERE module='copilot'").get()!.backup_path).toBe(backup)
  expect((await f.repository.loadSession('old-session', f.accountId))!.conversation[0]!.message_id).toBeString()
})

test('Copilot staged header tampering and final seed failure cannot activate or alter old SQL', async () => {
  const f = await fixture(); await f.seed(); const stage = f.repository.stageLegacy.bind(f.repository), original = f.database.query('SELECT * FROM copilot_preps').get()
  f.repository.stageLegacy = (record, guard) => { stage(record, guard); if (record.kind === 'copilot_prep') { const row = f.database.query<{ content: string }, []>('SELECT content FROM copilot_source_staging').get()!, content = JSON.parse(row.content); content.payload.company = 'staging 篡改'; f.database.query('UPDATE copilot_source_staging SET content=?').run(JSON.stringify(content)) } }
  await expect(f.activate()).rejects.toThrow('数据库备份原件不一致')
  expect(f.database.query('SELECT * FROM copilot_preps').get()).toEqual(original)
  expect(f.database.query("SELECT 1 FROM source_migrations WHERE module='copilot'").get()).toBeNull()
  const g = await fixture('other-owner'); await g.seed(); const seed = g.sync.seed.bind(g.sync)
  g.sync.seed = account => { seed(account); throw new Error('synthetic activation seed failure') }
  await expect(g.activate()).rejects.toThrow('synthetic activation seed failure')
  expect(g.database.query('SELECT 1 FROM copilot_source_state').all()).toEqual([])
  expect((await g.old.loadSession('old-session', g.accountId))!.conversation[0]).not.toHaveProperty('message_id')
  g.sync.seed = seed; await g.activate()
})

test('Copilot backup corruption stops a resumed migration and original records stay recoverable', async () => {
  const f = await fixture(); await f.seed(); const stage = f.repository.stageLegacy.bind(f.repository)
  f.repository.stageLegacy = () => { throw new Error('synthetic stage interruption') }
  await expect(f.activate()).rejects.toThrow('synthetic stage interruption')
  const backup = f.database.query<{ backup_path: string }, []>('SELECT backup_path FROM source_migration_runs').get()!.backup_path, snapshot = new Database(join(backup, 'database.sqlite'))
  snapshot.query('UPDATE copilot_preps SET company=?').run('备份篡改'); snapshot.close()
  f.repository.stageLegacy = stage
  await expect(f.activate()).rejects.toThrow('备份')
  expect((await f.old.getPrep('old-prep', f.accountId))!.company).toBe('合成公司')
  expect(f.database.query("SELECT 1 FROM source_migrations WHERE module='copilot'").get()).toBeNull()
})

test('Copilot malformed JSON, broken UTF-8, orphan parents and inconsistent counts fail preflight without partial staging', async () => {
  for (const sql of ["UPDATE copilot_preps SET result='{bad'", "UPDATE copilot_preps SET result=CAST(x'ff' AS TEXT)", "UPDATE copilot_realtime_sessions SET prep_id='missing-parent'", "UPDATE copilot_realtime_sessions SET turn_count=99", "UPDATE copilot_realtime_sessions SET conversation='null'"]) {
    const f = await fixture(); await f.seed(); f.database.exec(sql)
    await expect(f.activate()).rejects.toThrow()
    expect(f.database.query('SELECT 1 FROM copilot_source_staging').all()).toEqual([])
    expect(f.database.query("SELECT 1 FROM source_migrations WHERE module='copilot'").get()).toBeNull()
    expect(f.sync.highWater(f.accountId)).toBe('0')
  }
})

test('Copilot unknown SQL fields and unknown owners remain explicit migration errors', async () => {
  const f = await fixture(); await f.seed(); f.database.exec('ALTER TABLE copilot_preps ADD COLUMN unknown_source TEXT')
  await expect(f.activate()).rejects.toThrow('未知或缺失字段')
  const g = await fixture('other-owner'); await g.seed(); g.database.query('UPDATE copilot_preps SET user_id=?').run('unmapped-owner')
  await expect(g.activate()).rejects.toThrow('账户归属')
})

test('Copilot legacy turn identities are identical across original account mappings and workspace instances', async () => {
  const a = await fixture('owner-a'), b = await fixture('owner-b'); await a.seed(); await b.seed(); await a.activate(); await b.activate()
  expect((await a.repository.loadSession('old-session', a.accountId))!.conversation).toEqual((await b.repository.loadSession('old-session', b.accountId))!.conversation)
  expect(a.sync.info().instanceId).not.toBe(b.sync.info().instanceId)
})

test('unclassified staging accounts or runtime rows are retained and cannot be silently cleared during activation', async () => {
  for (const kind of ['staging', 'runtime']) {
    const f = await fixture(); await f.seed(); const stage = f.repository.stageLegacy.bind(f.repository)
    f.repository.stageLegacy = (record, guard) => {
      stage(record, guard)
      if (record.kind !== 'copilot_prep') return
      if (kind === 'staging') f.database.query("INSERT INTO copilot_source_staging SELECT 'unmapped',kind,entity_id,legacy_hash,content,runtime FROM copilot_source_staging WHERE user_id=? AND kind='copilot_prep'").run(f.accountId)
      else f.database.query('INSERT INTO copilot_local_runtime VALUES (?,?,?)').run('unmapped', 'unclassified', JSON.stringify({ status: 'error', progress: '', error: '未分类原件' }))
    }
    await expect(f.activate()).rejects.toThrow(kind === 'staging' ? '无归属材料' : '未分类的源')
    expect(f.database.query("SELECT 1 FROM source_migrations WHERE module='copilot'").get()).toBeNull()
    expect(f.database.query(`SELECT 1 FROM ${kind === 'staging' ? 'copilot_source_staging' : 'copilot_local_runtime'} WHERE user_id='unmapped'`).get()).not.toBeNull()
  }
})
