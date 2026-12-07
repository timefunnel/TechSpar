import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BunResumeSourceRepository, BunSyncBlobRepository, BunSyncRepository, BunUserRepository } from '@techspar/db'
import { prepareLegacyResumeSources, sourceLegacyUuid } from '@techspar/platform'
import { activateResumeSource } from '../../apps/api/src/boot/resume-source.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const legacy = (id = '旧简历') => ({ schema_version: 1, revision: 7, active_resume_id: id, updated_at: '2026-12-07T00:00:00Z', resumes: {
  [id]: { id, title: '迁移合成简历', createdAt: '', updatedAt: '', basic: { name: '合成用户', githubKey: 'synthetic-local-key' },
    globalSettings: {}, menuSections: [], education: [], experience: [], projects: [], activeSection: 'education' },
} })
async function fixture(mode: 'server' | 'replica' = 'server') {
  const directory = await mkdtemp(join(tmpdir(), 'techspar-resume-migration-')), database = new Database(join(directory, 'database.sqlite'), { create: true })
  cleanup.push(async () => { database.close(); await rm(directory, { recursive: true }) })
  const users = new BunUserRepository(database, 'synthetic@example.test'); users.initialize()
  await users.create({ id: 'synthetic-user', email: 'synthetic@example.test', name: '合成账户', password: 'unused' })
  const blobs: BunSyncBlobRepository = new BunSyncBlobRepository(database, { accountByteLimit: 100 * 1024 * 1024, serverEpoch: () => sync.info().epoch, authorizeSource: () => false, authorizeDevice: () => false })
  const repository: BunResumeSourceRepository = new BunResumeSourceRepository(database, blobs, { run: (account, keys, action) => sync.sourceTransaction(account, keys, action) })
  const sync: BunSyncRepository = new BunSyncRepository(database, repository.sources, mode === 'server'
    ? { mode, authorize: () => false, authorizeSource: () => false, validateAttachment: (account, ref) => blobs.requireReference(account, ref) }
    : { mode, authorizeSource: () => false, validateAttachment: (account, ref) => blobs.requireReference(account, ref) })
  const resumeDir = join(directory, 'users', 'synthetic-user', 'resume')
  const activate = (allowLegacyMigration = true) => activateResumeSource({ dataDir: directory, repository, sync, allowLegacyMigration })
  const write = async (name: string, content: string | Uint8Array) => { await mkdir(resumeDir, { recursive: true }); await writeFile(join(resumeDir, name), content) }
  return { directory, database, repository, sync, blobs, activate, write, resumeDir }
}

test('resume activation backs up all old materials, keeps stable identity and local keys, and seeds authoritative sources atomically', async () => {
  const f = await fixture(), temp = '.a701605b-d24b-4806-941a-2df0da1e73c3.upload'
  await f.write('editor-state.json', JSON.stringify(legacy())); await f.write('a.pdf', '%PDF-1.7\nfirst'); await f.write('b.pdf', '%PDF-1.7\nsecond'); await f.write(temp, 'interrupted bytes')
  await expect(f.activate(false)).rejects.toThrow('显式允许')
  expect(f.database.query('SELECT 1 FROM resume_documents').all()).toEqual([])
  await f.activate()
  const id = sourceLegacyUuid('resume-document', 'synthetic-user', '旧简历'), state = await f.repository.editorState('synthetic-user')
  expect(state.revision).toBe(7); expect(state.active_resume_id).toBe(id)
  expect(state.resumes[id]).toMatchObject({ basic: { githubKey: 'synthetic-local-key' }, activeSection: 'education' })
  expect(await f.repository.status('synthetic-user')).toMatchObject({ filename: 'a.pdf' })
  expect(f.database.query('SELECT 1 FROM resume_pdfs').all()).toHaveLength(2)
  expect(f.sync.highWater('synthetic-user')).toBe('3')
  expect(JSON.stringify(f.database.query('SELECT content FROM sync_entity_versions').all())).not.toContain('synthetic-local-key')
  const marker = f.database.query<{ backup_path: string }, []>('SELECT backup_path FROM source_migrations WHERE module=\'resume\'').get()!
  expect(await readFile(join(marker.backup_path, 'users/synthetic-user/resume', temp), 'utf8')).toBe('interrupted bytes')
  const recovery = f.database.query<{ hash: string; backup_path: string }, []>('SELECT hash,backup_path FROM source_recovery_material').get()!
  expect(recovery.backup_path).toBe(marker.backup_path); expect(recovery.hash).toHaveLength(64)
  expect(f.database.query('SELECT 1 FROM source_migration_runs').all()).toEqual([])
  await f.write('editor-state.json', JSON.stringify(legacy('later-legacy-write'))); await f.activate()
  expect(await f.repository.editorState('synthetic-user')).toEqual(state)
})

test('failed PDF staging resumes from committed file markers without duplicate sources, handles or a second backup', async () => {
  const f = await fixture('replica'); await f.write('editor-state.json', JSON.stringify(legacy())); await f.write('a.pdf', '%PDF-1.7\nfirst'); await f.write('b.pdf', '%PDF-1.7\nsecond')
  const original = f.repository.stageLegacyPdf.bind(f.repository)
  f.repository.stageLegacyPdf = (account, pdf, guard) => { original(account, pdf, guard); if (pdf.filename === 'b.pdf') throw new Error('synthetic crash before stage commit') }
  await expect(f.activate()).rejects.toThrow('synthetic crash')
  expect(f.database.query('SELECT 1 FROM resume_pdfs').all()).toHaveLength(1)
  expect(f.repository.sources.flatMap(source => [...source.list(f.database, 'synthetic-user')])).toEqual([])
  await expect(f.repository.editorState('synthetic-user')).rejects.toThrow('尚未迁移')
  expect(f.sync.pending('synthetic-user')).toEqual({ edits: 0, conflicts: 0 })
  const handles = f.database.query<{ handle: string }, []>('SELECT handle FROM sync_blobs').all().map(row => row.handle)
  f.repository.stageLegacyPdf = original; await f.activate()
  expect(f.database.query('SELECT 1 FROM resume_pdfs').all()).toHaveLength(2)
  expect(await readdir(join(f.directory, '.source-backups'))).toHaveLength(1)
  expect(f.database.query<{ handle: string }, []>('SELECT handle FROM sync_blobs').all().map(row => row.handle)).toEqual(expect.arrayContaining(handles))
  expect(f.sync.pending('synthetic-user').edits).toBe(3)
})

test('failed activation rolls back the marker and seed while retaining recoverable staging', async () => {
  const f = await fixture(); await f.write('editor-state.json', JSON.stringify(legacy()))
  const seed = f.sync.seed.bind(f.sync)
  f.sync.seed = account => { seed(account); throw new Error('synthetic activation interruption') }
  await expect(f.activate()).rejects.toThrow('synthetic activation')
  expect(f.database.query('SELECT 1 FROM source_migrations').all()).toEqual([]); expect(f.sync.highWater('synthetic-user')).toBe('0')
  expect(f.database.query('SELECT 1 FROM resume_documents').all()).toHaveLength(1)
  f.sync.seed = seed; await f.activate(); expect(f.sync.highWater('synthetic-user')).toBe('1')
})

test('changed old files or corrupted backups block resumption and preserve staged material', async () => {
  const f = await fixture(); await f.write('a.pdf', '%PDF-1.7\nfirst')
  const seed = f.sync.seed.bind(f.sync); f.sync.seed = () => { throw new Error('interrupt') }
  await expect(f.activate()).rejects.toThrow('interrupt')
  await f.write('a.pdf', '%PDF-1.7\nchanged'); await expect(f.activate()).rejects.toThrow('旧资料发生变化')
  await f.write('a.pdf', '%PDF-1.7\nfirst')
  const run = f.database.query<{ backup_path: string }, []>('SELECT backup_path FROM source_migration_runs').get()!
  await writeFile(join(run.backup_path, 'users/synthetic-user/resume/a.pdf'), '%PDF-1.7\ncorrupt')
  f.sync.seed = seed; await expect(f.activate()).rejects.toThrow('备份校验失败')
  expect(f.database.query('SELECT 1 FROM resume_pdfs').all()).toHaveLength(1)
  expect(f.database.query('SELECT 1 FROM source_migrations').all()).toEqual([])
})

test('invalid UTF-8, unknown fields, unknown files and unowned directories fail before any staging', async () => {
  const f = await fixture()
  await f.write('editor-state.json', new Uint8Array([0xff])); await expect(f.activate()).rejects.toThrow('UTF-8')
  const unknown = legacy(); Object.assign(unknown.resumes['旧简历'], { future_extension: true })
  await f.write('editor-state.json', JSON.stringify(unknown)); await expect(f.activate()).rejects.toThrow('未识别字段')
  await f.write('editor-state.json', JSON.stringify(legacy())); await f.write('unknown.bin', 'do not discard'); await expect(f.activate()).rejects.toThrow('未识别资料')
  await rm(join(f.resumeDir, 'unknown.bin')); await mkdir(join(f.directory, 'users/unowned/resume'), { recursive: true }); await writeFile(join(f.directory, 'users/unowned/resume/a.pdf'), '%PDF-1.7')
  await expect(f.activate()).rejects.toThrow('账户归属'); expect(f.database.query('SELECT 1 FROM resume_documents').all()).toEqual([])
  expect(await readFile(join(f.resumeDir, 'editor-state.json'), 'utf8')).toBe(JSON.stringify(legacy()))
})

test('migration rejects directory/file links and duplicate prior PDF identities', async () => {
  const f = await fixture(); await f.write('a.pdf', '%PDF-1.7'); await f.write('b.pdf', '%PDF-1.7')
  const prepared = await prepareLegacyResumeSources(f.directory, ['synthetic-user'])
  prepared[0]!.files[1]!.id = prepared[0]!.files[0]!.id
  await expect(prepareLegacyResumeSources(f.directory, ['synthetic-user'], prepared)).rejects.toThrow('身份映射冲突')
  await symlink(join(f.resumeDir, 'a.pdf'), join(f.resumeDir, 'linked.pdf')); await expect(f.activate()).rejects.toThrow('链接')
})

test('a fresh installation activates an empty source without requiring a legacy directory or writer authorization', async () => {
  const f = await fixture('replica'); await f.activate(false)
  expect(await f.repository.editorState('synthetic-user')).toMatchObject({ resumes: {}, revision: 0 })
  expect(f.sync.pending('synthetic-user')).toEqual({ edits: 0, conflicts: 0 })
  expect(f.database.query<{ backup_path: string }, []>('SELECT backup_path FROM source_migrations').get()?.backup_path).toBe('')
})
