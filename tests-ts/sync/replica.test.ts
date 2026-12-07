import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { deletedSyncContent, SyncReplicaService } from '@techspar/core'
import type { SyncEntityKey } from '@techspar/contracts'
import { CLOUD_ACCOUNT, preferencesKey as key, ReplicaHarness, value } from './helpers/replica-harness.ts'

let h: ReplicaHarness
beforeEach(async () => { h = await ReplicaHarness.create() })
afterEach(async () => { await h.dispose() })
const initial = () => value({ num_questions: 10, divergence: 3 })

describe('transactional replication with real SQLite sources', () => {
  test('rolls back source and draft together when local save fails', () => {
    const d = h.open('desktop')
    expect(() => d.sourceTransaction('local-user', [key], () => {
      h.adapters[0]!.write(d.database, 'local-user', key.id, initial())
      throw new Error('injected interruption before journal')
    })).toThrow('injected interruption')
    expect(h.read(d, 'local-user', key)).toBeNull()
    expect(d.pending('local-user')).toEqual({ edits: 0, conflicts: 0 })
  })

  test('persists a saved source and its queued operation after the database is reopened', () => {
    h.open('server')
    const d = h.open('desktop')
    h.bind(d)
    h.set(d, 'local-user', key, initial())
    const prepared = h.request(d)
    h.closeDatabase(d)
    const reopened = h.open('desktop')
    expect(h.read(reopened, 'local-user', key)).toEqual(initial())
    expect(h.request(reopened)).toEqual(prepared)
  })

  test('rejects asynchronous source transactions before executing their writes', () => {
    const d = h.open('desktop')
    expect(() => d.sourceTransaction('local-user', [key], async () => {
      h.adapters[0]!.write(d.database, 'local-user', key.id, initial())
    })).toThrow('must not await')
    expect(h.read(d, 'local-user', key)).toBeNull()
  })

  test('retries a committed transaction with the same terminal receipts even after later server edits', () => {
    const s = h.open('server'), d = h.open('desktop')
    h.bind(d)
    h.set(d, 'local-user', key, initial())
    const request = h.request(d)
    const response = s.push(h.principal, request)
    const water = s.highWater(CLOUD_ACCOUNT)
    h.set(s, CLOUD_ACCOUNT, key, value({ num_questions: 15, divergence: 3 }))
    expect(s.push(h.principal, request)).toEqual(response)
    expect(BigInt(s.highWater(CLOUD_ACCOUNT))).toBe(BigInt(water) + 1n)
    expect(h.read(s, CLOUD_ACCOUNT, key)?.payload).toEqual({ num_questions: 15, divergence: 3 })
  })

  test('rejects changed group bodies and operation IDs moved into a different group', () => {
    const s = h.open('server'), d = h.open('desktop')
    h.bind(d); h.set(d, 'local-user', key, initial())
    const request = h.request(d)
    s.push(h.principal, request)
    expect(() => s.push(h.principal, { ...request, operations: [{ ...request.operations[0]!, content: value({ num_questions: 11, divergence: 3 }) }] })).toThrow('different content')
    expect(() => s.push(h.principal, { ...request, group_id: crypto.randomUUID() })).toThrow('different transaction group')
  })

  test('rolls back the entire server group when validation fails after one source was written', () => {
    const s = h.open('server'), d = h.open('desktop')
    h.bind(d); h.set(d, 'local-user', key, initial())
    const request = h.request(d)
    h.adapters[0]!.validateReferences = () => { throw new Error('injected reference failure') }
    expect(() => s.push(h.principal, request)).toThrow('injected reference failure')
    expect(h.read(s, CLOUD_ACCOUNT, key)).toBeNull()
    expect(s.highWater(CLOUD_ACCOUNT)).toBe('0')
    expect(s.database.query('SELECT 1 FROM sync_receipts').all()).toEqual([])
  })

  test('rechecks authorization immediately before commit and rolls back a late revocation', () => {
    const s = h.open('server'), d = h.open('desktop')
    h.bind(d); h.set(d, 'local-user', key, initial())
    const request = h.request(d)
    h.adapters[0]!.validateReferences = () => { h.authorized = false }
    expect(() => s.push(h.principal, request)).toThrow('Device authorization is no longer valid')
    expect(h.read(s, CLOUD_ACCOUNT, key)).toBeNull()
    expect(s.highWater(CLOUD_ACCOUNT)).toBe('0')
    expect(s.database.query('SELECT 1 FROM sync_receipts').all()).toEqual([])
  })

  test('retains a later edit while acknowledging an in-flight earlier edit', async () => {
    const s = h.open('server'), d = h.open('desktop')
    h.bind(d); h.set(d, 'local-user', key, initial())
    const first = h.request(d)
    h.set(d, 'local-user', key, value({ num_questions: 12, divergence: 3 }))
    d.acknowledge('local-user', s.push(h.principal, first).receipts)
    expect(d.pending('local-user').edits).toBe(1)
    expect(h.read(d, 'local-user', key)?.payload).toEqual({ num_questions: 12, divergence: 3 })
    await new SyncReplicaService('local-user', d, h.transport()).synchronize()
    expect(h.read(s, CLOUD_ACCOUNT, key)).toEqual(h.read(d, 'local-user', key))
    expect(d.pending('local-user').edits).toBe(0)
  })

  test('recovers an own commit discovered by pull without creating echo writes', () => {
    const s = h.open('server'), d = h.open('desktop')
    h.bind(d); h.set(d, 'local-user', key, initial())
    s.push(h.principal, h.request(d)) // The response is deliberately lost.
    h.pull(d)
    const pending = d.pending('local-user')
    h.pull(d)
    expect(pending).toEqual({ edits: 0, conflicts: 0 })
    expect(d.pending('local-user')).toEqual(pending)
    expect(d.database.query('SELECT 1 FROM sync_outbox').all()).toEqual([])
  })

  test('merges two independently-owned preference fields using their shared baseline', async () => {
    const s = h.open('server'), d = h.open('desktop')
    h.set(s, CLOUD_ACCOUNT, key, initial()); h.bind(d); h.pull(d)
    h.set(d, 'local-user', key, value({ num_questions: 15, divergence: 3 }))
    h.set(s, CLOUD_ACCOUNT, key, value({ num_questions: 10, divergence: 4 }))
    await new SyncReplicaService('local-user', d, h.transport()).synchronize()
    expect(h.read(d, 'local-user', key)?.payload).toEqual({ num_questions: 15, divergence: 4 })
    expect(h.read(s, CLOUD_ACCOUNT, key)).toEqual(h.read(d, 'local-user', key))
    expect(d.pending('local-user')).toEqual({ edits: 0, conflicts: 0 })
  })

  test('does not replace a real conflict baseline with the newest shadow during pull', async () => {
    const s = h.open('server'), d = h.open('desktop')
    h.set(s, CLOUD_ACCOUNT, key, initial()); h.bind(d); h.pull(d)
    h.set(d, 'local-user', key, value({ num_questions: 15, divergence: 3 }))
    h.set(s, CLOUD_ACCOUNT, key, value({ num_questions: 20, divergence: 3 }))
    const result = await new SyncReplicaService('local-user', d, h.transport()).synchronize()
    expect(result).toEqual({ edits: 1, conflicts: 1 })
    expect(h.read(s, CLOUD_ACCOUNT, key)?.payload).toEqual({ num_questions: 20, divergence: 3 })
    expect(h.read(d, 'local-user', key)?.payload).toEqual({ num_questions: 15, divergence: 3 })
    expect(s.conflicts(CLOUD_ACCOUNT)[0]?.base).toEqual(initial())
    expect(h.request.bind(h, d)).toThrow('No prepared operations')
  })

  test('retains the offline edit when the server deletes its entity', async () => {
    const s = h.open('server'), d = h.open('desktop')
    h.set(s, CLOUD_ACCOUNT, key, initial()); h.bind(d); h.pull(d)
    h.set(d, 'local-user', key, value({ num_questions: 15, divergence: 3 }))
    h.set(s, CLOUD_ACCOUNT, key, deletedSyncContent())
    await new SyncReplicaService('local-user', d, h.transport()).synchronize()
    expect(h.read(s, CLOUD_ACCOUNT, key)).toBeNull()
    expect(h.read(d, 'local-user', key)?.payload).toEqual({ num_questions: 15, divergence: 3 })
    expect(s.conflicts(CLOUD_ACCOUNT)[0]?.server?.content.deleted).toBe(true)
  })

  test('rejects invented baselines instead of trusting client-provided merge evidence', () => {
    const s = h.open('server'), d = h.open('desktop')
    h.set(s, CLOUD_ACCOUNT, key, initial()); h.bind(d); h.pull(d)
    h.set(d, 'local-user', key, value({ num_questions: 15, divergence: 3 }))
    const request = h.request(d)
    request.operations[0]!.base_content = value({ num_questions: 20, divergence: 3 })
    expect(() => s.push(h.principal, request)).toThrow('baseline does not match')
    expect(h.read(s, CLOUD_ACCOUNT, key)).toEqual(initial())
  })

  test('does not advance a cursor when source application fails', () => {
    const s = h.open('server'), d = h.open('desktop')
    h.set(s, CLOUD_ACCOUNT, key, initial()); h.bind(d)
    h.adapters[0]!.validateReferences = () => { throw new Error('missing attachment') }
    const page = s.changes(h.principal, s.info().epoch, '0')
    expect(() => d.apply('local-user', page)).toThrow('missing attachment')
    expect(d.binding('local-user')?.cursor).toBe('0')
    expect(h.read(d, 'local-user', key)).toBeNull()
  })

  test('accepts replay of a persisted page but rejects skipped or out-of-order pages', () => {
    const s = h.open('server'), d = h.open('desktop')
    h.set(s, CLOUD_ACCOUNT, key, initial()); h.bind(d)
    const page = s.changes(h.principal, s.info().epoch, '0')
    d.apply('local-user', page); d.apply('local-user', page)
    expect(d.pending('local-user').edits).toBe(0)
    expect(() => d.apply('local-user', { ...page, from_cursor: page.next_cursor, next_cursor: '99', changes: [] })).toThrow('skipped')
  })

  test('does not split a source transaction at a pagination boundary', () => {
    const s = h.open('server')
    const keys: SyncEntityKey[] = ['one', 'two'].map(id => ({ type: 'training_preferences', id }))
    s.sourceTransaction(CLOUD_ACCOUNT, keys, () => {
      for (const item of keys) h.adapters[0]!.write(s.database, CLOUD_ACCOUNT, item.id, initial())
    })
    h.set(s, CLOUD_ACCOUNT, { type: 'training_preferences', id: 'three' }, initial())
    const first = s.changes(h.principal, s.info().epoch, '0', 1)
    expect(first.changes).toHaveLength(2)
    expect(first.has_more).toBe(true)
    expect(() => s.changes(h.principal, s.info().epoch, first.changes[0]!.seq)).toThrow('complete transaction')
  })

  test('pins the high water while additional server edits arrive', () => {
    const s = h.open('server')
    for (const id of ['one', 'two']) h.set(s, CLOUD_ACCOUNT, { type: 'training_preferences', id }, initial())
    const first = s.changes(h.principal, s.info().epoch, '0', 1)
    h.set(s, CLOUD_ACCOUNT, { type: 'training_preferences', id: 'three' }, initial())
    const second = s.changes(h.principal, s.info().epoch, first.next_cursor, 1, first.high_water)
    expect(second.high_water).toBe(first.high_water)
    expect(second.has_more).toBe(false)
    expect(second.changes[0]?.event.kind).toBe('entity')
    expect(s.changes(h.principal, s.info().epoch, second.next_cursor).changes).toHaveLength(1)
  })

  test('keeps snapshot pages immutable while live sources change', () => {
    const s = h.open('server')
    for (let i = 0; i < 101; i++) h.set(s, CLOUD_ACCOUNT, { type: 'knowledge_document', id: `doc_${String(i).padStart(3, '0')}` }, value({ text: 'original' }))
    const page = s.snapshot(h.principal, s.info().epoch)
    const lastKey: SyncEntityKey = { type: 'knowledge_document', id: 'doc_100' }
    h.set(s, CLOUD_ACCOUNT, lastKey, value({ text: 'new' }))
    const next = s.snapshot(h.principal, s.info().epoch, page.snapshot_id, page.next_offset!)
    expect(next.cursor).toBe(page.cursor)
    expect(next.entities[0]?.content.payload).toEqual({ text: 'original' })
    expect(h.read(s, CLOUD_ACCOUNT, lastKey)?.payload).toEqual({ text: 'new' })
    expect(() => s.snapshot({ ...h.principal, accountId: 'wrong' }, s.info().epoch, page.snapshot_id)).toThrow('authorization')
  })

  test('preserves decimal counters beyond JavaScript safe integer precision', () => {
    const s = h.open('server')
    h.set(s, CLOUD_ACCOUNT, key, initial())
    s.database.query('UPDATE sync_entity_versions SET revision=? WHERE account_id=?').run('9007199254740993', CLOUD_ACCOUNT)
    h.set(s, CLOUD_ACCOUNT, key, value({ num_questions: 11, divergence: 3 }))
    const page = s.changes(h.principal, s.info().epoch, '0')
    const event = page.changes.at(-1)!.event
    expect(event.kind === 'entity' && event.entity.revision).toBe('9007199254740994')
  })

  test('fails on revoked grants or changed epochs without discarding queued edits', () => {
    const s = h.open('server'), d = h.open('desktop')
    h.bind(d); h.set(d, 'local-user', key, initial())
    const request = h.request(d)
    h.authorized = false
    expect(() => s.push(h.principal, request)).toThrow('authorization')
    h.authorized = true
    expect(() => s.push(h.principal, { ...request, epoch: crypto.randomUUID() })).toThrow('epoch changed')
    expect(d.pending('local-user').edits).toBe(1)
  })

  test('rejects a binding switch instead of routing old drafts into a different account', () => {
    h.open('server')
    const d = h.open('desktop')
    const binding = h.bind(d)
    h.set(d, 'local-user', key, initial())
    expect(() => d.bind({ ...binding, cloudAccountId: 'another-account' })).toThrow('separate workspace')
    expect(d.binding('local-user')?.cloudAccountId).toBe(CLOUD_ACCOUNT)
  })

  test('a delayed unchanged-content receipt cannot overwrite a newer remote source', () => {
    const s = h.open('server'), d = h.open('desktop')
    h.set(s, CLOUD_ACCOUNT, key, initial()); h.bind(d); h.pull(d)
    // Two local edits return to the baseline. The server accepts without creating an entity change.
    h.set(d, 'local-user', key, value({ num_questions: 12, divergence: 3 }))
    h.set(d, 'local-user', key, initial())
    const oldResponse = s.push(h.principal, h.request(d))
    h.set(s, CLOUD_ACCOUNT, key, value({ num_questions: 20, divergence: 3 }))
    h.pull(d)
    d.acknowledge('local-user', oldResponse.receipts)
    expect(h.read(d, 'local-user', key)?.payload).toEqual({ num_questions: 20, divergence: 3 })
    expect(d.pending('local-user').edits).toBe(0)
  })

  test('a no-op source write or deletion of an absent entity produces no queue or tombstone', () => {
    const s = h.open('server'), d = h.open('desktop')
    h.set(s, CLOUD_ACCOUNT, key, deletedSyncContent())
    expect(s.highWater(CLOUD_ACCOUNT)).toBe('0')
    expect(s.database.query('SELECT 1 FROM sync_retired_entities').all()).toEqual([])
    h.set(d, 'local-user', key, initial())
    const count = d.database.query('SELECT COUNT(*) AS count FROM sync_local_sequence').get()
    h.set(d, 'local-user', key, initial())
    expect(d.database.query('SELECT COUNT(*) AS count FROM sync_local_sequence').get()).toEqual(count)
  })
})
