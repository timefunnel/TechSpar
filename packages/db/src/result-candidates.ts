import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { assertJsonStructure, canonicalSyncJson } from '@techspar/core'
import { SyncValueSchema } from '@techspar/contracts'
import { requireRecoveryCapacity } from './recovery-capacity.ts'

export function initializeResultCandidates(database: Database): void {
  database.exec('CREATE TABLE IF NOT EXISTS task_result_candidates(user_id TEXT NOT NULL,task_id TEXT NOT NULL,attempt INTEGER NOT NULL,owner TEXT NOT NULL,hash TEXT NOT NULL,result TEXT NOT NULL,reason TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(user_id,task_id,attempt,owner,hash));')
}
/** Private task and realtime-operation materials share one quota; this record never grants a task lease. */
export function preserveResultCandidate(database: Database, identity: { account: string; operation: string; attempt: number; owner: string }, proposal: Record<string, unknown>, reason: string, byteLimit: number, at: string): void {
  assertJsonStructure(proposal)
  const content = canonicalSyncJson(SyncValueSchema.parse(proposal)), hash = createHash('sha256').update(content).digest('hex')
  database.transaction(() => {
    if (database.query('SELECT 1 FROM task_result_candidates WHERE user_id=? AND task_id=? AND attempt=? AND owner=? AND hash=?').get(identity.account, identity.operation, identity.attempt, identity.owner, hash)) return
    requireRecoveryCapacity(database, identity.account, new TextEncoder().encode(content).byteLength, byteLimit)
    database.query('INSERT INTO task_result_candidates VALUES (?,?,?,?,?,?,?,?)').run(identity.account, identity.operation, identity.attempt, identity.owner, hash, content, reason.slice(0, 500), at)
  }).immediate()
}
