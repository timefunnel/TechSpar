import { decodeKnowledgeUtf8, prepareLegacyKnowledgeSources, type PreparedKnowledgeAccount } from '@techspar/platform'
import type { BunKnowledgeSourceRepository, BunSyncRepository } from '@techspar/db'
import { runStoppedSourceMigration } from './source-migration-runner.ts'

export async function activateKnowledgeSource(input: { dataDir: string; repository: BunKnowledgeSourceRepository; sync: BunSyncRepository; allowLegacyMigration: boolean }): Promise<void> {
  return runStoppedSourceMigration<PreparedKnowledgeAccount>({ database: input.repository.database, dataDir: input.dataDir, module: 'knowledge', label: '知识库',
    sourceTables: ['knowledge_topics', 'knowledge_documents', 'knowledge_high_frequency', 'knowledge_initialized'], allowLegacyMigration: input.allowLegacyMigration,
    prepare: accounts => prepareLegacyKnowledgeSources(input.dataDir, accounts), seed: account => input.sync.seed(account),
    async stage(context, sources) {
      for (const source of sources) {
        const account = source.accountId
        for (const topic of source.topics) context.stage(account, `topic:${topic.id}`, () => input.repository.stageLegacyTopic(account, topic.id, { name: topic.name, icon: topic.icon, directoryId: topic.directoryId }, context.guard))
        for (const file of source.files) {
          if (file.kind === 'recovery') { context.recovery(account, file); continue }
          if (!['document', 'high_frequency'].includes(file.kind) || context.completed(account, file.relativePath)) continue
          const text = decodeKnowledgeUtf8(await context.read(file))
          context.stage(account, file.relativePath, () => file.kind === 'document'
            ? input.repository.stageLegacyDocument(account, { id: file.id!, directoryId: file.directoryId!, filename: file.filename!, text }, context.guard)
            : input.repository.stageLegacyHighFrequency(account, file.topicId!, text, context.guard))
        }
        for (const document of source.defaults) context.stage(account, `default:${document.id}`, () => input.repository.stageLegacyDocument(account, document, context.guard))
        context.stage(account, 'initialized', () => input.repository.markLegacyInitialized(account, context.guard))
      }
    },
  })
}
