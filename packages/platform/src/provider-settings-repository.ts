import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  DEFAULT_LLM_PROFILE_ID,
  DEFAULT_LLM_PROFILE_NAME,
  defaultTrainingSettings,
  emptyServiceSettings,
  normalizeEmbeddingSettings,
  type ProviderSettingsRepository,
  type StoredProviderSettings,
  type TrainingSettings,
} from '@techspar/core'

function safeSegment(value: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid user id')
  return value
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = join(dirname(path), `.${basename(path)}.${crypto.randomUUID()}.tmp`)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(temporary, 'wx')
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temporary, path)
  } finally {
    if (handle) await handle.close().catch(() => undefined)
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

/**
 * 读取时的配置档迁移,只影响返回结果、不落盘,旧数据永不丢:
 * - 文件有 llm 且无 llm_profiles → 合成一个默认档并激活它。
 * - 有 llm_profiles → 过滤非法条目(缺 id / name / settings 的丢弃),
 *   active_llm_profile 缺失或指向不存在的 id 时回退第一个。
 */
function migrateLlmProfiles(value: Partial<StoredProviderSettings> | undefined): Pick<StoredProviderSettings, 'llm_profiles' | 'active_llm_profile'> {
  if (!Array.isArray(value?.llm_profiles)) {
    if (!value?.llm) return {}
    return {
      llm_profiles: [{ id: DEFAULT_LLM_PROFILE_ID, name: DEFAULT_LLM_PROFILE_NAME, settings: value.llm }],
      active_llm_profile: DEFAULT_LLM_PROFILE_ID,
    }
  }
  const profiles = value.llm_profiles.filter(
    (profile) =>
      Boolean(profile) && typeof profile === 'object' &&
      typeof profile.id === 'string' && profile.id !== '' &&
      typeof profile.name === 'string' && profile.name.trim() !== '' &&
      Boolean(profile.settings) && typeof profile.settings === 'object',
  )
  if (!profiles.length) return {}
  const requested = value?.active_llm_profile
  const activeId = requested && profiles.some((profile) => profile.id === requested) ? requested : profiles[0].id
  return { llm_profiles: profiles, active_llm_profile: activeId }
}

export class FileProviderSettingsRepository implements ProviderSettingsRepository {
  constructor(private readonly dataDir: string) {}

  private userDir(userId: string): string {
    return join(this.dataDir, 'users', safeSegment(userId))
  }

  async loadProvider(userId: string): Promise<StoredProviderSettings> {
    const value = await readJson<Partial<StoredProviderSettings>>(join(this.userDir(userId), 'provider.json'))
    return {
      ...(value?.llm ? { llm: value.llm } : {}),
      ...(value?.embedding ? { embedding: normalizeEmbeddingSettings(value.embedding) } : {}),
      services: value?.services || emptyServiceSettings(),
      ...migrateLlmProfiles(value),
    }
  }

  async saveProvider(userId: string, value: StoredProviderSettings): Promise<void> {
    await atomicWriteJson(join(this.userDir(userId), 'provider.json'), {
      ...(value.llm ? { llm: value.llm } : {}),
      ...(value.embedding ? { embedding: normalizeEmbeddingSettings(value.embedding) } : {}),
      services: value.services,
      ...(value.llm_profiles?.length
        ? { llm_profiles: value.llm_profiles, ...(value.active_llm_profile ? { active_llm_profile: value.active_llm_profile } : {}) }
        : {}),
    })
  }

  async loadTraining(userId: string): Promise<TrainingSettings> {
    return (await readJson<TrainingSettings>(join(this.userDir(userId), 'settings.json'))) || defaultTrainingSettings()
  }

  async saveTraining(userId: string, value: TrainingSettings): Promise<void> {
    await atomicWriteJson(join(this.userDir(userId), 'settings.json'), value)
  }

  async loadLastReindexAt(userId: string): Promise<string> {
    const value = await readJson<{ last_rebuild_at?: string }>(join(this.userDir(userId), 'index_meta.json'))
    return value?.last_rebuild_at || ''
  }

  async saveLastReindexAt(userId: string, value: string): Promise<void> {
    await atomicWriteJson(join(this.userDir(userId), 'index_meta.json'), { last_rebuild_at: value })
  }

  async loadSystem(): Promise<{ allow_registration: boolean } | undefined> {
    return readJson(join(this.dataDir, 'system_settings.json'))
  }

  async saveSystem(value: { allow_registration: boolean }): Promise<void> {
    await atomicWriteJson(join(this.dataDir, 'system_settings.json'), value)
  }
}
