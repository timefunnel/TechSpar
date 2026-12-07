import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { TrainingSettingsSchema } from '@techspar/contracts'
import { AppError, type TrainingSettings } from '@techspar/core'

export type PreparedTrainingSource = { accountId: string; value: TrainingSettings; bytes: Uint8Array; hash: string; relativePath: string }
/** Reads the old source once during stopped-writer migration; normal repository reads never call this. */
export async function prepareLegacyTrainingSources(dataDir: string, accounts: readonly string[]): Promise<PreparedTrainingSource[]> {
  const users = join(dataDir, 'users'), known = new Set(accounts)
  let entries: Dirent[]
  try {
    if (!(await lstat(users)).isDirectory()) throw new AppError('旧用户目录不是独立目录，源迁移已停止', 409, 'source_migration_invalid_path')
    entries = await readdir(users, { withFileTypes: true })
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  const result: PreparedTrainingSource[] = []
  for (const entry of entries) {
    if (entry.isFile()) continue // Root metadata files are not account directories or training sources.
    const accountId = entry.name
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(accountId)) throw new AppError('发现无法识别的旧用户目录，源迁移已停止', 409, 'source_migration_account_mapping_required')
    const directory = join(users, accountId), path = join(directory, 'settings.json')
    const folder = await lstat(directory)
    if (!folder.isDirectory()) throw new AppError('旧用户目录包含非目录或链接，源迁移已停止', 409, 'source_migration_invalid_path')
    let file: Awaited<ReturnType<typeof lstat>>
    try { file = await lstat(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    if (!known.has(accountId)) throw new AppError('旧训练偏好缺少账户归属，请先处理账户映射', 409, 'source_migration_account_mapping_required')
    if (!file.isFile() || file.size > 16_384) throw new AppError('旧训练偏好文件类型或大小无效，原文件已保留', 409, 'source_migration_invalid_file')
    const bytes = await readFile(path)
    let value: unknown
    try { value = JSON.parse(bytes.toString('utf8')) } catch { throw new AppError('旧训练偏好 JSON 损坏，原文件已保留', 409, 'source_migration_invalid_file') }
    const parsed = TrainingSettingsSchema.strict().safeParse(value)
    if (!parsed.success || !value || typeof value !== 'object' || Object.keys(value).length !== 2)
      throw new AppError('旧训练偏好字段无法完整迁移，原文件已保留', 409, 'source_migration_invalid_file')
    result.push({ accountId, value: parsed.data, bytes, hash: createHash('sha256').update(bytes).digest('hex'), relativePath: `users/${accountId}/settings.json` })
  }
  return result
}
