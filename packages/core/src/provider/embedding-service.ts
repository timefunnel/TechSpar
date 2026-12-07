import type { RequestContext } from '../kernel/context.ts'
import { AppError, ProviderNotConfigured } from '../kernel/errors.ts'
import { embeddingModeOf, embeddingTarget, resolveEmbeddingConfig } from './config.ts'
import type { PlatformProviderConfig, ResolvedEmbeddingConfig } from './model.ts'
import type { EmbeddingDriver, EmbeddingDriverFactory, EmbeddingUseCases, ProviderSettingsRepository } from './ports.ts'

function cacheSignature(config: ResolvedEmbeddingConfig): string {
  return [
    config.backend,
    config.api_base,
    config.api_key,
    config.api_model,
    config.local_model,
    config.local_path,
    config.api_batch_size,
  ].join('|')
}

export class EmbeddingService implements EmbeddingUseCases {
  private readonly cache = new Map<string, { signature: string; driver: Promise<EmbeddingDriver> }>()

  constructor(
    private readonly settings: ProviderSettingsRepository,
    private readonly platform: PlatformProviderConfig,
    private readonly drivers: EmbeddingDriverFactory,
  ) {}

  private async config(context: RequestContext,requireAvailable=true): Promise<ResolvedEmbeddingConfig> {
    const stored = context.userId ? await this.settings.loadProvider(context.userId) : undefined
    const config = resolveEmbeddingConfig(stored?.embedding, this.platform)
    if (requireAvailable && embeddingModeOf(config) === 'api' && !config.api_key) throw new ProviderNotConfigured('Embedding')
    return config
  }

  async embed(context: RequestContext, texts: readonly string[]): Promise<readonly Float32Array[]> {
    if (!texts.length) return []
    const config = await this.config(context)
    const key = context.userId || '__global__'
    const signature = cacheSignature(config)
    let cached = this.cache.get(key)
    if (!cached || cached.signature !== signature) {
      cached = { signature, driver: this.drivers.create(config) }
      this.cache.set(key, cached)
    }
    const vectors=await (await cached.driver).embed(texts,context.signal),dimension=vectors[0]?.length
    if(vectors.length!==texts.length||!dimension||vectors.some(vector=>vector.length!==dimension||[...vector].some(value=>!Number.isFinite(value))))throw new AppError('Embedding 服务返回的向量数量、维度或数值无效',502,'invalid_embedding_response')
    return vectors
  }

  async signature(context: RequestContext): Promise<string> {
    const config=await this.config(context,false),mode=embeddingModeOf(config)
    let endpoint=config.api_base
    if(mode==='api'&&endpoint){const url=new URL(endpoint);url.username='';url.password='';url.search='';url.hash='';endpoint=url.toString()}
    const identity=JSON.stringify({version:1,backend:mode,source:config.source,endpoint:mode==='api'?endpoint:null,target:embeddingTarget(config),local_model:mode==='local'?config.local_model:null,local_path:mode==='local'?config.local_path:null})
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(identity))
    return `embedding-config-v1:${[...new Uint8Array(digest)].map(value=>value.toString(16).padStart(2,'0')).join('')}`
  }

  reset(userId?: string): void {
    if (userId) this.cache.delete(userId)
    else this.cache.clear()
  }
}
