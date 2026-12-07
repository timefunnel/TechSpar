import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { AppError, canonicalSyncJson, decodeCopilotPrepSource } from '@techspar/core'
import { prepareLegacyCopilotSources, readLegacyCopilotRecord, type BunCopilotSourceRepository, type BunSyncRepository, type CopilotLegacyParent, type PreparedCopilotAccount } from '@techspar/db'
import { runStoppedSourceMigration } from './source-migration-runner.ts'

function *originalRecords(snapshot: Database, sources: readonly PreparedCopilotAccount[], instanceId: string) {
  for (const source of sources) {
    const parents = new Map<string, CopilotLegacyParent>()
    for (const prep of source.preps) {
      const record = readLegacyCopilotRecord(snapshot, 'copilot_prep', source.accountId, prep.id, instanceId), checkpoint = decodeCopilotPrepSource(record.content, () => record.bytes).checkpoint
      if (checkpoint.result) parents.set(prep.id, { hash: record.content.blobs[0]!.hash, nodeIds: new Set(Object.keys(checkpoint.result.question_strategy_tree.nodes as Record<string, unknown>)) })
      yield record
    }
    for (const session of source.sessions) yield readLegacyCopilotRecord(snapshot, 'copilot_session', source.accountId, session.id, instanceId, parents)
  }
}

export async function activateCopilotSource(input: { dataDir: string; repository: BunCopilotSourceRepository; sync: BunSyncRepository; allowLegacyMigration: boolean }): Promise<void> {
  const instanceId = input.sync.info().instanceId
  return runStoppedSourceMigration<PreparedCopilotAccount>({ database: input.repository.database, dataDir: input.dataDir, module: 'copilot', label: 'Copilot', allowLegacyMigration: input.allowLegacyMigration,
    sourceTables: ['copilot_source_state', 'copilot_local_runtime', 'copilot_session_outputs', 'copilot_source_staging'],
    prepare: async accounts => prepareLegacyCopilotSources(input.repository.database, accounts, instanceId),
    hasLegacySources: sources => sources.some(source => source.preps.length || source.sessions.length),
    verifyDatabaseBackup(database, sources) {
      if (canonicalSyncJson(prepareLegacyCopilotSources(database, sources.map(source => source.accountId), instanceId)) !== canonicalSyncJson(sources)) throw new AppError('Copilot 数据库备份与原件清单不一致，staging 保留', 503, 'source_backup_invalid')
    },
    async stage(context, sources) {
      if (!sources.some(source => source.preps.length || source.sessions.length)) return
      const snapshot = new Database(join(context.backupPath, 'database.sqlite'), { readonly: true })
      try {
        for (const record of originalRecords(snapshot, sources, instanceId)) context.stage(record.accountId, `${record.kind}/${record.id}`, () => input.repository.stageLegacy(record, context.guard))
      } finally { snapshot.close() }
    },
    activate(context, sources) {
      if (sources.some(source => source.preps.length || source.sessions.length)) {
        const snapshot = new Database(join(context.backupPath, 'database.sqlite'), { readonly: true })
        try {
          for (const record of originalRecords(snapshot, sources, instanceId)) input.repository.verifyStaged(record, context.guard)
        } finally { snapshot.close() }
      }
      input.repository.activateLegacy(sources, context.guard)
    }, seed: account => input.sync.seed(account),
  })
}
