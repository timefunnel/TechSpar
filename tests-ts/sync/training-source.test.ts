import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BunSyncRepository, BunTrainingPreferencesRepository, BunUserRepository, BunDataMigrationRepository, BunInterviewSessionRepository, TRAINING_PREFERENCES_KEY, trainingPreferencesSource } from '@techspar/db'
import { AsyncSourceMutationScope, FileProviderSettingsRepository, JoseTokenService, FileCandidateProfileRepository, FileMigrationStore, TarGzipArchiveCodec } from '@techspar/platform'
import { DataMigrationService, SettingsService, SourcedProviderSettingsRepository, type SyncPrincipal, type SyncBinding, type TrainingSettings, type KnowledgeUseCases, type ResumeUseCases, type AuthUseCases, type QuotaUseCases } from '@techspar/core'
import { activateTrainingSource } from '../../apps/api/src/boot/training-source.ts'
import { createApp } from '../../apps/api/src/app.ts'
import { sourceWriterResolver } from '../../apps/api/src/http/source-writer.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })
async function fixture(mode: 'server' | 'replica', accountId: string) {
  const directory = await mkdtemp(join(tmpdir(), 'techspar-training-source-'))
  const db = new Database(join(directory, 'database.sqlite'), { create: true })
  cleanup.push(async () => { db.close(); await rm(directory, { recursive: true }) })
  const users = new BunUserRepository(db, 'synthetic@example.test'); users.initialize()
  await users.create({ id: accountId, email: 'synthetic@example.test', name: '合成账户', password: 'synthetic-not-used' })
  let permitted = true
  let revokeOnCommit = false
  const scope = new AsyncSourceMutationScope(id => users.authorizationVersion(id))
  const repository = new BunTrainingPreferencesRepository(db, { run: (account, keys, action) => sync.sourceTransaction(account, keys, action) })
  const source = { ...trainingPreferencesSource, validateReferences: () => { if (revokeOnCommit) permitted = false } }
  const sync = new BunSyncRepository(db, [source], mode === 'server'
    ? { mode, authorize: principal => principal.accountId === accountId, authorizeSource: account => scope.permits(account) && permitted }
    : { mode, authorizeSource: account => scope.permits(account) && permitted })
  const save = (value: TrainingSettings) => scope.run({ accountId, authVersion: 0, expiresAt: Date.now() + 600000, guard: () => true }, () => repository.saveTraining(accountId, value))
  const activate = (allowLegacyMigration = true) => activateTrainingSource({ dataDir: directory, repository, sync, allowLegacyMigration })
  return { directory, db, users, scope, repository, sync, save, activate, deny: () => { permitted = false }, revokeBeforeCommit: () => { revokeOnCommit = true } }
}

test('legacy preference migration creates a verified backup, source and sync log in one activation transaction', async () => {
  const f = await fixture('server', 'server-user'), path = join(f.directory, 'users', 'server-user', 'settings.json')
  await mkdir(join(f.directory, 'users', 'server-user'), { recursive: true }); await writeFile(path, '{"num_questions":15,"divergence":4}')
  await expect(f.repository.loadTraining('server-user')).rejects.toThrow('尚未迁移')
  await expect(f.activate(false)).rejects.toThrow('显式允许')
  await f.activate()
  expect(await f.repository.loadTraining('server-user')).toEqual({ num_questions: 15, divergence: 4 })
  const marker = f.db.query<{ backup_path: string }, []>('SELECT backup_path FROM source_migrations').get()!
  expect(await readFile(join(marker.backup_path, 'users', 'server-user', 'settings.json'), 'utf8')).toBe(await readFile(path, 'utf8'))
  const backup = new Database(join(marker.backup_path, 'database.sqlite'), { readonly: true })
  try { expect(backup.query('SELECT 1 FROM training_preferences').all()).toEqual([]) } finally { backup.close() }
  expect(f.sync.highWater('server-user')).toBe('1')
  await writeFile(path, '{"num_questions":5,"divergence":1}')
  await f.activate(); expect(await f.repository.loadTraining('server-user')).toEqual({ num_questions: 15, divergence: 4 })
  const legacy = new FileProviderSettingsRepository(f.directory, 'disabled')
  await expect(legacy.loadTraining('server-user')).rejects.toThrow('disabled')
  await expect(legacy.saveTraining('server-user', { num_questions: 5, divergence: 1 })).rejects.toThrow('disabled')
})

test('malformed or unowned legacy preferences stop activation while preserving the old file and empty source', async () => {
  const f = await fixture('server', 'server-user'), path = join(f.directory, 'users', 'server-user', 'settings.json')
  await mkdir(join(f.directory, 'users', 'server-user'), { recursive: true }); await writeFile(path, '{"num_questions":15,"secret":"synthetic"}')
  await expect(f.activate()).rejects.toThrow('无法完整迁移')
  expect(await readFile(path, 'utf8')).toContain('synthetic'); expect(f.db.query('SELECT 1 FROM source_migrations').all()).toEqual([])
  expect(f.db.query('SELECT 1 FROM training_preferences').all()).toEqual([])
  await rm(path); await mkdir(join(f.directory, 'users', 'unowned'), { recursive: true }); await writeFile(join(f.directory, 'users', 'unowned', 'settings.json'), '{"num_questions":10,"divergence":3}')
  await expect(f.activate()).rejects.toThrow('账户归属')
})

test('real SQLite preference sources merge independent fields and apply the remote source without echo', async () => {
  const s = await fixture('server', 'server-user'), d = await fixture('replica', 'local-user')
  await s.activate(); await d.activate(); await s.save({ num_questions: 10, divergence: 3 })
  const info = s.sync.info(), deviceId = crypto.randomUUID()
  const principal: SyncPrincipal = { accountId: 'server-user', deviceId, authVersion: 0, generation: '1' }
  const binding: SyncBinding = { localAccountId: 'local-user', cloudAccountId: 'server-user', origin: 'https://sync.example.test', serverInstanceId: info.instanceId,
    epoch: info.epoch, deviceId, generation: '1', cursor: '0' }
  d.sync.bind(binding); d.sync.apply('local-user', s.sync.changes(principal, info.epoch, '0'))
  expect(d.sync.pending('local-user')).toEqual({ edits: 0, conflicts: 0 })
  await d.save({ num_questions: 10, divergence: 5 }); await s.save({ num_questions: 12, divergence: 3 })
  const prepared = d.sync.prepare('local-user', 100)
  const result = s.sync.push(principal, { protocol_version: 1, epoch: info.epoch, replica_generation: '1', group_id: prepared[0]!.groupId, operations: prepared.map(item => item.operation) })
  expect(result.receipts[0]?.status).toBe('accepted'); d.sync.acknowledge('local-user', result.receipts)
  d.sync.apply('local-user', s.sync.changes(principal, info.epoch, d.sync.binding('local-user')!.cursor))
  expect(await d.repository.loadTraining('local-user')).toEqual({ num_questions: 12, divergence: 5 })
  expect(await s.repository.loadTraining('server-user')).toEqual({ num_questions: 12, divergence: 5 })
  expect(d.sync.pending('local-user')).toEqual({ edits: 0, conflicts: 0 })
  expect(await readdir(d.directory)).not.toContain('users')
})

test('source writes require the live writer scope and reject deletion, unknown fields and revoked accounts', async () => {
  const f = await fixture('replica', 'local-user'); await f.activate()
  await expect(f.repository.saveTraining('local-user', { num_questions: 10, divergence: 3 })).rejects.toThrow('authorization')
  await f.save({ num_questions: 10, divergence: 3 }); f.deny()
  await expect(f.save({ num_questions: 12, divergence: 4 })).rejects.toThrow('authorization')
  expect(await f.repository.loadTraining('local-user')).toEqual({ num_questions: 10, divergence: 3 })
  expect(() => trainingPreferencesSource.validate({ schema_version: 1, deleted: true, payload: null, blobs: [] }, TRAINING_PREFERENCES_KEY.id)).toThrow('不能删除')
  await expect(f.save({ num_questions: 10 } as TrainingSettings)).rejects.toThrow('同时包含')
})

test('late source writer revocation rolls back the real preference row and its durable draft', async () => {
  const f = await fixture('replica', 'local-user'); await f.activate(); f.revokeBeforeCommit()
  await expect(f.save({ num_questions: 12, divergence: 4 })).rejects.toThrow('changed before commit')
  expect(f.db.query('SELECT 1 FROM training_preferences').all()).toEqual([])
  expect(f.sync.pending('local-user')).toEqual({ edits: 0, conflicts: 0 })
})

test('the actual settings HTTP write uses the verified scope and saves SQLite plus draft without a legacy preference file', async () => {
  const f = await fixture('replica', 'local-user'); await f.activate()
  const configuration = new FileProviderSettingsRepository(f.directory, 'disabled')
  const repository = new SourcedProviderSettingsRepository(configuration, f.repository)
  const registration = { allowRegistration: false }
  const settings = new SettingsService(repository, f.users, { async invalidateUser() {}, resetEmbeddingClient() {} }, {
    llm: { api_base: '', api_key: '', model: '' }, embedding: { api_base: '', api_key: '', api_model: '' },
    dailyCallLimit: 0, tokenLimit: 0, tokenWindow: 'day',
  }, registration)
  const tokens = new JoseTokenService('synthetic-test-secret', Date.now, id => f.users.authorizationVersion(id))
  const app = createApp({ auth: {} as AuthUseCases, registration, settings, tokens, knowledge: {} as KnowledgeUseCases, resume: {} as ResumeUseCases, quota: {} as QuotaUseCases,
    sourceMutation: { scope: f.scope, writer: sourceWriterResolver({ mode: 'bearer', tokens }) } })
  const headers = { authorization: `Bearer ${await tokens.create('local-user', 0)}`, 'content-type': 'application/json' }
  const view = await (await app.request('/api/settings', { headers })).json()
  const result = await app.request('/api/settings', { method: 'PUT', headers, body: JSON.stringify({ ...view, training: { num_questions: 20, divergence: 5 } }) })
  expect(result.status).toBe(200)
  expect(await f.repository.loadTraining('local-user')).toEqual({ num_questions: 20, divergence: 5 })
  expect(f.sync.pending('local-user')).toEqual({ edits: 1, conflicts: 0 })
  await expect(readFile(join(f.directory, 'users', 'local-user', 'settings.json'))).rejects.toThrow()
})

test('personal exports serialize the authoritative preference snapshot and legacy imports commit through the source transaction', async () => {
  const source = await fixture('server', 'source-user'), target = await fixture('replica', 'target-user')
  await source.activate(); await target.activate(); await source.save({ num_questions: 15, divergence: 4 })
  await mkdir(join(source.directory, 'users', 'source-user'), { recursive: true })
  await writeFile(join(source.directory, 'users', 'source-user', 'settings.json'), '{"num_questions":5,"divergence":1}')
  const make = (f: Awaited<ReturnType<typeof fixture>>) => new DataMigrationService({ codec: new TarGzipArchiveCodec(),
    database: new BunDataMigrationRepository(join(f.directory, 'database.sqlite')), files: new FileMigrationStore(f.directory, undefined, true),
    profiles: new FileCandidateProfileRepository(f.directory), users: f.users, training: f.repository })
  const context = (userId: string) => ({ userId, requestId: 'source-test', signal: new AbortController().signal })
  const exported = await make(source).exportPersonal(context('source-user'), false), codec = new TarGzipArchiveCodec(), archive = await codec.unpack(exported.bytes)
  expect(JSON.parse(new TextDecoder().decode(archive.files.get('data/users/source-user/settings.json')))).toEqual({ num_questions: 15, divergence: 4 })
  const service = make(target)
  const imported = await target.scope.run({ accountId: 'target-user', authVersion: 0, expiresAt: Date.now() + 600000, guard: () => true }, () =>
    service.importPersonal(context('target-user'), exported.filename, exported.bytes, { dbStrategy: 'skip', overwriteFiles: false }))
  expect(imported).toMatchObject({ source_imported: 1, source_skipped: 0, files_copied: 0 })
  expect(await target.repository.loadTraining('target-user')).toEqual({ num_questions: 15, divergence: 4 })
  expect(target.sync.pending('target-user').edits).toBe(1)
  await expect(readFile(join(target.directory, 'users', 'target-user', 'settings.json'))).rejects.toThrow()
  const skipped = await target.scope.run({ accountId: 'target-user', authVersion: 0, expiresAt: Date.now() + 600000, guard: () => true }, () =>
    service.importPersonal(context('target-user'), exported.filename, exported.bytes, { dbStrategy: 'skip', overwriteFiles: false }))
  expect(skipped).toMatchObject({ source_imported: 0, source_skipped: 1 })
  const inconsistent = await codec.pack({ manifest: archive.manifest!, database: archive.database, files: new Map([['data/users/source-user/settings.json', new TextEncoder().encode('{"num_questions":5,"divergence":1}')]]) })
  await expect(service.importPersonal(context('target-user'), 'inconsistent.tar.gz', inconsistent, { dbStrategy: 'overwrite', overwriteFiles: true })).rejects.toThrow('不一致')
  expect(await target.repository.loadTraining('target-user')).toEqual({ num_questions: 15, divergence: 4 })
})

test('invalid imported preference fields are rejected before any session rows are imported', async () => {
  const source = await fixture('server', 'source-user'), target = await fixture('replica', 'target-user')
  await source.activate(); await target.activate()
  const sessions = new BunInterviewSessionRepository(join(source.directory, 'database.sqlite')); sessions.initialize()
  try { await sessions.create({ sessionId: 'synthetic-session', userId: 'source-user', mode: 'resume' }) } finally { sessions.close() }
  const database = await new BunDataMigrationRepository(join(source.directory, 'database.sqlite')).exportPersonal('source-user')
  const bytes = await new TarGzipArchiveCodec().pack({ manifest: { schema_version: 2, exported_at: '', user_id: 'source-user', backup_kind: 'personal', includes_sensitive_credentials: false },
    database, files: new Map([['data/users/source-user/settings.json', new TextEncoder().encode('{"num_questions":100,"divergence":1}')]]) })
  const service = new DataMigrationService({ codec: new TarGzipArchiveCodec(), database: new BunDataMigrationRepository(join(target.directory, 'database.sqlite')),
    files: new FileMigrationStore(target.directory, undefined, true), profiles: new FileCandidateProfileRepository(target.directory), users: target.users, training: target.repository })
  await expect(service.importPersonal({ userId: 'target-user', requestId: 'test', signal: new AbortController().signal }, 'invalid.tar.gz', bytes, { dbStrategy: 'overwrite', overwriteFiles: true })).rejects.toThrow('字段无效')
  expect(target.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").all()).toEqual([])
})
