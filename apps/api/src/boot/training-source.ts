import { chmod, cp, lstat, mkdir, open, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { AppError } from '@techspar/core'
import { prepareLegacyTrainingSources } from '@techspar/platform'
import type { BunSyncRepository, BunTrainingPreferencesRepository } from '@techspar/db'
import { Database } from 'bun:sqlite'

async function flushSnapshot(path: string): Promise<void> {
  const info = await lstat(path)
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await flushSnapshot(join(path, name))
    if (process.platform === 'win32') return // Windows cannot fsync a POSIX directory handle.
  }
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

export async function activateTrainingSource(input: { dataDir: string; repository: BunTrainingPreferencesRepository; sync: BunSyncRepository; allowLegacyMigration: boolean }): Promise<void> {
  const { repository, sync } = input, db = repository.database
  if (db.query('SELECT 1 FROM source_migrations WHERE module=? AND schema_version=1').get('training_preferences')) return
  if (db.query('SELECT 1 FROM source_migrations WHERE module=?').get('training_preferences')) throw new AppError('训练偏好迁移版本无法识别，已停止启动', 503, 'source_migration_version')
  if (db.query('SELECT 1 FROM training_preferences LIMIT 1').get()) throw new AppError('存在无迁移标记的训练源，请先处理恢复状态', 503, 'source_migration_incomplete')
  const accounts = db.query<{ id: string }, []>('SELECT id FROM users ORDER BY id').all().map(row => row.id)
  const prepared = await prepareLegacyTrainingSources(input.dataDir, accounts)
  if (prepared.length && !input.allowLegacyMigration) throw new AppError('存在旧训练偏好；请在停写并备份后显式允许源迁移', 503, 'source_migration_required')
  let backupPath = ''
  if (prepared.length) {
    backupPath = join(input.dataDir, '.source-backups', `training-${crypto.randomUUID()}`)
    await mkdir(backupPath, { recursive: true, mode: 0o700 })
    const snapshot = join(backupPath, 'database.sqlite')
    db.query('VACUUM INTO ?').run(snapshot)
    await chmod(snapshot, 0o600)
    const copy = new Database(snapshot, { readonly: true })
    try {
      const integrity = copy.query<{ quick_check: string }, []>('PRAGMA quick_check').all()
      if (integrity.length !== 1 || integrity[0]?.quick_check !== 'ok') throw new AppError('源迁移备份校验失败，已停止启动', 503, 'source_backup_invalid')
    } finally { copy.close() }
    await cp(join(input.dataDir, 'users'), join(backupPath, 'users'), { recursive: true, force: false, errorOnExist: true,
      filter: async path => {
        if ((await lstat(path)).isSymbolicLink()) throw new AppError('用户资料含符号链接，无法建立独立迁移快照，已停止启动', 503, 'source_backup_invalid_path')
        return true
      } })
    for (const source of prepared) {
      const target = join(backupPath, source.relativePath)
      if (createHash('sha256').update(await readFile(target)).digest('hex') !== source.hash) throw new AppError('迁移文件快照不一致，已停止并保留备份', 409, 'source_backup_invalid')
      const current = await readFile(join(input.dataDir, source.relativePath))
      if (createHash('sha256').update(current).digest('hex') !== source.hash) throw new AppError('迁移期间旧源发生变化，已停止并保留备份', 409, 'source_migration_writer_active')
    }
    await flushSnapshot(backupPath)
  }
  const manifest = prepared.map(source => ({ account_id: source.accountId, path: source.relativePath, hash: source.hash, size: source.bytes.byteLength }))
  repository.activateLegacy({ records: prepared, manifest, backupPath }, () => { for (const account of accounts) sync.seed(account) })
}
