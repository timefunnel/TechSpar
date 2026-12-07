import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { BunProfileMemoryIndexRepository, BunProfileSourceRepository, BunSyncBlobRepository, BunSyncRepository, BunUserRepository } from '@techspar/db'
import { AsyncSourceMutationScope, decodeLegacyProfile } from '@techspar/platform'
import { defaultProfile, ProfileMemoryIndexService } from '@techspar/core'

const databases: Database[] = []
afterEach(() => { for (const database of databases.splice(0)) database.close() })
const account = 'owner', at = '2026-12-07T00:00:00.000Z', configuration = 'a'.repeat(64)
async function fixture() {
  const database = new Database(':memory:'); databases.push(database)
  const users = new BunUserRepository(database, 'owner@example.test'); users.initialize()
  await users.create({ id: account, email: 'owner@example.test', password: 'unused', name: '合成索引账户' })
  const scope = new AsyncSourceMutationScope(id => users.authorizationVersion(id))
  const blobs: BunSyncBlobRepository = new BunSyncBlobRepository(database, { accountByteLimit: 100 * 1024 * 1024, serverEpoch: () => sync.info().epoch, authorizeSource: id => scope.permits(id), authorizeDevice: () => true })
  const profile: BunProfileSourceRepository = new BunProfileSourceRepository(database, blobs, { run: (user, keys, action) => sync.sourceTransaction(user, keys, action) }, () => sync.info().instanceId)
  const sync: BunSyncRepository = new BunSyncRepository(database, profile.sources, { mode: 'replica', authorizeSource: id => scope.permits(id), validateAttachment: (id, ref) => blobs.requireReference(id, ref) })
  // This fixture starts with an empty activated synthetic source; stopped-writer migration is tested separately.
  database.query('INSERT INTO source_migrations VALUES (?,?,?,?,?)').run('profile', 1, '{}', '', at)
  const edit = <T>(action: () => T) => scope.run({ accountId: account, authVersion: 0, expiresAt: Date.now() + 600000, guard: () => true }, action)
  const old = defaultProfile(); old.weak_points.push({ point: '合成跨领域规律', source: 'consolidated', confidence: 0.4 })
  edit(() => { const history = decodeLegacyProfile(new TextEncoder().encode(JSON.stringify(old)), account, []).capsule, id = profile.appendHistory(account, history); profile.chooseBaseline(account, id, profile.snapshot(account).basis) })
  const index = new BunProfileMemoryIndexRepository(database, { current: id => profile.memorySource(id), authorize: id => scope.permits(id) })
  const source = () => profile.memorySource(account)
  const indexed = () => source().entries.map(entry => ({ ...entry, embedding: new Float32Array([1, 0]) }))
  return { database, users, scope, profile, sync, index, source, indexed, edit }
}

test('profile index records a full source/configuration signature and actual dimension without creating any source edits', async () => {
  const f = await fixture(), source = f.source(), sequence = f.sync.workspaceStatus(account).localSequence
  expect(f.edit(() => f.index.status(account, source.source_hash, configuration))).toMatchObject({ status: 'missing' })
  expect(() => f.edit(() => f.index.read(account, source.source_hash, configuration))).toThrow('未就绪')
  const fence = f.edit(() => f.index.begin(account, source.source_hash, configuration))
  expect(f.edit(() => f.index.status(account, source.source_hash, configuration))).toMatchObject({ status: 'building' })
  f.edit(() => f.index.finish(account, fence, f.indexed()))
  expect(f.edit(() => f.index.status(account, source.source_hash, configuration))).toEqual({ status: 'ready', source_hash: source.source_hash, configuration_hash: configuration, index_version: 1, dimension: 2, entry_count: 1, error: null })
  expect(f.edit(() => f.index.read(account, source.source_hash, configuration))[0]!.embedding).toEqual(new Float32Array([1, 0]))
  expect(f.sync.workspaceStatus(account).localSequence).toBe(sequence)
})

test('source edits while embedding is pending reject old vectors and even an old requested hash cannot report ready', async () => {
  const f = await fixture(), source = f.source(), fence = f.edit(() => f.index.begin(account, source.source_hash, configuration)), entries = f.indexed()
  const point = f.profile.snapshot(account).profile.weak_points[0]!
  f.edit(() => f.profile.appendEvent(account, crypto.randomUUID(), f.profile.snapshot(account).basis, { kind: 'feedback', fact_id: String(point.fact_id), verdict: 'inaccurate' }, at))
  expect(f.source().entries).toEqual([])
  expect(() => f.edit(() => f.index.finish(account, fence, entries))).toThrow('代际已变化')
  expect(f.edit(() => f.index.status(account, source.source_hash, configuration))).toMatchObject({ status: 'stale' })
  expect(f.database.query('SELECT 1 FROM profile_memory_index_entries').all()).toEqual([])
})

test('configuration invalidation and a replacement worker fence cannot accept an earlier result or overwrite the new job failure', async () => {
  const f = await fixture(), source = f.source(), first = f.edit(() => f.index.begin(account, source.source_hash, configuration))
  f.edit(() => f.index.invalidate(account))
  const second = f.edit(() => f.index.begin(account, source.source_hash, 'b'.repeat(64)))
  expect(() => f.edit(() => f.index.finish(account, first, f.indexed()))).toThrow('代际已变化')
  expect(f.index.fail(account, first, 'older job must not change new state')).toBe(false)
  f.edit(() => f.index.finish(account, second, f.indexed()))
  expect(f.edit(() => f.index.status(account, source.source_hash, configuration)).status).toBe('stale')
  expect(f.edit(() => f.index.status(account, source.source_hash, 'b'.repeat(64))).status).toBe('ready')
})

test('wrong text, missing/nonfinite vectors and an insert failure never publish a partial index', async () => {
  const f = await fixture(), source = f.source(), first = f.edit(() => f.index.begin(account, source.source_hash, configuration))
  for (const entries of [[], [{ ...f.indexed()[0]!, content: '伪造另一份文本' }], [{ ...f.indexed()[0]!, embedding: new Float32Array([NaN, 0]) }]]) expect(() => f.edit(() => f.index.finish(account, first, entries))).toThrow()
  expect(f.database.query('SELECT 1 FROM profile_memory_index_entries').all()).toEqual([])
  f.edit(() => f.index.finish(account, first, f.indexed()))
  const previous = f.database.query('SELECT * FROM profile_memory_index_entries').all()
  const second = f.edit(() => f.index.begin(account, source.source_hash, configuration))
  f.database.exec("CREATE TRIGGER fail_profile_index BEFORE INSERT ON profile_memory_index_entries BEGIN SELECT RAISE(ABORT,'synthetic index insert failure'); END")
  expect(() => f.edit(() => f.index.finish(account, second, f.indexed()))).toThrow('synthetic index insert failure')
  expect(f.database.query('SELECT * FROM profile_memory_index_entries').all()).toEqual(previous)
  expect(f.index.fail(account, second, 'synthetic index insert failure')).toBe(true)
  expect(f.edit(() => f.index.status(account, source.source_hash, configuration))).toMatchObject({ status: 'error', error: 'synthetic index insert failure' })
})

test('revocation refuses publication and reads, while an already-owned failed job can record its local failure', async () => {
  const f = await fixture(), source = f.source(), fence = f.edit(() => f.index.begin(account, source.source_hash, configuration))
  f.database.query('UPDATE users SET auth_version=auth_version+1 WHERE id=?').run(account)
  expect(() => f.edit(() => f.index.finish(account, fence, f.indexed()))).toThrow('授权已失效')
  expect(() => f.edit(() => f.index.read(account, source.source_hash, configuration))).toThrow('授权已失效')
  expect(f.index.fail(account, fence, '已取消的索引任务')).toBe(true)
  expect(f.database.query('SELECT 1 FROM profile_memory_index_entries').all()).toEqual([])
  expect(f.profile.snapshot(account).profile.weak_points).toHaveLength(1)
})

test('corrupt payloads and vector bytes cannot be returned as valid memories under a ready receipt', async () => {
  const f = await fixture(), source = f.source(), fence = f.edit(() => f.index.begin(account, source.source_hash, configuration))
  f.edit(() => f.index.finish(account, fence, f.indexed()))
  const original = f.database.query<{ payload: string; embedding: Uint8Array }, []>('SELECT payload,embedding FROM profile_memory_index_entries').get()!
  f.database.query('UPDATE profile_memory_index_entries SET payload=?').run(JSON.stringify({ ...source.entries[0], content: '损坏的索引正文' }))
  expect(() => f.edit(() => f.index.read(account, source.source_hash, configuration))).toThrow('已损坏')
  f.database.query('UPDATE profile_memory_index_entries SET payload=?,embedding=?').run(original.payload, new Uint8Array([1]))
  expect(() => f.edit(() => f.index.read(account, source.source_hash, configuration))).toThrow('已损坏')
  f.database.query('UPDATE profile_memory_index_entries SET embedding=?').run(new Uint8Array(new Float32Array([NaN, 0]).buffer))
  expect(() => f.edit(() => f.index.read(account, source.source_hash, configuration))).toThrow('无效向量')
  expect(f.edit(() => f.index.status(account, source.source_hash, configuration))).toMatchObject({ status: 'error', error: '本机画像索引含无效向量' })
  expect(f.profile.snapshot(account).profile.weak_points).toHaveLength(1)
})

test('explicit rebuild uses the caller signal, accepts real vectors and subsequent source reads make no embedding calls', async () => {
  const f = await fixture(), controller = new AbortController(); let calls = 0
  const service = new ProfileMemoryIndexService(f.profile, f.index, { async signature() { return configuration }, async embed(context, texts) { expect(context.signal).toBe(controller.signal); calls++; return texts.map(() => new Float32Array([1, 0])) }, reset() {} })
  const context = { userId: account, requestId: 'explicit-index', signal: controller.signal }
  expect(await f.edit(() => service.rebuild(context))).toMatchObject({ status: 'ready', entry_count: 1, dimension: 2 })
  expect(await f.edit(() => service.memories(context))).toHaveLength(1)
  expect(await f.edit(() => service.status(context))).toMatchObject({ status: 'ready' })
  expect(calls).toBe(1)
})

test('a model configuration change during an explicit rebuild preserves source text and does not automatically retry embedding', async () => {
  const f = await fixture(); let model = configuration, calls = 0
  const source = f.source()
  const service = new ProfileMemoryIndexService(f.profile, f.index, { async signature() { return model }, async embed(_context, texts) { calls++; model = 'b'.repeat(64); return texts.map(() => new Float32Array([1, 0])) }, reset() {} })
  const context = { userId: account, requestId: 'changed-model', signal: new AbortController().signal }
  await expect(f.edit(() => service.rebuild(context))).rejects.toThrow('模型配置已改变')
  expect(calls).toBe(1)
  expect(f.database.query('SELECT 1 FROM profile_memory_index_entries').all()).toEqual([])
  expect(f.source()).toEqual(source)
})

test('failure bookkeeping errors are explicit and never turn an unsuccessful rebuild into ready', async () => {
  const f = await fixture()
  const service = new ProfileMemoryIndexService(f.profile, f.index, { async signature() { return configuration }, async embed() { throw new Error('synthetic model outage') }, reset() {} })
  f.database.exec("CREATE TRIGGER fail_index_error_state BEFORE UPDATE ON profile_memory_index_state WHEN NEW.content LIKE '%\"status\":\"error\"%' BEGIN SELECT RAISE(ABORT,'synthetic failure-record outage'); END")
  await expect(f.edit(() => service.rebuild({ userId: account, requestId: 'failed-index', signal: new AbortController().signal }))).rejects.toThrow('失败状态登记出错')
  expect(f.database.query('SELECT 1 FROM profile_memory_index_entries').all()).toEqual([])
  expect(f.edit(() => f.index.status(account, f.source().source_hash, configuration)).status).toBe('building')
})

test('a replaced index job explicitly reports loss of ownership without changing the newer job status', async () => {
  const f = await fixture()
  const service = new ProfileMemoryIndexService(f.profile, f.index, { async signature() { return configuration }, async embed(_context, texts) { f.index.begin(account, f.source().source_hash, configuration); return texts.map(() => new Float32Array([1, 0])) }, reset() {} })
  await expect(f.edit(() => service.rebuild({ userId: account, requestId: 'superseded-index', signal: new AbortController().signal }))).rejects.toThrow('未修改新索引任务状态')
  expect(f.edit(() => f.index.status(account, f.source().source_hash, configuration)).status).toBe('building')
  expect(f.database.query('SELECT 1 FROM profile_memory_index_entries').all()).toEqual([])
})

test('explicit rebuild can replace corrupt local cache metadata without changing the accepted source', async () => {
  const f = await fixture(), source = f.source(), fence = f.edit(() => f.index.begin(account, source.source_hash, configuration))
  f.edit(() => f.index.finish(account, fence, f.indexed()))
  f.database.query('UPDATE profile_memory_index_state SET content=?').run('{bad cache metadata')
  expect(() => f.edit(() => f.index.status(account, source.source_hash, configuration))).toThrow('元数据损坏')
  const service = new ProfileMemoryIndexService(f.profile, f.index, { async signature() { return configuration }, async embed(_context, texts) { return texts.map(() => new Float32Array([1, 0])) }, reset() {} })
  expect(await f.edit(() => service.rebuild({ userId: account, requestId: 'explicit-cache-rebuild', signal: new AbortController().signal }))).toMatchObject({ status: 'ready' })
  expect(f.source()).toEqual(source)
})
