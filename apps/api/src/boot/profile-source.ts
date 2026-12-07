import { Database } from 'bun:sqlite'
import { AppError, canonicalSyncJson } from '@techspar/core'
import { prepareLegacyProfileSources, sourceLegacyUuid, type PreparedProfileAccount } from '@techspar/platform'
import { SyncAccountIdSchema, SyncProfileLegacyMemoryTextSchema, type SyncProfileLegacyMemoryText } from '@techspar/contracts'
import type { BunProfileSourceRepository, BunSyncRepository } from '@techspar/db'
import { runStoppedSourceMigration } from './source-migration-runner.ts'

function historicalSessions(database: Database): Map<string, string[]> {
  if (!database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").get()) return new Map()
  const result = new Map<string, string[]>()
  for (const row of database.query<{ user_id: string; session_id: string }, []>("SELECT user_id,session_id FROM sessions WHERE review IS NOT NULL OR status IN ('reviewed','done') ORDER BY user_id,session_id").all()) {
    const ids = result.get(row.user_id) ?? []; ids.push(row.session_id); result.set(row.user_id, ids)
  }
  return result
}
function legacyMemoryText(database: Database): Map<string, SyncProfileLegacyMemoryText[]> {
  if (!database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_vectors'").get()) return new Map()
  if (database.query("SELECT 1 FROM memory_vectors WHERE chunk_type IN ('session_summary','insight','weak_point') AND (length(CAST(content AS BLOB))>? OR length(CAST(metadata AS BLOB))>?) LIMIT 1").get(50 * 1024 * 1024, 50 * 1024 * 1024)) throw new AppError('旧画像记忆单件超过 50 MiB，原数据库保留', 413, 'source_migration_capacity')
  type Row = { id: string; user_id: string | null; chunk_type: string; content: Uint8Array; topic: string | null; session_id: string | null; metadata: Uint8Array | null; created_at: string | null }
  const result = new Map<string, SyncProfileLegacyMemoryText[]>(), decoder = new TextDecoder('utf-8', { fatal: true })
  const statement = database.prepare<Row, []>("SELECT CAST(id AS TEXT) id,user_id,chunk_type,CAST(content AS BLOB) content,topic,session_id,CAST(metadata AS BLOB) metadata,created_at FROM memory_vectors WHERE chunk_type IN ('session_summary','insight','weak_point') ORDER BY user_id,id")
  try {
    for (const row of statement.iterate()) {
      if (!SyncAccountIdSchema.safeParse(row.user_id).success) throw new AppError('旧画像记忆文本缺少账户归属，原数据库保留', 409, 'source_migration_account_mapping_required')
      const account = row.user_id!; let content: string, metadata: unknown
      try { content = decoder.decode(row.content); metadata = row.metadata === null ? null : JSON.parse(decoder.decode(row.metadata)) }
      catch { throw new AppError('旧画像记忆正文或元数据的 UTF-8 / JSON 无效，原数据库保留', 409, 'source_migration_invalid_file') }
      const parsed = SyncProfileLegacyMemoryTextSchema.safeParse({ id: sourceLegacyUuid('profile-memory-text-v1', account, row.id), chunk_type: row.chunk_type, content, topic: row.topic, session_id: row.session_id, metadata, created_at: row.created_at })
      if (!parsed.success) throw new AppError('旧画像记忆文本含未知字段或无效引用，原数据库保留', 409, 'source_migration_invalid_file')
      const items = result.get(account) ?? []
      if (items.length >= 20000) throw new AppError('旧画像记忆文本超过单个历史分支的结构上限，原数据库保留', 413, 'source_migration_capacity')
      items.push(parsed.data); result.set(account, items)
    }
  } finally { statement.finalize() }
  return result
}
export async function activateProfileSource(input: { dataDir: string; repository: BunProfileSourceRepository; sync: BunSyncRepository; allowLegacyMigration: boolean }): Promise<void> {
  const database = input.repository.database
  return runStoppedSourceMigration<PreparedProfileAccount>({ database, dataDir: input.dataDir, module: 'profile', label: '画像', allowLegacyMigration: input.allowLegacyMigration,
    sourceTables: ['profile_baselines', 'profile_events', 'profile_artifacts', 'profile_local_state'],
    prepare: accounts => prepareLegacyProfileSources(input.dataDir, accounts, historicalSessions(database), legacyMemoryText(database)), seed: account => input.sync.seed(account),
    hasLegacySources: sources => sources.some(source => Boolean(source.capsule.legacy_memory_text?.length)),
    verifyDatabaseBackup(snapshot, sources) {
      const sessions = historicalSessions(snapshot)
      for (const source of sources) if (JSON.stringify(sessions.get(source.accountId) ?? []) !== JSON.stringify(source.historicalSessionIds)) throw new AppError('画像数据库备份中的历史边界与迁移清单不一致', 503, 'source_backup_invalid')
      const memories = legacyMemoryText(snapshot)
      for (const source of sources) if (canonicalSyncJson(memories.get(source.accountId) ?? []) !== canonicalSyncJson(source.capsule.legacy_memory_text ?? [])) throw new AppError('画像数据库备份中的已接受记忆文本与清单不一致', 503, 'source_backup_invalid')
    },
    async stage(context, sources) {
      for (const source of sources) {
        for (const file of source.files) if (file.kind === 'recovery') context.recovery(source.accountId, file)
        context.stage(source.accountId, 'baseline', () => input.repository.stageLegacy(source.accountId, source.capsule, source.identity, source.viewMarker, context.guard))
      }
    },
    activate(context, sources) {
      for (const source of sources) input.repository.verifyStaged(source.accountId, source.capsule, source.identity, source.viewMarker, context.guard)
      if (database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_vectors'").get()) database.query("DELETE FROM memory_vectors WHERE chunk_type IN ('session_summary','insight','weak_point')").run()
    },
  })
}
