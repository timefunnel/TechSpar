import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DataMigrationService, defaultProfile, validateProfileArchive, type InterviewSession } from '@techspar/core'
import { BunDataMigrationRepository } from '@techspar/db'
import { FileCandidateProfileRepository, FileMigrationStore, TarGzipArchiveCodec, prepareLegacyProfileArchive } from '@techspar/platform'
import { profileSourceFixture } from '../helpers/profile-source-fixture.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const at = '2026-12-07T00:00:00.000Z', accepted = { session_summary: '保留的合成原提取', weak_points: [], strong_points: [], behavior_signals: [], avg_score: 7 }
const context = (userId: string) => ({ userId, requestId: 'profile-archive', signal: new AbortController().signal })
const reviewed = (userId: string, id = 'review-session'): InterviewSession => ({ session_id: id, user_id: userId, mode: 'topic_drill', topic: 'python', meta: {}, questions: [], transcript: [], scores: [], overall: {}, weak_points: [], reference_answers: {}, review: `合成原复盘 ${id}`, status: 'reviewed', created_at: at, updated_at: at })
async function fixture(account = 'source-owner') {
  const directory = await mkdtemp(join(tmpdir(), 'techspar-profile-archive-test-')), path = join(directory, 'source.sqlite'), database = new Database(path, { create: true })
  cleanup.push(async () => { database.close(); await rm(directory, { recursive: true }) })
  let calls = 0
  const f = await profileSourceFixture({ database, context: context(account), ai: { async complete(_context, messages) { calls++; return messages.some(message => message.content.includes('面试分析引擎')) ? JSON.stringify(accepted) : '# 保留的回顾原文' }, async *stream() {} } })
  const migrationDatabase = new BunDataMigrationRepository(path)
  const migration = new DataMigrationService({ database: migrationDatabase, users: f.users, codec: new TarGzipArchiveCodec(), files: new FileMigrationStore(directory, undefined, false, false, false, false, true),
    sessions: { import: (owner, snapshot, overwrite) => f.sessionSources.importArchive(owner, snapshot, overwrite) },
    profileArchive: { prepareLegacy: prepareLegacyProfileArchive, import: (owner, snapshot, overwrite) => f.repository.importArchive(owner, snapshot, overwrite), async invalidate(owner) { f.index.invalidate(context(owner)) } } })
  const snapshot = async () => (await migrationDatabase.profileSnapshot((await migrationDatabase.exportPersonal(account))!, account)).get(account)!
  return { ...f, directory, path, account, migrationDatabase, migration, snapshot, calls: () => calls }
}

test('personal profile archives retain original reviews across accounts and database reopen, while excluding local markers, tasks and indices', async () => {
  const s = await fixture(), d = await fixture('destination-owner'), legacy = defaultProfile()
  legacy.name = '合成历史姓名'; legacy.stats.total_sessions = 5
  s.seedProfile(legacy)
  await s.seedSession(reviewed(s.account))
  await s.run(() => s.service.afterReview({ userId: s.account, session: reviewed(s.account) }))
  await s.run(() => s.service.viewed(s.context)); await s.run(() => s.index.rebuild(s.context))
  const localMarker = { at, total_sessions: 0, topic_scores: {} }
  d.run(() => d.repository.viewed(d.account, localMarker))
  const oldDirectory = join(s.directory, 'users', s.account, 'profile'); await mkdir(oldDirectory, { recursive: true })
  await Bun.write(join(oldDirectory, 'profile.json'), JSON.stringify(legacy))
  const exported = await s.migration.exportPersonal(s.context, false), archive = await new TarGzipArchiveCodec().unpack(exported.bytes)
  expect(archive.manifest!.source_modules).toEqual(['interview_sessions', 'profile'])
  expect([...archive.files.keys()].some(path => path.includes('/profile/'))).toBeFalse()
  const portablePath = join(s.directory, 'portable.sqlite'); await Bun.write(portablePath, archive.database!)
  const portable = new Database(portablePath, { readonly: true })
  try {
    for (const table of ['profile_local_state', 'profile_memory_index_state', 'profile_memory_index_entries', 'task_source_authorizations', 'tasks', 'sync_replica_state']) expect(portable.query('SELECT 1 FROM sqlite_master WHERE name=?').get(table)).toBeNull()
  } finally { portable.close() }
  const result = await d.run(() => d.migration.importPersonal(d.context, exported.filename, exported.bytes, { dbStrategy: 'skip', overwriteFiles: true }))
  expect(result).toMatchObject({ ok: true, requires_profile_resolution: true })
  expect(d.repository.snapshot(d.account).profile.stats.total_sessions).toBe(0)
  d.run(() => d.repository.chooseBaseline(d.account, s.repository.snapshot(s.account).basis.baseline_id, d.repository.snapshot(d.account).basis))
  expect(d.repository.snapshot(d.account).profile).toMatchObject({ name: '合成历史姓名', stats: { total_sessions: 6 }, view_marker: localMarker })
  const artifact = d.repository.artifact(d.account, (await s.snapshot()).sources.find(record => record.key.type === 'profile_artifact')!.key.id)!
  const input = artifact.meta.review_input!
  expect(d.sessionSources.readProfileInput(d.account, input.session_id, input.revision, input.source).session.review).toBe('合成原复盘 review-session')
  const sequence = d.sync.workspaceStatus(d.account).localSequence
  expect(await d.run(() => d.migration.importPersonal(d.context, exported.filename, exported.bytes, { dbStrategy: 'overwrite', overwriteFiles: true }))).toMatchObject({ source_imported: 0, requires_profile_resolution: false })
  expect(d.sync.workspaceStatus(d.account).localSequence).toBe(sequence)
  expect(s.calls()).toBe(1); expect(d.calls()).toBe(0)
  const reopened = new Database(d.path), f = await profileSourceFixture({ database: reopened, context: d.context })
  try {
    expect(f.repository.snapshot(d.account).profile.stats.total_sessions).toBe(6)
    expect(f.sessionSources.readProfileInput(d.account, input.session_id, input.revision, f.repository.artifact(d.account, artifact.id)!.meta.review_input!.source).session.review).toBe('合成原复盘 review-session')
    expect(reopened.query('SELECT 1 FROM profile_memory_index_entries').all()).toEqual([])
  } finally { reopened.close() }
})

test('retrospective archive preserves all 50 original checkpoint attachments without re-running a model', async () => {
  const s = await fixture(), d = await fixture('destination-owner')
  for (let index = 0; index < 50; index++) await s.seedSession(reviewed(s.account, `session-${String(index).padStart(2, '0')}`))
  s.names.set('python', '原领域名称')
  await s.run(() => s.service.runRetrospectiveTask({ task_id: 'retro', user_id: s.account, type: 'retrospective', payload: { topic: 'python' }, status: 'running', attempts: 1, result: null, error: null, created_at: '', updated_at: '' }))
  const snapshot = await s.snapshot()
  expect(snapshot.sources.find(source => source.key.type === 'profile_artifact')!.content.blobs).toHaveLength(51)
  expect(await d.run(() => d.repository.importArchive(d.account, snapshot, false))).toMatchObject({ requires_choice: false })
  const id = snapshot.sources.find(source => source.key.type === 'profile_artifact')!.key.id, artifact = d.repository.artifact(d.account, id)!
  expect(artifact.meta.history_input!.topic_name).toBe('原领域名称')
  for (const input of artifact.meta.history_input!.sessions) expect(d.sessionSources.readProfileInput(d.account, input.session_id, input.revision, input.source).session.review).toBe(`合成原复盘 ${input.session_id}`)
  expect(d.repository.snapshot(d.account).profile.topic_mastery.python!.retrospective).toBe('# 保留的回顾原文')
  expect(s.calls()).toBe(1); expect(d.calls()).toBe(0)
})

test('more than 100 bounded source groups roll back as one transaction when a late immutable ID conflicts', async () => {
  const s = await fixture(), d = await fixture('destination-owner'), original = defaultProfile()
  original.weak_points = [{ fact_id: crypto.randomUUID(), point: '跨领域规律', source: 'consolidated', times_seen: 2 }]
  s.seedProfile(original); d.seedProfile(original)
  const ids: string[] = []
  for (let index = 0; index < 125; index++) {
    const id = crypto.randomUUID(); ids.push(id)
    s.run(() => s.repository.appendEvent(s.account, id, s.repository.snapshot(s.account).basis, { kind: 'feedback', fact_id: original.weak_points[0]!.fact_id as string, verdict: 'accurate' }, at))
  }
  d.run(() => d.repository.appendEvent(d.account, ids[124]!, d.repository.snapshot(d.account).basis, { kind: 'feedback', fact_id: original.weak_points[0]!.fact_id as string, verdict: 'inaccurate' }, at))
  const before = d.sync.workspaceStatus(d.account).localSequence, snapshot = await s.snapshot(), blobCount = d.database.query('SELECT 1 FROM sync_blobs').all().length
  await expect(d.run(() => d.repository.importArchive(d.account, snapshot, true))).rejects.toThrow('不可覆盖')
  expect(d.database.query('SELECT 1 FROM profile_events').all()).toHaveLength(1)
  expect(d.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(blobCount)
  expect(d.sync.workspaceStatus(d.account).localSequence).toBe(before)
})

test('profile archive rejects missing originals, invalid hashes and UTF-8, and missing event ancestors before target writes', async () => {
  const s = await fixture(), d = await fixture('destination-owner')
  await s.seedSession(reviewed(s.account)); await s.run(() => s.service.afterReview({ userId: s.account, session: reviewed(s.account) }))
  const valid = await s.snapshot(), sequence = d.sync.workspaceStatus(d.account).localSequence
  const missing = structuredClone(valid); missing.blobs.pop()
  const badHash = structuredClone(valid); badHash.blobs[0]!.bytes[0] = badHash.blobs[0]!.bytes[0]! ^ 1
  const badUtf8 = structuredClone(valid), artifact = badUtf8.sources.find(source => source.key.type === 'profile_artifact')!, handle = (artifact.content.payload as { body: { $blob: string } }).body.$blob, blob = badUtf8.blobs.find(blob => blob.reference.handle === handle)!
  blob.bytes = new Uint8Array([0xff]); blob.reference.hash = createHash('sha256').update(blob.bytes).digest('hex'); blob.reference.size = 1
  artifact.content.blobs = artifact.content.blobs.map(ref => ref.handle === handle ? { ...blob.reference } : ref)
  const missingAncestor = structuredClone(valid), event = missingAncestor.sources.find(source => source.key.type === 'profile_event')!
  ;(event.content.payload as { parents: string[] }).parents = [crypto.randomUUID()]
  for (const snapshot of [missing, badHash, badUtf8, missingAncestor]) {
    await expect(d.run(() => d.repository.importArchive(d.account, snapshot, true))).rejects.toThrow()
    expect(d.sync.workspaceStatus(d.account).localSequence).toBe(sequence)
    expect(d.database.query('SELECT 1 FROM profile_events').all()).toEqual([])
  }
  await expect(s.migrationDatabase.profileSnapshot((await s.migrationDatabase.exportPersonal(s.account))!, d.account)).rejects.toThrow('其他账户')
})

test('legacy v1/v2 profile archives preserve known historical boundaries and cannot silently overwrite a selected baseline', async () => {
  for (const version of [1, 2]) {
    const d = await fixture(`destination-${version}`), profile = defaultProfile()
    profile.name = '旧姓名'; profile.stats.total_sessions = 12
    profile.session_extractions = { old: accepted }; profile._pending_memory = { old: { createdAt: at, entries: [{ chunkType: 'session_summary', content: '已接受旧原文' }] } }
    const files = new Map([['profile/profile.json', new TextEncoder().encode(JSON.stringify(profile))]])
    const snapshot = (await prepareLegacyProfileArchive('old-owner', files, ['old', 'unproven']))!
    await validateProfileArchive(snapshot)
    expect(await d.run(() => d.repository.importArchive(d.account, snapshot, true))).toMatchObject({ requires_choice: true })
    expect(d.repository.snapshot(d.account).profile.stats.total_sessions).toBe(0)
    d.run(() => d.repository.chooseBaseline(d.account, snapshot.sources[0]!.key.id, d.repository.snapshot(d.account).basis))
    expect(d.repository.snapshot(d.account).profile.stats.total_sessions).toBe(12)
    expect(d.repository.reviewState(d.account, 'old')).toMatchObject({ kind: 'historical', extraction: accepted })
    expect(d.repository.reviewState(d.account, 'unproven')).toEqual({ kind: 'unproven' })
    const codec = new TarGzipArchiveCodec(), bytes = await codec.pack({ manifest: { schema_version: version, exported_at: '', user_id: 'old-owner', backup_kind: 'personal', includes_sensitive_credentials: false }, files: new Map([['data/users/old-owner/profile/profile.json', files.get('profile/profile.json')!]]) })
    expect(await d.run(() => d.migration.importPersonal(d.context, 'old.tgz', bytes, { dbStrategy: 'skip', overwriteFiles: false }))).toMatchObject({ ok: true, requires_profile_resolution: true })
    expect(d.calls()).toBe(0)
  }
})

test('modern and legacy profile sources and unclassified recovery files are rejected before importing other SQL records', async () => {
  const s = await fixture(), d = await fixture('destination-owner'), exported = await s.migration.exportPersonal(s.context, false), codec = new TarGzipArchiveCodec(), archive = await codec.unpack(exported.bytes)
  const before = d.sync.workspaceStatus(d.account).localSequence
  archive.files.set(`data/users/${s.account}/profile/profile.json`, new TextEncoder().encode(JSON.stringify(defaultProfile())))
  const mixed = await codec.pack({ manifest: archive.manifest!, database: archive.database, files: archive.files })
  await expect(d.run(() => d.migration.importPersonal(d.context, 'mixed.tgz', mixed, { dbStrategy: 'overwrite', overwriteFiles: true }))).rejects.toThrow('同时含画像源与旧文件')
  await expect(prepareLegacyProfileArchive('old-owner', new Map([['profile/.profile.json.pending.tmp', new TextEncoder().encode('未完成写入')]]), [])).rejects.toThrow('恢复材料')
  expect(d.sync.workspaceStatus(d.account).localSequence).toBe(before)
  expect(() => new DataMigrationService({ database: d.migrationDatabase, users: d.users, codec, files: new FileMigrationStore(d.directory), profiles: new FileCandidateProfileRepository(d.directory), profileArchive: { prepareLegacy: prepareLegacyProfileArchive, import: async () => ({ imported: 0, skipped: 0, requires_choice: false }), async invalidate() {} } })).toThrow('不能同时配置')
})
