import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BunDataMigrationRepository, BunKnowledgeSourceRepository, BunKnowledgeVectorRepository, BunSyncBlobRepository, BunSyncRepository, BunUserRepository } from '@techspar/db'
import { AsyncSourceMutationScope, FileCandidateProfileRepository, FileMigrationStore, TarGzipArchiveCodec, knowledgePresetSources, prepareLegacyKnowledgeArchive } from '@techspar/platform'
import { DataMigrationService, KnowledgeIndexService, SyncWorkspaceService } from '@techspar/core'
import { activateKnowledgeSource } from '../../apps/api/src/boot/knowledge-source.ts'
import { blobTransport } from './helpers/blob-transport.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
async function fixture(mode: 'server' | 'replica', accountId: string) {
  const directory = await mkdtemp(join(tmpdir(), 'techspar-knowledge-source-')), database = new Database(join(directory, 'source.sqlite'), { create: true })
  cleanup.push(async () => { database.close(); await rm(directory, { recursive: true }) })
  const users = new BunUserRepository(database, `${accountId}@example.test`); users.initialize()
  await users.create({ id: accountId, email: `${accountId}@example.test`, name: '合成知识账户', password: 'unused' })
  const scope = new AsyncSourceMutationScope(id => users.authorizationVersion(id)); let permitted = true, revokeBeforeCommit = false
  const blobs: BunSyncBlobRepository = new BunSyncBlobRepository(database, { accountByteLimit: 100 * 1024 * 1024, serverEpoch: () => sync.info().epoch,
    authorizeSource: id => permitted && scope.permits(id), authorizeDevice: principal => permitted && principal.accountId === accountId })
  const knowledge: BunKnowledgeSourceRepository = new BunKnowledgeSourceRepository(database, blobs, { run: (account, keys, action) => sync.sourceTransaction(account, keys, action) }, knowledgePresetSources)
  const sources = knowledge.sources.map(source => source.type !== 'knowledge_topic' ? source : { ...source, validateReferences: (db: Database, account: string) => { source.validateReferences?.(db, account); if (revokeBeforeCommit) permitted = false } })
  const sync: BunSyncRepository = new BunSyncRepository(database, sources, mode === 'server'
    ? { mode, authorize: principal => permitted && principal.accountId === accountId, authorizeSource: id => permitted && scope.permits(id), validateAttachment: (id, ref) => blobs.requireReference(id, ref) }
    : { mode, authorizeSource: id => permitted && scope.permits(id), validateAttachment: (id, ref) => blobs.requireReference(id, ref) })
  const edit = <T>(action: () => T) => scope.run({ accountId, authVersion: 0, expiresAt: Date.now() + 600000, guard: () => true }, action)
  const write = async (relative: string, bytes: string | Uint8Array) => { const path = join(directory, 'users', accountId, relative); await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, bytes) }
  return { directory, database, users, scope, blobs, knowledge, sync, accountId, edit, write,
    activate: (allowLegacyMigration = true) => activateKnowledgeSource({ dataDir: directory, repository: knowledge, sync, allowLegacyMigration }), revokeBeforeCommit: () => { revokeBeforeCommit = true } }
}
const seeded = () => JSON.stringify({ seeded_keys: knowledgePresetSources('').map(value => value.key) })
async function oldShared(f: Awaited<ReturnType<typeof fixture>>) {
  await f.write('topics.json', JSON.stringify({ java: { name: 'Java', icon: 'Cpu', dir: '01_Java' }, alias: { name: '共享别名', icon: 'A', dir: '01_Java' } }))
  await f.write('.preset_topics_state.json', seeded())
  await f.write('knowledge/01_Java/README.md', '# 合成共享知识')
  await f.write('knowledge/01_Java/笔记.md', '合成笔记正文')
  await f.write('high_freq/java.md', '合成高频题')
}
test('knowledge migration preserves shared directories and stable documents, and registers old deleted-topic files as recovery material', async () => {
  const f = await fixture('server', 'cloud-user'); await oldShared(f)
  await f.write('knowledge/deleted-topic/old.md', '保留已删除主题原材料'); await f.write('high_freq/deleted-topic.md', '保留旧高频题')
  await expect(f.activate(false)).rejects.toThrow('显式允许'); expect(f.database.query('SELECT 1 FROM knowledge_topics').all()).toEqual([])
  await f.activate(); const topics = await f.edit(() => f.knowledge.loadTopics(f.accountId))
  expect(Object.keys(topics)).toEqual(['alias', 'java']); expect(topics.java!.dir).toBe(topics.alias!.dir); expect(topics.java!.dir).not.toBe('01_Java')
  expect(await f.knowledge.listCore(f.accountId, topics.java!.dir)).toEqual(expect.arrayContaining([expect.objectContaining({ filename: '笔记.md', content: '合成笔记正文' })]))
  expect(await f.knowledge.readHighFrequency(f.accountId, 'java')).toBe('合成高频题')
  expect(f.database.query('SELECT 1 FROM source_recovery_material').all()).toHaveLength(2); expect(f.sync.highWater(f.accountId)).toBe('5')
  const backup = f.database.query<{ backup_path: string }, []>("SELECT backup_path FROM source_migrations WHERE module='knowledge'").get()!.backup_path
  expect(await readFile(join(backup, 'users', f.accountId, 'knowledge/deleted-topic/old.md'), 'utf8')).toBe('保留已删除主题原材料')
  const sequence = f.sync.highWater(f.accountId); await f.activate(); await f.edit(() => f.knowledge.loadTopics(f.accountId)); expect(f.sync.highWater(f.accountId)).toBe(sequence)
})
test('preset initialization commits once and reading/ensuring cannot resurrect a deleted preset or document', async () => {
  const f = await fixture('replica', 'local-user'); await f.activate(false)
  const topics = await f.edit(() => f.knowledge.loadTopics(f.accountId)), directory = topics.java!.dir
  expect(Object.keys(topics)).toHaveLength(knowledgePresetSources('').length)
  await f.edit(() => f.knowledge.removeTopic(f.accountId, 'java'))
  expect((await f.edit(() => f.knowledge.loadTopics(f.accountId))).java).toBeUndefined()
  await expect(f.knowledge.ensureTopic(f.accountId, directory, 'Java')).rejects.toThrow('已删除')
  expect(f.database.query('SELECT 1 FROM knowledge_documents WHERE content LIKE ?').all(`%${directory}%`)).toEqual([])
  await f.activate(); expect((await f.edit(() => f.knowledge.loadTopics(f.accountId))).java).toBeUndefined()
})
test('deleting one shared topic keeps shared documents, while deleting the final owner atomically deletes its documents and high-frequency source', async () => {
  const f = await fixture('server', 'cloud-user'); await oldShared(f); await f.activate()
  await f.edit(() => f.knowledge.removeTopic(f.accountId, 'alias')); expect(f.database.query('SELECT 1 FROM knowledge_documents').all()).toHaveLength(2)
  await f.edit(() => f.knowledge.removeTopic(f.accountId, 'java'))
  expect(f.database.query('SELECT 1 FROM knowledge_topics').all()).toEqual([]); expect(f.database.query('SELECT 1 FROM knowledge_documents').all()).toEqual([])
  expect(f.database.query('SELECT 1 FROM knowledge_high_frequency').all()).toEqual([])
  await expect(f.edit(() => f.knowledge.writeHighFrequency(f.accountId, 'java', 'late content'))).rejects.toThrow('已删除')
  await expect(f.edit(() => f.knowledge.createTopic(f.accountId, 'java', { name: '不得复活', icon: '' }))).rejects.toThrow('new identity')
})
test('default sources align by known identity and bytes; independent and same-name documents remain distinct across replicas', async () => {
  const s = await fixture('server', 'cloud-user'), d = await fixture('replica', 'local-user'); await s.activate(false); await d.activate(false)
  const info = s.sync.info(), identity = { localAccountId: d.accountId, cloudAccountId: s.accountId, origin: 'https://sync.example.test', serverInstanceId: info.instanceId,
    epoch: info.epoch, generation: '1', deviceId: '1509325e-b438-4f0f-8ab5-7b67dc7166f4' }
  const service = new SyncWorkspaceService(d.sync, (_identity, guard) => blobTransport(s, d, guard), async () => {})
  expect(await service.synchronize(identity)).toMatchObject({ edits: 0, conflicts: 0 })
  const directory = (await d.edit(() => d.knowledge.loadTopics(d.accountId))).java!.dir
  await d.edit(() => d.knowledge.updateTopic(d.accountId, 'java', { name: '本地修改名称' }))
  await s.edit(() => s.knowledge.updateTopic(s.accountId, 'java', { icon: '服务器图标' }))
  expect(await service.synchronize(identity)).toMatchObject({ edits: 0, conflicts: 0 })
  expect((await d.edit(() => d.knowledge.loadTopics(d.accountId))).java).toEqual({ name: '本地修改名称', icon: '服务器图标', dir: directory })
  await d.edit(() => d.knowledge.writeCore(d.accountId, directory, '同名.md', '本地材料', 'create'))
  await s.edit(() => s.knowledge.writeCore(s.accountId, directory, '同名.md', '服务器材料', 'create'))
  expect(await service.synchronize(identity)).toMatchObject({ edits: 0, conflicts: 0 })
  const documents = (await d.knowledge.listCore(d.accountId, directory)).filter(file => file.filename === '同名.md')
  expect(documents).toHaveLength(2); expect(new Set(documents.map(file => file.document_id)).size).toBe(2)
  await expect(d.edit(() => d.knowledge.writeCore(d.accountId, directory, '同名.md', '不能猜测覆盖对象', 'replace'))).rejects.toThrow('明确选择')
  const local = documents.find(file => file.content === '本地材料')!
  await d.edit(() => d.knowledge.writeCore(d.accountId, directory, '同名.md', '明确修改本地材料', 'replace', local.document_id))
  await service.synchronize(identity)
  expect((await s.knowledge.listCore(s.accountId, directory)).filter(file => file.filename === '同名.md').map(file => file.content).sort()).toEqual(['明确修改本地材料', '服务器材料'])
})
test('late writer revocation rolls back topic, default document, blob and draft together', async () => {
  const f = await fixture('replica', 'local-user'); await f.activate(false)
  const before = f.database.query('SELECT 1 FROM sync_blobs').all().length, sequence = f.sync.workspaceStatus(f.accountId).localSequence
  f.revokeBeforeCommit(); await expect(f.edit(() => f.knowledge.createTopic(f.accountId, crypto.randomUUID(), { name: '合成新主题', icon: '' }))).rejects.toThrow('changed before commit')
  expect(f.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(before); expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(sequence)
})
test('knowledge file staging resumes after a crash and a failed activation does not publish partial sources', async () => {
  const f = await fixture('server', 'cloud-user'); await oldShared(f)
  const stage = f.knowledge.stageLegacyDocument.bind(f.knowledge)
  f.knowledge.stageLegacyDocument = (account, document, guard) => { stage(account, document, guard); if (document.filename === '笔记.md') throw new Error('synthetic interruption') }
  await expect(f.activate()).rejects.toThrow('synthetic interruption')
  expect(f.database.query('SELECT 1 FROM knowledge_documents').all()).toHaveLength(1)
  expect(f.knowledge.sources.flatMap(source => [...source.list(f.database, f.accountId)])).toEqual([]); expect(f.sync.highWater(f.accountId)).toBe('0')
  f.knowledge.stageLegacyDocument = stage; await f.activate(); expect(f.sync.highWater(f.accountId)).toBe('5')
  expect(f.database.query('SELECT 1 FROM knowledge_documents').all()).toHaveLength(2)
})
test('unknown topic fields and malformed live Markdown block migration before creating any source', async () => {
  const f = await fixture('server', 'cloud-user'); await oldShared(f)
  await f.write('topics.json', JSON.stringify({ java: { name: 'Java', icon: '', dir: '01_Java', unknown: true } }))
  await expect(f.activate()).rejects.toThrow('未知字段'); expect(f.database.query('SELECT 1 FROM knowledge_topics').all()).toEqual([])
  await oldShared(f); await f.write('knowledge/01_Java/笔记.md', new Uint8Array([0xff])); await expect(f.activate()).rejects.toThrow('UTF-8')
  expect(f.database.query('SELECT 1 FROM source_migrations').all()).toEqual([])
})
test('late embeddings cannot republish an index after a source update or a provider invalidation', async () => {
  for (const change of ['source', 'provider']) {
    const f = await fixture('server', `cloud-${change}`); await oldShared(f); await f.activate()
    const vectors = new BunKnowledgeVectorRepository(join(f.directory, 'source.sqlite')); vectors.initialize()
    cleanup.push(async () => { vectors.close() })
    let entered!: () => void, release!: () => void, calls = 0
    const started = new Promise<void>(resolve => { entered = resolve }), barrier = new Promise<void>(resolve => { release = resolve })
    const index = new KnowledgeIndexService(f.knowledge, vectors, { reset() {}, async signature() { return 'synthetic-model-v1' }, async embed(_context, texts) { calls++; entered(); await barrier; return texts.map(() => new Float32Array([1, 0])) } })
    const pending = index.rebuildTopic({ userId: f.accountId, requestId: 'synthetic-index', signal: new AbortController().signal }, 'java').then(() => undefined, error => error)
    await started
    if (change === 'source') {
      const topic = (await f.edit(() => f.knowledge.loadTopics(f.accountId))).java!
      await f.edit(() => f.knowledge.writeCore(f.accountId, topic.dir, '笔记.md', '同步后的新正文', 'replace'))
    } else await vectors.deleteChunks(f.accountId, 'topic_chunk', 'java')
    release(); expect((await pending)?.code).toBe('knowledge_projection_stale')
    expect(await vectors.listChunks(f.accountId, 'topic_chunk', 'java')).toEqual([]); expect(calls).toBe(1)
  }
})
const context = (userId: string) => ({ userId, requestId: 'synthetic-knowledge-archive', signal: new AbortController().signal })
const migration = (f: Awaited<ReturnType<typeof fixture>>) => new DataMigrationService({ codec: new TarGzipArchiveCodec(), database: new BunDataMigrationRepository(join(f.directory, 'source.sqlite')),
  files: new FileMigrationStore(f.directory, undefined, false, false, true), profiles: new FileCandidateProfileRepository(f.directory), users: f.users,
  knowledge: { prepareLegacy: prepareLegacyKnowledgeArchive, import: (account, snapshot, overwrite) => f.knowledge.importArchive(account, snapshot, overwrite) } })
test('knowledge personal exports/imports use SQL source and referenced blobs without copying the old filesystem writer', async () => {
  const s = await fixture('server', 'source-user'), d = await fixture('replica', 'target-user'); await oldShared(s); await s.activate(); await d.activate(false)
  const exported = await migration(s).exportPersonal(context(s.accountId), false), archive = await new TarGzipArchiveCodec().unpack(exported.bytes)
  expect(archive.manifest?.source_modules).toEqual(['knowledge']); expect([...archive.files.keys()]).toEqual([])
  expect(await d.edit(() => migration(d).importPersonal(context(d.accountId), exported.filename, exported.bytes, { dbStrategy: 'skip', overwriteFiles: true }))).toMatchObject({ source_imported: 5, files_copied: 0 })
  const topics = await d.edit(() => d.knowledge.loadTopics(d.accountId))
  expect(topics.alias!.dir).toBe(topics.java!.dir)
  expect(await d.knowledge.readHighFrequency(d.accountId, 'java')).toBe('合成高频题')
  expect((await d.knowledge.listCore(d.accountId, topics.java!.dir)).map(file => file.content).sort()).toEqual(['# 合成共享知识', '合成笔记正文'])
  const repeat = await d.edit(() => migration(d).importPersonal(context(d.accountId), exported.filename, exported.bytes, { dbStrategy: 'skip', overwriteFiles: false }))
  expect(repeat).toMatchObject({ source_imported: 0, source_skipped: 5 })
  const legacy = new FileMigrationStore(d.directory, undefined, false, false, true)
  await expect(legacy.write(d.accountId, 'topics.json', new Uint8Array())).rejects.toThrow('disabled')
  await expect(readFile(join(d.directory, 'users', d.accountId, 'topics.json'))).rejects.toThrow()
})
test('legacy knowledge archive preflight uses stable IDs and blocks unknown/recovery materials before any target writes', async () => {
  const f = await fixture('replica', 'target-user'); await f.activate(false)
  const files = new Map<string, Uint8Array>([
    ['data/users/old-owner/topics.json', new TextEncoder().encode(JSON.stringify({ java: { name: 'Java', icon: 'Cpu', dir: '01_Java' } }))],
    ['data/users/old-owner/.preset_topics_state.json', new TextEncoder().encode(seeded())],
    ['data/users/old-owner/knowledge/01_Java/旧笔记.md', new TextEncoder().encode('旧归档正文')],
  ])
  const manifest = { schema_version: 1, exported_at: '', user_id: 'old-owner', backup_kind: 'personal' as const, includes_sensitive_credentials: false }
  const bytes = await new TarGzipArchiveCodec().pack({ manifest, files })
  expect(await f.edit(() => migration(f).importPersonal(context(f.accountId), 'legacy.tgz', bytes, { dbStrategy: 'skip', overwriteFiles: false }))).toMatchObject({ source_imported: 1, source_skipped: 1 })
  const state = f.sync.workspaceStatus(f.accountId).localSequence
  expect(await f.edit(() => migration(f).importPersonal(context(f.accountId), 'legacy.tgz', bytes, { dbStrategy: 'skip', overwriteFiles: false }))).toMatchObject({ source_imported: 0, source_skipped: 2 })
  files.set('data/users/old-owner/knowledge/deleted/old.md', new TextEncoder().encode('必须保留的恢复材料'))
  const unsupported = await new TarGzipArchiveCodec().pack({ manifest, files })
  await expect(migration(f).importPersonal(context(f.accountId), 'legacy.tgz', unsupported, { dbStrategy: 'overwrite', overwriteFiles: true })).rejects.toThrow('恢复原材料')
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(state)
})
test('more than one protocol group can import/delete atomically, and a later group failure rolls back earlier source groups', async () => {
  const f = await fixture('server', 'cloud-user'); await f.activate(false)
  const id = crypto.randomUUID(), directoryId = crypto.randomUUID(), documents = Array.from({ length: 125 }, (_, index) => ({ id: crypto.randomUUID(), directoryId, filename: `${index}.md`, text: `合成批量正文 ${index}` }))
  const snapshot = { initialized: true, topics: [{ id, name: '批量主题', icon: '', directoryId }], documents, highFrequencies: [] }
  const before = f.sync.highWater(f.accountId), original = f.sync.sourceTransaction.bind(f.sync)
  f.sync.sourceTransaction = (account, keys, action) => { const result = original(account, keys, action); if (f.database.query<{ count: number }, [string, string]>('SELECT count(*) AS count FROM knowledge_documents WHERE user_id=? AND content LIKE ?').get(account, `%${directoryId}%`)?.count! > 100) throw new Error('synthetic later group failure'); return result }
  await expect(f.edit(() => f.knowledge.importArchive(f.accountId, snapshot, true))).rejects.toThrow('later group failure')
  expect(f.sync.highWater(f.accountId)).toBe(before); expect(f.database.query('SELECT 1 FROM knowledge_topics WHERE entity_id=?').get(id)).toBeNull()
  f.sync.sourceTransaction = original
  expect(await f.edit(() => f.knowledge.importArchive(f.accountId, snapshot, true))).toEqual({ imported: 126, skipped: 0 })
  expect(await f.edit(() => f.knowledge.removeTopic(f.accountId, id))).toBe(true)
  expect(f.database.query('SELECT 1 FROM knowledge_documents WHERE content LIKE ?').all(`%${directoryId}%`)).toEqual([])
})
