import { Database } from 'bun:sqlite'
import { AppError, canonicalSyncJson, validateProfileArchive, type ProfileArchiveKind, type ProfileArchiveSnapshot } from '@techspar/core'
import { SyncAccountIdSchema, SyncContentSchema, type SyncBlobReference, type SyncContent } from '@techspar/contracts'
import { profileSourceTables } from './profile-source-repository.ts'

const exists = (db: Database, table: string) => Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
const columns = (db: Database, table: string) => db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(row => row.name)
function fail(message: string, code = 'invalid_archive_profile'): never { throw new AppError(message, 400, code) }
function content(bytes: Uint8Array): SyncContent {
  let parsed: unknown
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { fail('画像归档源 UTF-8 或 JSON 无效，原材料保留') }
  return SyncContentSchema.parse(parsed)
}
function *rows<T>(db: Database, sql: string, ...args: string[]): Iterable<T> {
  const statement = db.prepare<T, string[]>(sql)
  try { yield* statement.iterate(...args) } finally { statement.finalize() }
}
function requireTables(db: Database): void {
  for (const table of Object.values(profileSourceTables)) if (!exists(db, table) || columns(db, table).length !== 3 || !['user_id', 'entity_id', 'content'].every(field => columns(db, table).includes(field))) fail('画像归档源表缺失或字段无法识别，请升级', 'archive_upgrade_required')
}
/** Portable archives retain only source tables; local view markers, task generations and indices are excluded. */
export function copyPersonalProfile(source: Database, target: Database, owner: string, copyBlob: (ref: SyncBlobReference) => void): void {
  if (!Object.values(profileSourceTables).some(table => exists(source, table))) return
  requireTables(source)
  if (!exists(source, 'source_migrations') || !source.query("SELECT 1 FROM source_migrations WHERE module='profile' AND schema_version=1").get()) fail('画像源尚未激活，不能导出暂存数据', 'source_archive_incomplete')
  for (const table of Object.values(profileSourceTables)) target.exec(`CREATE TABLE ${table}(user_id TEXT NOT NULL,entity_id TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(user_id,entity_id))`)
  target.exec('CREATE TABLE profile_archive_state(user_id TEXT PRIMARY KEY,schema_version INTEGER NOT NULL)')
  target.query('INSERT INTO profile_archive_state VALUES (?,1)').run(owner)
  const references = new Map<string, SyncBlobReference>()
  for (const table of Object.values(profileSourceTables)) for (const row of rows<{ entity_id: string; bytes: Uint8Array }>(source, `SELECT entity_id,CAST(content AS BLOB) AS bytes FROM ${table} WHERE user_id=? ORDER BY entity_id`, owner)) {
    const value = content(row.bytes)
    target.query(`INSERT INTO ${table} VALUES (?,?,?)`).run(owner, row.entity_id, canonicalSyncJson(value))
    for (const ref of value.blobs) {
      const previous = references.get(ref.handle)
      if (previous && canonicalSyncJson(previous) !== canonicalSyncJson(ref)) fail('画像导出附件句柄对应不同原材料')
      references.set(ref.handle, ref)
    }
  }
  for (const ref of references.values()) copyBlob(ref)
}
export async function profileArchiveSnapshot(db: Database, readBlob: (owner: string, ref: SyncBlobReference) => Uint8Array, expectedOwner?: string): Promise<Map<string, ProfileArchiveSnapshot>> {
  const portable = exists(db, 'profile_archive_state'), present = Object.values(profileSourceTables).some(table => exists(db, table)), result = new Map<string, ProfileArchiveSnapshot>()
  if (!present && !portable) return result
  requireTables(db)
  if (!portable && (!exists(db, 'source_migrations') || !db.query("SELECT 1 FROM source_migrations WHERE module='profile' AND schema_version=1").get())) fail('归档画像是未激活的暂存材料', 'source_archive_incomplete')
  const owners = new Set<string>()
  const addOwner = (owner: string) => {
    if (!SyncAccountIdSchema.safeParse(owner).success || expectedOwner !== undefined && owner !== expectedOwner) fail('归档画像含其他账户或无归属材料', 'archive_account_mismatch')
    owners.add(owner)
  }
  if (portable) {
    if (columns(db, 'profile_archive_state').length !== 2 || !['user_id', 'schema_version'].every(field => columns(db, 'profile_archive_state').includes(field))) fail('画像归档清单结构无法识别', 'archive_upgrade_required')
    for (const row of rows<{ user_id: string; schema_version: number }>(db, 'SELECT * FROM profile_archive_state')) { addOwner(row.user_id); if (row.schema_version !== 1) fail('画像归档版本无法识别', 'archive_upgrade_required') }
  }
  for (const table of Object.values(profileSourceTables)) for (const row of rows<{ user_id: string }>(db, `SELECT DISTINCT user_id FROM ${table}`)) {
    addOwner(row.user_id)
    if (portable && !db.query('SELECT 1 FROM profile_archive_state WHERE user_id=?').get(row.user_id)) fail('画像源缺少账户归档清单')
    if (!portable && exists(db, 'users') && !db.query('SELECT 1 FROM users WHERE id=?').get(row.user_id)) fail('画像源包含未知账户，未导入', 'archive_account_mismatch')
  }
  if (!portable && expectedOwner !== undefined) addOwner(expectedOwner)
  for (const owner of owners) {
    const snapshot: ProfileArchiveSnapshot = { sources: [], blobs: [] }, references = new Map<string, SyncBlobReference>()
    for (const [type, table] of Object.entries(profileSourceTables) as Array<[ProfileArchiveKind, string]>) for (const row of rows<{ entity_id: string; bytes: Uint8Array }>(db, `SELECT entity_id,CAST(content AS BLOB) AS bytes FROM ${table} WHERE user_id=? ORDER BY entity_id`, owner)) {
      const value = content(row.bytes)
      snapshot.sources.push({ key: { type, id: row.entity_id }, content: value })
      for (const ref of value.blobs) {
        const previous = references.get(ref.handle)
        if (previous && canonicalSyncJson(previous) !== canonicalSyncJson(ref)) fail('归档画像附件句柄不一致')
        references.set(ref.handle, ref)
      }
    }
    snapshot.blobs = [...references.values()].map(reference => ({ reference, bytes: readBlob(owner, reference) }))
    await validateProfileArchive(snapshot)
    result.set(owner, snapshot)
  }
  return result
}
