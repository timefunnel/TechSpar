import { Database } from 'bun:sqlite'
import { TrainingSettingsSchema, type SyncContent, type SyncEntityKey } from '@techspar/contracts'
import { AppError, defaultTrainingSettings, type SourceUnitOfWork, type TrainingSettings } from '@techspar/core'
import type { SyncSourceAdapter } from './sync-repository.ts'

export const TRAINING_PREFERENCES_KEY: SyncEntityKey = { type: 'training_preferences', id: 'preferences' }
const parse = (value: unknown): TrainingSettings => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 ||
    typeof (value as TrainingSettings).num_questions !== 'number' || typeof (value as TrainingSettings).divergence !== 'number')
    throw new AppError('训练偏好必须同时包含两个数值字段', 422, 'invalid_training_preferences')
  const result = TrainingSettingsSchema.strict().safeParse(value)
  if (!result.success) throw new AppError('训练偏好内容无效', 422, 'invalid_training_preferences')
  return result.data
}
function read(db: Database, userId: string): TrainingSettings | undefined {
  const row = db.query<{ num_questions: number; divergence: number }, [string]>('SELECT num_questions,divergence FROM training_preferences WHERE user_id=?').get(userId)
  return row ? parse(row) : undefined
}
function write(db: Database, userId: string, value: TrainingSettings): void {
  db.query(`INSERT INTO training_preferences(user_id,num_questions,divergence) VALUES (?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET num_questions=excluded.num_questions,divergence=excluded.divergence`).run(userId, value.num_questions, value.divergence)
}
export const trainingPreferencesSource: SyncSourceAdapter = {
  type: 'training_preferences',
  validate(content, id) {
    if (id !== 'preferences' || content.deleted || content.blobs.length || content.schema_version !== 1) throw new AppError('训练偏好只能修改或重置，不能删除或附带文件', 422, 'invalid_training_preferences')
    parse(content.payload)
  },
  read(db, userId, id): SyncContent | null {
    if (id !== 'preferences') return null
    const value = read(db, userId)
    return value ? { schema_version: 1, deleted: false, payload: value, blobs: [] } : null
  },
  write(db, userId, id, content) { this.validate(content, id); write(db, userId, parse(content.payload)) },
  list(db, userId) { const content = this.read(db, userId, 'preferences'); return content ? [{ key: TRAINING_PREFERENCES_KEY, content }] : [] },
}
export class BunTrainingPreferencesRepository {
  constructor(readonly database: Database, private readonly unitOfWork: SourceUnitOfWork) {
    database.exec(`CREATE TABLE IF NOT EXISTS training_preferences (
      user_id TEXT PRIMARY KEY, num_questions INTEGER NOT NULL CHECK(num_questions BETWEEN 5 AND 20), divergence INTEGER NOT NULL CHECK(divergence BETWEEN 1 AND 5)
    )`)
    database.exec(`CREATE TABLE IF NOT EXISTS source_migrations (
      module TEXT PRIMARY KEY, schema_version INTEGER NOT NULL, manifest TEXT NOT NULL, backup_path TEXT NOT NULL, activated_at TEXT NOT NULL
    )`)
  }
  private requireActive(): void {
    if (!this.database.query('SELECT 1 FROM source_migrations WHERE module=? AND schema_version=1').get('training_preferences'))
      throw new AppError('训练偏好源尚未迁移，当前数据已保留', 503, 'source_migration_required')
  }
  async loadTraining(userId: string): Promise<TrainingSettings> { this.requireActive(); return read(this.database, userId) ?? defaultTrainingSettings() }
  async hasTraining(userId: string): Promise<boolean> { this.requireActive(); return read(this.database, userId) !== undefined }
  async saveTraining(userId: string, value: TrainingSettings): Promise<void> {
    this.requireActive()
    const prepared = parse(value)
    this.unitOfWork.run(userId, [TRAINING_PREFERENCES_KEY], () => write(this.database, userId, prepared))
  }
  /** Called only by the stopped-writer source migration before activation. */
  importLegacy(userId: string, value: unknown): void {
    if (this.database.query('SELECT 1 FROM source_migrations WHERE module=?').get('training_preferences')) throw new AppError('训练偏好已迁移，禁止旧源覆盖', 409, 'source_already_migrated')
    if (read(this.database, userId)) throw new AppError('训练偏好源已存在，迁移不能覆盖', 409, 'source_migration_conflict')
    write(this.database, userId, parse(value))
  }
  activateLegacy(input: { records: ReadonlyArray<{ accountId: string; value: unknown }>; manifest: unknown; backupPath: string }, onActivate: () => void): void {
    this.database.transaction(() => {
      if (this.database.query('SELECT 1 FROM source_migrations WHERE module=?').get('training_preferences')) throw new AppError('训练偏好已经迁移', 409, 'source_already_migrated')
      for (const record of input.records) this.importLegacy(record.accountId, record.value)
      onActivate()
      this.database.query('INSERT INTO source_migrations VALUES (?,?,?,?,?)').run('training_preferences', 1, JSON.stringify(input.manifest), input.backupPath, new Date().toISOString())
    }).immediate()
  }
}
