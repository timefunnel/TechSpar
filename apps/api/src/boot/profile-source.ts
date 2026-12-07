import { Database } from 'bun:sqlite'
import { AppError } from '@techspar/core'
import { prepareLegacyProfileSources, type PreparedProfileAccount } from '@techspar/platform'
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
export async function activateProfileSource(input: { dataDir: string; repository: BunProfileSourceRepository; sync: BunSyncRepository; allowLegacyMigration: boolean }): Promise<void> {
  const database = input.repository.database
  return runStoppedSourceMigration<PreparedProfileAccount>({ database, dataDir: input.dataDir, module: 'profile', label: '画像', allowLegacyMigration: input.allowLegacyMigration,
    sourceTables: ['profile_baselines', 'profile_events', 'profile_artifacts', 'profile_local_state'],
    prepare: accounts => prepareLegacyProfileSources(input.dataDir, accounts, historicalSessions(database)), seed: account => input.sync.seed(account),
    verifyDatabaseBackup(snapshot, sources) {
      const sessions = historicalSessions(snapshot)
      for (const source of sources) if (JSON.stringify(sessions.get(source.accountId) ?? []) !== JSON.stringify(source.historicalSessionIds)) throw new AppError('画像数据库备份中的历史边界与迁移清单不一致', 503, 'source_backup_invalid')
    },
    async stage(context, sources) {
      for (const source of sources) {
        for (const file of source.files) if (file.kind === 'recovery') context.recovery(source.accountId, file)
        context.stage(source.accountId, 'baseline', () => input.repository.stageLegacy(source.accountId, source.capsule, source.identity, source.viewMarker, context.guard))
      }
    },
    activate(context, sources) { for (const source of sources) input.repository.verifyStaged(source.accountId, source.capsule, source.identity, source.viewMarker, context.guard) },
  })
}
