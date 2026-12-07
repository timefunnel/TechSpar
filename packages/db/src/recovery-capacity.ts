import type { Database } from 'bun:sqlite'
import { AppError } from '@techspar/core'

const materials = [['task_result_candidates', 'result'], ['resume_state_candidates', 'content'], ['job_prep_candidates', 'content'], ['personal_chat_candidates', 'content']] as const
export function recoveryMaterialUsage(database: Database, account: string): { count: number; bytes: number } {
  const total = { count: 0, bytes: 0 }
  const migrations=Boolean(database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_migrations'").get())
  const activated=migrations&&Boolean(database.query("SELECT 1 FROM source_migrations WHERE module='interview_sessions'").get())
  const personalActive=migrations&&Boolean(database.query("SELECT 1 FROM source_migrations WHERE module='personal_agent'").get())
  for (const [table, column] of materials) {
    if (!database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
      if (table==='personal_chat_candidates'?personalActive:activated) throw new AppError('已激活工作区缺少恢复材料表，容量核查已停止，请检查数据库', 409, 'recovery_schema_incomplete')
      continue // Older module-only databases have not initialized this material kind yet.
    }
    const row = database.query<{ count: number; bytes: number }, [string]>(`SELECT count(*) AS count,COALESCE(sum(length(CAST(${column} AS BLOB))),0) AS bytes FROM ${table} WHERE user_id=?`).get(account)!
    total.count += row.count; total.bytes += row.bytes
  }
  return total
}
/** All retained model proposals and blob upload reservations share the account's configured byte budget. */
export function requireRecoveryCapacity(database: Database, account: string, addedBytes: number, byteLimit: number): void {
  if (addedBytes > 50 * 1024 * 1024) throw new AppError('恢复材料超过单件 50 MB 上限，原输入保留', 413, 'recovery_candidate_too_large')
  const usage = recoveryMaterialUsage(database, account)
  const blobs = database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_blobs'").get()
    ? database.query<{ bytes: number }, [string]>('SELECT COALESCE(sum(size),0) AS bytes FROM sync_blobs WHERE account_id=?').get(account)!.bytes : 0
  if (usage.count >= 128 || usage.bytes + blobs + addedBytes > byteLimit)
    throw new AppError('账户恢复材料数量或总容量已满，模型结果未保全，原输入保留', 413, 'recovery_candidate_capacity')
}
