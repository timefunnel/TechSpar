import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, lstatSync, readSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { SyncBindingIdentitySchema, type SyncBindingIdentity } from '@techspar/contracts'
import { AppError, canonicalSyncJson } from '@techspar/core'

function hashFile(path: string): string {
  let info: ReturnType<typeof lstatSync>
  try { info = lstatSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AppError('首次对齐备份丢失，请检查本地资料目录', 409, 'sync_backup_missing')
    throw error
  }
  if (!info.isFile()) throw new AppError('首次对齐备份不是独立文件', 409, 'sync_backup_invalid')
  const file = openSync(path, 'r'), hash = createHash('sha256'), buffer = Buffer.alloc(65536)
  try { for (;;) { const size = readSync(file, buffer); if (!size) break; hash.update(buffer.subarray(0, size)) } return hash.digest('hex') }
  finally { closeSync(file) }
}

/** Copies the migrated SQLite sources before the first remote application; old file modules are migrated separately. */
export function backupAlignmentSources(database: Database, dataDir: string, input: SyncBindingIdentity): void {
  const identity = SyncBindingIdentitySchema.parse(input), key = canonicalSyncJson(identity)
  database.exec('CREATE TABLE IF NOT EXISTS sync_alignment_backups (account_id TEXT PRIMARY KEY, identity TEXT NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL)')
  const previous = database.query<{ identity: string; path: string; hash: string }, [string]>('SELECT identity,path,hash FROM sync_alignment_backups WHERE account_id=?').get(identity.localAccountId)
  if (previous) {
    if (previous.identity !== key) throw new AppError('已有其他云端绑定的本地快照，需要显式处理工作区迁移', 409, 'sync_binding_changed')
    if (hashFile(previous.path) !== previous.hash) throw new AppError('首次对齐备份校验失败，请检查本地资料目录', 409, 'sync_backup_invalid')
    return
  }
  const directory = join(dataDir, '.source-backups')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, `alignment-${identity.localAccountId}-${crypto.randomUUID()}.sqlite`)
  database.query('VACUUM INTO ?').run(path)
  chmodSync(path, 0o600)
  const copy = new Database(path, { readonly: true })
  try {
    const result = copy.query<{ quick_check: string }, []>('PRAGMA quick_check').all()
    if (result.length !== 1 || result[0]?.quick_check !== 'ok') throw new AppError('首次对齐备份校验失败，本地资料保留', 409, 'sync_backup_invalid')
  } finally { copy.close() }
  const hash = hashFile(path)
  const file = openSync(path, 'r')
  try { fsyncSync(file) } finally { closeSync(file) }
  if (process.platform !== 'win32') {
    const folder = openSync(directory, 'r')
    try { fsyncSync(folder) } finally { closeSync(folder) }
  }
  database.query('INSERT INTO sync_alignment_backups VALUES (?,?,?,?)').run(identity.localAccountId, key, path, hash)
}
