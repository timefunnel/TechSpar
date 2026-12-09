import type { AuthPolicy, UserRepository } from '../account/ports.ts'
import type { RequestContext } from '../kernel/context.ts'
import { AppError, AuthenticationError } from '../kernel/errors.ts'
import {
  embeddingTarget,
  normalizeLlmSettings,
  platformEmbeddingReady,
  platformLlmReady,
  resolveEmbeddingConfig,
  resolveLlmConfig,
} from './config.ts'
import {
  DEFAULT_LLM_PROFILE_ID,
  DEFAULT_LLM_PROFILE_NAME,
  defaultTrainingSettings,
  emptyEmbeddingSettings,
  emptyServiceSettings,
  type LlmProfile,
  type LlmSettings,
  type PlatformProviderConfig,
  type SettingsUpdateInput,
  type SettingsView,
} from './model.ts'
import type { ProviderSettingsRepository, SettingsUseCases, StoredProviderSettings, VectorIndexControl } from './ports.ts'

export class SettingsService implements SettingsUseCases {
  constructor(
    private readonly repository: ProviderSettingsRepository,
    private readonly users: UserRepository,
    private readonly indexes: VectorIndexControl,
    private readonly platform: PlatformProviderConfig,
    private readonly registration: AuthPolicy,
  ) {}

  private userId(context: RequestContext): string {
    if (!context.userId) throw new AuthenticationError()
    return context.userId
  }

  /**
   * 推导当前配置档列表与激活档。
   * 列表为空(新文件或迁移前的存储)时用 stored.llm 合成默认档;
   * active_llm_profile 缺失或指向不存在的 id 时回退第一个。
   */
  private profilesOf(stored: StoredProviderSettings): { profiles: LlmProfile[]; active: LlmProfile } {
    const profiles = stored.llm_profiles?.length
      ? stored.llm_profiles
      : [{ id: DEFAULT_LLM_PROFILE_ID, name: DEFAULT_LLM_PROFILE_NAME, settings: normalizeLlmSettings(stored.llm) }]
    const active = profiles.find((profile) => profile.id === stored.active_llm_profile) || profiles[0]
    return { profiles, active }
  }

  async get(context: RequestContext): Promise<SettingsView> {
    const userId = this.userId(context)
    const [stored, training, lastReindexAt, user] = await Promise.all([
      this.repository.loadProvider(userId),
      this.repository.loadTraining(userId),
      this.repository.loadLastReindexAt(userId),
      this.users.findById(userId),
    ])
    const { profiles, active } = this.profilesOf(stored)
    const llm = normalizeLlmSettings(active.settings)
    const embedding = stored.embedding || emptyEmbeddingSettings()
    const resolvedLlm = resolveLlmConfig(llm, this.platform)
    const resolvedEmbedding = resolveEmbeddingConfig(stored.embedding, this.platform)
    return {
      llm,
      llm_profiles: profiles,
      active_llm_profile: active.id,
      embedding,
      services: stored.services || emptyServiceSettings(),
      system: { allow_registration: this.registration.allowRegistration },
      training: training || defaultTrainingSettings(),
      is_admin: user?.is_admin || false,
      configured: {
        llm: Boolean(resolvedLlm.api_key && resolvedLlm.model),
        embedding: resolvedEmbedding.backend === 'local' || Boolean(resolvedEmbedding.api_key),
      },
      platform: { llm: platformLlmReady(this.platform), embedding: platformEmbeddingReady(this.platform) },
      source: resolvedLlm.source,
      last_reindex_at: lastReindexAt,
    }
  }

  async update(context: RequestContext, value: SettingsUpdateInput): Promise<{ ok: true; embedding_changed: boolean }> {
    const userId = this.userId(context)
    const [stored, user] = await Promise.all([this.repository.loadProvider(userId), this.users.findById(userId)])
    const before = embeddingTarget(resolveEmbeddingConfig(stored.embedding, this.platform))
    const { profiles: current, active } = this.profilesOf(stored)
    let profiles = current
    let activeId = active.id
    let llm: LlmSettings
    if (value.llm_profiles !== undefined) {
      if (!value.llm_profiles.length) throw new AppError('LLM 配置档不能为空', 400)
      const ids = new Set<string>()
      for (const profile of value.llm_profiles) {
        if (!profile.id) throw new AppError('配置档 id 不能为空', 400)
        if (ids.has(profile.id)) throw new AppError(`配置档 id 重复: ${profile.id}`, 400)
        ids.add(profile.id)
        if (!profile.name.trim()) throw new AppError('配置档名称不能为空', 400)
      }
      profiles = value.llm_profiles
      if (value.active_llm_profile !== undefined) {
        if (!ids.has(value.active_llm_profile)) throw new AppError(`配置档不存在: ${value.active_llm_profile}`, 400)
        activeId = value.active_llm_profile
      } else if (!ids.has(activeId)) {
        activeId = profiles[0].id
      }
      // 此分支忽略 value.llm:列表内每个配置档自带 settings,激活档的 settings 同步进 llm 兼容字段
      llm = normalizeLlmSettings(profiles.find((profile) => profile.id === activeId)!.settings)
    } else {
      // 旧客户端不传配置档列表:保持列表与激活不变,只更新当前激活档的 settings
      llm = normalizeLlmSettings(value.llm)
      profiles = current.map((profile) => (profile.id === activeId ? { ...profile, settings: llm } : profile))
    }
    await this.repository.saveProvider(userId, { llm, llm_profiles: profiles, active_llm_profile: activeId, embedding: value.embedding, services: value.services })
    this.indexes.resetEmbeddingClient(userId)
    const after = embeddingTarget(resolveEmbeddingConfig(value.embedding, this.platform))
    const embeddingChanged = before !== after
    if (embeddingChanged) await this.indexes.invalidateUser(userId)
    if (user?.is_admin) {
      await this.repository.saveSystem(value.system)
      this.registration.allowRegistration = value.system.allow_registration
    }
    await this.repository.saveTraining(userId, value.training)
    return { ok: true, embedding_changed: embeddingChanged }
  }

  async llmSource(context: RequestContext) {
    const stored = await this.repository.loadProvider(this.userId(context))
    return resolveLlmConfig(stored.llm, this.platform).source
  }
}
