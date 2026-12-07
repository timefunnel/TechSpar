import { afterEach, beforeEach, expect, test } from 'bun:test'
import { deletedSyncContent, SyncReplicaService } from '@techspar/core'
import type { SyncBinding } from '@techspar/core'
import { CLOUD_ACCOUNT, preferencesKey as key, ReplicaHarness, value } from './helpers/replica-harness.ts'

let h: ReplicaHarness
beforeEach(async () => { h = await ReplicaHarness.create() })
afterEach(async () => { await h.dispose() })
const original = () => value({ num_questions: 10, divergence: 3 })

async function makeConflict() {
  const s = h.open('server'), d = h.open('desktop')
  h.set(s, CLOUD_ACCOUNT, key, original()); h.bind(d); h.pull(d)
  h.set(d, 'local-user', key, value({ num_questions: 15, divergence: 3 }))
  h.set(s, CLOUD_ACCOUNT, key, value({ num_questions: 20, divergence: 3 }))
  await new SyncReplicaService('local-user', d, h.transport()).synchronize()
  return { s, d, conflict: d.conflicts('local-user')[0]! }
}

test('resolves a conflict with explicit CAS and distributes its resolved state', async () => {
  const { s, d, conflict } = await makeConflict()
  const state = d.resolutionState('local-user', key)
  d.queueResolution('local-user', { conflictIds: [conflict.conflict_id], content: conflict.local,
    expectedRevision: state.revision, expectedLocalSequence: state.localSequence })
  await new SyncReplicaService('local-user', d, h.transport()).synchronize()
  expect(h.read(s, CLOUD_ACCOUNT, key)?.payload).toEqual({ num_questions: 15, divergence: 3 })
  expect(d.pending('local-user')).toEqual({ edits: 0, conflicts: 0 })
  expect(s.conflicts(CLOUD_ACCOUNT)).toEqual([])
  const other = h.open('other')
  h.bind(other, 'other-local', crypto.randomUUID()); h.pull(other, 'other-local')
  expect(other.conflicts('other-local')).toEqual([])
  expect(h.read(other, 'other-local', key)).toEqual(h.read(s, CLOUD_ACCOUNT, key))
})

test('retains both a resolution draft and fresh conflict if the server changes before submission', async () => {
  const { s, d, conflict } = await makeConflict()
  const state = d.resolutionState('local-user', key)
  d.queueResolution('local-user', { conflictIds: [conflict.conflict_id], content: conflict.local,
    expectedRevision: state.revision, expectedLocalSequence: state.localSequence })
  const request = h.request(d)
  h.set(s, CLOUD_ACCOUNT, key, value({ num_questions: 12, divergence: 3 }))
  const response = s.push(h.principal, request)
  expect(response.receipts[0]?.status).toBe('conflict')
  d.acknowledge('local-user', response.receipts)
  expect(h.read(s, CLOUD_ACCOUNT, key)?.payload).toEqual({ num_questions: 12, divergence: 3 })
  expect(h.read(d, 'local-user', key)?.payload).toEqual({ num_questions: 15, divergence: 3 })
  expect(d.pending('local-user').edits).toBe(1)
})

test('local editing during the conflict dialog invalidates its earlier decision', async () => {
  const { d, conflict } = await makeConflict()
  const state = d.resolutionState('local-user', key)
  h.set(d, 'local-user', key, value({ num_questions: 16, divergence: 3 }))
  expect(() => d.queueResolution('local-user', { conflictIds: [conflict.conflict_id], content: conflict.local,
    expectedRevision: state.revision, expectedLocalSequence: state.localSequence })).toThrow('Local draft changed')
  expect(h.read(d, 'local-user', key)?.payload).toEqual({ num_questions: 16, divergence: 3 })
})

test('recovers an edited deleted source as an explicit new UUID, leaving the original tombstone intact', async () => {
  const s = h.open('server'), d = h.open('desktop')
  h.set(s, CLOUD_ACCOUNT, key, original()); h.bind(d); h.pull(d)
  h.set(d, 'local-user', key, value({ num_questions: 15, divergence: 3 }))
  h.set(s, CLOUD_ACCOUNT, key, deletedSyncContent())
  await new SyncReplicaService('local-user', d, h.transport()).synchronize()
  const conflict = d.conflicts('local-user')[0]!, state = d.resolutionState('local-user', key)
  const copyKey = { ...key, id: crypto.randomUUID() }
  d.queueResolution('local-user', { conflictIds: [conflict.conflict_id], content: conflict.local,
    expectedRevision: state.revision, expectedLocalSequence: state.localSequence, copyKey })
  await new SyncReplicaService('local-user', d, h.transport()).synchronize()
  expect(h.read(s, CLOUD_ACCOUNT, key)).toBeNull()
  expect(h.read(d, 'local-user', key)).toBeNull()
  expect(h.read(s, CLOUD_ACCOUNT, copyKey)).toEqual(conflict.local)
  expect(d.pending('local-user')).toEqual({ edits: 0, conflicts: 0 })
})

test('a lost conflict response discovered in changes clears the original outbox safely', () => {
  const s = h.open('server'), d = h.open('desktop')
  h.set(s, CLOUD_ACCOUNT, key, original()); h.bind(d); h.pull(d)
  h.set(d, 'local-user', key, value({ num_questions: 15, divergence: 3 }))
  const request = h.request(d)
  h.set(s, CLOUD_ACCOUNT, key, value({ num_questions: 20, divergence: 3 }))
  const response = s.push(h.principal, request)
  h.pull(d)
  expect(d.pending('local-user')).toEqual({ edits: 1, conflicts: 1 })
  expect(d.database.query('SELECT 1 FROM sync_outbox').all()).toEqual([])
  d.acknowledge('local-user', response.receipts)
  expect(h.read(d, 'local-user', key)?.payload).toEqual({ num_questions: 15, divergence: 3 })
})

test('initial alignment retains different local content as a conflict, rather than adopting the newest baseline', async () => {
  const s = h.open('server'), d = h.open('desktop')
  h.set(s, CLOUD_ACCOUNT, key, value({ num_questions: 20, divergence: 3 }))
  h.set(d, 'local-user', key, value({ num_questions: 15, divergence: 3 }))
  const info = s.info()
  const binding: SyncBinding = { localAccountId: 'local-user', cloudAccountId: CLOUD_ACCOUNT, origin: 'https://sync.example.test',
    serverInstanceId: info.instanceId, deviceId: h.deviceId, epoch: info.epoch, generation: '1', cursor: '0' }
  d.stageBootstrap(binding, s.snapshot(h.principal, info.epoch))
  expect(h.read(d, 'local-user', key)?.payload).toEqual({ num_questions: 15, divergence: 3 })
  expect(() => h.set(d, 'local-user', key, original())).toThrow('paused')
  d.activateBootstrap('local-user')
  await new SyncReplicaService('local-user', d, h.transport()).synchronize()
  expect(d.pending('local-user')).toEqual({ edits: 1, conflicts: 1 })
  expect(h.read(s, CLOUD_ACCOUNT, key)?.payload).toEqual({ num_questions: 20, divergence: 3 })
})

test('cancelled or replayed staging leaves the original source unchanged', () => {
  const s = h.open('server'), d = h.open('desktop')
  h.set(s, CLOUD_ACCOUNT, key, original())
  h.set(d, 'local-user', key, value({ num_questions: 15, divergence: 3 }))
  const binding = h.bind(d), page = s.snapshot(h.principal, binding.epoch)
  d.stageBootstrap(binding, page); d.stageBootstrap(binding, page)
  expect(() => d.stageBootstrap(binding, { ...page, cursor: '99' })).toThrow('baseline changed')
  d.cancelBootstrap('local-user')
  expect(h.read(d, 'local-user', key)?.payload).toEqual({ num_questions: 15, divergence: 3 })
  h.set(d, 'local-user', key, original())
})

test('activation failure rolls back source and baseline together and leaves staging available', () => {
  const s = h.open('server'), d = h.open('desktop')
  h.set(s, CLOUD_ACCOUNT, key, original())
  const binding = h.bind(d), page = s.snapshot(h.principal, binding.epoch)
  d.stageBootstrap(binding, page)
  h.adapters[0]!.validateReferences = () => { throw new Error('attachment missing at activation') }
  expect(() => d.activateBootstrap('local-user')).toThrow('attachment missing')
  expect(h.read(d, 'local-user', key)).toBeNull()
  expect(d.binding('local-user')?.cursor).toBe('0')
  expect(() => h.set(d, 'local-user', key, original())).toThrow('paused')
  delete h.adapters[0]!.validateReferences
  d.activateBootstrap('local-user')
  expect(h.read(d, 'local-user', key)).toEqual(original())
  expect(d.binding('local-user')?.cursor).toBe(page.cursor)
})

test('reset quarantines immutable old operations and does not recreate a source missing from the restored snapshot', () => {
  const s = h.open('server'), d = h.open('desktop')
  h.set(s, CLOUD_ACCOUNT, key, original()); h.bind(d); h.pull(d)
  h.set(d, 'local-user', key, value({ num_questions: 15, divergence: 3 }))
  const old = h.request(d)
  const epoch = crypto.randomUUID()
  s.database.exec('DELETE FROM fixture_source; DELETE FROM sync_entity_versions; DELETE FROM sync_changes;')
  s.database.query('UPDATE sync_host_state SET value=? WHERE key=?').run(epoch, 'epoch')
  const target = { ...d.binding('local-user')!, epoch, generation: '2', cursor: '0' }
  d.stageBootstrap(target, s.snapshot(h.principal, epoch))
  d.activateBootstrap('local-user')
  expect(d.prepare('local-user', 100)).toEqual([])
  expect(h.read(d, 'local-user', key)?.payload).toEqual({ num_questions: 15, divergence: 3 })
  expect(d.recoveryItems('local-user')).toHaveLength(2)
  const stored = d.recoveryItems('local-user').find(item => item.identity.startsWith('op:'))!.content as { operation: string }
  expect(JSON.parse(stored.operation).op_id).toBe(old.operations[0]!.op_id)
  expect(d.binding('local-user')?.generation).toBe('2')
})
