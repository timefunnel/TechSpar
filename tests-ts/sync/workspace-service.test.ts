import { afterEach, expect, test } from 'bun:test'
import { SyncWorkspaceService, type SyncSnapshotTransport, type SyncTransport } from '@techspar/core'
import { ReplicaHarness, CLOUD_ACCOUNT, value } from './helpers/replica-harness.ts'

const cleanup: ReplicaHarness[] = []
afterEach(async () => { for (const fixture of cleanup.splice(0)) await fixture.dispose() })
async function fixture() {
  const h = await ReplicaHarness.create(); cleanup.push(h)
  const server = h.open('server'), desktop = h.open('desktop'), info = server.info()
  const identity = { localAccountId: 'local-user', cloudAccountId: CLOUD_ACCOUNT, deviceId: h.deviceId, serverInstanceId: info.instanceId,
    origin: 'https://sync.example.test', epoch: info.epoch, generation: '1' }
  const transport: SyncTransport & SyncSnapshotTransport = { ...h.transport(),
    snapshot: async (id, offset) => server.snapshot(h.principal, info.epoch, id, offset), async ensureSnapshotAttachments() {} }
  return { h, server, desktop, identity, transport }
}
test('initial alignment resumes the persisted snapshot after a host restart and preserves both distinct workspaces', async () => {
  const f = await fixture()
  for (let i = 0; i < 150; i++) f.h.set(f.server, CLOUD_ACCOUNT, { type: 'knowledge_document', id: `remote-${i}` }, value({ text: `remote ${i}` }))
  f.h.set(f.desktop, 'local-user', { type: 'knowledge_document', id: 'local-only' }, value({ text: '离线原稿' }))
  let snapshots = 0, backups = 0
  const interrupted = { ...f.transport, snapshot: async (id?: string, offset?: number) => {
    snapshots++; if (snapshots === 2) throw new TypeError('synthetic network disconnected')
    return f.transport.snapshot(id, offset)
  } }
  const first = new SyncWorkspaceService(f.desktop, () => interrupted, async () => { backups++ })
  await expect(first.synchronize(f.identity)).rejects.toThrow('disconnected')
  expect(first.status('local-user')).toMatchObject({ phase: 'aligning', alignment: { nextOffset: 100, complete: false } })
  expect(() => f.h.set(f.desktop, 'local-user', { type: 'knowledge_document', id: 'late' }, value({ text: '暂停时的编辑' }))).toThrow('paused')
  f.h.closeDatabase(f.desktop)
  const reopened = f.h.open('desktop'), offsets: number[] = []
  const resumed = new SyncWorkspaceService(reopened, () => ({ ...f.transport, snapshot: async (id, offset) => {
    offsets.push(offset!); return f.transport.snapshot(id, offset)
  } }), async () => { backups++ })
  expect(await resumed.synchronize(f.identity)).toMatchObject({ phase: 'bound', edits: 0, conflicts: 0 })
  expect(offsets).toEqual([100]); expect(backups).toBe(1)
  expect(f.h.read(reopened, 'local-user', { type: 'knowledge_document', id: 'remote-149' })).toEqual(value({ text: 'remote 149' }))
  expect(f.h.read(f.server, CLOUD_ACCOUNT, { type: 'knowledge_document', id: 'local-only' })).toEqual(value({ text: '离线原稿' }))
})
test('cancelling during snapshot download discards the late page, releases editing and preserves the original source', async () => {
  const f = await fixture(), key = { type: 'knowledge_document' as const, id: 'shared' }
  f.h.set(f.desktop, 'local-user', key, value({ text: '本地原稿' })); f.h.set(f.server, CLOUD_ACCOUNT, key, value({ text: '远端原稿' }))
  let finish!: () => void, entered!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  const service = new SyncWorkspaceService(f.desktop, () => ({ ...f.transport, snapshot: async () => {
    entered(); await new Promise<void>(resolve => { finish = resolve }); return f.transport.snapshot()
  } }), async () => {})
  const operation = service.synchronize(f.identity).then(() => undefined, error => error)
  await waiting; service.cancelAlignment('local-user'); finish(); expect((await operation).message).toContain('取消')
  expect(f.desktop.bootstrapState('local-user')).toBeUndefined(); expect(f.desktop.binding('local-user')).toBeUndefined()
  expect(f.h.read(f.desktop, 'local-user', key)).toEqual(value({ text: '本地原稿' }))
  f.h.set(f.desktop, 'local-user', key, value({ text: '取消后继续编辑' }))
})
test('identity changes and restored server epochs fail before local source or outbox application', async () => {
  const f = await fixture()
  const service = new SyncWorkspaceService(f.desktop, () => f.transport, async () => {})
  await service.synchronize(f.identity)
  const key = { type: 'knowledge_document' as const, id: 'retained' }
  f.h.set(f.desktop, 'local-user', key, value({ text: '待传原稿' }))
  await expect(service.synchronize({ ...f.identity, cloudAccountId: 'another-cloud' })).rejects.toThrow('绑定已变化')
  const changed = new SyncWorkspaceService(f.desktop, () => ({ ...f.transport, capabilities: async () => ({ ...f.server.info(), epoch: crypto.randomUUID() }) }), async () => {})
  await expect(changed.synchronize(f.identity)).rejects.toThrow('基线已变化')
  expect(f.desktop.pending('local-user')).toEqual({ edits: 1, conflicts: 0 })
  expect(f.h.read(f.desktop, 'local-user', key)).toEqual(value({ text: '待传原稿' }))
})
test('concurrent requests share one run and an in-flight binding change prevents the pull page from committing', async () => {
  const f = await fixture(); f.desktop.bind({ ...f.identity, cursor: '0' })
  let finish!: () => void, entered!: () => void, pulls = 0
  const waiting = new Promise<void>(resolve => { entered = resolve })
  const service = new SyncWorkspaceService(f.desktop, () => ({ ...f.transport, changes: async (binding, highWater) => {
    pulls++; entered(); await new Promise<void>(resolve => { finish = resolve }); return f.transport.changes(binding, highWater)
  } }), async () => {})
  const first = service.synchronize(f.identity), second = service.synchronize(f.identity)
  expect(first).toBe(second)
  const rejected = first.then(() => undefined, error => error)
  await waiting
  f.desktop.database.query('UPDATE sync_bindings SET device_id=? WHERE local_account=?').run(crypto.randomUUID(), 'local-user')
  finish(); expect((await rejected).message).toContain('绑定已变化')
  expect(pulls).toBe(1); expect(f.desktop.binding('local-user')?.cursor).toBe('0')
})
test('an expired snapshot remains staged until an explicit cancellation starts a fresh baseline', async () => {
  const f = await fixture()
  for (let i = 0; i < 110; i++) f.h.set(f.server, CLOUD_ACCOUNT, { type: 'knowledge_document', id: `remote-${i}` }, value({ text: `remote ${i}` }))
  const first = f.server.snapshot(f.h.principal, f.identity.epoch)
  f.desktop.stageBootstrap({ ...f.identity, cursor: '0' }, first)
  f.server.database.query('UPDATE sync_snapshots SET expires_at=0').run()
  const service = new SyncWorkspaceService(f.desktop, () => f.transport, async () => {})
  await expect(service.synchronize(f.identity)).rejects.toThrow('expired')
  expect(service.status('local-user')).toMatchObject({ phase: 'aligning', alignment: { snapshotId: first.snapshot_id, nextOffset: 100 } })
  service.cancelAlignment('local-user')
  expect(await service.synchronize(f.identity)).toMatchObject({ phase: 'bound', edits: 0 })
})
