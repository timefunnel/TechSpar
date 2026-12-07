import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ProfileService, InterviewService, RecordingService, PersistentTaskQueue, type InterviewSession, type InterviewDependencies, type ProfileMemoryEntry, type TaskRecord } from '@techspar/core'
import { BunKnowledgeVectorRepository } from '@techspar/db'
import { profileSourceFixture } from './helpers/profile-source-fixture.ts'
import { boundaryApp, jsonHeaders, unavailable } from './contracts/test-app.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })
const extraction = { session_summary: 'GIL needs practice', weak_points: [{ point: 'GIL', topic: 'python', score: 7 }], strong_points: [], behavior_signals: [], avg_score: 7 }
function session(sessionId = 'session-1', mode: InterviewSession['mode'] = 'topic_drill'): InterviewSession {
  return { session_id: sessionId, user_id: 'user-a', mode, topic: 'python', questions: [{ id: 1, question: 'GIL?', focus_area: 'GIL evidence', difficulty: 3 }], transcript: [{ role: 'user', content: 'Partial answer' }], scores: [{ question_id: 1, score: 7 }], overall: { avg_score: 7 }, review: 'Saved review', status: 'reviewed', meta: {}, weak_points: [], reference_answers: {}, review_error: null, created_at: '', updated_at: '' }
}
async function fixture(mode: InterviewSession['mode'] = 'topic_drill') {
  let llmCalls = 0, failure: 'none' | 'embedding' | 'storage' | 'partial' | 'nan' | 'dimension' = 'none'
  const f = await profileSourceFixture({ ai: { async complete() { llmCalls++; return JSON.stringify(extraction) }, async *stream() {} }, embeddings: {
    async embed(_context, texts) {
      if (failure === 'embedding') throw new Error('synthetic embedding outage')
      if (failure === 'partial') return texts.slice(0, -1).map(() => new Float32Array([1, 0]))
      if (failure === 'nan') return texts.map(() => new Float32Array([NaN, 0]))
      if (failure === 'dimension') return texts.map((_, index) => new Float32Array(index ? [1] : [1, 0]))
      return texts.map(() => new Float32Array([1, 0]))
    }, async signature() { return 'a'.repeat(64) }, reset() {},
  } })
  cleanups.push(async () => f.close()); await f.seedSession(session('session-1', mode))
  return { ...f, calls: () => llmCalls, fail(value: typeof failure) {
    failure = value
    if (value === 'storage') f.database.exec("CREATE TRIGGER fail_profile_event BEFORE INSERT ON profile_events BEGIN SELECT RAISE(ABORT,'synthetic storage outage'); END")
    else f.database.exec('DROP TRIGGER IF EXISTS fail_profile_event')
  } }
}
async function taskSettled(queue: PersistentTaskQueue, taskId: string): Promise<TaskRecord> {
  const end = Date.now() + 5000
  while (Date.now() < end) {
    const task = await queue.get(taskId, 'user-a')
    if (task && !['pending', 'running'].includes(task.status)) return task
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  throw new Error('Synthetic task did not settle within five seconds')
}

describe('source-based profile recovery', () => {
  for (const patch of [
    { avg_score: 11 }, { dimension_scores: { technical_depth: '8' } }, { weak_points: [{ point: '知识点', confidence: 2 }] },
    { topic_mastery: { python: { score: 101 } } }, { behavior_signals: [{ action: 'DELETE', id: 'reasoning.example' }] },
    { behavior_signals: [{ action: 'ADD', id: 'invalid.example' }] }, { behavior_signals: [{ action: 'ADD', id: 'reasoning.example', namespace: 'narrative' }] },
    { behavior_signals: [{ action: 'NOOP', id: 'reasoning.example', polarity: 'neutral' }] },
    { behavior_signals: [{ action: 'NOOP', id: 'reasoning.example' }, { action: 'NOOP', id: 'reasoning.example' }] },
  ]) test(`rejects malformed extraction with one call and no source or index changes: ${JSON.stringify(patch)}`, async () => {
    const f = await fixture(), before = f.repository.snapshot('user-a'); let calls = 0, embeddings = 0
    f.deps.ai.complete = async () => { calls++; return JSON.stringify({ ...extraction, ...patch }) }
    f.deps.embeddings.embed = async () => { embeddings++; throw new Error('must not embed malformed extraction') }
    await expect(f.run(() => f.service.afterReview({ userId: 'user-a', session: session() }))).rejects.toThrow()
    expect(f.repository.snapshot('user-a')).toEqual(before)
    expect(f.repository.memorySource('user-a').entries).toEqual([])
    expect(calls).toBe(1); expect(embeddings).toBe(0)
  })

  test('malformed output is not automatically regenerated; an explicit retry can accept a corrected result', async () => {
    const f = await fixture(); let calls = 0
    f.deps.ai.complete = async () => JSON.stringify(++calls === 1 ? { ...extraction, avg_score: '7' } : extraction)
    await expect(f.run(() => f.service.afterReview({ userId: 'user-a', session: session() }))).rejects.toThrow()
    expect(calls).toBe(1)
    await f.run(() => f.service.afterReview({ userId: 'user-a', session: session() }))
    expect(calls).toBe(2); expect(f.repository.snapshot('user-a').profile.stats.total_sessions).toBe(1)
  })

  for (const failure of ['embedding', 'storage', 'partial', 'nan', 'dimension'] as const) test(`${failure}: accepted material survives and binding retries without another LLM call`, async () => {
    const f = await fixture(); f.fail(failure)
    await expect(f.run(() => f.service.afterReview({ userId: 'user-a', session: session() }))).rejects.toThrow()
    const material = f.repository.snapshot('user-a').pending_artifacts[0]!
    expect(material.body).toMatchObject({ kind: 'review', extraction })
    expect(f.repository.snapshot('user-a').profile.stats.total_sessions).toBe(0)
    expect(f.repository.memorySource('user-a').entries).toEqual([])
    f.fail('none')
    const restarted = new ProfileService(f.deps)
    expect(await f.run(() => restarted.afterReview({ userId: 'user-a', session: session() }))).toEqual(extraction)
    expect(f.repository.artifact('user-a', material.id)).toEqual(material)
    expect(f.repository.snapshot('user-a').profile.stats.total_sessions).toBe(1)
    expect(f.calls()).toBe(1)
    const sequence = f.sync.workspaceStatus('user-a').localSequence
    await f.run(() => restarted.afterReview({ userId: 'user-a', session: session() }))
    expect(f.sync.workspaceStatus('user-a').localSequence).toBe(sequence)
  })

  test('failed local index publication preserves facts and original text; rebuilding does not replay the review', async () => {
    const f = await fixture()
    await f.run(() => f.service.afterReview({ userId: 'user-a', session: session() }))
    const before = f.repository.snapshot('user-a'), entries = f.repository.memorySource('user-a').entries
    f.database.exec("CREATE TRIGGER fail_profile_index BEFORE INSERT ON profile_memory_index_entries BEGIN SELECT RAISE(ABORT,'synthetic index storage failure'); END")
    await expect(f.run(() => f.index.rebuild(f.context))).rejects.toThrow('synthetic index storage failure')
    expect(await f.run(() => f.index.status(f.context))).toMatchObject({ status: 'error' })
    expect(f.repository.snapshot('user-a')).toEqual(before)
    expect(f.repository.memorySource('user-a').entries).toEqual(entries)
    f.database.exec('DROP TRIGGER fail_profile_index')
    expect(await f.run(() => f.index.rebuild(f.context))).toMatchObject({ status: 'ready' })
    expect(f.repository.snapshot('user-a')).toEqual(before); expect(f.calls()).toBe(1)
  })

  test('pending material remains available after another session changes the profile and cannot silently rebind to new inputs', async () => {
    const f = await fixture(); f.fail('embedding')
    await expect(f.run(() => f.service.afterReview({ userId: 'user-a', session: session() }))).rejects.toThrow()
    const material = f.repository.snapshot('user-a').pending_artifacts[0]!
    f.fail('none'); await f.seedSession(session('new-session'))
    await f.run(() => f.service.afterReview({ userId: 'user-a', session: session('new-session') }))
    await expect(f.run(() => f.service.afterReview({ userId: 'user-a', session: session() }))).rejects.toThrow('源版本已变化')
    expect(f.repository.artifact('user-a', material.id)).toEqual(material)
    expect(f.repository.snapshot('user-a').profile.stats.total_sessions).toBe(1)
    expect(f.calls()).toBe(2)
    expect(await f.run(() => f.service.get(f.context))).not.toHaveProperty('_pending_memory')
  })

  for (const mode of ['topic_drill', 'jd_prep', 'resume', 'recording'] as const) test(`${mode}: a real task reports failure, then HTTP retry binds saved material without regenerating the review`, async () => {
    const f = await fixture(mode), type = ({ topic_drill: 'drill_review', jd_prep: 'jd_review', resume: 'resume_review', recording: 'recording_review' } as const)[mode]
    const queue = new PersistentTaskQueue(f.taskRepository, { runWithContext: (task, execution, action) => f.taskAuthority.run(task, execution, action), recoveryPolicy: () => 'unknown' })
    cleanups.push(async () => queue.stop())
    let reviewCalls = 0
    const ai: InterviewDependencies['ai'] = { async complete() { reviewCalls++; throw new Error('Must not regenerate saved review') }, async *stream() {} }
    const interview = new InterviewService({ sessions: f.sessions, tasks: queue, ai, profile: f.service,
      states: unavailable as InterviewDependencies['states'], ids: { next: () => 'unused' }, resume: unavailable as InterviewDependencies['resume'], knowledge: unavailable as InterviewDependencies['knowledge'], knowledgeStore: unavailable as InterviewDependencies['knowledgeStore'], settings: unavailable as InterviewDependencies['settings'] })
    const recording = new RecordingService({ sessions: f.sessions, tasks: queue, ai, profile: f.service, ids: { next: () => 'unused' }, transcription: { async transcribe() { throw new Error('Must not transcribe') } } })
    queue.register(type, (task, execution) => mode === 'recording' ? recording.runAnalysisTask(task, execution) : interview.runReviewTask(task, execution))
    f.fail('storage')
    await f.run(() => queue.enqueue({ taskId: 'session-1', userId: 'user-a', type, payload: { profile_only: true } }))
    expect((await taskSettled(queue, 'session-1')).status).toBe('error')
    expect(await f.sessions.get('session-1', 'user-a')).toMatchObject({ review: 'Saved review', meta: { profile_extract_failed: true } })
    expect(f.repository.snapshot('user-a').profile.stats.total_sessions).toBe(0)
    const app = boundaryApp({ interview, profile: f.service }), url = '/api/interview/review/session-1/generate'
    expect((await app.request(url, { method: 'POST' })).status).toBe(401)
    f.fail('none')
    expect((await f.run(() => app.request(url, { method: 'POST', headers: jsonHeaders }))).status).toBe(200)
    expect((await taskSettled(queue, 'session-1')).status).toBe('done')
    expect(await f.sessions.get('session-1', 'user-a')).toMatchObject({ status: 'reviewed', review: 'Saved review', meta: { profile_extract_failed: false } })
    expect(f.repository.snapshot('user-a').profile.stats.total_sessions).toBe(1)
    expect(f.calls()).toBe(1); expect(reviewCalls).toBe(0)
    expect(await (await f.run(() => app.request(url, { method: 'POST', headers: jsonHeaders }))).json()).toMatchObject({ status: 'done' })
  })

  test('concurrent submissions share one durable task and one paid profile extraction', async () => {
    const f = await fixture(), queue = new PersistentTaskQueue(f.taskRepository, { runWithContext: (task, execution, action) => f.taskAuthority.run(task, execution, action) })
    cleanups.push(async () => queue.stop())
    queue.register('drill_review', (_task, execution) => f.service.afterReview({ userId: 'user-a', session: session(), execution }))
    await f.run(() => Promise.all([queue.enqueue({ taskId: 'session-1', userId: 'user-a', type: 'drill_review', payload: {} }), queue.enqueue({ taskId: 'session-1', userId: 'user-a', type: 'drill_review', payload: {} })]))
    expect((await taskSettled(queue, 'session-1')).status).toBe('done')
    expect(f.repository.snapshot('user-a').profile.stats.total_sessions).toBe(1)
    expect(f.calls()).toBe(1)
  })
})

async function legacyVectorFixture() {
  const root = await mkdtemp(join(tmpdir(), 'techspar-legacy-vector-')), path = join(root, 'vectors.sqlite'), vectors = new BunKnowledgeVectorRepository(path); vectors.initialize()
  cleanups.push(async () => { vectors.close(); await rm(root, { recursive: true }) })
  return { path, vectors }
}
describe('legacy vector transaction compatibility', () => {
  test('replaces only the intended session and rolls back the whole replacement on an insert failure', async () => {
    const f = await legacyVectorFixture()
    const entry: ProfileMemoryEntry = { chunkType: 'insight', content: 'old', sessionId: 'session-1', embedding: Float32Array.from([1, 0]), createdAt: '2026-01-01T00:00:00Z' }
    await f.vectors.appendProfileMemories({ userId: 'user-a', entries: [entry, { ...entry, sessionId: 'other' }] })
    await f.vectors.appendProfileMemories({ userId: 'user-b', entries: [entry] })
    await f.vectors.replaceChunks({ userId: 'user-a', chunkType: 'personal_document_chunk', chunks: [{ content: 'document', source: 'doc', embedding: entry.embedding }] })
    const db = new Database(f.path)
    try {
      db.exec("CREATE TRIGGER fail_memory_insert BEFORE INSERT ON memory_vectors WHEN NEW.content = 'fail' BEGIN SELECT RAISE(ABORT, 'synthetic insert failure'); END")
      await expect(f.vectors.replaceSessionMemories({ userId: 'user-a', sessionId: 'session-1', entries: [{ ...entry, content: 'new' }, { ...entry, content: 'fail' }] })).rejects.toThrow()
      expect((await f.vectors.listProfileMemories({ userId: 'user-a' })).map(row => row.content)).toEqual(['old', 'old'])
      await f.vectors.replaceSessionMemories({ userId: 'user-a', sessionId: 'session-1', entries: [{ ...entry, content: 'new' }] })
      expect((await f.vectors.listProfileMemories({ userId: 'user-a' })).map(row => row.content).sort()).toEqual(['new', 'old'])
      expect((await f.vectors.listProfileMemories({ userId: 'user-b' }))[0]?.content).toBe('old')
      expect(await f.vectors.listChunks('user-a', 'personal_document_chunk')).toHaveLength(1)
    } finally { db.close() }
  })
})
