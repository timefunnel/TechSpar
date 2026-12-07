import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { AppError, canonicalSyncJson } from '@techspar/core'
import type { BunSessionSourceRepository, BunSyncRepository, PreparedSessionAccount } from '@techspar/db'
import { runStoppedSourceMigration } from './source-migration-runner.ts'

export async function activateSessionSource(input: { dataDir: string; repository: BunSessionSourceRepository; sync: BunSyncRepository; allowLegacyMigration: boolean }): Promise<void> {
  return runStoppedSourceMigration<PreparedSessionAccount>({ database: input.repository.database, dataDir: input.dataDir, module: 'interview_sessions', label: '会话',
    sourceTables: ['session_source_state', 'session_local_runtime', 'session_source_staging'], allowLegacyMigration: input.allowLegacyMigration,
    prepare: async accounts => input.repository.prepareLegacy(accounts),
    hasLegacySources: sources => sources.some(source => source.sessions.length > 0 || source.controlCount > 0),
    verifyDatabaseBackup(database, sources) {
      const actual = input.repository.prepareLegacy(sources.map(source => source.accountId), database)
      if (canonicalSyncJson(actual) !== canonicalSyncJson(sources)) throw new AppError('会话数据库备份与迁移清单不一致，staging 保留', 409, 'source_backup_invalid')
    },
    async stage(context, sources) {
      if (!sources.some(source => source.sessions.length)) return
      const snapshot = new Database(join(context.backupPath, 'database.sqlite'), { readonly: true })
      try {
        for (const source of sources) for (const session of source.sessions)
          context.stage(source.accountId, session.id, () => input.repository.stageLegacy(source.accountId, session, snapshot, context.guard))
      } finally { snapshot.close() }
    },
    activate: (context, sources) => input.repository.activateLegacy(sources, context.guard),
    seed: account => input.sync.seed(account),
  })
}
