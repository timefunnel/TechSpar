import { join } from 'node:path'
import { prepareLegacyResumeSources, readLegacyResumeState, type PreparedResumeAccount } from '@techspar/platform'
import type { BunResumeSourceRepository, BunSyncRepository } from '@techspar/db'
import { runStoppedSourceMigration } from './source-migration-runner.ts'

export async function activateResumeSource(input: { dataDir: string; repository: BunResumeSourceRepository; sync: BunSyncRepository; allowLegacyMigration: boolean }): Promise<void> {
  return runStoppedSourceMigration<PreparedResumeAccount>({ database: input.repository.database, dataDir: input.dataDir, module: 'resume', label: '简历',
    sourceTables: ['resume_documents', 'resume_pdfs', 'resume_workspace_state', 'resume_local_fields'], allowLegacyMigration: input.allowLegacyMigration,
    prepare: (accounts, previous) => prepareLegacyResumeSources(input.dataDir, accounts, previous), seed: account => input.sync.seed(account),
    async stage(context, sources) {
      for (const account of context.accounts) {
        const source = sources.find(value => value.accountId === account), editor = source?.files.find(file => file.kind === 'editor')
        if (!context.completed(account, 'editor')) {
          if (editor) await context.read(editor)
          const state = await readLegacyResumeState(editor ? join(context.backupPath, editor.relativePath) : undefined, account, source?.idMap)
          context.stage(account, 'editor', () => input.repository.importLegacy(account, state.state, [], context.guard))
        }
        for (const file of source?.files.filter(value => value.kind === 'pdf').sort((a, b) => Number(b.id === 'pdf') - Number(a.id === 'pdf')) ?? []) {
          if (context.completed(account, file.relativePath)) continue
          const bytes = await context.read(file)
          context.stage(account, file.relativePath, () => input.repository.stageLegacyPdf(account, { id: file.id!, filename: file.filename, bytes }, context.guard))
        }
        for (const file of source?.files.filter(value => value.kind === 'incomplete_write') ?? []) context.recovery(account, file)
      }
    },
  })
}
