import { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { BunSyncRepository } from '@techspar/db'
import type { SyncChangesPage, SyncPush } from '@techspar/contracts'
import { fixtureAdapter, CLOUD_ACCOUNT, preferencesKey, value } from './replica-harness.ts'

// Only this test subprocess has fault hooks. No production endpoint/environment enables them.
const [path, phase] = process.argv.slice(2)
if (!path || !phase) throw new Error('Crash worker requires a database and phase')
const checkpoint = (): never => {
  process.stdout.write('CHECKPOINT\n')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  throw new Error('Crash worker resumed unexpectedly')
}
const adapter = fixtureAdapter('training_preferences')
if (phase === 'apply-before-commit') {
  const write = adapter.write
  adapter.write = (...args) => { write(...args); checkpoint() }
}
const db = new Database(path)
const store = new BunSyncRepository(db, [adapter], phase === 'server-after-commit'
  ? { mode: 'server', authorize: () => true, authorizeSource: () => true } : { mode: 'replica', authorizeSource: () => true })
if (phase === 'local-before-commit' || phase === 'local-after-commit') {
  store.sourceTransaction('local-user', [preferencesKey], () => {
    adapter.write(db, 'local-user', preferencesKey.id, value({ num_questions: 12, divergence: 3 }))
    if (phase === 'local-before-commit') checkpoint()
  })
} else if (phase === 'server-after-commit') {
  const request = JSON.parse(readFileSync(0, 'utf8')) as SyncPush
  store.push({ accountId: CLOUD_ACCOUNT, deviceId: 'a30b68ba-a1d4-439e-9045-1ec54d52a153', generation: '1', authVersion: 1 }, request)
} else if (phase === 'apply-before-commit' || phase === 'apply-after-commit') {
  store.apply('local-user', JSON.parse(readFileSync(0, 'utf8')) as SyncChangesPage)
} else throw new Error(`Unknown crash phase: ${phase}`)
checkpoint()
