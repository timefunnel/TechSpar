import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Database } from 'bun:sqlite'
import { AppError, canonicalSyncJson } from '@techspar/core'
import { SyncValueSchema } from '@techspar/contracts'
import { createSourceMigrationBackup, verifySourceMigrationBackup, type MigrationFile } from './source-backup.ts'

type Source = { accountId: string; files: readonly MigrationFile[] }
type Manifest<T> = { schema_version: 1; accounts: string[]; sources: T[] }
type Run = { run_id: string; manifest: string; backup_path: string }
export type StoppedSourceMigration = {
  accounts: string[]; backupPath: string; guard(): void; completed(account: string, key: string): boolean
  stage(account: string, key: string, action: () => void): void
  read(file: MigrationFile & { size: number }): Promise<Uint8Array>
  recovery(account: string, file: MigrationFile & { size: number; kind: string }): void
}
const failure = (message: string, code = 'source_migration_incomplete'): never => { throw new AppError(message, 503, code) }
const canonical = (value: unknown) => canonicalSyncJson(SyncValueSchema.parse(value))
/** All file-source migrations use the same stopped-writer backup and durable stage/activation boundary. */
export async function runStoppedSourceMigration<T extends Source>(input: {
  database: Database; dataDir: string; module: string; label: string; sourceTables: readonly string[]; allowLegacyMigration: boolean
  prepare(accounts: string[], previous?: T[]): Promise<T[]>
  stage(context: StoppedSourceMigration, sources: T[]): Promise<void>
  hasLegacySources?(sources: T[]): boolean
  verifyDatabaseBackup?(database: Database, sources: T[]): void
  activate?(context: StoppedSourceMigration, sources: T[]): void
  seed(account: string): void
}): Promise<void> {
  const db = input.database, module = input.module, label = input.label
  if (!/^[a-z0-9_-]+$/.test(module) || input.sourceTables.some(table => !/^[a-z0-9_]+$/.test(table))) throw new Error('Invalid source migration definition')
  const active = db.query<{ schema_version: number }, [string]>('SELECT schema_version FROM source_migrations WHERE module=?').get(module)
  if (active?.schema_version === 1) return
  if (active) failure(`${label}迁移版本无法识别，已停止启动`, 'source_migration_version')
  db.exec(`CREATE TABLE IF NOT EXISTS source_migration_runs(module TEXT PRIMARY KEY,run_id TEXT NOT NULL,manifest TEXT NOT NULL,backup_path TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS source_migration_stages(module TEXT NOT NULL,run_id TEXT NOT NULL,account_id TEXT NOT NULL,stage_key TEXT NOT NULL,PRIMARY KEY(module,run_id,account_id,stage_key));
    CREATE TABLE IF NOT EXISTS source_recovery_material(module TEXT NOT NULL,account_id TEXT NOT NULL,relative_path TEXT NOT NULL,hash TEXT NOT NULL,size INTEGER NOT NULL,kind TEXT NOT NULL,backup_path TEXT NOT NULL,PRIMARY KEY(module,account_id,relative_path));`)
  const accounts = db.query<{ id: string }, []>('SELECT id FROM users ORDER BY id').all().map(row => row.id)
  let run = db.query<Run, [string]>('SELECT run_id,manifest,backup_path FROM source_migration_runs WHERE module=?').get(module), prior: Manifest<T> | undefined
  if (run) {
    try { prior = JSON.parse(run.manifest) } catch { failure(`${label}迁移清单损坏，原资料与 staging 保留`) }
    if (prior?.schema_version !== 1 || !Array.isArray(prior.accounts) || !Array.isArray(prior.sources) || canonical(prior.accounts) !== canonical(accounts)) failure(`${label}迁移期间账户或清单发生变化，原资料与 staging 保留`, 'source_migration_writer_active')
  } else if (input.sourceTables.some(table => db.query(`SELECT 1 FROM ${table} LIMIT 1`).get())) failure(`发现无迁移清单的${label} staging，原资料保留，请先处理恢复状态`)
  const sources = await input.prepare(accounts, prior?.sources), manifest: Manifest<T> = { schema_version: 1, accounts, sources }, files = sources.flatMap(source => [...source.files])
  const hasLegacySources = files.length > 0 || Boolean(input.hasLegacySources?.(sources))
  if (hasLegacySources && !input.allowLegacyMigration) failure(`存在旧${label}；请在停写并备份后显式允许源迁移`, 'source_migration_required')
  if (prior && canonical(prior) !== canonical(manifest)) failure(`${label}迁移期间旧资料发生变化，原资料与 staging 保留`, 'source_migration_writer_active')
  if (run) { if (hasLegacySources) await verifySourceMigrationBackup(run.backup_path, files) }
  else {
    const backupPath = hasLegacySources ? await createSourceMigrationBackup(db, input.dataDir, module, files) : ''
    const created = { run_id: crypto.randomUUID(), manifest: canonical(manifest), backup_path: backupPath }
    db.transaction(() => {
      if (db.query('SELECT 1 FROM source_migrations WHERE module=?').get(module) || db.query('SELECT 1 FROM source_migration_runs WHERE module=?').get(module)) failure(`${label}迁移已由另一启动流程推进，请重新检查状态`)
      db.query('INSERT INTO source_migration_runs VALUES (?,?,?,?)').run(module, created.run_id, created.manifest, created.backup_path)
    }).immediate()
    run = created
  }
  const current = run
  const verifyDatabaseBackup = () => {
    if (!hasLegacySources || !input.verifyDatabaseBackup) return
    const snapshot = new Database(join(current.backup_path, 'database.sqlite'), { readonly: true })
    try { input.verifyDatabaseBackup(snapshot, sources) } finally { snapshot.close() }
  }
  verifyDatabaseBackup()
  const guard = () => {
    if (db.query('SELECT 1 FROM source_migrations WHERE module=?').get(module) || !db.query('SELECT 1 FROM source_migration_runs WHERE module=? AND run_id=? AND manifest=? AND backup_path=?').get(module, current.run_id, current.manifest, current.backup_path)) failure(`${label}迁移权限或清单已变化，当前事务停止`)
  }
  const completed = (account: string, key: string) => Boolean(db.query('SELECT 1 FROM source_migration_stages WHERE module=? AND run_id=? AND account_id=? AND stage_key=?').get(module, current.run_id, account, key))
  const stage = (account: string, key: string, action: () => void) => db.transaction(() => {
    guard(); if (completed(account, key)) return
    action(); guard(); db.query('INSERT INTO source_migration_stages VALUES (?,?,?,?)').run(module, current.run_id, account, key)
  }).immediate()
  const context: StoppedSourceMigration = { accounts, backupPath: current.backup_path, guard, completed, stage,
    async read(file) {
      const bytes = await readFile(join(current.backup_path, file.relativePath))
      if (bytes.byteLength !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.hash) failure(`${label}迁移快照文件发生变化，staging 保留`, 'source_backup_invalid')
      return bytes
    },
    recovery(account, file) { stage(account, file.relativePath, () => { db.query('INSERT INTO source_recovery_material VALUES (?,?,?,?,?,?,?)').run(module, account, file.relativePath, file.hash, file.size, file.kind, current.backup_path) }) },
  }
  await input.stage(context, sources)
  if (canonical(await input.prepare(accounts, sources)) !== canonical(sources)) failure(`${label}迁移期间有旧 writer 修改资料，staging 保留`, 'source_migration_writer_active')
  if (hasLegacySources) await verifySourceMigrationBackup(current.backup_path, files)
  verifyDatabaseBackup()
  db.transaction(() => {
    guard(); input.activate?.(context, sources)
    db.query('INSERT INTO source_migrations VALUES (?,?,?,?,?)').run(module, 1, current.manifest, current.backup_path, new Date().toISOString())
    for (const account of accounts) input.seed(account)
    db.query('DELETE FROM source_migration_stages WHERE module=? AND run_id=?').run(module, current.run_id)
    db.query('DELETE FROM source_migration_runs WHERE module=? AND run_id=?').run(module, current.run_id)
  }).immediate()
}
