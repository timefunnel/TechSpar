import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BunProfileSourceRepository, BunSyncBlobRepository, BunSyncRepository, BunUserRepository } from '@techspar/db'
import { AsyncSourceMutationScope, decodeLegacyProfile } from '@techspar/platform'
import { defaultProfile, decodeProfileHistory, decodeSessionSource, encodeProfileEvent, encodeSessionSource, SyncWorkspaceService } from '@techspar/core'
import { activateProfileSource } from '../../apps/api/src/boot/profile-source.ts'
import { blobTransport } from './helpers/blob-transport.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const factId = '9e9d798a-bcf8-4a21-8c92-535b7de408f2', at = '2026-12-07T00:00:00.000Z'
const legacy = () => ({ ...defaultProfile(), weak_points: [{ fact_id: factId, point: '跨领域合成规律', source: 'consolidated', confidence: 0.8, times_seen: 2 }] })
async function fixture(mode: 'server' | 'replica', accountId: string) {
  const directory = await mkdtemp(join(tmpdir(), 'techspar-profile-source-')), database = new Database(join(directory, 'source.sqlite'), { create: true })
  cleanup.push(async () => { database.close(); await rm(directory, { recursive: true }) })
  const users = new BunUserRepository(database, `${accountId}@example.test`); users.initialize()
  await users.create({ id: accountId, email: `${accountId}@example.test`, password: 'unused', name: '合成画像账户' })
  const scope = new AsyncSourceMutationScope(id => users.authorizationVersion(id)); let permitted = true, lateRevoke = false, token: string | null = null
  const blobs: BunSyncBlobRepository = new BunSyncBlobRepository(database, { accountByteLimit: 100 * 1024 * 1024, serverEpoch: () => sync.info().epoch,
    authorizeSource: id => permitted && scope.permits(id), authorizeDevice: principal => permitted && principal.accountId === accountId })
  const profile: BunProfileSourceRepository = new BunProfileSourceRepository(database, blobs, { run: (account, keys, action) => sync.sourceTransaction(account, keys, action) }, () => sync.info().instanceId, () => token)
  const sources = profile.sources.map(source => source.type !== 'profile_baseline' ? source : { ...source, validateReferences: (db: Database, account: string) => { source.validateReferences?.(db, account); if (lateRevoke) permitted = false } })
  const sync: BunSyncRepository = new BunSyncRepository(database, sources, mode === 'server'
    ? { mode, authorize: principal => permitted && principal.accountId === accountId, authorizeSource: id => permitted && scope.permits(id), validateAttachment: (id, ref) => blobs.requireReference(id, ref) }
    : { mode, authorizeSource: id => permitted && scope.permits(id), validateAttachment: (id, ref) => blobs.requireReference(id, ref) })
  const edit = <T>(action: () => T) => scope.run({ accountId, authVersion: 0, expiresAt: Date.now() + 600000, guard: () => true }, action)
  const write = async (filename: string, value: string | Uint8Array) => {
    const path = join(directory, 'users', accountId, 'profile', filename); await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, value)
  }
  return { directory, database, users, blobs, profile, sync, accountId, edit, write,
    activate: (allowLegacyMigration = true) => activateProfileSource({ dataDir: directory, repository: profile, sync, allowLegacyMigration }),
    revoke: () => { permitted = false }, revokeBeforeCommit: () => { lateRevoke = true }, task: (value: string | null) => { token = value } }
}
function connection(server: Awaited<ReturnType<typeof fixture>>, desktop: Awaited<ReturnType<typeof fixture>>) {
  const info = server.sync.info(), identity = { localAccountId: desktop.accountId, cloudAccountId: server.accountId, origin: 'https://sync.example.test', serverInstanceId: info.instanceId, epoch: info.epoch, generation: '1', deviceId: '1509325e-b438-4f0f-8ab5-7b67dc7166f4' }
  const service = new SyncWorkspaceService(desktop.sync, (_identity, guard) => blobTransport(server, desktop, guard), async () => {})
  return () => service.synchronize(identity)
}

test('stopped profile migration preserves original statistics, accepted text, stable facts, unknown boundaries and local marker', async () => {
  const f = await fixture('server', 'owner'), profile = legacy()
  profile.stats.total_sessions = 12
  Object.assign(profile, { session_extractions: { old: { session_summary: '已接受旧成果', weak_points: [], strong_points: [], behavior_signals: [] } }, _pending_memory: { old: { createdAt: at, entries: [{ chunkType: 'session_summary', content: '尚未投影的旧文本' }] } }, _drill_applied_attempts: { 'old:question:attempt': true }, view_marker: { at } })
  f.database.exec("CREATE TABLE sessions(user_id TEXT,session_id TEXT,review TEXT,status TEXT);INSERT INTO sessions VALUES ('owner','old','review','done'),('owner','uncertain','review','done');")
  await f.write('profile.json', JSON.stringify(profile)); await f.write('.profile.json.synthetic.tmp', '未完成写入必须保留')
  await expect(f.activate(false)).rejects.toThrow('显式允许')
  expect(f.database.query('SELECT 1 FROM profile_baselines').all()).toEqual([])
  await f.activate()
  const snapshot = f.profile.snapshot(f.accountId)
  expect(snapshot.profile.stats.total_sessions).toBe(12)
  expect(snapshot.profile.weak_points[0]!.fact_id).toBe(factId)
  expect(snapshot.profile.view_marker).toEqual({ at })
  expect(snapshot.pending_artifacts).toEqual([])
  const historySource = f.profile.sources[0]!.list(f.database, f.accountId)
  expect([...historySource].some(value => JSON.stringify(value.content).includes('view_marker'))).toBe(false)
  expect(f.database.query('SELECT 1 FROM source_recovery_material').all()).toHaveLength(1)
  const migration = f.database.query<{ backup_path: string; manifest: string }, []>("SELECT backup_path,manifest FROM source_migrations WHERE module='profile'").get()!
  const manifest = JSON.parse(migration.manifest)
  expect(manifest.sources[0].capsule.unproven_sessions).toEqual(['uncertain'])
  expect(manifest.sources[0].capsule.accepted_memory_text.old.entries[0].content).toBe('尚未投影的旧文本')
  expect(JSON.parse(await readFile(join(migration.backup_path, 'users/owner/profile/profile.json'), 'utf8'))).toEqual(profile)
  const before = f.sync.highWater(f.accountId); await f.activate(); expect(f.sync.highWater(f.accountId)).toBe(before)
})

test('unknown fields, broken UTF-8, malformed accepted material and symbolic links block migration before any source write', async () => {
  const f = await fixture('server', 'owner')
  for (const value of [JSON.stringify({ ...legacy(), api_key: 'synthetic-never-sync' }), new Uint8Array([0xff]), JSON.stringify({ ...legacy(), session_extractions: { old: { session_summary: 'incomplete' } } })]) {
    await f.write('profile.json', value); await expect(f.activate()).rejects.toThrow()
    expect(f.database.query('SELECT 1 FROM profile_baselines').all()).toEqual([])
    expect(f.database.query('SELECT 1 FROM source_migrations').all()).toEqual([])
  }
  await rm(join(f.directory, 'users/owner/profile/profile.json')); await symlink('/dev/null', join(f.directory, 'users/owner/profile/profile.json'))
  await expect(f.activate()).rejects.toThrow('特殊文件')
})

test('a resumed stage is invisible until activation and a changed legacy writer or staged material cannot activate', async () => {
  const f = await fixture('server', 'owner'); await f.write('profile.json', JSON.stringify(legacy()))
  const original = f.profile.stageLegacy.bind(f.profile)
  f.profile.stageLegacy = (...args) => { original(...args); throw new Error('synthetic stage interruption') }
  await expect(f.activate()).rejects.toThrow('synthetic stage interruption')
  expect(f.profile.sources.flatMap(source => [...source.list(f.database, f.accountId)])).toEqual([])
  expect(f.sync.highWater(f.accountId)).toBe('0')
  f.profile.stageLegacy = original
  await f.write('profile.json', JSON.stringify({ ...legacy(), name: 'changed writer' }))
  await expect(f.activate()).rejects.toThrow('发生变化')
  await f.write('profile.json', JSON.stringify(legacy()))
  await f.activate(); expect(f.profile.snapshot(f.accountId).profile.name).toBe('')

  const g = await fixture('server', 'other'); await g.write('profile.json', JSON.stringify(legacy()))
  const stage = g.profile.stageLegacy.bind(g.profile)
  g.profile.stageLegacy = (...args) => { const result = stage(...args); g.database.query("UPDATE profile_baselines SET content=? WHERE user_id=? AND entity_id='identity'").run(JSON.stringify({ schema_version: 1, deleted: false, payload: { kind: 'identity', name: 'tampered', target_role: '' }, blobs: [] }), g.accountId); return result }
  await expect(g.activate()).rejects.toThrow('迁移清单不一致')
  expect(g.database.query('SELECT 1 FROM source_migrations').all()).toEqual([])
  expect(g.sync.highWater(g.accountId)).toBe('0')
})

test('three replicas converge concurrent offline feedback without repeating history or producing synchronization echoes', async () => {
  const s = await fixture('server', 'cloud'), a = await fixture('replica', 'desktop-a'), b = await fixture('replica', 'desktop-b')
  for (const f of [s, a, b]) { await f.write('profile.json', JSON.stringify(legacy())); await f.activate() }
  const syncA = connection(s, a), syncB = connection(s, b)
  await syncA(); await syncB()
  const command = (f: typeof s, verdict: 'accurate' | 'inaccurate' | 'acknowledged') => {
    const expected = f.profile.snapshot(f.accountId).basis
    f.edit(() => f.profile.appendEvent(f.accountId, crypto.randomUUID(), expected, { kind: 'feedback', fact_id: factId, verdict }, at))
  }
  command(a, 'accurate'); command(b, 'inaccurate'); command(s, 'acknowledged')
  await syncB(); await syncA(); await syncB()
  const expected = s.profile.snapshot(s.accountId).profile
  expect(a.profile.snapshot(a.accountId).profile).toEqual(expected); expect(b.profile.snapshot(b.accountId).profile).toEqual(expected)
  expect(expected.weak_points[0]!.history).toHaveLength(2)
  expect(expected.stats.total_sessions).toBe(0)
  const before = s.sync.highWater(s.accountId); await syncA(); await syncB(); expect(s.sync.highWater(s.accountId)).toBe(before)
})

test('identity fields merge independently while two different old histories remain available for explicit selection', async () => {
  const s = await fixture('server', 'cloud'), d = await fixture('replica', 'desktop'); await s.activate(false); await d.activate(false)
  const synchronize = connection(s, d); await synchronize()
  s.edit(() => s.profile.updateIdentity(s.accountId, { name: '服务器姓名' }, s.profile.snapshot(s.accountId).basis))
  d.edit(() => d.profile.updateIdentity(d.accountId, { target_role: '桌面岗位' }, d.profile.snapshot(d.accountId).basis))
  await synchronize()
  expect(d.profile.snapshot(d.accountId).profile).toMatchObject({ name: '服务器姓名', target_role: '桌面岗位' })
  const first = decodeLegacyProfile(new TextEncoder().encode(JSON.stringify(legacy())), s.accountId, []).capsule
  const second = structuredClone(first); second.profile.stats.total_sessions = 9
  const firstId = s.edit(() => s.profile.appendHistory(s.accountId, first)), secondId = d.edit(() => d.profile.appendHistory(d.accountId, second))
  await synchronize()
  const snapshot = d.profile.snapshot(d.accountId)
  expect(snapshot.unacknowledged_baselines.sort()).toEqual([firstId, secondId].sort())
  expect(snapshot.profile.stats.total_sessions).toBe(0)
  expect(() => d.edit(() => d.profile.updateIdentity(d.accountId, { name: 'must pause' }, snapshot.basis))).toThrow('先明确选择')
  d.edit(() => d.profile.chooseBaseline(d.accountId, secondId, snapshot.basis)); await synchronize()
  expect(s.profile.snapshot(s.accountId).profile.stats.total_sessions).toBe(9)
  expect(s.profile.snapshot(s.accountId).baselines).toHaveLength(3)
  expect(s.profile.snapshot(s.accountId).unacknowledged_baselines).toEqual([])
})

test('accepted model material persists before semantic binding and stable retries never apply an event twice', async () => {
  const f = await fixture('replica', 'owner'); await f.activate(false)
  const expected = f.profile.snapshot(f.accountId).basis, artifactId = crypto.randomUUID(), eventId = crypto.randomUUID()
  const body = { kind: 'retrospective' as const, topic: 'python', topic_name: 'Python', text: '已接受的合成回顾', session_ids: ['session'], session_count: 1 }
  f.edit(() => f.profile.preserveArtifact(f.accountId, artifactId, expected, body, { input_manifest_hash: 'b'.repeat(64), accepted_at: at }))
  expect(f.profile.snapshot(f.accountId).basis).toEqual(expected)
  expect(f.profile.snapshot(f.accountId).pending_artifacts).toHaveLength(1)
  const event = { kind: 'retrospective' as const, artifact_id: artifactId, topic: 'python' }
  f.edit(() => f.profile.appendEvent(f.accountId, eventId, expected, event, at))
  expect(f.profile.snapshot(f.accountId).pending_artifacts).toEqual([])
  const before = f.sync.workspaceStatus(f.accountId).localSequence
  f.edit(() => f.profile.appendEvent(f.accountId, eventId, expected, event, at))
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
  expect(() => f.edit(() => f.profile.appendEvent(f.accountId, eventId, expected, { ...event, topic: 'other' }, at))).toThrow('用于不同事实')
})

test('stale source, missing targets and revoked authorization preserve accepted material and roll back event/blob/outbox together', async () => {
  const f = await fixture('replica', 'owner'); await f.activate(false)
  const expected = f.profile.snapshot(f.accountId).basis
  f.edit(() => f.profile.updateIdentity(f.accountId, { name: 'new input' }, expected))
  expect(() => f.edit(() => f.profile.preserveArtifact(f.accountId, crypto.randomUUID(), expected, { kind: 'retrospective', topic: 'python', topic_name: 'Python', text: 'old result', session_ids: [], session_count: 0 }, { input_manifest_hash: 'b'.repeat(64), accepted_at: at }))).toThrow('已变化')
  const current = f.profile.snapshot(f.accountId).basis, before = f.sync.workspaceStatus(f.accountId).localSequence, blobs = f.database.query('SELECT 1 FROM sync_blobs').all().length
  expect(() => f.edit(() => f.profile.appendEvent(f.accountId, crypto.randomUUID(), current, { kind: 'feedback', fact_id: factId, verdict: 'accurate' }, at))).toThrow('不能完整投影')
  expect(f.database.query('SELECT 1 FROM profile_events').all()).toEqual([])
  expect(f.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(blobs)
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
  f.revoke()
  expect(() => f.edit(() => f.profile.updateIdentity(f.accountId, { name: 'must fail' }, current))).toThrow('authorization')
  expect(f.profile.snapshot(f.accountId).profile.name).toBe('new input')
})

test('local view markers create no source changes and task fences permit only their own accepted writes', async () => {
  const f = await fixture('server', 'owner'); await f.activate(false)
  const before = f.sync.highWater(f.accountId), fence = f.profile.captureFence(f.accountId)
  f.edit(() => f.profile.viewed(f.accountId, { at, total_sessions: 0, topic_scores: {} }))
  expect(f.sync.highWater(f.accountId)).toBe(before)
  expect(f.profile.allowsFence(f.accountId, fence, 'task-a')).toBe(true)
  f.task('task-a'); f.edit(() => f.profile.updateIdentity(f.accountId, { name: 'task write' }, f.profile.snapshot(f.accountId).basis))
  expect(f.profile.allowsFence(f.accountId, fence, 'task-a')).toBe(true)
  expect(f.profile.allowsFence(f.accountId, fence, 'task-b')).toBe(false)
  f.task(null); f.edit(() => f.profile.updateIdentity(f.accountId, { name: 'user edit' }, f.profile.snapshot(f.accountId).basis))
  expect(f.profile.allowsFence(f.accountId, fence, 'task-a')).toBe(false)
})

test('missing event ancestors and immutable artifact replacement are rejected before committing any source or draft', async () => {
  const f = await fixture('replica', 'owner'); await f.activate(false)
  const expected = f.profile.snapshot(f.accountId).basis, id = crypto.randomUUID(), source = f.profile.sources.find(value => value.type === 'profile_event')!
  const before = f.sync.workspaceStatus(f.accountId).localSequence, blobs = f.database.query('SELECT 1 FROM sync_blobs').all().length
  expect(() => f.edit(() => f.sync.sourceTransaction(f.accountId, [{ type: 'profile_event', id }], () => {
    const content = encodeProfileEvent({ baseline_id: expected.baseline_id, actor: f.sync.info().instanceId, counter: '2', parents: [crypto.randomUUID()], occurred_at: at, event_type: 'feedback' }, { kind: 'feedback', fact_id: factId, verdict: 'accurate' }, (bytes, media) => f.blobs.put(f.accountId, bytes, media))
    source.write(f.database, f.accountId, id, content)
  }))).toThrow('合法祖先')
  expect(f.database.query('SELECT 1 FROM profile_events').all()).toEqual([])
  expect(f.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(blobs)
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
  const artifactId = crypto.randomUUID(), body = { kind: 'retrospective' as const, topic: 'python', topic_name: 'Python', text: '原来的成果', session_ids: [], session_count: 0 }, meta = { input_manifest_hash: 'b'.repeat(64), accepted_at: at }
  f.edit(() => f.profile.preserveArtifact(f.accountId, artifactId, expected, body, meta))
  const sourceSequence = f.sync.workspaceStatus(f.accountId).localSequence
  expect(() => f.edit(() => f.profile.preserveArtifact(f.accountId, artifactId, expected, { ...body, text: '不同的成果' }, meta))).toThrow('不可覆盖')
  expect(f.profile.snapshot(f.accountId).pending_artifacts[0]!.body).toEqual(body)
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(sourceSequence)
})

test('authorization lost after writing facts and drafts rolls back the complete source transaction', async () => {
  const f = await fixture('replica', 'owner'); await f.write('profile.json', JSON.stringify(legacy())); await f.activate()
  const expected = f.profile.snapshot(f.accountId).basis, before = f.sync.workspaceStatus(f.accountId).localSequence, blobs = f.database.query('SELECT 1 FROM sync_blobs').all().length
  f.revokeBeforeCommit()
  expect(() => f.edit(() => f.profile.appendEvent(f.accountId, crypto.randomUUID(), expected, { kind: 'feedback', fact_id: factId, verdict: 'inaccurate' }, at))).toThrow('changed before commit')
  expect(f.profile.snapshot(f.accountId).profile.weak_points[0]!.confidence).toBe(0.8)
  expect(f.database.query('SELECT 1 FROM profile_events').all()).toEqual([])
  expect(f.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(blobs)
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
})

function memoryTable(database: Database) {
  database.exec('CREATE TABLE memory_vectors(id INTEGER PRIMARY KEY,chunk_type TEXT NOT NULL,content TEXT NOT NULL,topic TEXT,session_id TEXT,metadata TEXT,embedding BLOB NOT NULL,user_id TEXT,created_at TEXT);')
}
test('migration preserves old accepted SQL memory text beyond the extraction cache without copying vectors or inventing historical stats', async () => {
  const f = await fixture('server', 'owner'); memoryTable(f.database)
  const embedding = new Uint8Array(new Float32Array([1, 0]).buffer), text = '已接受的旧洞察 🙂，原始提取已不在近期缓存内'
  f.database.query('INSERT INTO memory_vectors VALUES (1,?,?,?,?,?,?,?,?)').run('insight', text, 'python', 'older-session', JSON.stringify({ mode: 'topic_drill', source: 'observed' }), embedding, f.accountId, at)
  f.database.query('INSERT INTO memory_vectors VALUES (2,?,?,?,?,?,?,?,?)').run('topic_chunk', '其他模块的派生索引', 'python', null, '{}', embedding, f.accountId, at)
  await expect(f.activate(false)).rejects.toThrow('显式允许')
  await f.activate()
  const source = [...f.profile.sources[0]!.list(f.database, f.accountId)].find(value => !['identity', 'selection'].includes(value.key.id))!
  const capsule = decodeProfileHistory(source.content, ref => f.blobs.read(f.accountId, ref))
  expect(capsule.legacy_memory_text).toEqual([expect.objectContaining({ chunk_type: 'insight', content: text, session_id: 'older-session', metadata: { mode: 'topic_drill', source: 'observed' }, created_at: at })])
  expect(capsule.unproven_sessions).toEqual(['older-session'])
  expect(capsule.profile.stats.total_sessions).toBe(0)
  expect(capsule.accepted_extractions).toEqual({})
  expect(JSON.stringify(capsule)).not.toContain('embedding')
  expect(f.database.query<{ chunk_type: string }, []>('SELECT chunk_type FROM memory_vectors').all()).toEqual([{ chunk_type: 'topic_chunk' }])
  const backup = f.database.query<{ backup_path: string }, []>("SELECT backup_path FROM source_migrations WHERE module='profile'").get()!.backup_path
  const original = new Database(join(backup, 'database.sqlite'), { readonly: true })
  try { expect(original.query<{ embedding: Uint8Array }, []>('SELECT embedding FROM memory_vectors WHERE id=1').get()!.embedding).toEqual(embedding) } finally { original.close() }
})

test('bad SQL memory encoding, unknown metadata and missing account ownership stop activation with original rows intact', async () => {
  const f = await fixture('server', 'owner'); memoryTable(f.database)
  const embedding = new Uint8Array([0, 0, 0, 0])
  f.database.query('INSERT INTO memory_vectors VALUES (1,?,?,?,?,?,?,?,?)').run('insight', '原文本', 'python', 'older', '{}', embedding, f.accountId, at)
  for (const mutate of [
    () => f.database.query('UPDATE memory_vectors SET metadata=?').run('{bad json'),
    () => f.database.query('UPDATE memory_vectors SET metadata=?').run(JSON.stringify({ api_key: 'synthetic-must-not-sync' })),
    () => f.database.exec("UPDATE memory_vectors SET metadata='{}',content=CAST(X'ff' AS TEXT)"),
    () => f.database.exec("UPDATE memory_vectors SET content='原文本',user_id=NULL"),
  ]) {
    mutate(); await expect(f.activate()).rejects.toThrow()
    expect(f.database.query('SELECT 1 FROM profile_baselines').all()).toEqual([])
    expect(f.database.query('SELECT 1 FROM memory_vectors').all()).toHaveLength(1)
    expect(f.database.query('SELECT 1 FROM source_migrations').all()).toEqual([])
  }
})

test('changed SQL memory during staging and tampered memory backup are rejected before deleting old vectors or publishing a baseline', async () => {
  for (const change of ['writer', 'backup'] as const) {
    const f = await fixture('server', `owner-${change}`); memoryTable(f.database)
    f.database.query('INSERT INTO memory_vectors VALUES (1,?,?,?,?,?,?,?,?)').run('insight', '原来的已接受文本', 'python', 'older', '{}', new Uint8Array([0, 0, 0, 0]), f.accountId, at)
    const original = f.profile.stageLegacy.bind(f.profile)
    if (change === 'writer') {
      f.profile.stageLegacy = (...args) => { const result = original(...args); f.database.query('UPDATE memory_vectors SET content=?').run('并发旧 writer 新文本'); return result }
      await expect(f.activate()).rejects.toThrow('旧 writer')
    } else {
      f.profile.stageLegacy = (...args) => { original(...args); throw new Error('synthetic interrupted stage') }
      await expect(f.activate()).rejects.toThrow('synthetic interrupted stage')
      f.profile.stageLegacy = original
      const path = f.database.query<{ backup_path: string }, []>("SELECT backup_path FROM source_migration_runs WHERE module='profile'").get()!.backup_path
      const backup = new Database(join(path, 'database.sqlite'))
      try { backup.query('UPDATE memory_vectors SET content=?').run('被篡改的已接受文本') } finally { backup.close() }
      await expect(f.activate()).rejects.toThrow('已接受记忆文本与清单不一致')
    }
    expect(f.database.query('SELECT 1 FROM memory_vectors').all()).toHaveLength(1)
    expect(f.database.query('SELECT 1 FROM source_migrations').all()).toEqual([])
    expect(f.profile.sources.flatMap(source => [...source.list(f.database, f.accountId)])).toEqual([])
    expect(f.sync.highWater(f.accountId)).toBe('0')
  }
})

test('memory inputs are a rebuildable text projection; local viewing and identity edits do not create index inputs or another source', async () => {
  const f = await fixture('server', 'owner'); await f.write('profile.json', JSON.stringify(legacy())); await f.activate()
  const original = f.profile.memorySource(f.accountId), before = f.sync.highWater(f.accountId)
  expect(original.entries).toEqual([expect.objectContaining({ chunkType: 'weak_point', content: '跨领域合成规律', createdAt: '', metadata: { source: 'consolidated' } })])
  f.edit(() => f.profile.viewed(f.accountId, { at, total_sessions: 0, topic_scores: {} }))
  expect(f.profile.memorySource(f.accountId).source_hash).toBe(original.source_hash)
  expect(f.sync.highWater(f.accountId)).toBe(before)
  f.edit(() => f.profile.updateIdentity(f.accountId, { name: '更新姓名', target_role: '更新岗位' }, f.profile.snapshot(f.accountId).basis))
  expect(f.profile.memorySource(f.accountId).source_hash).toBe(original.source_hash)
  expect(f.profile.memorySource(f.accountId).basis).not.toEqual(original.basis)
  for (let index = 0; index < 2; index++) f.edit(() => f.profile.appendEvent(f.accountId, crypto.randomUUID(), f.profile.snapshot(f.accountId).basis, { kind: 'feedback', fact_id: factId, verdict: 'inaccurate' }, at))
  expect(f.profile.memorySource(f.accountId).entries).toEqual([])
  expect(f.profile.memorySource(f.accountId).source_hash).not.toBe(original.source_hash)
})

test('accepted review memory is not indexed before its fact event; reading memory does not replay facts, call models or mutate the manifest', async () => {
  const f = await fixture('replica', 'owner'); await f.activate(false)
  const expected = f.profile.snapshot(f.accountId).basis, id = crypto.randomUUID(), sourceHash = 'b'.repeat(64)
  const artifact = { kind: 'review' as const, session: { session_id: 'review-session', source_hash: sourceHash, mode: 'topic_drill' as const, topic: 'python', answer_count: 1, average: 7, dimensions: {}, mastery: { score: 70, coverage: 1, notes: '' } }, extraction: { session_summary: '已经接受的摘要', weak_points: [], strong_points: [], behavior_signals: [] }, memory: [{ chunkType: 'session_summary' as const, content: '已经接受的摘要', topic: 'python' }] }
  f.edit(() => f.profile.preserveArtifact(f.accountId, id, expected, artifact, { input_manifest_hash: sourceHash, accepted_at: at }))
  expect(f.profile.memorySource(f.accountId).entries).toEqual([])
  f.edit(() => f.profile.appendEvent(f.accountId, crypto.randomUUID(), expected, { kind: 'review', artifact_id: id, session_id: 'review-session', source_hash: sourceHash, weak_actions: [], strong_actions: [], reviewed_actions: [] }, at))
  const before = f.sync.workspaceStatus(f.accountId).localSequence, first = f.profile.memorySource(f.accountId)
  expect(first.entries).toEqual([{ source_id: `artifact/${id}/0`, chunkType: 'session_summary', content: '已经接受的摘要', topic: 'python', sessionId: 'review-session', createdAt: at }])
  first.entries[0]!.content = '局部读缓存变动'
  expect(f.profile.memorySource(f.accountId).entries[0]!.content).toBe('已经接受的摘要')
  expect(f.profile.snapshot(f.accountId).profile.stats.total_sessions).toBe(1)
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
})

function reviewArtifact(sessionId: string, sourceHash = 'b'.repeat(64)) {
  return { kind: 'review' as const, session: { session_id: sessionId, source_hash: sourceHash, mode: 'topic_drill' as const, topic: 'python', answer_count: 1, average: 7, dimensions: {}, mastery: { score: 70, coverage: 1, notes: '' } }, extraction: { session_summary: '已接受的原成果', weak_points: [], strong_points: [], behavior_signals: [] }, memory: [] }
}

test('review lookup distinguishes historical evidence, unproven history, unapplied material and applied facts without mutating sources', async () => {
  const f = await fixture('server', 'owner'), profile = legacy()
  const historicalExtraction = { session_summary: '旧提取', weak_points: [], strong_points: [], behavior_signals: [] }
  Object.assign(profile, { session_extractions: { old: historicalExtraction } })
  f.database.exec("CREATE TABLE sessions(user_id TEXT,session_id TEXT,review TEXT,status TEXT);INSERT INTO sessions VALUES ('owner','old','review','done'),('owner','uncertain','review','done');")
  await f.write('profile.json', JSON.stringify(profile)); await f.activate()
  const before = f.sync.highWater(f.accountId)
  expect(f.profile.reviewState(f.accountId, 'old')).toEqual({ kind: 'historical', extraction: historicalExtraction })
  expect(f.profile.reviewState(f.accountId, 'uncertain')).toEqual({ kind: 'unproven' })
  expect(f.profile.reviewState(f.accountId, 'new')).toEqual({ kind: 'new' })
  expect(f.sync.highWater(f.accountId)).toBe(before)
  const expected = f.profile.snapshot(f.accountId).basis, id = crypto.randomUUID(), artifact = reviewArtifact('new')
  f.edit(() => f.profile.preserveArtifact(f.accountId, id, expected, artifact, { input_manifest_hash: 'b'.repeat(64), accepted_at: at }))
  expect(f.profile.reviewState(f.accountId, 'new')).toMatchObject({ kind: 'artifact', applied: false, artifact: { id, body: artifact } })
  expect(f.profile.artifact(f.accountId, id)!.body).toEqual(artifact)
  expect(f.profile.artifact(f.accountId, crypto.randomUUID())).toBeUndefined()
  f.edit(() => f.profile.appendEvent(f.accountId, crypto.randomUUID(), expected, { kind: 'review', artifact_id: id, session_id: 'new', source_hash: artifact.session.source_hash, weak_actions: [], strong_actions: [], reviewed_actions: [] }, at))
  expect(f.profile.reviewState(f.accountId, 'new')).toMatchObject({ kind: 'artifact', applied: true, artifact: { id } })
  expect(f.profile.snapshot(f.accountId).profile.stats.total_sessions).toBe(1)
})

test('multiple pending review materials require an explicit choice and never choose by acceptance time', async () => {
  const f = await fixture('replica', 'owner'); await f.activate(false)
  const expected = f.profile.snapshot(f.accountId).basis
  for (const acceptedAt of [at, '2026-12-08T00:00:00.000Z']) f.edit(() => f.profile.preserveArtifact(f.accountId, crypto.randomUUID(), expected, reviewArtifact('same-session'), { input_manifest_hash: 'b'.repeat(64), accepted_at: acceptedAt }))
  const before = f.sync.workspaceStatus(f.accountId).localSequence
  expect(() => f.profile.reviewState(f.accountId, 'same-session')).toThrow('先明确选择')
  expect(f.profile.snapshot(f.accountId).pending_artifacts).toHaveLength(2)
  expect(f.profile.snapshot(f.accountId).profile.stats.total_sessions).toBe(0)
  expect(f.sync.workspaceStatus(f.accountId).localSequence).toBe(before)
})

test('review artifacts transfer their original checkpoint to another account without depending on a live session or source files', async () => {
  const server = await fixture('server', 'cloud'), desktop = await fixture('replica', 'desktop')
  await server.activate(false); await desktop.activate(false)
  const synchronize = connection(server, desktop); await synchronize()
  const expected = desktop.profile.snapshot(desktop.accountId).basis
  const checkpoint = { meta: {}, questions: [{ id: 1, question: '原会话问题' }], transcript: [{ message_id: crypto.randomUUID(), parent_message_id: null, role: 'user' as const, content: '原回答' }], scores: [], weak_points: [], overall: {}, reference_answers: {}, review: '原复盘', resume_state: null }
  const source = desktop.edit(() => encodeSessionSource({ mode: 'topic_drill', topic: 'python', status: 'reviewed', created_at: at, updated_at: at, writer: { instance_id: desktop.sync.info().instanceId, generation: '1' } }, checkpoint, (bytes, media) => desktop.blobs.put(desktop.accountId, bytes, media)))
  const id = crypto.randomUUID(), artifact = reviewArtifact('original-session', source.blobs[0]!.hash)
  desktop.edit(() => desktop.profile.preserveArtifact(desktop.accountId, id, expected, artifact, { input_manifest_hash: source.blobs[0]!.hash, accepted_at: at, review_input: { session_id: 'original-session', revision: '3', source } }))
  await synchronize()
  const restored = server.profile.artifact(server.accountId, id)!
  expect(restored.body).toEqual(artifact)
  expect(decodeSessionSource(restored.meta.review_input!.source, ref => server.blobs.read(server.accountId, ref)).checkpoint).toEqual(checkpoint)
  expect(() => server.blobs.read('other-account', source.blobs[0]!)).toThrow('当前账户的附件不存在')
  const before = server.sync.highWater(server.accountId); await synchronize(); expect(server.sync.highWater(server.accountId)).toBe(before)
})
