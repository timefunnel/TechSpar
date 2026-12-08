import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Database } from 'bun:sqlite'
import {
  AuthService,
  AppError,
  WebSessionService,
  SourcedProviderSettingsRepository,
  SyncWorkspaceService,
  ensureDefaultAccount,
  AiService,
  EmbeddingService,
  KnowledgeIndexService,
  KnowledgeService,
  InterviewService,
  DrillLearningService,
  PersistentTaskQueue,
  ProfileService,
  ProfileMemoryIndexService,
  PersonalAgentService,
  DataMigrationService,
  QuotaService,
  ResumeService,
  ShortTranscriptionService,
  LongTranscriptionService,
  RecordingService,
  CopilotPrepService,
  CopilotRealtimeService,
  VoiceprintService,
  SettingsService,
  SettingsOperationsService,
  type PlatformProviderConfig,
} from '@techspar/core'
import { BunCopilotSourceRepository, BunDataMigrationRepository, BunInterviewSessionRepository, BunKnowledgeVectorRepository, BunKnowledgeSourceRepository, BunPersonalAgentRepository, BunPersonalSourceRepository, BunProfileSourceRepository, BunProfileMemoryIndexRepository, BunResumeInterviewStateRepository, BunSessionSourceRepository, BunTaskRepository, BunTaskSourceAuthority, BunUsageRepository, BunUserRepository, BunWebSessionRepository, BunNativeGrantRepository, BunSyncRepository, BunSyncBlobRepository, BunTrainingPreferencesRepository, BunResumeSourceRepository, trainingPreferencesSource } from '@techspar/db'
import {
  BcryptPasswordHasher,
  FileProviderSettingsRepository,
  JoseTokenService,
  loadConfig,
  ShortUuidGenerator,
  PortableDocumentTextExtractor,
  PortablePersonalDocumentExtractor,
  FileMigrationStore,
  EncryptedFileVoiceprintRepository,
  TarGzipArchiveCodec,
  NativeOAuthProtocol,
  JoseDeviceProofVerifier,
  AesGcmSyncSecretCodec,
  AsyncSourceMutationScope,
  SidecarSyncTransport,
  prepareLegacyResumeArchive,
  knowledgePresetSources,
  prepareLegacyKnowledgeArchive,
  prepareLegacyProfileArchive,
} from '@techspar/platform'
import { DashScopeLongAsrDriver, QwenStreamingAsrFactory, DashScopeShortAsrDriver, OpenAiChatDriverFactory, OpenAiEmbeddingDriverFactory, TavilyWebSearchDriver, TencentVoiceprintDriverFactory } from '@techspar/providers'
import { createBunWebSocket, type BunWebSocketData } from 'hono/bun'
import { createApp } from './app.ts'
import { loadExtensions } from './extensions.ts'
import { withLongRequestTimeout } from './server-options.ts'
import { activateTrainingSource } from './boot/training-source.ts'
import { activateResumeSource } from './boot/resume-source.ts'
import { activateKnowledgeSource } from './boot/knowledge-source.ts'
import { activatePersonalSource } from './boot/personal-source.ts'
import { activateSessionSource } from './boot/session-source.ts'
import { activateProfileSource } from './boot/profile-source.ts'
import { activateCopilotSource } from './boot/copilot-source.ts'
import { sourceWriterResolver } from './http/source-writer.ts'
import { backupAlignmentSources } from './boot/sync-alignment-backup.ts'

const config = loadConfig()
mkdirSync(dirname(config.dbPath), { recursive: true })
const database = new Database(config.dbPath, { create: true })
database.exec('PRAGMA busy_timeout = 5000')
const users = new BunUserRepository(database, config.defaultEmail)
users.initialize()
const passwordHasher = new BcryptPasswordHasher()
const ids = new ShortUuidGenerator()
await ensureDefaultAccount(users, passwordHasher, ids, {
  email: config.defaultEmail,
  password: config.defaultPassword,
  name: config.defaultName,
  ...(process.env.TECHSPAR_DESKTOP_MODE === '1' ? { rotateLegacyPassword: 'admin123' } : {}),
})
const usageRepository = new BunUsageRepository(config.dbPath)
usageRepository.initialize()
const sourceScope = new AsyncSourceMutationScope(id => users.authorizationVersion(id))
const trainingPreferences = new BunTrainingPreferencesRepository(database, { run: (account, keys, action) => syncHost.sourceTransaction(account, keys, action) })
const settingsRepository = new SourcedProviderSettingsRepository(new FileProviderSettingsRepository(config.dataDir, 'disabled'), trainingPreferences)
const persistedSystem = await settingsRepository.loadSystem()
const registration = { allowRegistration: persistedSystem?.allow_registration ?? config.allowRegistration }
const webSessions = config.webAuthentication ? new WebSessionService(users, new BunWebSessionRepository(database)) : undefined
const localTokens = webSessions ? undefined : new JoseTokenService(config.jwtSecret, Date.now, id => users.authorizationVersion(id))
const tokens = webSessions ?? localTokens!
let nativeGrants: BunNativeGrantRepository | undefined
const blobStore: BunSyncBlobRepository = new BunSyncBlobRepository(database, { accountByteLimit: config.syncAccountByteLimit, serverEpoch: () => syncHost.info().epoch,
  authorizeSource: account => sourceScope.permits(account), authorizeDevice: principal => nativeGrants?.validPrincipal(principal) ?? false })
const resumeStore: BunResumeSourceRepository = new BunResumeSourceRepository(database, blobStore, { run: (account, keys, action) => syncHost.sourceTransaction(account, keys, action) })
const knowledgeStore: BunKnowledgeSourceRepository = new BunKnowledgeSourceRepository(database, blobStore, { run: (account, keys, action) => syncHost.sourceTransaction(account, keys, action) }, knowledgePresetSources)
const sessionStore: BunSessionSourceRepository = new BunSessionSourceRepository(database, blobStore, { run: (account, keys, action) => syncHost.sourceTransaction(account, keys, action) },
  () => syncHost.info().instanceId, () => sourceScope.current()?.task?.token ?? null, account => sourceScope.permits(account), account => syncHost.workspaceStatus(account).phase === 'aligning', () => sourceScope.current()?.task?.fences)
const personalStore:BunPersonalSourceRepository=new BunPersonalSourceRepository(database,blobStore,{run:(account,keys,action)=>syncHost.sourceTransaction(account,keys,action)},account=>sourceScope.permits(account),account=>syncHost.workspaceStatus(account).phase==='aligning')
const profileStore: BunProfileSourceRepository = new BunProfileSourceRepository(database, blobStore, { run: (account, keys, action) => syncHost.sourceTransaction(account, keys, action) }, () => syncHost.info().instanceId, () => sourceScope.current()?.task?.token ?? null)
const copilotRepository: BunCopilotSourceRepository = new BunCopilotSourceRepository(database, blobStore, { run: (account, keys, action) => syncHost.sourceTransaction(account, keys, action) },
  () => syncHost.info().instanceId, account => sourceScope.permits(account), account => syncHost.workspaceStatus(account).phase === 'aligning', () => sourceScope.current()?.task?.token ?? null, () => sourceScope.current()?.task?.fences)
const taskAuthority = new BunTaskSourceAuthority(database, sourceScope, sessionStore, profileStore, (account, topic) => knowledgeStore.profileTopicName(account, topic), { copilot: copilotRepository, resumes: resumeStore })
const taskRepository = new BunTaskRepository(database, () => new Date(), taskAuthority)
taskRepository.initialize()
const syncHost: BunSyncRepository = new BunSyncRepository(database, [trainingPreferencesSource, ...resumeStore.sources, ...knowledgeStore.sources, ...sessionStore.sources, ...personalStore.sources, ...profileStore.sources, ...copilotRepository.sources], process.env.TECHSPAR_DESKTOP_MODE === '1'
  ? { mode: 'replica', authorizeSource: account => sourceScope.permits(account), validateAttachment: (account, reference) => blobStore.requireReference(account, reference) }
  : { mode: 'server', authorize: principal => nativeGrants?.validPrincipal(principal) ?? false, authorizeSource: account => sourceScope.permits(account), validateAttachment: (account, reference) => blobStore.requireReference(account, reference) })
if (config.webAuthentication) nativeGrants = new BunNativeGrantRepository(database,
  new AesGcmSyncSecretCodec(config.webAuthentication.tokenRecoveryKey), () => syncHost.info())
const nativeAuthorization = config.webAuthentication
  ? new NativeOAuthProtocol(nativeGrants!, new JoseDeviceProofVerifier(), config.webAuthentication.origin) : undefined
await activateTrainingSource({ dataDir: config.dataDir, repository: trainingPreferences, sync: syncHost, allowLegacyMigration: config.allowSourceMigration })
await activateResumeSource({ dataDir: config.dataDir, repository: resumeStore, sync: syncHost, allowLegacyMigration: config.allowSourceMigration })
await activateKnowledgeSource({ dataDir: config.dataDir, repository: knowledgeStore, sync: syncHost, allowLegacyMigration: config.allowSourceMigration })
await activateSessionSource({ dataDir: config.dataDir, repository: sessionStore, sync: syncHost, allowLegacyMigration: config.allowSourceMigration })
await activatePersonalSource({dataDir:config.dataDir,repository:personalStore,sync:syncHost,allowLegacyMigration:config.allowSourceMigration})
await activateProfileSource({ dataDir: config.dataDir, repository: profileStore, sync: syncHost, allowLegacyMigration: config.allowSourceMigration })
await activateCopilotSource({ dataDir: config.dataDir, repository: copilotRepository, sync: syncHost, allowLegacyMigration: config.allowSourceMigration })
copilotRepository.recoverAnswerRequests()
const desktop = process.env.TECHSPAR_DESKTOP_MODE === '1'
const workspace = desktop ? new SyncWorkspaceService(syncHost, (identity, assertActive) => new SidecarSyncTransport({
  origin: process.env.TECHSPAR_SYNC_HOST_ORIGIN ?? '', capability: process.env.TECHSPAR_PRIVATE_SYNC_CAPABILITY ?? '',
}, identity, fetch, blobStore.replicaSink(identity.localAccountId, assertActive)), async identity => { backupAlignmentSources(database, config.dataDir, identity) }) : undefined
const auth = new AuthService(
  users,
  passwordHasher,
  tokens,
  ids,
  registration,
)
const platform: PlatformProviderConfig = {
  llm: { api_base: config.platformLlmApiBase, api_key: config.platformLlmApiKey, model: config.platformLlmModel },
  embedding: {
    api_base: config.platformEmbeddingApiBase,
    api_key: config.platformEmbeddingApiKey,
    api_model: config.platformEmbeddingModel,
  },
  dailyCallLimit: config.platformDailyCallLimit,
  tokenLimit: config.platformTokenLimit,
  tokenWindow: config.platformTokenWindow,
}
const extensions = await loadExtensions(process.env.TECHSPAR_EXTENSIONS)
const extensionContext = { dbPath: config.dbPath, tokens }
const baseQuota = new QuotaService(usageRepository, platform)
const quota = extensions.quota ? extensions.quota(baseQuota, extensionContext) : baseQuota
const chatDrivers = new OpenAiChatDriverFactory()
const embeddingDrivers = new OpenAiEmbeddingDriverFactory()
const ai = new AiService(settingsRepository, platform, quota, chatDrivers)
const embeddings = new EmbeddingService(settingsRepository, platform, embeddingDrivers)
const vectorRepository = new BunKnowledgeVectorRepository(config.dbPath)
vectorRepository.initialize()
const knowledgeIndex = new KnowledgeIndexService(knowledgeStore, vectorRepository, embeddings)
const settings = new SettingsService(settingsRepository, users, knowledgeIndex, platform, registration)
const knowledge = new KnowledgeService({
  store: knowledgeStore,
  extractor: new PortableDocumentTextExtractor(),
  index: knowledgeIndex,
  ai,
  ids: { next: () => crypto.randomUUID() },
})
const resume = new ResumeService({
  store: resumeStore,
  extractor: new PortableDocumentTextExtractor(),
  index: { async invalidate(userId) { await vectorRepository.deleteChunks(userId, 'resume_chunk') } },
  ai,
  transcription: new ShortTranscriptionService(settingsRepository, new DashScopeShortAsrDriver()),
})
const sessions = new BunInterviewSessionRepository(database, sessionStore)
sessions.initialize()
const interviewStates = new BunResumeInterviewStateRepository(database, sessionStore)
interviewStates.initialize()
const taskQueue = new PersistentTaskQueue(taskRepository, { runWithContext: (task, execution, action) => taskAuthority.run(task, execution, action), recoveryPolicy: () => 'unknown' })
const profileContext = (userId: string, operation: string) => {
  const writer = sourceScope.current()
  writer?.signal?.throwIfAborted()
  if (!writer?.signal || !sourceScope.permits(userId)) throw new AppError('画像调用缺少有效的请求或任务上下文', 401, 'profile_context_required')
  return { userId, requestId: `profile:${operation}:${userId}`, signal: writer.signal }
}
const profileIndexStore = new BunProfileMemoryIndexRepository(database, { current: account => profileStore.memorySource(account), authorize: account => sourceScope.permits(account) })
const profileIndex = new ProfileMemoryIndexService(profileStore, profileIndexStore, embeddings)
const profile = new ProfileService({ repository: profileStore, reviewInputs: sessionStore, memories: profileIndex, sessions, tasks: taskQueue, ai, embeddings, resume, knowledgeStore,
  context: profileContext, sourceTaskToken: () => sourceScope.current()?.task?.token, topicName: (account, topic) => knowledgeStore.profileTopicName(account, topic),
})
const personalAgentRepository = new BunPersonalAgentRepository(database,personalStore)
personalAgentRepository.initialize()
const personalAgent = new PersonalAgentService({ repository: personalAgentRepository, files: personalStore, extractor: new PortablePersonalDocumentExtractor(), embeddings, ai, profile, ids: new ShortUuidGenerator() })
const settingsOperations = new SettingsOperationsService({ chats: chatDrivers, embeddingDrivers, embeddings, index: knowledgeIndex, vectors: vectorRepository, knowledge: knowledgeStore, personal: personalAgent, profile, profileIndex, settings: settingsRepository })
const sessionIds = { next: () => crypto.randomUUID() }
const interview = new InterviewService({ sessions, states: interviewStates, tasks: taskQueue, ids: sessionIds, ai, resume, knowledge: knowledgeIndex, knowledgeStore, settings: settingsRepository, profile })
const drill = new DrillLearningService({ sessions, ids: sessionIds, ai, knowledge: knowledgeIndex, knowledgeStore, profile })
const recording = new RecordingService({ sessions, tasks: taskQueue, ids: sessionIds, ai, profile, transcription: new LongTranscriptionService(settingsRepository, new DashScopeLongAsrDriver()) })
const voiceprint = new VoiceprintService(new EncryptedFileVoiceprintRepository(config.dataDir, config.voiceprintEncryptionKey), new TencentVoiceprintDriverFactory())
const copilotAi = new AiService(settingsRepository, platform, quota, chatDrivers, config.copilotLlm)
const copilotDependencies = { sourceScope, repository: copilotRepository, tasks: taskQueue, ids: new ShortUuidGenerator(), ai: copilotAi, embeddings, profile, resume, settings: settingsRepository, search: new TavilyWebSearchDriver(), asr: new QwenStreamingAsrFactory(), asrConfig: config.copilotAsr }
const copilotPrep = new CopilotPrepService(copilotDependencies)
const copilotRealtime = new CopilotRealtimeService(copilotDependencies)
const migration = new DataMigrationService({ codec: new TarGzipArchiveCodec(), database: new BunDataMigrationRepository(config.dbPath), files: new FileMigrationStore(config.dataDir, config.voiceprintEncryptionKey, true, true, true, true, true), users, training: trainingPreferences,
  resumes: { prepareLegacy: prepareLegacyResumeArchive, import: (account, snapshot, overwrite) => resumeStore.importArchive(account, snapshot, overwrite) },
  knowledge: { prepareLegacy: prepareLegacyKnowledgeArchive, import: (account, snapshot, overwrite) => knowledgeStore.importArchive(account, snapshot, overwrite) },
  sessions: { import: (account, snapshot, overwrite) => sessionStore.importArchive(account, snapshot, overwrite) },
  personal:{import:(account,snapshot,overwrite)=>personalStore.importArchive(account,snapshot,overwrite),invalidate:account=>personalStore.invalidateIndexes(account)},
  profileArchive: { prepareLegacy: prepareLegacyProfileArchive, import: (account, snapshot, overwrite) => profileStore.importArchive(account, snapshot, overwrite), async invalidate(account) { profileIndex.invalidate(profileContext(account, 'archive-index-invalidation')) } } })
taskQueue.register('resume_review', (task, execution) => interview.runReviewTask(task, execution))
taskQueue.register('drill_review', (task, execution) => interview.runReviewTask(task, execution))
taskQueue.register('jd_review', (task, execution) => interview.runReviewTask(task, execution))
taskQueue.register('recording_review', (task, execution) => recording.runAnalysisTask(task, execution))
taskQueue.register('copilot_prep', (task, execution) => copilotPrep.runPrepTask(task, execution))
taskQueue.register('retrospective', (task, execution) => profile.runRetrospectiveTask(task, execution))
await taskQueue.start()
const { upgradeWebSocket, websocket } = createBunWebSocket()
const app = createApp({ auth, registration, settings, settingsOperations, quota, tokens, knowledge, resume, interview, drill, profile, personalAgent, migration, recording, copilotPrep, copilotRealtime, websocketUpgrade: upgradeWebSocket, voiceprint,
  ...(webSessions ? { browserAuthentication: { sessions: webSessions, origin: config.webAuthentication!.origin }, nativeAuthorization, syncServer: syncHost, syncBlobs: blobStore } : {}),
  ...(desktop ? { localOrigin: () => `http://${config.host}:${server.port}` } : {}),
  ...(workspace ? { privateSync: { workspace, capability: process.env.TECHSPAR_PRIVATE_SYNC_CAPABILITY ?? '', expectedHost: () => `${config.host}:${server.port}` } } : {}),
  sourceMutation: { scope: sourceScope, writer: sourceWriterResolver(webSessions ? { mode: 'cookie', sessions: webSessions } : { mode: 'bearer', tokens: localTokens! }) },
  extendRoutes: (instance) => extensions.routes?.(instance, extensionContext), webDir: config.webDir })

const server = Bun.serve<BunWebSocketData>(withLongRequestTimeout({ hostname: config.host, port: config.port, fetch: (request, server) => app.fetch(request, server), websocket }))
console.log(JSON.stringify({ event: 'techspar:ready', host: config.host, port: server.port }))
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { taskQueue.stop(); void server.stop(true).finally(() => process.exit(0)) })
