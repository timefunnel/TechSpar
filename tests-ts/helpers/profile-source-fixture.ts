import { Database } from 'bun:sqlite'
import { ProfileService, ProfileMemoryIndexService, type CandidateProfile, type InterviewSession, type ProfileDependencies, type RequestContext } from '@techspar/core'
import { BunInterviewSessionRepository, BunProfileMemoryIndexRepository, BunProfileSourceRepository, BunSessionSourceRepository, BunSyncBlobRepository, BunSyncRepository, BunTaskRepository, BunTaskSourceAuthority, BunUserRepository, legacySessionMessages } from '@techspar/db'
import { AsyncSourceMutationScope, decodeLegacyProfile } from '@techspar/platform'
import { SyncSessionCheckpointSchema } from '@techspar/contracts'
import { unavailable } from '../contracts/test-app.ts'

/** Synthetic fresh activation with the real source, transaction, session and index repositories.
 * File/SQL migration itself has separate stopped-writer tests. No arbitrary profile write adapter is used here.
 */
export async function profileSourceFixture(options: { database?: Database; context?: RequestContext; ai?: ProfileDependencies['ai']; embeddings?: ProfileDependencies['embeddings']; tasks?: ProfileDependencies['tasks']; sourceSessions?: boolean } = {}) {
  const database = options.database ?? new Database(':memory:'), ownsDatabase = !options.database
  const context = options.context ?? { userId: 'user-a', requestId: 'profile-source-test', signal: new AbortController().signal }, account = context.userId!
  const users = new BunUserRepository(database, `${account}@example.test`); users.initialize()
  if (!await users.findById(account)) await users.create({ id: account, email: `${account}@example.test`, password: 'unused', name: '合成画像账户' })
  const scope = new AsyncSourceMutationScope(id => users.authorizationVersion(id))
  const run = <T>(action: () => T, request = context, token?: string) => scope.run({ accountId: request.userId!, authVersion: 0, expiresAt: Date.now() + 600000, signal: request.signal, guard: () => true,
    ...(token ? { task: { token, fences: [] } } : {}) }, action)
  const blobs: BunSyncBlobRepository = new BunSyncBlobRepository(database, { accountByteLimit: 100 * 1024 * 1024, serverEpoch: () => sync.info().epoch, authorizeSource: id => scope.permits(id), authorizeDevice: () => false })
  const repository: BunProfileSourceRepository = new BunProfileSourceRepository(database, blobs, { run: (id, keys, action) => sync.sourceTransaction(id, keys, action) }, () => sync.info().instanceId, () => scope.current()?.task?.token ?? null)
  const sessionSources: BunSessionSourceRepository = new BunSessionSourceRepository(database, blobs, { run: (id, keys, action) => sync.sourceTransaction(id, keys, action) }, () => sync.info().instanceId,
    () => scope.current()?.task?.token ?? null, id => scope.permits(id), () => false, () => scope.current()?.task?.fences)
  const sync = new BunSyncRepository(database, [...repository.sources, ...sessionSources.sources], { mode: 'replica', authorizeSource: id => scope.permits(id), validateAttachment: (id, ref) => blobs.requireReference(id, ref) })
  const names = new Map<string, string>()
  const taskAuthority = new BunTaskSourceAuthority(database, scope, sessionSources, repository, (_id, topic) => names.get(topic)), taskRepository = new BunTaskRepository(database, () => new Date(), options.sourceSessions === false ? undefined : taskAuthority); taskRepository.initialize()
  // Contract tests can isolate the profile source while exercising the separate legacy SQL reader.
  // In that mode the session source stays inactive; its input methods reject use instead of falling back.
  for (const module of ['profile', ...(options.sourceSessions === false ? [] : ['interview_sessions'])]) database.query('INSERT OR IGNORE INTO source_migrations VALUES (?,?,?,?,?)').run(module, 1, '{}', '', '2026-12-07T00:00:00.000Z')
  const sessions = new BunInterviewSessionRepository(database, options.sourceSessions === false ? undefined : sessionSources); sessions.initialize()
  const embeddings: ProfileDependencies['embeddings'] = options.embeddings ?? { async embed(_context, texts) { return texts.map(() => new Float32Array([1, 0])) }, async signature() { return 'a'.repeat(64) }, reset() {} }
  const indexStore = new BunProfileMemoryIndexRepository(database, { current: id => repository.memorySource(id), authorize: id => scope.permits(id) }), index = new ProfileMemoryIndexService(repository, indexStore, embeddings)
  const deps: ProfileDependencies = { repository, reviewInputs: sessionSources, sourceTaskToken: () => scope.current()?.task?.token, topicName: (_id, topic) => names.get(topic), memories: index,
    context: (userId, operation) => {
      const signal = scope.current()?.signal
      if (!signal) throw new Error('Fixture requires a real request or task source scope')
      return { userId, requestId: `profile:${operation}:${userId}`, signal }
    }, sessions, embeddings,
    ai: options.ai ?? { async complete() { throw new Error('Unexpected LLM call') }, async *stream() {} },
    tasks: options.tasks ?? { get: taskRepository.get.bind(taskRepository), enqueue: taskRepository.upsert.bind(taskRepository) },
    resume: unavailable as ProfileDependencies['resume'], knowledgeStore: unavailable as ProfileDependencies['knowledgeStore'] }
  const service = new ProfileService(deps)
  const seedProfile = (profile: CandidateProfile, userId = account) => run(() => {
    const { capsule, identity, viewMarker } = decodeLegacyProfile(new TextEncoder().encode(JSON.stringify(profile)), userId, [])
    const id = repository.appendHistory(userId, capsule)
    repository.chooseBaseline(userId, id, repository.snapshot(userId).basis)
    repository.updateIdentity(userId, identity, repository.snapshot(userId).basis)
    if (viewMarker) repository.viewed(userId, viewMarker as import('@techspar/core').ProfileViewMarker)
  }, { ...context, userId })
  const seedSession = async (session: InterviewSession) => run(() => {
    if (session.user_id !== account) throw new Error('Fixture session belongs to another account')
    const generate = legacySessionMessages(session.session_id)
    let parent: string | null = null
    const transcript = session.transcript.map(message => { const id = message.message_id ?? generate(), result = { ...message, message_id: id, parent_message_id: parent }; parent = id; return result })
    const { profile_extract_failed: _failed, ...meta } = session.meta
    const checkpoint = SyncSessionCheckpointSchema.parse({ meta, questions: session.questions, transcript, scores: session.scores, weak_points: session.weak_points, overall: session.overall, reference_answers: session.reference_answers, review: session.review ?? null, resume_state: null })
    return sessionSources.importArchive(account, { sessions: [{ id: session.session_id, header: { mode: session.mode, topic: session.topic ?? null, status: session.status as 'reviewed', created_at: session.created_at, updated_at: session.updated_at }, checkpoint }] }, true)
  })
  run(() => repository.snapshot(account))
  return { database, context, users, repository, sessionSources, sessions, taskAuthority, taskRepository, blobs, sync, index, indexStore, deps, service, names, run, seedProfile, seedSession, close() { if (ownsDatabase) database.close() } }
}
