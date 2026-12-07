import { AppError } from '@techspar/core'
import { prepareLegacyTrainingSources } from '@techspar/platform'
import type { BunSyncRepository, BunTrainingPreferencesRepository } from '@techspar/db'
import { createSourceMigrationBackup } from './source-backup.ts'

export async function activateTrainingSource(input: { dataDir: string; repository: BunTrainingPreferencesRepository; sync: BunSyncRepository; allowLegacyMigration: boolean }): Promise<void> {
  const { repository, sync } = input, db = repository.database
  if (db.query('SELECT 1 FROM source_migrations WHERE module=? AND schema_version=1').get('training_preferences')) return
  if (db.query('SELECT 1 FROM source_migrations WHERE module=?').get('training_preferences')) throw new AppError('训练偏好迁移版本无法识别，已停止启动', 503, 'source_migration_version')
  if (db.query('SELECT 1 FROM training_preferences LIMIT 1').get()) throw new AppError('存在无迁移标记的训练源，请先处理恢复状态', 503, 'source_migration_incomplete')
  const accounts = db.query<{ id: string }, []>('SELECT id FROM users ORDER BY id').all().map(row => row.id)
  const prepared = await prepareLegacyTrainingSources(input.dataDir, accounts)
  if (prepared.length && !input.allowLegacyMigration) throw new AppError('存在旧训练偏好；请在停写并备份后显式允许源迁移', 503, 'source_migration_required')
  const backupPath = prepared.length ? await createSourceMigrationBackup(db, input.dataDir, 'training', prepared) : ''
  const manifest = prepared.map(source => ({ account_id: source.accountId, path: source.relativePath, hash: source.hash, size: source.bytes.byteLength }))
  repository.activateLegacy({ records: prepared, manifest, backupPath }, () => { for (const account of accounts) sync.seed(account) })
}
