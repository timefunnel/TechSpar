import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { type ResumeEditorSaveRequest, type ResumeEditorState, type SyncBlobReference, type SyncContent } from '@techspar/contracts'
import { DataMigrationService, ResumeService, SyncWorkspaceService, type AuthUseCases, type KnowledgeUseCases, type QuotaUseCases, type SettingsUseCases, type SyncPrincipal, type SyncSnapshotTransport, type SyncTransport, type TextGenerationUseCases, type ShortTranscriptionUseCases } from '@techspar/core'
import { BunDataMigrationRepository, BunInterviewSessionRepository, BunResumeSourceRepository, BunSyncBlobRepository, BunSyncRepository, BunUserRepository } from '@techspar/db'
import { AsyncSourceMutationScope, FileCandidateProfileRepository, FileMigrationStore, JoseTokenService, TarGzipArchiveCodec, prepareLegacyResumeArchive } from '@techspar/platform'
import { createApp } from '../../apps/api/src/app.ts'
import { sourceWriterResolver } from '../../apps/api/src/http/source-writer.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const empty = (): ResumeEditorState => ({ schema_version: 1, revision: 0, resumes: {}, active_resume_id: null, updated_at: '' })
function document(id: string, key = ''): Record<string, unknown> {
  return { id, title: '合成简历', createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z', basic: { name: '合成姓名', githubKey: key },
    globalSettings: {}, menuSections: [], education: [], experience: [], projects: [], certificates: [], customData: {}, skillContent: '', selfEvaluationContent: '', activeSection: 'basic', draggingProjectId: null }
}
async function fixture(mode: 'server' | 'replica', accountId: string) {
  const directory = await mkdtemp(join(tmpdir(), 'techspar-resume-source-')), database = new Database(join(directory, 'source.sqlite'), { create: true })
  cleanup.push(async () => { database.close(); await rm(directory, { recursive: true }) })
  const users = new BunUserRepository(database, `${accountId}@example.test`); users.initialize()
  await users.create({ id: accountId, email: `${accountId}@example.test`, password: 'synthetic-not-used', name: '合成账户' })
  const scope = new AsyncSourceMutationScope(id => users.authorizationVersion(id)); let allowed = true
  const blobs: BunSyncBlobRepository = new BunSyncBlobRepository(database, { accountByteLimit: 100 * 1024 * 1024, serverEpoch: () => sync.info().epoch,
    authorizeDevice: principal => allowed && principal.accountId === accountId, authorizeSource: account => allowed && scope.permits(account) })
  const resumes: BunResumeSourceRepository = new BunResumeSourceRepository(database, blobs, { run: (account, keys, action) => sync.sourceTransaction(account, keys, action) })
  const sync: BunSyncRepository = new BunSyncRepository(database, resumes.sources, mode === 'replica'
    ? { mode, authorizeSource: account => allowed && scope.permits(account), validateAttachment: (account, reference) => blobs.requireReference(account, reference) }
    : { mode, authorize: principal => allowed && principal.accountId === accountId, authorizeSource: account => allowed && scope.permits(account), validateAttachment: (account, reference) => blobs.requireReference(account, reference) })
  const edit = <T>(action: () => T) => scope.run({ accountId, authVersion: 0, expiresAt: Date.now() + 600000, guard: () => true }, action)
  const activate = () => database.transaction(() => {
    edit(() => resumes.importLegacy(accountId, empty(), []))
    database.query('INSERT INTO source_migrations VALUES (?,?,?,?,?)').run('resume', 1, '[]', '', new Date().toISOString())
    sync.seed(accountId)
  }).immediate()
  const save = (input: ResumeEditorSaveRequest) => edit(() => resumes.replaceEditorState(accountId, input))
  return { directory, database, users, scope, blobs, resumes, sync, accountId, edit, activate, save, deny: () => { allowed = false } }
}
async function saveRecord(f: Awaited<ReturnType<typeof fixture>>, record: Record<string, unknown>) {
  const state = await f.resumes.editorState(f.accountId)
  return f.save({ schema_version: 1, expected_revision: state.revision, resumes: { ...state.resumes, [record.id as string]: record }, active_resume_id: record.id as string })
}
function transport(server: Awaited<ReturnType<typeof fixture>>, desktop: Awaited<ReturnType<typeof fixture>>, guard: () => void): SyncTransport & SyncSnapshotTransport {
  const info = server.sync.info(), principal: SyncPrincipal = { accountId: server.accountId, deviceId: '1509325e-b438-4f0f-8ab5-7b67dc7166f4', generation: '1', authVersion: 0 }
  const target = desktop.blobs.replicaSink(desktop.accountId, guard)
  const references = (contents: Array<SyncContent | null | undefined>) => [...new Map(contents.flatMap(content => content?.blobs ?? []).map(reference => [reference.handle, reference])).values()]
  const download = (ref: SyncBlobReference) => {
    let status = target.begin(ref)
    while (status.received_bytes < ref.size) status = target.write(server.blobs.chunk(principal, info.epoch, ref.handle, status.received_bytes))
    target.finish(ref.handle)
  }
  const upload = (ref: SyncBlobReference) => {
    let status = server.blobs.begin(principal, info.epoch, ref)
    while (status.received_bytes < ref.size) status = server.blobs.write(principal, info.epoch, target.chunk(ref.handle, status.received_bytes))
    server.blobs.finish(principal, info.epoch, ref.handle)
  }
  return { async capabilities() { return server.sync.capabilities(principal) },
    async snapshot(id, offset) { return server.sync.snapshot(principal, info.epoch, id, offset) },
    async changes(binding, highWater) { return server.sync.changes(principal, binding.epoch, binding.cursor, 100, highWater) },
    async ensureAttachments(page) { for (const ref of references(page.changes.flatMap(change => change.event.kind === 'entity' ? [change.event.entity.content] : [change.event.conflict.base, change.event.conflict.local, change.event.conflict.server?.content]))) download(ref) },
    async ensureSnapshotAttachments(page) { for (const ref of references([...page.entities.map(entity => entity.content), ...page.conflicts.flatMap(conflict => [conflict.base, conflict.local, conflict.server?.content])])) download(ref) },
    async push(request) { for (const ref of references(request.operations.flatMap(operation => [operation.base_content, operation.content]))) upload(ref)
      const result = server.sync.push(principal, request)
      for (const ref of references(result.receipts.flatMap(receipt => receipt.status === 'accepted' ? [receipt.entity.content] : [receipt.conflict.base, receipt.conflict.local, receipt.conflict.server?.content]))) download(ref)
      return result
    }, async ack(binding) { server.sync.acknowledgeCursor(principal, binding.epoch, binding.cursor) } }
}
test('the real resume source commits sections and drafts atomically while GitHub credentials stay in local fields', async () => {
  const f = await fixture('replica', 'local-user'); await expect(f.resumes.editorState(f.accountId)).rejects.toThrow('尚未迁移'); f.activate()
  const key = 'synthetic-github-secret-canary', record = document('resume-one', key)
  expect((await saveRecord(f, record)).saved).toBe(true)
  expect(f.sync.pending(f.accountId).edits).toBe(1)
  const view = await f.resumes.editorState(f.accountId)
  expect((view.resumes['resume-one'] as typeof record).basic).toEqual({ name: '合成姓名', githubKey: key })
  expect(JSON.stringify(f.database.query('SELECT content FROM resume_documents').all())).not.toContain(key)
  expect(JSON.stringify(f.database.query('SELECT content FROM sync_drafts').all())).not.toContain(key)
  for (const row of f.database.query<{ bytes: Uint8Array }, []>('SELECT bytes FROM sync_blob_chunks').all()) expect(Buffer.from(row.bytes).toString()).not.toContain(key)
  const before = f.database.query('SELECT 1 FROM sync_blobs').all().length
  await expect(saveRecord(f, { ...record, unexpected_extension: 'preserve-before-upgrade' })).rejects.toThrow('未识别字段')
  expect(f.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(before)
  expect(await f.resumes.editorState(f.accountId)).toEqual(view)
})
test('the existing editor default, field ordering, photo settings and rich text round-trip through the actual source codec', async () => {
  const f = await fixture('replica', 'local-user'); f.activate()
  // Load the real frontend fixture at runtime; frontend aliases/compiler settings belong to its own typecheck.
  const editorFixturePath = '../../frontend/src/resume/config/initialResumeData.ts'
  const { initialResumeState } = await import(editorFixturePath)
  const record = { ...structuredClone(initialResumeState), id: 'actual-editor-default', title: '合成编辑器初始状态', createdAt: '', updatedAt: '', templateId: null }
  await saveRecord(f, record)
  const result = (await f.resumes.editorState(f.accountId)).resumes[record.id] as Record<string, unknown>
  expect(result).toEqual({ ...record, activeSection: 'basic' })
})
test('the real editor preserves its aggregate CAS and invalid or unauthorized saves cannot leave extra blobs', async () => {
  const f = await fixture('replica', 'local-user'); f.activate(); const record = document('resume-one')
  await saveRecord(f, record)
  const conflict = await f.save({ schema_version: 1, expected_revision: 0, resumes: { 'resume-one': { ...record, title: 'stale title' } }, active_resume_id: 'resume-one' })
  expect(conflict.saved).toBe(false); expect((await f.resumes.editorState(f.accountId)).revision).toBe(1)
  f.deny(); await expect(saveRecord(f, { ...record, title: 'unauthorized' })).rejects.toThrow('authorization')
  expect((await f.resumes.editorState(f.accountId)).resumes['resume-one']).toMatchObject({ title: '合成简历' })
})
test('changing only a device key preserves the public source timestamp and does not enqueue a new edit', async () => {
  const f = await fixture('replica', 'local-user'); f.activate(); const record = document('resume-one', 'synthetic-first-key')
  await saveRecord(f, record)
  const before = f.sync.workspaceStatus(f.accountId).localSequence
  await saveRecord(f, { ...record, updatedAt: '2026-12-07T01:00:00Z', basic: { name: '合成姓名', githubKey: 'synthetic-second-key' } })
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
  expect(JSON.parse(f.database.query<{ content: string }, []>('SELECT content FROM resume_documents').get()!.content).payload.updatedAt).toBe(record.updatedAt)
  expect(((await f.resumes.editorState(f.accountId)).resumes['resume-one'] as Record<string, unknown>).basic).toEqual({ name: '合成姓名', githubKey: 'synthetic-second-key' })
})
test('a credential hidden in an attachment-backed basic block is rejected before a conflicting candidate can be published', async () => {
  const f = await fixture('server', 'cloud-user'); f.activate(); const id = 'resume-one'; await saveRecord(f, document(id))
  const source = f.resumes.sources[0]!.read(f.database, f.accountId, id)!, reference = f.edit(() => f.blobs.put(f.accountId,
    new TextEncoder().encode(JSON.stringify({ name: 'malicious synthetic input', githubKey: 'synthetic-unapproved-secret' })), 'application/json'))
  const basicHandle = (source.payload as Record<string, { $blob: string }>).basic.$blob
  const content: SyncContent = { ...source, payload: { ...source.payload as Record<string, string>, basic: { $blob: reference.handle } },
    blobs: [...source.blobs.filter(value => value.handle !== basicHandle), reference] }
  const principal: SyncPrincipal = { accountId: f.accountId, deviceId: crypto.randomUUID(), generation: '1', authVersion: 0 }
  expect(() => f.sync.push(principal, { protocol_version: 1, epoch: f.sync.info().epoch, replica_generation: '1', group_id: crypto.randomUUID(), operations: [{
    op_id: crypto.randomUUID(), key: { type: 'resume_document', id }, base_revision: '0', base_content: null, content, resolves: [],
  }] })).toThrow('禁止字段')
  expect(f.sync.conflicts(f.accountId)).toEqual([])
  expect(f.resumes.sources[0]!.read(f.database, f.accountId, id)).toEqual(source)
})
test('large independent sections converge through real source, blob and replica transactions without sharing device fields', async () => {
  const s = await fixture('server', 'cloud-user'), d = await fixture('replica', 'local-user'); s.activate(); d.activate()
  const id = 'shared-resume', base = document(id, 'synthetic-cloud-github-key'), own = document(id, 'synthetic-local-github-key')
  await saveRecord(s, base); await saveRecord(d, own)
  const info = s.sync.info(), identity = { localAccountId: d.accountId, cloudAccountId: s.accountId, origin: 'https://sync.example.test', serverInstanceId: info.instanceId,
    epoch: info.epoch, generation: '1', deviceId: '1509325e-b438-4f0f-8ab5-7b67dc7166f4' }
  const service = new SyncWorkspaceService(d.sync, (_identity, guard) => transport(s, d, guard), async () => {})
  expect(await service.synchronize(identity)).toMatchObject({ edits: 0, conflicts: 0 })
  const local = (await d.resumes.editorState(d.accountId)).resumes[id] as Record<string, unknown>
  const remote = (await s.resumes.editorState(s.accountId)).resumes[id] as Record<string, unknown>
  await saveRecord(d, { ...local, education: [{ school: '本地大学', description: ['L'.repeat(700000)] }] })
  await saveRecord(s, { ...remote, projects: [{ name: '服务器项目', description: ['S'.repeat(700000)] }] })
  expect(await service.synchronize(identity)).toMatchObject({ edits: 0, conflicts: 0 })
  const result = (await d.resumes.editorState(d.accountId)).resumes[id] as Record<string, unknown>
  expect(result.education).toEqual([{ school: '本地大学', description: ['L'.repeat(700000)] }])
  expect(result.projects).toEqual([{ name: '服务器项目', description: ['S'.repeat(700000)] }])
  expect((result.basic as Record<string, unknown>).githubKey).toBe('synthetic-local-github-key')
  expect(((await s.resumes.editorState(s.accountId)).resumes[id] as Record<string, unknown>).basic).toEqual({ name: '合成姓名', githubKey: 'synthetic-cloud-github-key' })
})
test('PDF replacement and deletion use durable source identities; recovery does not resurrect the old tombstone or alter editor CAS', async () => {
  const f = await fixture('server', 'cloud-user'); f.activate(); await saveRecord(f, document('resume-one'))
  const bytes = new TextEncoder().encode('%PDF-1.7\nsynthetic payload'), revision = (await f.resumes.editorState(f.accountId)).revision
  await f.edit(() => f.resumes.replace(f.accountId, '中文简历.pdf', bytes))
  expect(await f.resumes.status(f.accountId)).toEqual({ has_resume: true, filename: '中文简历.pdf', size: bytes.byteLength })
  expect((await f.resumes.editorState(f.accountId)).revision).toBe(revision)
  await f.edit(() => f.resumes.delete(f.accountId)); expect(await f.resumes.status(f.accountId)).toEqual({ has_resume: false })
  await f.edit(() => f.resumes.replace(f.accountId, '恢复副本.pdf', bytes))
  expect(f.database.query<{ document_id: string }, []>('SELECT document_id FROM resume_pdfs').get()!.document_id).not.toBe('pdf')
  expect(JSON.parse(f.database.query<{ content: string }, []>("SELECT content FROM sync_entity_versions WHERE entity_type='resume_pdf' AND entity_id='pdf'").get()!.content).deleted).toBe(true)
  expect((await f.resumes.read(f.accountId))?.bytes).toEqual(bytes)
})

function migration(f: Awaited<ReturnType<typeof fixture>>) {
  return new DataMigrationService({ codec: new TarGzipArchiveCodec(), database: new BunDataMigrationRepository(join(f.directory, 'source.sqlite')),
    files: new FileMigrationStore(f.directory, undefined, false, true), profiles: new FileCandidateProfileRepository(f.directory), users: f.users,
    resumes: { prepareLegacy: prepareLegacyResumeArchive, import: (account, snapshot, overwrite) => f.resumes.importArchive(account, snapshot, overwrite) } })
}
const context = (userId: string) => ({ userId, requestId: 'synthetic-resume-archive', signal: new AbortController().signal })
test('personal resume exports use one SQL source/blob snapshot, omit keys and old files, and import through the target source transaction', async () => {
  const source = await fixture('server', 'source-user'), target = await fixture('replica', 'target-user'); source.activate(); target.activate()
  await saveRecord(source, document('shared-resume', 'synthetic-source-archive-secret'))
  await saveRecord(target, { ...document('shared-resume', 'synthetic-target-local-secret'), title: 'old local title' })
  await saveRecord(target, document('local-only-resume'))
  await source.edit(() => source.resumes.replace(source.accountId, '云端简历.pdf', new TextEncoder().encode('%PDF-1.7\narchive bytes')))
  const legacyDir = join(source.directory, 'users/source-user/resume'); await mkdir(legacyDir, { recursive: true })
  await writeFile(join(legacyDir, 'editor-state.json'), 'synthetic-obsolete-file-canary')
  const output = await migration(source).exportPersonal(context(source.accountId), true), archive = await new TarGzipArchiveCodec().unpack(output.bytes)
  expect(archive.manifest?.source_modules).toEqual(['resume']); expect([...archive.files.keys()].some(path => path.includes('/resume/'))).toBe(false)
  const snapshotPath = join(source.directory, 'export.sqlite'); await writeFile(snapshotPath, archive.database!)
  const snapshot = new Database(snapshotPath, { readonly: true })
  try {
    expect(snapshot.query("SELECT 1 FROM sqlite_master WHERE name='resume_local_fields'").get()).toBeNull()
    for (const row of snapshot.query<{ bytes: Uint8Array }, []>('SELECT bytes FROM sync_blob_chunks').all()) expect(Buffer.from(row.bytes).toString()).not.toContain('synthetic-source-archive-secret')
  } finally { snapshot.close() }
  const result = await target.edit(() => migration(target).importPersonal(context(target.accountId), output.filename, output.bytes, { dbStrategy: 'skip', overwriteFiles: true }))
  expect(result).toMatchObject({ source_imported: 2, files_copied: 0 })
  const state = await target.resumes.editorState(target.accountId)
  expect(state.resumes['shared-resume']).toMatchObject({ title: '合成简历', basic: { githubKey: 'synthetic-target-local-secret' } })
  expect(state.resumes['local-only-resume']).toBeDefined(); expect((await target.resumes.read(target.accountId))?.filename).toBe('云端简历.pdf')
  expect(target.sync.pending(target.accountId).edits).toBe(3)
  await expect(readFile(join(target.directory, 'users/target-user/resume/editor-state.json'))).rejects.toThrow()
  const skipped = await target.edit(() => migration(target).importPersonal(context(target.accountId), output.filename, output.bytes, { dbStrategy: 'skip', overwriteFiles: false }))
  expect(skipped).toMatchObject({ source_imported: 0, source_skipped: 2 })
})
test('old v1/v2 resume archives retain stable source identities and cannot import a GitHub key or delete absent target resumes', async () => {
  for (const schema of [1, 2]) {
    const target = await fixture('replica', `target-${schema}`); target.activate(); await saveRecord(target, document('target-only'))
    const oldId = '旧归档简历', value = document(oldId, 'synthetic-old-private-key')
    const bytes = await new TarGzipArchiveCodec().pack({ manifest: { schema_version: schema, exported_at: '', user_id: 'old-owner', backup_kind: 'personal', includes_sensitive_credentials: true }, files: new Map([
      ['data/users/old-owner/resume/editor-state.json', new TextEncoder().encode(JSON.stringify({ schema_version: 1, revision: 0, resumes: { [oldId]: value }, active_resume_id: oldId, updated_at: '' }))],
      ['data/users/old-owner/resume/旧简历.pdf', new TextEncoder().encode('%PDF-1.7\nlegacy synthetic PDF')],
    ]) })
    expect(await target.edit(() => migration(target).importPersonal(context(target.accountId), 'legacy.tgz', bytes, { dbStrategy: 'skip', overwriteFiles: false }))).toMatchObject({ source_imported: 2 })
    const state = await target.resumes.editorState(target.accountId), imported = Object.values(state.resumes).find(value => (value as Record<string, unknown>).id !== 'target-only') as Record<string, unknown>
    expect(imported.basic).toEqual({ name: '合成姓名', githubKey: '' }); expect(state.resumes['target-only']).toBeDefined()
    expect(await target.edit(() => migration(target).importPersonal(context(target.accountId), 'legacy.tgz', bytes, { dbStrategy: 'skip', overwriteFiles: false }))).toMatchObject({ source_imported: 0, source_skipped: 2 })
  }
})
test('malformed legacy resume and damaged SQL blobs fail archive preflight before importing session rows', async () => {
  const source = await fixture('server', 'source-user'), target = await fixture('replica', 'target-user'); source.activate(); target.activate()
  const sessions = new BunInterviewSessionRepository(join(source.directory, 'source.sqlite')); sessions.initialize()
  try { await sessions.create({ sessionId: 'synthetic-archive-session', userId: source.accountId, mode: 'resume' }) } finally { sessions.close() }
  await source.edit(() => source.resumes.replace(source.accountId, 'synthetic.pdf', new TextEncoder().encode('%PDF-1.7\nvalid')))
  const archive = await new TarGzipArchiveCodec().unpack((await migration(source).exportPersonal(context(source.accountId), false)).bytes)
  const badLegacy = await new TarGzipArchiveCodec().pack({ manifest: { ...archive.manifest!, source_modules: [] }, database: archive.database,
    files: new Map([['data/users/source-user/resume/bad.pdf', new TextEncoder().encode('invalid PDF')]]) })
  await expect(migration(target).importPersonal(context(target.accountId), 'invalid.tgz', badLegacy, { dbStrategy: 'overwrite', overwriteFiles: true })).rejects.toThrow('PDF')
  const path = join(source.directory, 'damaged.sqlite'); await writeFile(path, archive.database!)
  const damaged = new Database(path); damaged.query('DELETE FROM sync_blob_chunks').run(); damaged.close()
  const bytes = await new TarGzipArchiveCodec().pack({ manifest: archive.manifest!, database: await readFile(path), files: archive.files })
  await expect(migration(target).importPersonal(context(target.accountId), 'invalid.tgz', bytes, { dbStrategy: 'overwrite', overwriteFiles: true })).rejects.toThrow('hash')
  expect(target.database.query("SELECT 1 FROM sqlite_master WHERE name='sessions'").get()).toBeNull()
  expect(target.sync.pending(target.accountId)).toEqual({ edits: 0, conflicts: 0 })
})
test('an account created after source activation exports a valid empty resume workspace', async () => {
  const f = await fixture('server', 'first-user'); f.activate()
  await f.users.create({ id: 'new-user', email: 'new-user@example.test', password: 'unused', name: '新用户' })
  const exported = await migration(f).exportPersonal(context('new-user'), false), archive = await new TarGzipArchiveCodec().unpack(exported.bytes)
  const result = await new BunDataMigrationRepository(join(f.directory, 'source.sqlite')).resumeSnapshot(archive.database!, 'new-user')
  expect(result.get('new-user')).toMatchObject({ editor: { resumes: {}, revision: 0 }, pdfs: [] })
})
test('the actual resume HTTP editor and upload routes write the authoritative source and durable draft', async () => {
  const f = await fixture('replica', 'local-user'); f.activate()
  const tokens = new JoseTokenService('synthetic-resume-http-secret', Date.now, id => f.users.authorizationVersion(id))
  let invalidations = 0
  const service = new ResumeService({ store: f.resumes, extractor: { async extract() { return 'synthetic text' } }, index: { async invalidate() { invalidations++ } },
    ai: {} as TextGenerationUseCases, transcription: {} as ShortTranscriptionUseCases })
  const app = createApp({ auth: {} as AuthUseCases, registration: { allowRegistration: false }, settings: {} as SettingsUseCases, knowledge: {} as KnowledgeUseCases, quota: {} as QuotaUseCases,
    resume: service, tokens, sourceMutation: { scope: f.scope, writer: sourceWriterResolver({ mode: 'bearer', tokens }) } })
  const authorization = `Bearer ${await tokens.create(f.accountId, 0)}`, id = 'http-resume'
  const saved = await app.request('/api/resume/editor-state', { method: 'PUT', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ schema_version: 1, expected_revision: 0, resumes: { [id]: document(id) }, active_resume_id: id }) })
  expect(saved.status).toBe(200); expect(f.sync.pending(f.accountId).edits).toBe(1)
  const form = new FormData(); form.set('file', new File(['%PDF-1.7\nhttp synthetic bytes'], '上传.pdf', { type: 'application/pdf' }))
  expect((await app.request('/api/resume/upload', { method: 'POST', headers: { authorization }, body: form })).status).toBe(200)
  expect(f.sync.pending(f.accountId).edits).toBe(2); expect(invalidations).toBe(1)
  expect((await app.request('/api/resume/file', { headers: { authorization } })).headers.get('content-type')).toBe('application/pdf')
  const legacy = new FileMigrationStore(f.directory, undefined, false, true)
  await expect(legacy.write(f.accountId, 'resume/editor-state.json', new Uint8Array())).rejects.toThrow('disabled')
  await expect(readFile(join(f.directory, 'users/local-user/resume/上传.pdf'))).rejects.toThrow()
})
