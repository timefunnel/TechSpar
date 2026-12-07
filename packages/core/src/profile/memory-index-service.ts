import { ProfileIndexDigestSchema } from '@techspar/contracts'
import type { RequestContext } from '../kernel/context.ts'
import { AppError, AuthenticationError } from '../kernel/errors.ts'
import type { EmbeddingUseCases } from '../provider/ports.ts'
import type { ProfileMemoryIndexStatus, ProfileMemoryIndexStore, ProfileMemorySourceEntry, ProfileSourceRepository } from './ports.ts'
import { profileMatchingVectors } from './review-evidence.ts'

const BATCH = 128
function user(context: RequestContext): string { if (!context.userId) throw new AuthenticationError(); context.signal.throwIfAborted(); return context.userId }

/** Rebuild is an explicit local action. Copying accepted sources never calls this service. */
export class ProfileMemoryIndexService {
  constructor(private readonly sources: ProfileSourceRepository, private readonly store: ProfileMemoryIndexStore, private readonly embeddings: EmbeddingUseCases) {}
  async rebuild(context: RequestContext): Promise<ProfileMemoryIndexStatus> {
    const account = user(context), source = this.sources.memorySource(account)
    this.sources.assertBasis(account, source.basis)
    const configuration = ProfileIndexDigestSchema.parse(await this.embeddings.signature(context))
    context.signal.throwIfAborted()
    this.store.invalidate(account)
    const fence = this.store.begin(account, source.source_hash, configuration), entries: Array<ProfileMemorySourceEntry & { embedding: Float32Array }> = []
    try {
      for (let offset = 0; offset < source.entries.length; offset += BATCH) {
        context.signal.throwIfAborted()
        const batch = source.entries.slice(offset, offset + BATCH), texts = batch.map(entry => entry.content), vectors = await this.embeddings.embed(context, texts)
        profileMatchingVectors(texts, vectors)
        batch.forEach((entry, index) => entries.push({ ...entry, embedding: vectors[index]! }))
      }
      context.signal.throwIfAborted()
      if (await this.embeddings.signature(context) !== configuration) throw new AppError('索引生成期间模型配置已改变，旧向量未接受', 409, 'profile_index_stale')
      const current = this.sources.memorySource(account)
      this.sources.assertBasis(account, current.basis)
      if (current.source_hash !== source.source_hash) throw new AppError('索引生成期间画像记忆源已改变，旧向量未接受', 409, 'profile_index_stale')
      this.store.finish(account, fence, entries)
      return this.store.status(account, source.source_hash, configuration)
    } catch (error) {
      let recorded: boolean
      try { recorded = this.store.fail(account, fence, error instanceof Error ? error.message : String(error)) }
      catch (recordError) { throw new AggregateError([error, recordError], '索引失败且失败状态登记出错，源文本保留') }
      if (!recorded) throw new AggregateError([error, new AppError('索引执行代际已被其他操作替换', 409, 'profile_index_superseded')], '旧索引失败；执行代际已变化，未修改新索引任务状态')
      throw error
    }
  }
  async memories(context: RequestContext): Promise<Array<ProfileMemorySourceEntry & { embedding: Float32Array }>> {
    const account = user(context), source = this.sources.memorySource(account)
    this.sources.assertBasis(account, source.basis)
    if (!source.entries.length) return []
    const configuration = ProfileIndexDigestSchema.parse(await this.embeddings.signature(context))
    context.signal.throwIfAborted()
    return this.store.read(account, source.source_hash, configuration)
  }
  async status(context: RequestContext): Promise<ProfileMemoryIndexStatus> {
    const account = user(context), source = this.sources.memorySource(account), configuration = ProfileIndexDigestSchema.parse(await this.embeddings.signature(context))
    context.signal.throwIfAborted(); return this.store.status(account, source.source_hash, configuration)
  }
  invalidate(context: RequestContext): void { this.store.invalidate(user(context)) }
}
