import { chmod, cp, lstat, mkdir, open, readdir } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Database } from 'bun:sqlite'
import { AppError } from '@techspar/core'

export type MigrationFile = { relativePath: string; hash: string }
export async function sourceFileHash(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}
async function flushSnapshot(path: string): Promise<void> {
  const info = await lstat(path)
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await flushSnapshot(join(path, name))
    if (process.platform === 'win32') return // Windows cannot fsync a POSIX directory handle.
  }
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}
/** The caller establishes stopped writers before this SQLite + whole-user-directory snapshot. */
export async function createSourceMigrationBackup(database: Database, dataDir: string, module: string, files: readonly MigrationFile[]): Promise<string> {
  if (!/^[a-z0-9_-]+$/.test(module)) throw new Error('Invalid source migration module')
  const directory = join(dataDir, '.source-backups', `${module}-${crypto.randomUUID()}`)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const snapshot = join(directory, 'database.sqlite')
  database.query('VACUUM INTO ?').run(snapshot); await chmod(snapshot, 0o600)
  const copy = new Database(snapshot, { readonly: true })
  try {
    const integrity = copy.query<{ quick_check: string }, []>('PRAGMA quick_check').all()
    if (integrity.length !== 1 || integrity[0]?.quick_check !== 'ok') throw new AppError('源迁移备份校验失败，已停止启动', 503, 'source_backup_invalid')
  } finally { copy.close() }
  let hasUsers = true
  try { await lstat(join(dataDir, 'users')) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; hasUsers = false }
  if (!hasUsers && files.length) throw new AppError('迁移文件缺少用户资料根目录，已停止并保留备份', 409, 'source_backup_invalid')
  if (hasUsers) await cp(join(dataDir, 'users'), join(directory, 'users'), { recursive: true, force: false, errorOnExist: true, filter: async path => {
    if ((await lstat(path)).isSymbolicLink()) throw new AppError('用户资料含符号链接，无法建立独立迁移快照，已停止启动', 503, 'source_backup_invalid_path')
    return true
  } })
  for (const source of files) {
    if (await sourceFileHash(join(directory, source.relativePath)) !== source.hash) throw new AppError('迁移文件快照不一致，已停止并保留备份', 409, 'source_backup_invalid')
    if (await sourceFileHash(join(dataDir, source.relativePath)) !== source.hash) throw new AppError('迁移期间旧源发生变化，已停止并保留备份', 409, 'source_migration_writer_active')
  }
  await flushSnapshot(directory)
  return directory
}
export async function verifySourceMigrationBackup(path: string, files: readonly MigrationFile[]): Promise<void> {
  for (const source of files) if (await sourceFileHash(join(path, source.relativePath)) !== source.hash) throw new AppError('已有源迁移备份校验失败，原资料及 staging 保留', 409, 'source_backup_invalid')
  const snapshot = new Database(join(path, 'database.sqlite'), { readonly: true })
  try { if (snapshot.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new AppError('已有迁移数据库快照校验失败', 409, 'source_backup_invalid') }
  finally { snapshot.close() }
}
