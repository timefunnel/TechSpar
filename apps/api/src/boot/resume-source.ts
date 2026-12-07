import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { AppError, canonicalSyncJson } from '@techspar/core'
import { prepareLegacyResumeSources, readLegacyResumeState, type PreparedResumeAccount } from '@techspar/platform'
import type { BunResumeSourceRepository, BunSyncRepository } from '@techspar/db'
import { createSourceMigrationBackup, verifySourceMigrationBackup } from './source-backup.ts'

type Manifest = { schema_version: 1; accounts: string[]; sources: PreparedResumeAccount[] }
type Run = { run_id: string; manifest: string; backup_path: string }
const failure = (message: string, code = 'source_migration_incomplete'): never => { throw new AppError(message, 503, code) }

/** Startup runs before HTTP/task writers. Each staged source and its completion marker share one transaction. */
export async function activateResumeSource(input: { dataDir: string; repository: BunResumeSourceRepository; sync: BunSyncRepository; allowLegacyMigration: boolean }): Promise<void> {
  const db = input.repository.database
  const active = db.query<{ schema_version: number }, [string]>('SELECT schema_version FROM source_migrations WHERE module=?').get('resume')
  if (active?.schema_version === 1) return
  if (active) failure('简历迁移版本无法识别，已停止启动', 'source_migration_version')
  db.exec(`CREATE TABLE IF NOT EXISTS source_migration_runs(module TEXT PRIMARY KEY,run_id TEXT NOT NULL,manifest TEXT NOT NULL,backup_path TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS source_migration_stages(module TEXT NOT NULL,run_id TEXT NOT NULL,account_id TEXT NOT NULL,stage_key TEXT NOT NULL,PRIMARY KEY(module,run_id,account_id,stage_key));
    CREATE TABLE IF NOT EXISTS source_recovery_material(module TEXT NOT NULL,account_id TEXT NOT NULL,relative_path TEXT NOT NULL,hash TEXT NOT NULL,size INTEGER NOT NULL,kind TEXT NOT NULL,backup_path TEXT NOT NULL,PRIMARY KEY(module,account_id,relative_path));`)
  const accounts = db.query<{ id: string }, []>('SELECT id FROM users ORDER BY id').all().map(row => row.id)
  let run = db.query<Run, [string]>('SELECT run_id,manifest,backup_path FROM source_migration_runs WHERE module=?').get('resume')
  let prior: Manifest | undefined
  if (run) {
    try { prior = JSON.parse(run.manifest) } catch { failure('简历迁移清单损坏，原资料与 staging 保留') }
    if (prior?.schema_version !== 1 || !Array.isArray(prior.accounts) || !Array.isArray(prior.sources) || canonicalSyncJson(prior.accounts) !== canonicalSyncJson(accounts))
      failure('简历迁移期间账户或清单发生变化，原资料与 staging 保留', 'source_migration_writer_active')
  } else if (['resume_documents', 'resume_pdfs', 'resume_workspace_state', 'resume_local_fields'].some(table => db.query(`SELECT 1 FROM ${table} LIMIT 1`).get()))
    failure('发现无迁移清单的简历 staging，原资料保留，请先处理恢复状态')
  const prepared = await prepareLegacyResumeSources(input.dataDir, accounts, prior?.sources)
  const manifest: Manifest = { schema_version: 1, accounts, sources: prepared }
  const files = prepared.flatMap(account => account.files)
  if (files.length && !input.allowLegacyMigration) failure('存在旧简历；请在停写并备份后显式允许源迁移', 'source_migration_required')
  if (prior && canonicalSyncJson(prior) !== canonicalSyncJson(manifest)) failure('简历迁移期间旧资料发生变化，原资料与 staging 保留', 'source_migration_writer_active')
  if (run) { if (files.length) await verifySourceMigrationBackup(run.backup_path, files) }
  else {
    const backupPath = files.length ? await createSourceMigrationBackup(db, input.dataDir, 'resume', files) : ''
    const created = { run_id: crypto.randomUUID(), manifest: canonicalSyncJson(manifest), backup_path: backupPath }
    db.transaction(() => {
      if (db.query('SELECT 1 FROM source_migrations WHERE module=?').get('resume') || db.query('SELECT 1 FROM source_migration_runs WHERE module=?').get('resume'))
        failure('简历迁移已由另一启动流程推进，请重新检查状态')
      db.query('INSERT INTO source_migration_runs VALUES (?,?,?,?)').run('resume', created.run_id, created.manifest, created.backup_path)
    }).immediate()
    run = created
  }
  const currentRun = run
  const assertMigration = () => {
    if (db.query('SELECT 1 FROM source_migrations WHERE module=?').get('resume') ||
      !db.query('SELECT 1 FROM source_migration_runs WHERE module=? AND run_id=? AND manifest=? AND backup_path=?').get('resume', currentRun.run_id, currentRun.manifest, currentRun.backup_path))
      failure('简历迁移权限或清单已变化，当前事务停止')
  }
  const completed = (account: string, key: string) => Boolean(db.query('SELECT 1 FROM source_migration_stages WHERE module=? AND run_id=? AND account_id=? AND stage_key=?').get('resume', currentRun.run_id, account, key))
  const stage = (account: string, key: string, action: () => void) => db.transaction(() => {
    assertMigration()
    if (completed(account, key)) return
    action()
    assertMigration()
    db.query('INSERT INTO source_migration_stages VALUES (?,?,?,?)').run('resume', currentRun.run_id, account, key)
  }).immediate()
  for (const account of accounts) {
    const source = prepared.find(value => value.accountId === account), editor = source?.files.find(file => file.kind === 'editor')
    if (!completed(account, 'editor')) {
      const state = await readLegacyResumeState(editor ? join(currentRun.backup_path, editor.relativePath) : undefined, account, source?.idMap)
      stage(account, 'editor', () => input.repository.importLegacy(account, state.state, [], assertMigration))
    }
    // The legacy reader selected the first sorted PDF. Keep that choice while preserving every other PDF.
    for (const file of source?.files.filter(value => value.kind === 'pdf').sort((a, b) => Number(b.id === 'pdf') - Number(a.id === 'pdf')) ?? []) {
      if (completed(account, file.relativePath)) continue
      const bytes = await readFile(join(currentRun.backup_path, file.relativePath))
      if (bytes.byteLength !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.hash) failure('简历迁移快照文件发生变化，staging 保留', 'source_backup_invalid')
      stage(account, file.relativePath, () => input.repository.stageLegacyPdf(account, { id: file.id!, filename: file.filename, bytes }, assertMigration))
    }
    for (const file of source?.files.filter(value => value.kind === 'incomplete_write') ?? []) stage(account, file.relativePath, () => {
      db.query('INSERT INTO source_recovery_material VALUES (?,?,?,?,?,?,?)').run('resume', account, file.relativePath, file.hash, file.size, file.kind, currentRun.backup_path)
    })
  }
  const finalSources = await prepareLegacyResumeSources(input.dataDir, accounts, prepared)
  if (canonicalSyncJson(finalSources) !== canonicalSyncJson(prepared)) failure('简历迁移期间有旧 writer 修改资料，staging 保留', 'source_migration_writer_active')
  if (files.length) await verifySourceMigrationBackup(currentRun.backup_path, files)
  db.transaction(() => {
    assertMigration()
    db.query('INSERT INTO source_migrations VALUES (?,?,?,?,?)').run('resume', 1, currentRun.manifest, currentRun.backup_path, new Date().toISOString())
    for (const account of accounts) input.sync.seed(account)
    db.query('DELETE FROM source_migration_stages WHERE module=? AND run_id=?').run('resume', currentRun.run_id)
    db.query('DELETE FROM source_migration_runs WHERE module=? AND run_id=?').run('resume', currentRun.run_id)
  }).immediate()
}
