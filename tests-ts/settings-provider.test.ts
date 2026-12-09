import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  PLATFORM_PROVIDER,
  QuotaExceeded,
  QuotaService,
  SettingsOperationsService,
  SettingsService,
  USER_PROVIDER,
  DEFAULT_EMBEDDING_MODEL,
  embeddingTarget,
  normalizeEmbeddingSettings,
  resolveEmbeddingConfig,
  resolveLlmConfig,
  type PlatformProviderConfig,
  type UsageRepository,
  type UserRepository,
} from '@techspar/core'
import { FileProviderSettingsRepository } from '@techspar/platform'

const emptyPlatform: PlatformProviderConfig = {
  llm: { api_base: '', api_key: '', model: '' },
  embedding: { api_base: '', api_key: '', api_model: '' },
  dailyCallLimit: 0, tokenLimit: 0, tokenWindow: 'day' as const,
}

describe('provider resolution', () => {
  test('unconfigured users stay unconfigured without a platform fallback', () => {
    expect(resolveLlmConfig(undefined, emptyPlatform)).toMatchObject({ api_key: '', source: USER_PROVIDER })
  })

  test('platform fallback is used only when own config is incomplete', () => {
    const platform = { ...emptyPlatform, llm: { api_base: 'https://platform.test/v1', api_key: 'platform-key', model: 'platform-model' } }
    expect(resolveLlmConfig(undefined, platform).source).toBe(PLATFORM_PROVIDER)
    expect(resolveLlmConfig({ api_base: '', api_key: 'mine', model: '', temperature: 0.7, compatibility: 'generic', use_platform: false }, platform).source).toBe(PLATFORM_PROVIDER)
    expect(resolveLlmConfig({ api_base: '', api_key: 'mine', model: 'my-model', temperature: 0.7, compatibility: 'generic', use_platform: false }, platform).source).toBe(USER_PROVIDER)
  })

  test('opting into the platform keeps a complete own config from being used', () => {
    const platform = { ...emptyPlatform, llm: { api_base: 'https://platform.test/v1', api_key: 'platform-key', model: 'platform-model' } }
    const own = { api_base: '', api_key: 'mine', model: 'my-model', temperature: 0.7, compatibility: 'generic' as const, use_platform: true }
    expect(resolveLlmConfig(own, platform)).toMatchObject({ api_key: 'platform-key', source: PLATFORM_PROVIDER })
    // 自托管没有共享 key,勾了也只能回落到自己的,不能变成"未配置"
    expect(resolveLlmConfig(own, emptyPlatform)).toMatchObject({ api_key: 'mine', source: USER_PROVIDER })
  })

  test('explicit local embedding is never replaced by platform API', () => {
    const platform = { ...emptyPlatform, embedding: { api_base: 'https://platform.test/v1', api_key: 'key', api_model: 'model' } }
    const resolved = resolveEmbeddingConfig({ backend: 'local', api_base: '', api_key: '', api_model: '', local_model: '', local_path: '', api_batch_size: 10 }, platform)
    expect(resolved.backend).toBe('local')
    expect(resolved.source).toBe(USER_PROVIDER)
  })

  test('migrates the legacy Python bge-m3 identifier for local ONNX inference', () => {
    const legacy = { backend: 'local' as const, api_base: '', api_key: '', api_model: '', local_model: 'BAAI/bge-m3', local_path: '', api_batch_size: 10 }
    expect(normalizeEmbeddingSettings(legacy).local_model).toBe(DEFAULT_EMBEDDING_MODEL)
    expect(resolveEmbeddingConfig(legacy, emptyPlatform).local_model).toBe(DEFAULT_EMBEDDING_MODEL)
    expect(embeddingTarget(legacy)).toBe(DEFAULT_EMBEDDING_MODEL)
  })
})

describe('quota policy', () => {
  class MemoryUsage implements UsageRepository {
    calls = new Map<string, number>()
    tokens = new Map<string, number>()
    initialize(): void {}
    async record(input: { userId: string; source: 'user' | 'platform'; promptTokens?: number; completionTokens?: number }) {
      if (input.source !== PLATFORM_PROVIDER) return
      this.calls.set(input.userId, (this.calls.get(input.userId) || 0) + 1)
      const spent = (input.promptTokens || 0) + (input.completionTokens || 0)
      this.tokens.set(input.userId, (this.tokens.get(input.userId) || 0) + spent)
    }
    async platformCallsToday(userId: string) { return this.calls.get(userId) || 0 }
    async platformTokensToday(userId: string) { return this.tokens.get(userId) || 0 }
    async platformTokensSince(userId: string) { return this.tokens.get(userId) || 0 }
  }

  test('配了 token 上限就按 token 计,而不是次数', async () => {
    const repository = new MemoryUsage()
    const quota = new QuotaService(repository, { ...emptyPlatform, dailyCallLimit: 100, tokenLimit: 1000 })
    // 一次调用就烧掉整个 token 上限:按次数算远没到 100 次,按 token 算已经满了
    await quota.record({ userId: 'u1', source: PLATFORM_PROVIDER, promptTokens: 900, completionTokens: 100 })
    await expect(quota.check('u1', PLATFORM_PROVIDER)).rejects.toBeInstanceOf(QuotaExceeded)
    expect((await quota.status('u1', PLATFORM_PROVIDER)).unit).toBe('token')
  })

  test('limits platform calls per user but never own-key calls', async () => {
    const repository = new MemoryUsage()
    const quota = new QuotaService(repository, { ...emptyPlatform, dailyCallLimit: 1 })
    await quota.record({ userId: 'u1', source: PLATFORM_PROVIDER })
    await expect(quota.check('u1', PLATFORM_PROVIDER)).rejects.toBeInstanceOf(QuotaExceeded)
    await quota.check('u2', PLATFORM_PROVIDER)
    await quota.check('u1', USER_PROVIDER)
  })

  test('zero means unlimited and status uses null', async () => {
    const quota = new QuotaService(new MemoryUsage(), emptyPlatform)
    await quota.check('u1', PLATFORM_PROVIDER)
    expect(await quota.status('u1', PLATFORM_PROVIDER)).toEqual({ source: PLATFORM_PROVIDER, used: 0, limit: null, unit: 'call', window: 'day' })
  })
})

describe('settings persistence', () => {
  let root = ''
  afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = '' })

  test('persists admin registration changes atomically and canonicalizes embedding base', async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-settings-'))
    const repository = new FileProviderSettingsRepository(join(root, 'data'))
    const users: UserRepository = {
      async findByEmail() { return undefined },
      async findById() { return { id: 'admin', email: 'admin@example.com', name: 'Admin', is_admin: true } },
      async create() { throw new Error('not used') },
      async updatePassword() {},
    }
    const registration = { allowRegistration: false }
    const service = new SettingsService(repository, users, { async invalidateUser() {}, resetEmbeddingClient() {} }, emptyPlatform, registration)
    const context = { requestId: 'test', userId: 'admin', signal: new AbortController().signal }
    const current = await service.get(context)
    current.system.allow_registration = true
    current.embedding = { ...current.embedding, backend: 'api', api_base: 'https://example.test/v1/embeddings/', api_key: 'key', api_model: 'model' }
    await service.update(context, current)

    expect(registration.allowRegistration).toBe(true)
    expect(JSON.parse(await readFile(join(root, 'data', 'system_settings.json'), 'utf8'))).toEqual({ allow_registration: true })
    expect((await repository.loadProvider('admin')).embedding?.api_base).toBe('https://example.test/v1')
  })

  test('canonicalizes legacy local model ids while loading existing provider files', async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-settings-'))
    const data = join(root, 'data')
    const repository = new FileProviderSettingsRepository(data)
    await repository.saveProvider('legacy', {
      embedding: { backend: 'local', api_base: '', api_key: '', api_model: '', local_model: 'BAAI/bge-m3', local_path: '', api_batch_size: 10 },
      services: { dashscope_api_key: '', tavily_api_key: '', oss_access_key_id: '', oss_access_key_secret: '', oss_bucket: '', oss_endpoint: '' },
    })
    expect((await repository.loadProvider('legacy')).embedding?.local_model).toBe(DEFAULT_EMBEDDING_MODEL)
    expect(JSON.parse(await readFile(join(data, 'users/legacy/provider.json'), 'utf8')).embedding.local_model).toBe(DEFAULT_EMBEDDING_MODEL)
  })
})

describe('provider file profile migration', () => {
  let root = ''
  afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = '' })

  const services = { dashscope_api_key: '', tavily_api_key: '', oss_access_key_id: '', oss_access_key_secret: '', oss_bucket: '', oss_endpoint: '' }
  const legacyLlm = { api_base: 'https://example.test/v1', api_key: 'key', model: 'model', temperature: 0.5, compatibility: 'deepseek' as const, use_platform: false }
  const profiles = [
    { id: 'a', name: '生产', settings: legacyLlm },
    { id: 'b', name: '测试', settings: { ...legacyLlm, api_key: 'key2', model: 'model2' } },
  ]

  async function seedFile(data: string, userId: string, file: Record<string, unknown>): Promise<string> {
    await mkdir(join(data, 'users', userId), { recursive: true })
    const path = join(data, 'users', userId, 'provider.json')
    await writeFile(path, JSON.stringify(file), 'utf8')
    return path
  }

  test('synthesizes a default profile for legacy single-config files without rewriting them', async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-settings-'))
    const data = join(root, 'data')
    const repository = new FileProviderSettingsRepository(data)
    const path = await seedFile(data, 'legacy', { llm: legacyLlm, services })
    const stored = await repository.loadProvider('legacy')
    expect(stored.llm_profiles).toEqual([{ id: 'default', name: '默认', settings: legacyLlm }])
    expect(stored.active_llm_profile).toBe('default')
    // 迁移只发生在读取时,文件本身不被改写
    expect(JSON.parse(await readFile(path, 'utf8'))).not.toHaveProperty('llm_profiles')
  })

  test('round-trips profiles and the active id through save and load', async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-settings-'))
    const data = join(root, 'data')
    const repository = new FileProviderSettingsRepository(data)
    await repository.saveProvider('u1', { llm: profiles[1].settings, llm_profiles: profiles, active_llm_profile: 'b', services })
    const stored = await repository.loadProvider('u1')
    expect(stored.llm_profiles).toEqual(profiles)
    expect(stored.active_llm_profile).toBe('b')
    expect(stored.llm).toEqual(profiles[1].settings)
    const file = JSON.parse(await readFile(join(data, 'users', 'u1', 'provider.json'), 'utf8'))
    expect(file).toMatchObject({ llm: profiles[1].settings, llm_profiles: profiles, active_llm_profile: 'b' })
  })

  test('falls back to the first profile when active_llm_profile is missing or stale', async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-settings-'))
    const data = join(root, 'data')
    const repository = new FileProviderSettingsRepository(data)
    await seedFile(data, 'u2', { llm_profiles: profiles, services })
    expect((await repository.loadProvider('u2')).active_llm_profile).toBe('a')
    await seedFile(data, 'u2', { llm_profiles: profiles, active_llm_profile: 'gone', services })
    expect((await repository.loadProvider('u2')).active_llm_profile).toBe('a')
  })

  test('drops entries missing id, name, or settings', async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-settings-'))
    const data = join(root, 'data')
    const repository = new FileProviderSettingsRepository(data)
    await seedFile(data, 'u3', {
      llm_profiles: [
        profiles[0],
        { id: '', name: '空 id', settings: legacyLlm },
        { name: '无 id', settings: legacyLlm },
        { id: 'c', name: '   ', settings: legacyLlm },
        { id: 'd', name: '无 settings' },
      ],
      services,
    })
    const stored = await repository.loadProvider('u3')
    expect(stored.llm_profiles).toEqual([profiles[0]])
    expect(stored.active_llm_profile).toBe('a')
  })
})

describe('llm profile settings service', () => {
  let root = ''
  afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = '' })

  const services = { dashscope_api_key: '', tavily_api_key: '', oss_access_key_id: '', oss_access_key_secret: '', oss_bucket: '', oss_endpoint: '' }
  const legacyLlm = { api_base: 'https://example.test/v1', api_key: 'key', model: 'model', temperature: 0.5, compatibility: 'deepseek' as const, use_platform: false }

  function makeService(dataDir: string) {
    const repository = new FileProviderSettingsRepository(dataDir)
    const users: UserRepository = {
      async findByEmail() { return undefined },
      async findById() { return undefined },
      async create() { throw new Error('not used') },
      async updatePassword() {},
    }
    const service = new SettingsService(repository, users, { async invalidateUser() {}, resetEmbeddingClient() {} }, emptyPlatform, { allowRegistration: false })
    const context = { requestId: 'test', userId: 'user', signal: new AbortController().signal }
    return { repository, service, context }
  }

  test('get() exposes the profile list and resolves llm from the active profile', async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-settings-'))
    const { repository, service, context } = makeService(join(root, 'data'))
    await repository.saveProvider('user', {
      llm: { ...legacyLlm, api_key: 'key2', model: 'model2' },
      llm_profiles: [
        { id: 'a', name: '生产', settings: legacyLlm },
        { id: 'b', name: '测试', settings: { ...legacyLlm, api_key: 'key2', model: 'model2' } },
      ],
      active_llm_profile: 'b',
      services,
    })
    const view = await service.get(context)
    expect(view.llm_profiles).toHaveLength(2)
    expect(view.active_llm_profile).toBe('b')
    expect(view.llm).toMatchObject({ api_key: 'key2', model: 'model2', temperature: 0.5, compatibility: 'deepseek' })
  })

  test('get() synthesizes a default profile from legacy-only storage', async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-settings-'))
    const { repository, service, context } = makeService(join(root, 'data'))
    await repository.saveProvider('user', { llm: legacyLlm, services })
    const view = await service.get(context)
    expect(view.llm_profiles).toEqual([{ id: 'default', name: '默认', settings: legacyLlm }])
    expect(view.active_llm_profile).toBe('default')
    expect(view.llm).toMatchObject(legacyLlm)
  })

  test('update() replaces the profile list and switches the active profile', async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-settings-'))
    const { repository, service, context } = makeService(join(root, 'data'))
    await repository.saveProvider('user', { llm: legacyLlm, llm_profiles: [{ id: 'a', name: '生产', settings: legacyLlm }], active_llm_profile: 'a', services })
    const current = await service.get(context)
    await service.update(context, {
      ...current,
      llm: { ...legacyLlm, api_key: 'ignored', model: 'ignored' },
      llm_profiles: [
        { id: 'a', name: '生产改', settings: legacyLlm },
        { id: 'c', name: '新配置', settings: { ...legacyLlm, api_key: 'key3', model: 'model3' } },
      ],
      active_llm_profile: 'c',
    })
    const view = await service.get(context)
    expect(view.llm_profiles.map((profile) => profile.id)).toEqual(['a', 'c'])
    expect(view.active_llm_profile).toBe('c')
    // 此分支忽略 value.llm,激活档的 settings 才写入 llm 兼容字段
    expect(view.llm).toMatchObject({ api_key: 'key3', model: 'model3' })
  })

  test('update() keeps the old active profile when no active id is sent', async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-settings-'))
    const { repository, service, context } = makeService(join(root, 'data'))
    await repository.saveProvider('user', { llm: legacyLlm, llm_profiles: [{ id: 'a', name: '生产', settings: legacyLlm }], active_llm_profile: 'a', services })
    const { active_llm_profile: _active, ...body } = await service.get(context)
    await service.update(context, { ...body, llm_profiles: [{ id: 'b', name: '测试', settings: legacyLlm }, { id: 'a', name: '生产', settings: legacyLlm }] })
    const view = await service.get(context)
    expect(view.active_llm_profile).toBe('a')
    expect(view.llm_profiles.map((profile) => profile.id)).toEqual(['b', 'a'])
  })

  test('update() falls back to the first profile when the old active id is gone', async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-settings-'))
    const { repository, service, context } = makeService(join(root, 'data'))
    await repository.saveProvider('user', { llm: legacyLlm, llm_profiles: [{ id: 'a', name: '生产', settings: legacyLlm }], active_llm_profile: 'a', services })
    const { active_llm_profile: _active, ...body } = await service.get(context)
    await service.update(context, { ...body, llm_profiles: [{ id: 'b', name: '测试', settings: legacyLlm }] })
    expect((await service.get(context)).active_llm_profile).toBe('b')
  })

  test('update() rejects an unknown active_llm_profile without saving', async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-settings-'))
    const { repository, service, context } = makeService(join(root, 'data'))
    await repository.saveProvider('user', { llm: legacyLlm, llm_profiles: [{ id: 'a', name: '生产', settings: legacyLlm }], active_llm_profile: 'a', services })
    const current = await service.get(context)
    await expect(service.update(context, { ...current, llm_profiles: [{ id: 'a', name: '生产', settings: legacyLlm }], active_llm_profile: 'ghost' }))
      .rejects.toMatchObject({ status: 400 })
    // 校验失败时不落盘
    expect((await repository.loadProvider('user')).llm_profiles).toEqual([{ id: 'a', name: '生产', settings: legacyLlm }])
  })

  test('update() rejects empty lists, duplicate ids, and blank names', async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-settings-'))
    const { repository, service, context } = makeService(join(root, 'data'))
    await repository.saveProvider('user', { llm: legacyLlm, llm_profiles: [{ id: 'a', name: '生产', settings: legacyLlm }], active_llm_profile: 'a', services })
    const current = await service.get(context)
    await expect(service.update(context, { ...current, llm_profiles: [] })).rejects.toMatchObject({ status: 400 })
    await expect(service.update(context, { ...current, llm_profiles: [{ id: 'a', name: '一', settings: legacyLlm }, { id: 'a', name: '二', settings: legacyLlm }] }))
      .rejects.toMatchObject({ status: 400 })
    await expect(service.update(context, { ...current, llm_profiles: [{ id: '', name: '空 id', settings: legacyLlm }] }))
      .rejects.toMatchObject({ status: 400 })
    await expect(service.update(context, { ...current, llm_profiles: [{ id: 'x', name: '   ', settings: legacyLlm }] }))
      .rejects.toMatchObject({ status: 400 })
  })

  test('legacy update() without llm_profiles only changes the active profile settings', async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-settings-'))
    const { repository, service, context } = makeService(join(root, 'data'))
    await repository.saveProvider('user', {
      llm: legacyLlm,
      llm_profiles: [{ id: 'a', name: '生产', settings: legacyLlm }, { id: 'b', name: '测试', settings: { ...legacyLlm, api_key: 'key2', model: 'model2' } }],
      active_llm_profile: 'a',
      services,
    })
    const { llm_profiles: _profiles, active_llm_profile: _active, ...legacyBody } = await service.get(context)
    const updated = { ...legacyLlm, api_key: 'new-key', model: 'new-model' }
    await service.update(context, { ...legacyBody, llm: updated })
    const stored = await repository.loadProvider('user')
    expect(stored.llm).toMatchObject({ api_key: 'new-key', model: 'new-model' })
    expect(stored.active_llm_profile).toBe('a')
    expect(stored.llm_profiles).toEqual([
      { id: 'a', name: '生产', settings: updated },
      { id: 'b', name: '测试', settings: { ...legacyLlm, api_key: 'key2', model: 'model2' } },
    ])
  })
})

describe('settings operations', () => {
  for (const questions of [
    [{ id: 1, question: '问题', difficulty: 3, focus_area: '知识点' }],
    [{ id: 1, question: '问题', difficulty: 3, focus_area: '知识点' }, { id: '1', question: '问题二', difficulty: 3, focus_area: '知识点' }],
    [{ id: 1, question: '问题', difficulty: 6, focus_area: '知识点' }, { id: 2, question: '问题二', difficulty: 3, focus_area: '知识点' }],
  ]) test(`rejects invalid probe questions ${JSON.stringify(questions)}`, async () => {
    const service = new SettingsOperationsService({
      chats: { create() { return { async complete() { return { text: JSON.stringify({ questions }), promptTokens: 1, completionTokens: 1 } }, async *stream() {} } } },
    } as never)
    expect(await service.testLlm({ requestId: 'test', userId: 'user', signal: new AbortController().signal }, { api_base: 'https://example.test/v1', api_key: 'synthetic', model: 'model', temperature: 0.2, compatibility: 'generic', use_platform: false })).toMatchObject({ ok: false })
  })

  test('tests submitted provider values without reading persisted settings', async () => {
    let llmConfig: Record<string, unknown> | undefined
    let llmMessages: Array<Record<string, unknown>> | undefined
    let llmOptions: Record<string, unknown> | undefined
    let embeddingConfig: Record<string, unknown> | undefined
    const service = new SettingsOperationsService({
      chats: { create(config: Record<string, unknown>) { llmConfig = config; return { async complete(messages: Array<Record<string, unknown>>, _signal: unknown, options: Record<string, unknown>) { llmMessages = messages; llmOptions = options; return { text: JSON.stringify({ questions: [{ id: 1, question: '闭包是什么？', difficulty: 2, focus_area: '闭包' }, { id: 2, question: '事件循环如何工作？', difficulty: 3, focus_area: '事件循环' }] }), promptTokens: 1, completionTokens: 1 } }, async *stream() {} } } },
      embeddingDrivers: { async create(config: Record<string, unknown>) { embeddingConfig = config; return { async embed() { return [Float32Array.from([1])] } } } },
      embeddings: {}, index: {}, vectors: {}, knowledge: {}, personal: {}, profile: {}, settings: {},
    } as never)
    const context = { requestId: 'test', userId: 'user', signal: new AbortController().signal }
    expect(await service.testLlm(context, { api_base: 'https://submitted.test/v1', api_key: 'submitted-key', model: 'submitted-model', temperature: 0.2, compatibility: 'deepseek', use_platform: false })).toEqual({ ok: true })
    expect(llmConfig).toMatchObject({ api_base: 'https://submitted.test/v1', api_key: 'submitted-key', model: 'submitted-model', source: USER_PROVIDER })
    expect(llmMessages?.map((message) => message.content).join('\n')).toContain('专项训练')
    expect(llmOptions).toEqual({ maxTokens: 4096, temperature: 0, jsonMode: true, reasoningEffort: 'low' })
    expect(await service.testEmbedding(context, { backend: 'local', api_base: '', api_key: '', api_model: '', local_model: 'Xenova/bge-m3', local_path: '', api_batch_size: 10 })).toEqual({ ok: true })
    expect(embeddingConfig).toMatchObject({ backend: 'local', local_model: 'Xenova/bge-m3', source: USER_PROVIDER })
  })

  test('rejects a truncated structured LLM probe even when the request itself succeeds', async () => {
    const service = new SettingsOperationsService({
      chats: { create() { return { async complete() { return { text: '[{"id":1,"question":"未闭合"', promptTokens: 1, completionTokens: 1 } }, async *stream() {} } } },
      embeddingDrivers: {}, embeddings: {}, index: {}, vectors: {}, knowledge: {}, personal: {}, profile: {}, settings: {},
    } as never)
    const context = { requestId: 'test', userId: 'user', signal: new AbortController().signal }

    expect(await service.testLlm(context, { api_base: 'https://submitted.test/v1', api_key: 'submitted-key', model: 'submitted-model', temperature: 0.2, compatibility: 'generic', use_platform: false })).toEqual({
      ok: false,
      error: '模型已连接，但未返回完整的专项训练结构化结果；请换用支持长文本 JSON 输出的模型。',
    })
  })

  test('streams rebuild progress and persists the completion time', async () => {
    const calls: string[] = []
    const service = new SettingsOperationsService({
      chats: {}, embeddingDrivers: {}, embeddings: { async embed(_context: unknown, texts: string[]) { return texts.map(() => Float32Array.from([1])) } },
      index: { async invalidateUser(id: string) { calls.push(`invalidate:${id}`) }, async rebuildTopic(_context: unknown, topic: string) { calls.push(`topic:${topic}`) }, resetEmbeddingClient() {} },
      vectors: { async replaceChunks(input: { chunkType: string }) { calls.push(`vectors:${input.chunkType}`) } },
      knowledge: { async loadTopics() { return { typescript: { name: 'TypeScript' } } } },
      personal: { async hasDocuments() { return false } },
      profile: { async get() { return { weak_points: [{ point: '事件循环', topic: 'runtime', improved: false, archived: false }] } } },
      settings: { async saveLastReindexAt(_id: string, value: string) { calls.push(`saved:${value}`) } },
    } as never)
    const events: Array<Record<string, unknown>> = []
    for await (const event of service.rebuildIndex({ requestId: 'test', userId: 'user', signal: new AbortController().signal })) events.push(event)
    expect(events.at(-1)).toMatchObject({ done: true, rebuilt: { weak_points: true, personal_documents: false, topics: ['typescript'] } })
    expect(calls).toContain('invalidate:user')
    expect(calls).toContain('vectors:weak_point')
    expect(calls).toContain('topic:typescript')
    expect(calls.some((value) => value.startsWith('saved:'))).toBe(true)
  })
})
