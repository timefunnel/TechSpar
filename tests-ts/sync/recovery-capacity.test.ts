import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { BunInterviewSessionRepository, BunSyncBlobRepository, BunTaskRepository } from '@techspar/db'
import { recoveryMaterialUsage, requireRecoveryCapacity } from '../../packages/db/src/recovery-capacity.ts'

const databases: Database[] = []
afterEach(() => { for (const database of databases.splice(0)) database.close() })
const epoch = '1942f362-99a3-46a7-ab25-2c84fd1cb3db', limit = 50 * 1024 * 1024
function fixture() {
  const database = new Database(':memory:'); databases.push(database)
  new BunInterviewSessionRepository(database).initialize()
  const tasks = new BunTaskRepository(database); tasks.initialize()
  const blobs = new BunSyncBlobRepository(database, { accountByteLimit: limit, serverEpoch: () => epoch, authorizeSource: () => true, authorizeDevice: () => true })
  return { database, tasks, blobs }
}
const task = { task_id: 'synthetic-task', user_id: 'owner', type: 'review', status: 'running' as const, payload: {}, result: null, error: null, attempts: 1, lease_owner: 'synthetic-worker', created_at: '', updated_at: '' }

test('all model material kinds share one 128-item budget, while an identical task result remains idempotent at capacity', async () => {
  const f = fixture(), result = { review: '合成已保存成果' }
  await f.tasks.preserveCandidate(task, result, 'fenced')
  for (let index = 0; index < 127; index++) {
    if (index % 2) f.database.query('INSERT INTO resume_state_candidates VALUES (?,?,?,?,?,?)').run('owner', 'session', String(index), '{}', 'fenced', 'now')
    else f.database.query('INSERT INTO job_prep_candidates VALUES (?,?,?,?,?,?,?)').run('owner', 'operation', 'worker', String(index), '{}', 'fenced', 'now')
  }
  expect(recoveryMaterialUsage(f.database, 'owner').count).toBe(128)
  await expect(f.tasks.preserveCandidate(task, result, 'same-result')).resolves.toBeUndefined()
  await expect(f.tasks.preserveCandidate(task, { review: '另一个成果' }, 'fenced')).rejects.toThrow('总容量已满')
  expect(recoveryMaterialUsage(f.database, 'owner').count).toBe(128)
  expect(() => requireRecoveryCapacity(f.database, 'another-owner', 100, limit)).not.toThrow()
})

test('unfinished attachment reservations leave no room for an oversized recovery proposal, and proposal bytes limit subsequent uploads', async () => {
  const f = fixture(), reference = { handle: crypto.randomUUID(), hash: '0'.repeat(64), size: limit - 512, media_type: 'application/pdf' }
  await f.blobs.begin({ accountId: 'owner', deviceId: crypto.randomUUID(), generation: '1', authVersion: 0 }, epoch, reference)
  expect(() => requireRecoveryCapacity(f.database, 'owner', 513, limit)).toThrow('总容量已满')
  expect(() => requireRecoveryCapacity(f.database, 'owner', 512, limit)).not.toThrow()
  f.database.query('INSERT INTO resume_state_candidates VALUES (?,?,?,?,?,?)').run('owner', 'session', 'candidate', 'x'.repeat(400), 'fenced', 'now')
  expect(() => f.blobs.put('owner', new Uint8Array(113), 'application/octet-stream')).toThrow('恢复材料总容量')
  expect(() => f.blobs.put('owner', new Uint8Array(112), 'application/octet-stream')).not.toThrow()
})

test('recovery byte accounting uses UTF-8 storage and a missing activated control table stops capacity checks', () => {
  const f = fixture()
  f.database.query('INSERT INTO resume_state_candidates VALUES (?,?,?,?,?,?)').run('owner', 'session', 'candidate', '合成恢复材料', 'fenced', 'now')
  expect(recoveryMaterialUsage(f.database, 'owner').bytes).toBe(new TextEncoder().encode('合成恢复材料').byteLength)
  f.database.exec("CREATE TABLE source_migrations(module TEXT PRIMARY KEY); INSERT INTO source_migrations VALUES ('interview_sessions'); DROP TABLE job_prep_candidates;")
  expect(() => f.blobs.put('owner', new Uint8Array([1]), 'application/octet-stream')).toThrow('缺少恢复材料表')
  expect(f.database.query('SELECT 1 FROM sync_blobs').all()).toHaveLength(0)
})
