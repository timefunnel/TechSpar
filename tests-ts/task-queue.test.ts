import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commitTaskResult, PersistentTaskQueue, type TaskExecution } from '@techspar/core'
import { BunTaskRepository } from '@techspar/db'

const directories: string[] = []

async function databasePath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'techspar-task-queue-'))
  directories.push(directory)
  return join(directory, 'techspar.db')
}

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true })
})

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for task state')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

describe('persistent task queue leases', () => {
  test('a late result keeps its bound original input even after the caller mutates the input object', async () => {
    const path = await databasePath(), repository = new BunTaskRepository(path), db = new Database(path)
    repository.initialize(); await repository.upsert({ taskId: 'retained-input', userId: 'user-a', type: 'review', payload: {} })
    const input = { source: { version: 'original' } }
    repository.complete = async () => false
    const queue = new PersistentTaskQueue(repository, { owner: 'worker', onError() {} })
    queue.register('review', async (_task, execution) => { execution.retainInput!(input); input.source.version = 'changed'; return { generated: '原模型结果' } })
    try {
      await queue.start(); await waitFor(async () => (await repository.get('retained-input', 'user-a'))?.status === 'error')
      const row = db.query<{ result: string }, []>('SELECT result FROM task_result_candidates').get()!
      expect(JSON.parse(row.result)).toEqual({ generated: '原模型结果', original_task_input: { source: { version: 'original' } } })
    } finally { queue.stop(); db.close(); repository.close() }
  })

  test('completion and candidate storage failures are both reported while the task is explicitly marked failed', async () => {
    const path = await databasePath(), repository = new BunTaskRepository(path)
    repository.initialize(); await repository.upsert({ taskId: 'candidate-failure', userId: 'user-a', type: 'review', payload: {} })
    const errors: unknown[] = []
    repository.complete = async () => false
    repository.preserveCandidate = async () => { throw new Error('synthetic candidate storage failure') }
    const queue = new PersistentTaskQueue(repository, { owner: 'worker', onError: error => errors.push(error) })
    queue.register('review', async () => ({ generated: '原结果' }))
    try {
      await queue.start(); await waitFor(async () => (await repository.get('candidate-failure', 'user-a'))?.status === 'error')
      expect(await repository.get('candidate-failure', 'user-a')).toMatchObject({ status: 'error', result: null })
      expect(errors).toHaveLength(1)
      expect(errors[0]).toBeInstanceOf(AggregateError)
      expect((errors[0] as AggregateError).errors.map((error: Error) => error.message)).toEqual(['任务完成时执行权已失效，未报告成功', 'synthetic candidate storage failure'])
    } finally { queue.stop(); repository.close() }
  })

  test('source commit and preservation failures keep both original errors instead of losing the source rejection', async () => {
    const source = new Error('source changed'), storage = new Error('candidate disk failed')
    const execution: TaskExecution = { owner: 'worker', attempt: 1, signal: new AbortController().signal, assertActive() {}, addGuard() {}, async preserveCandidate() { throw storage } }
    let caught: unknown
    try { await commitTaskResult(execution, { raw: '原结果' }, async () => { throw source }) } catch (error) { caught = error }
    expect(caught).toBeInstanceOf(AggregateError)
    expect((caught as AggregateError).errors).toEqual([source, storage])
  })

  test('malformed task JSON, UTF-8 and non-object input remain explicit errors and cannot acquire a lease', async () => {
    const path = await databasePath(), repository = new BunTaskRepository(path), db = new Database(path)
    repository.initialize()
    try {
      for (const value of ['{bad', 'null', '[]', '"text"']) {
        await repository.upsert({ taskId: 'corrupted', userId: 'user-a', type: 'review', payload: {} })
        db.query('UPDATE tasks SET payload=? WHERE task_id=?').run(value, 'corrupted')
        await expect(repository.get('corrupted', 'user-a')).rejects.toThrow('原记录保留')
        await expect(repository.claim('corrupted', 'user-a', { owner: 'worker', durationMs: 1000 })).rejects.toThrow('原记录保留')
        expect(db.query('SELECT status,attempts,lease_owner FROM tasks WHERE task_id=?').get('corrupted')).toEqual({ status: 'pending', attempts: 0, lease_owner: null })
      }
      await repository.upsert({ taskId: 'corrupted', userId: 'user-a', type: 'review', payload: {} })
      db.exec("UPDATE tasks SET payload=CAST(x'ff' AS TEXT) WHERE task_id='corrupted'")
      await expect(repository.claim('corrupted', 'user-a', { owner: 'worker', durationMs: 1000 })).rejects.toThrow('UTF-8 损坏')
      expect(db.query('SELECT status,attempts FROM tasks WHERE task_id=?').get('corrupted')).toEqual({ status: 'pending', attempts: 0 })
    } finally { db.close(); repository.close() }
  })

  for (const failure of ['rejected', 'exception'] as const) test(`propagates ${failure} lease renewal to the handler and cannot report a late result as done`, async () => {
    const path = await databasePath(), repository = new BunTaskRepository(path), db = new Database(path)
    repository.initialize(); await repository.upsert({ taskId: 'lost-lease', userId: 'user-a', type: 'review', payload: {} })
    const gate = deferred(), errors: unknown[] = []; let signal: AbortSignal | undefined, wrote = false
    repository.renew = async () => { if (failure === 'exception') throw new Error('synthetic heartbeat storage error'); return false }
    const queue = new PersistentTaskQueue(repository, { owner: 'old-worker', leaseDurationMs: 1000, heartbeatIntervalMs: 10, onError: error => errors.push(error) })
    queue.register('review', async (_task, execution) => { signal = execution.signal; await gate.promise; execution.assertActive(); wrote = true; return { late: true } })
    try {
      await queue.start(); await waitFor(() => Boolean(signal?.aborted)); gate.resolve()
      await waitFor(async () => (await repository.get('lost-lease', 'user-a'))?.status === 'error')
      expect(wrote).toBeFalse(); expect(errors).toHaveLength(1)
      expect((await repository.get('lost-lease', 'user-a'))?.attempts).toBe(1)
      expect(db.query('SELECT 1 FROM task_result_candidates').all()).toEqual([])
    } finally { gate.resolve(); queue.stop(); db.close(); repository.close() }
  })

  test('a rejected completion preserves a local candidate and leaves an explicit error instead of false success', async () => {
    const path = await databasePath(), repository = new BunTaskRepository(path), db = new Database(path)
    repository.initialize(); await repository.upsert({ taskId: 'late-result', userId: 'user-a', type: 'review', payload: {} })
    repository.complete = async () => false
    const queue = new PersistentTaskQueue(repository, { owner: 'worker', leaseDurationMs: 1000, heartbeatIntervalMs: 100, onError: () => {} })
    queue.register('review', async () => ({ generated: '合成迟到结果' }))
    try {
      await queue.start(); await waitFor(async () => (await repository.get('late-result', 'user-a'))?.status === 'error')
      expect((await repository.get('late-result', 'user-a'))?.result).toBeNull()
      expect(db.query<{ result: string }, []>('SELECT result FROM task_result_candidates').all().map(row => JSON.parse(row.result))).toEqual([{ generated: '合成迟到结果' }])
    } finally { queue.stop(); db.close(); repository.close() }
  })

  test('unknown provider execution is not automatically replayed after an expired lease', async () => {
    const path = await databasePath(); let now = Date.UTC(2026, 11, 7)
    const repository = new BunTaskRepository(path, () => new Date(now)); repository.initialize()
    await repository.upsert({ taskId: 'unknown', userId: 'user-a', type: 'paid-review', payload: {} })
    await repository.claim('unknown', 'user-a', { owner: 'dead-worker', durationMs: 1000 }); now += 1001
    let calls = 0
    const queue = new PersistentTaskQueue(repository, { owner: 'new-worker', recoveryPolicy: () => 'unknown' })
    queue.register('paid-review', async () => { calls++; return { ok: true } })
    try {
      await queue.start(); expect(calls).toBe(0)
      expect(await repository.get('unknown', 'user-a')).toMatchObject({ status: 'error', attempts: 1, error: '旧任务执行状态未知，请确认是否重新发起' })
    } finally { queue.stop(); repository.close() }
  })

  test('recovery storage errors are surfaced at startup and reported by the background loop', async () => {
    const path = await databasePath(), repository = new BunTaskRepository(path); repository.initialize()
    const errors: unknown[] = []; repository.recoverable = async () => { throw new Error('synthetic recovery storage error') }
    const queue = new PersistentTaskQueue(repository, { recoveryIntervalMs: 10, onError: error => errors.push(error) })
    try {
      await expect(queue.start()).rejects.toThrow('recovery storage error'); await waitFor(() => errors.length > 0)
      expect(errors[0]).toBeInstanceOf(Error)
    } finally { queue.stop(); repository.close() }
  })
  test('migrates the legacy task table before claiming work', async () => {
    const path = await databasePath()
    const legacy = new Database(path, { create: true })
    legacy.exec("CREATE TABLE tasks (task_id TEXT NOT NULL, user_id TEXT NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', payload TEXT NOT NULL DEFAULT '{}', result TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (task_id, user_id))")
    legacy.close()

    const repository = new BunTaskRepository(path)
    repository.initialize()
    await repository.upsert({ taskId: 'legacy', userId: 'user-a', type: 'review', payload: {} })
    expect(await repository.claim('legacy', 'user-a', { owner: 'worker-a', durationMs: 1_000 })).toMatchObject({
      status: 'running',
      lease_owner: 'worker-a',
      attempts: 1,
    })
    expect((await repository.get('legacy', 'user-a'))?.lease_expires_at).toBeString()
    repository.close()
  })

  test('lets only one queue instance execute the same pending task', async () => {
    const path = await databasePath()
    const first = new BunTaskRepository(path)
    const second = new BunTaskRepository(path)
    first.initialize()
    second.initialize()
    await first.upsert({ taskId: 'contended', userId: 'user-a', type: 'review', payload: {} })

    const gate = deferred()
    let executions = 0
    const handler = async () => {
      executions += 1
      await gate.promise
      return { worker: 'winner' }
    }
    const firstQueue = new PersistentTaskQueue(first, { owner: 'worker-a', leaseDurationMs: 1_000, heartbeatIntervalMs: 100 })
    const secondQueue = new PersistentTaskQueue(second, { owner: 'worker-b', leaseDurationMs: 1_000, heartbeatIntervalMs: 100 })
    firstQueue.register('review', handler)
    secondQueue.register('review', handler)

    await Promise.all([firstQueue.start(), secondQueue.start()])
    await waitFor(() => executions === 1)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(executions).toBe(1)
    expect(await first.get('contended', 'user-a')).toMatchObject({ status: 'running', attempts: 1 })

    gate.resolve()
    await waitFor(async () => (await first.get('contended', 'user-a'))?.status === 'done')
    expect(await first.get('contended', 'user-a')).toMatchObject({ result: { worker: 'winner' }, attempts: 1 })
    firstQueue.stop()
    secondQueue.stop()
    first.close()
    second.close()
  })

  test('allows expired takeover and rejects completion or failure from the old owner', async () => {
    const path = await databasePath()
    let now = Date.UTC(2026, 7, 20, 0, 0, 0)
    const clock = () => new Date(now)
    const first = new BunTaskRepository(path, clock)
    const second = new BunTaskRepository(path, clock)
    first.initialize()
    second.initialize()
    await first.upsert({ taskId: 'takeover', userId: 'user-a', type: 'review', payload: {} })

    expect(await first.claim('takeover', 'user-a', { owner: 'old-worker', durationMs: 1_000 })).toMatchObject({ lease_owner: 'old-worker', attempts: 1 })
    expect(await second.claim('takeover', 'user-a', { owner: 'new-worker', durationMs: 1_000 })).toBeUndefined()
    now += 1_001
    expect((await second.recoverable()).map((task) => task.task_id)).toEqual(['takeover'])
    expect(await first.renew('takeover', 'user-a', { owner: 'old-worker', durationMs: 1_000 })).toBeFalse()
    expect(await first.complete('takeover', 'user-a', 'old-worker', { staleBeforeTakeover: true })).toBeFalse()
    expect(await second.claim('takeover', 'user-a', { owner: 'new-worker', durationMs: 1_000 })).toMatchObject({ lease_owner: 'new-worker', attempts: 2 })

    expect(await first.complete('takeover', 'user-a', 'old-worker', { stale: true })).toBeFalse()
    expect(await first.fail('takeover', 'user-a', 'old-worker', 'stale failure')).toBeFalse()
    expect(await second.complete('takeover', 'user-a', 'new-worker', { fresh: true })).toBeTrue()
    expect(await first.get('takeover', 'user-a')).toMatchObject({ status: 'done', result: { fresh: true }, error: null })
    first.close()
    second.close()
  })

  test('recovers pending and expired running tasks when a new queue starts', async () => {
    const path = await databasePath()
    let now = Date.UTC(2026, 7, 20, 0, 0, 0)
    const clock = () => new Date(now)
    const repository = new BunTaskRepository(path, clock)
    repository.initialize()
    await repository.upsert({ taskId: 'pending', userId: 'user-a', type: 'review', payload: {} })
    await repository.upsert({ taskId: 'expired', userId: 'user-a', type: 'review', payload: {} })
    await repository.claim('expired', 'user-a', { owner: 'dead-worker', durationMs: 1_000 })
    now += 1_001

    const queue = new PersistentTaskQueue(repository, { owner: 'replacement', leaseDurationMs: 1_000, heartbeatIntervalMs: 100 })
    queue.register('review', async (task) => ({ recovered: task.task_id }))
    await queue.start()
    await waitFor(async () => (await repository.get('pending', 'user-a'))?.status === 'done' && (await repository.get('expired', 'user-a'))?.status === 'done')

    expect(await repository.get('pending', 'user-a')).toMatchObject({ result: { recovered: 'pending' }, attempts: 1 })
    expect(await repository.get('expired', 'user-a')).toMatchObject({ result: { recovered: 'expired' }, attempts: 2 })
    queue.stop()
    repository.close()
  })

  test('takes over a dead worker after its lease expires while the replacement stays running', async () => {
    const path = await databasePath()
    let now = Date.UTC(2026, 7, 20, 0, 0, 0)
    const clock = () => new Date(now)
    const repository = new BunTaskRepository(path, clock)
    repository.initialize()
    await repository.upsert({ taskId: 'eventual-takeover', userId: 'user-a', type: 'review', payload: {} })
    await repository.claim('eventual-takeover', 'user-a', { owner: 'dead-worker', durationMs: 1_000 })

    const queue = new PersistentTaskQueue(repository, { owner: 'replacement', leaseDurationMs: 1_000, heartbeatIntervalMs: 100, recoveryIntervalMs: 10 })
    queue.register('review', async () => ({ recovered: true }))
    await queue.start()
    expect((await repository.get('eventual-takeover', 'user-a'))?.lease_owner).toBe('dead-worker')

    now += 1_001
    await waitFor(async () => (await repository.get('eventual-takeover', 'user-a'))?.status === 'done')
    expect(await repository.get('eventual-takeover', 'user-a')).toMatchObject({ attempts: 2, result: { recovered: true } })
    queue.stop()
    repository.close()
  })

  test('renews the lease while a handler is still running', async () => {
    const path = await databasePath()
    const repository = new BunTaskRepository(path)
    const competitor = new BunTaskRepository(path)
    repository.initialize()
    competitor.initialize()
    await repository.upsert({ taskId: 'heartbeat', userId: 'user-a', type: 'review', payload: {} })

    const gate = deferred()
    const leaseDurationMs = 2_000
    const queue = new PersistentTaskQueue(repository, { owner: 'live-worker', leaseDurationMs, heartbeatIntervalMs: 100 })
    queue.register('review', async () => {
      await gate.promise
      return { ok: true }
    })
    await queue.start()
    await waitFor(async () => (await repository.get('heartbeat', 'user-a'))?.status === 'running')
    const initialExpiry = Date.parse((await repository.get('heartbeat', 'user-a'))!.lease_expires_at!)
    await waitFor(() => Date.now() > initialExpiry + 20, leaseDurationMs + 1_000)

    const renewed = await repository.get('heartbeat', 'user-a')
    expect(Date.parse(renewed!.lease_expires_at!)).toBeGreaterThan(initialExpiry)
    expect(Date.parse(renewed!.lease_expires_at!)).toBeGreaterThan(Date.now())
    expect(await competitor.claim('heartbeat', 'user-a', { owner: 'other-worker', durationMs: leaseDurationMs })).toBeUndefined()

    gate.resolve()
    await waitFor(async () => (await repository.get('heartbeat', 'user-a'))?.status === 'done')
    expect(await repository.get('heartbeat', 'user-a')).toMatchObject({ attempts: 1, result: { ok: true } })
    queue.stop()
    repository.close()
    competitor.close()
  })
})
