import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { AppError, canonicalSyncJson } from '@techspar/core';
import type { BunPersonalSourceRepository, BunSyncRepository, PreparedPersonalSqlAccount } from '@techspar/db';
import { prepareLegacyPersonalFiles, type PreparedPersonalFile } from '@techspar/platform';
import { runStoppedSourceMigration } from './source-migration-runner.ts';
type PreparedPersonalAccount = PreparedPersonalSqlAccount & {
  files: PreparedPersonalFile[];
};
export async function activatePersonalSource(input: {
  dataDir: string;
  repository: BunPersonalSourceRepository;
  sync: BunSyncRepository;
  allowLegacyMigration: boolean;
}): Promise<void> {
  return runStoppedSourceMigration<PreparedPersonalAccount>({ database: input.repository.database, dataDir: input.dataDir, module: 'personal_agent', label: '个人资料',
    sourceTables: ['personal_source_state', 'personal_source_staging', 'personal_upload_staging', 'personal_index_state', 'personal_index_generations'], allowLegacyMigration: input.allowLegacyMigration,
    prepare: async (accounts) => { const sql = input.repository.prepareLegacy(accounts), files = await prepareLegacyPersonalFiles(input.dataDir, sql); return sql.map(source => ({ ...source, files: files.get(source.accountId)! })); },
    hasLegacySources: sources => sources.some(source => source.documents.length || source.conversations.length),
    verifyDatabaseBackup(database, sources) { const actual = input.repository.prepareLegacy(sources.map(source => source.accountId), database), expected = sources.map(({ accountId, documents, conversations }) => ({ accountId, documents, conversations })); if (canonicalSyncJson(actual) !== canonicalSyncJson(expected))
      throw new AppError('个人资料数据库备份与清单不一致，staging 保留', 409, 'source_backup_invalid'); },
    async stage(context, sources) {
      if (!sources.some(source => source.documents.length || source.conversations.length || source.files.length))
        return;
      const snapshot = new Database(join(context.backupPath, 'database.sqlite'), { readonly: true });
      try {
        for (const source of sources) {
          for (const doc of source.documents) {
            const file = source.files.find(file => file.sourceId === doc.sourceId)!;
            if (!context.completed(source.accountId, `document/${doc.sourceId}`)) {
              const bytes = await context.read(file);
              context.stage(source.accountId, `document/${doc.sourceId}`, () => input.repository.stageLegacyDocument(source.accountId, doc, bytes, snapshot, context.guard));
            }
          }
          for (const conversation of source.conversations)
            context.stage(source.accountId, `conversation/${conversation.sourceId}`, () => input.repository.stageLegacyConversation(source.accountId, conversation, snapshot, context.guard));
          for (const file of source.files)
            if (file.kind === 'orphan')
              context.recovery(source.accountId, file);
        }
      }
      finally {
        snapshot.close();
      }
    },
    activate: (context, sources) => input.repository.activateLegacy(sources, context.guard, new Map(sources.flatMap(source => source.files.filter(file => file.kind === 'original').map(file => [`${source.accountId}/${file.sourceId!}`, file.hash] as const)))), seed: account => input.sync.seed(account),
  });
}
