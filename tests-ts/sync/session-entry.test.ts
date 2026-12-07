import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { BunInterviewSessionRepository, BunPersonalAgentRepository, legacyPersonalId, BunTaskRepository, BunUserRepository } from '@techspar/db'
import { BcryptPasswordHasher, FileCandidateProfileRepository, FilePersonalDocumentStore } from '@techspar/platform'
import { defaultProfile } from '@techspar/core'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const entry = new URL('../../apps/api/src/entry.bun.ts', import.meta.url).pathname
async function launch(directory: string, provider: string) {
  const child = Bun.spawn([process.execPath, entry], { cwd: directory, stdout: 'pipe', stderr: 'pipe', env: {
    PATH: process.env.PATH ?? '', TECHSPAR_BASE_DIR: directory, TECHSPAR_DATA_DIR: join(directory, 'data'), DB_PATH: join(directory, 'source.sqlite'),
    TECHSPAR_DESKTOP_MODE: '1', TECHSPAR_AUTH_MODE: 'bearer', TECHSPAR_SOURCE_MIGRATION: '1', HOST: '127.0.0.1', PORT: '0',
    TECHSPAR_PRIVATE_SYNC_CAPABILITY: randomBytes(32).toString('base64url'),
    JWT_SECRET: 'synthetic-entry-secret', DEFAULT_EMAIL: 'entry@example.test', DEFAULT_PASSWORD: 'synthetic-entry-password',
    PLATFORM_EMBEDDING_API_BASE: provider, PLATFORM_EMBEDDING_API_KEY:'synthetic-embedding-key',PLATFORM_EMBEDDING_MODEL:'synthetic-embedding-model',
    PLATFORM_LLM_API_BASE: provider, PLATFORM_LLM_API_KEY: 'synthetic-provider-key', PLATFORM_LLM_MODEL: 'synthetic-entry-model',
  } })
  const errors = new Response(child.stderr).text()
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true; child.kill('SIGTERM')
    const timedOut = await Promise.race([child.exited.then(() => false), new Promise<boolean>(done => setTimeout(() => done(true), 1000))])
    if (timedOut) { child.kill('SIGKILL'); await child.exited; throw new Error('API entry did not stop after SIGTERM') }
  }
  cleanup.push(stop)
  let settled = false
  const port = await new Promise<number>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('API entry startup timed out')), 10000)
    void (async () => {
      const reader = child.stdout.getReader(), decoder = new TextDecoder(); let pending = ''
      try {
        for (;;) {
          const part = await reader.read(); if (part.done) break
          pending += decoder.decode(part.value, { stream: true })
          const lines = pending.split('\n'); pending = lines.pop()!
          for (const line of lines) if (line.startsWith('{"event":"techspar:ready"')) { settled = true; clearTimeout(timeout); resolve(JSON.parse(line).port) }
        }
        if (!settled) { clearTimeout(timeout); reject(new Error(`API entry exited before readiness: ${await errors}`)) }
      } catch (error) { clearTimeout(timeout); reject(error) }
      finally { reader.releaseLock() }
    })()
  })
  const origin = `http://127.0.0.1:${port}`
  const login = await fetch(`${origin}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'entry@example.test', password: 'synthetic-entry-password' }) })
  expect(login.status).toBe(200)
  const token = (await login.json()).token as string
  const request = (path: string, method = 'GET', body?: unknown) => fetch(origin + path, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { request, stop }
}

test('the real desktop API entry migrates old SQL, persists new checkpoints and task authority, and preserves fenced model results across restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'techspar-session-entry-')); cleanup.push(() => rm(directory, { recursive: true }))
  const path = join(directory, 'source.sqlite'), db = new Database(path, { create: true }), users = new BunUserRepository(db, 'entry@example.test'); users.initialize()
  await users.create({ id: 'entry-user', email: 'entry@example.test', password: await new BcryptPasswordHasher().hash('synthetic-entry-password'), name: '合成升级账户' })
  const legacy = new BunInterviewSessionRepository(db); legacy.initialize()
  await legacy.createResumeCheckpoint({ sessionId: 'old-session', userId: 'entry-user', meta: { target_role: '合成岗位' }, state: { messages: [{ role: 'assistant', content: '旧开场' }], phase: 'self_intro', target_role: '合成岗位', job_description: '', resume_context: '', questions_asked: [], phase_question_count: 0, is_finished: false, last_eval: {}, eval_history: [] }, opening: '旧开场' })
  const tasks = new BunTaskRepository(db); tasks.initialize(); await tasks.upsert({ taskId: 'old-session', userId: 'entry-user', type: 'resume_review', payload: {} })
  const personal=new BunPersonalAgentRepository(db);personal.initialize();const original=new TextEncoder().encode('合成个人文档原件')
  await new FilePersonalDocumentStore(join(directory,'data')).save('entry-user','legacy-notes.md',original)
  await personal.createDocument({documentId:'legacy-document',userId:'entry-user',filename:'notes.md',storedName:'legacy-notes.md',extension:'.md',sizeBytes:original.length})
  await personal.createConversation({conversationId:'legacy-conversation',userId:'entry-user',title:'个人历史'})
  await personal.saveConversation('legacy-conversation','entry-user',[{role:'user',content:'旧个人消息',created_at:''}])
  const oldProfile = defaultProfile(); oldProfile.name = '旧合成画像'; oldProfile.stats.total_sessions = 2
  await new FileCandidateProfileRepository(join(directory, 'data')).save('entry-user', oldProfile)
  const oldProfileBytes = await readFile(join(directory, 'data/users/entry-user/profile/profile.json'), 'utf8')
  db.close()
  let paidCalls=0
  let release!: () => void, entered!: () => void
  const waiting = new Promise<void>(done => { entered = done }), gate = new Promise<void>(done => { release = done })
  let extractionEntered!: () => void, releaseExtraction!: () => void
  const extracting = new Promise<void>(done => { extractionEntered = done }), extractionGate = new Promise<void>(done => { releaseExtraction = done })
  const provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if(new URL(request.url).pathname.endsWith('/embeddings'))return Response.json({object:'list',model:'synthetic-embedding-model',data:[{object:'embedding',index:0,embedding:Buffer.from(new Float32Array([1,0]).buffer).toString('base64')}]})
    const body = await request.json() as { messages: Array<{ content: string }> }
    if(body.messages.some(message=>message.content.includes('个人成长 Agent')))paidCalls++
    if (body.messages.some(message => message.content === '等待期间删除')) { entered(); await gate }
    const isExtraction = body.messages.some(message => message.content.includes('面试分析引擎'))
    if (isExtraction) { extractionEntered(); await extractionGate }
    const content = isExtraction ? JSON.stringify({ session_summary: '合成画像成果', weak_points: [], strong_points: [], behavior_signals: [], avg_score: 7 }) : '合成模型成果'
    return Response.json({ id: 'synthetic-completion', object: 'chat.completion', created: 0, model: 'synthetic-entry-model', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] })
  } }); cleanup.push(async () => { release(); releaseExtraction(); await provider.stop(true) })
  const providerOrigin = `http://127.0.0.1:${provider.port}/v1`, first = await launch(directory, providerOrigin)
  const old = await first.request('/api/interview/session/old-session/resume'); expect(old.status).toBe(200)
  expect(await old.json()).toMatchObject({ read_only: false, can_continue: true, transcript: [{ content: '旧开场', message_id: expect.any(String) }] })
  expect(await (await first.request('/api/tasks/old-session')).json()).toMatchObject({ status: 'error' })
  const started = await first.request('/api/interview/start', 'POST', { mode: 'resume', target_role: '合成岗位' }); expect(started.status).toBe(200)
  const id = (await started.json()).session_id as string; expect(id).toMatch(/^[a-f0-9-]{36}$/)
  const turn = await first.request('/api/interview/chat', 'POST', { session_id: id, message: '合成已保存输入' }); expect(turn.status).toBe(200)
  const before = await (await first.request(`/api/interview/session/${id}/resume`)).json()
  expect(before.transcript).toHaveLength(3)
  await first.stop()
  const second = await launch(directory, providerOrigin)
  expect(await (await second.request(`/api/interview/session/${id}/resume`)).json()).toEqual(before)
  const review = await second.request(`/api/interview/end/${id}`, 'POST'); expect(review.status).toBe(200)
  const snapshot = new Database(path, { readonly: true })
  try {
    expect(snapshot.query('SELECT 1 FROM source_migrations').all()).toHaveLength(6)
    expect(snapshot.query('SELECT 1 FROM task_source_authorizations WHERE task_id=?').all(id)).toHaveLength(1)
  } finally { snapshot.close() }
  await extracting
  expect(await (await second.request(`/api/tasks/${id}`)).json()).toMatchObject({ status: 'pending' })
  expect(await (await second.request(`/api/interview/review/${id}/generate`, 'POST')).json()).toMatchObject({ status: 'pending' })
  expect(await (await second.request(`/api/interview/end/${id}`, 'POST')).json()).toMatchObject({ status: 'pending' })
  releaseExtraction()
  const deadline = Date.now() + 5000
  let reviewTask: { status: string; error?: string } = { status: 'pending' }
  while (Date.now() < deadline && ['pending', 'running'].includes(reviewTask.status)) {
    reviewTask = await (await second.request(`/api/tasks/${id}`)).json()
    if (['pending', 'running'].includes(reviewTask.status)) await new Promise(resolve => setTimeout(resolve, 5))
  }
  if (reviewTask.status !== 'done') throw new Error(`Real profile task did not complete: ${reviewTask.error ?? reviewTask.status}`)
  const profileState = new Database(path, { readonly: true })
  try {
    expect(profileState.query('SELECT 1 FROM profile_artifacts').all()).toHaveLength(1)
    expect(profileState.query('SELECT 1 FROM profile_events').all()).toHaveLength(1)
    expect(profileState.query('SELECT 1 FROM profile_memory_index_entries').all()).toEqual([])
  } finally { profileState.close() }
  expect(await (await second.request('/api/profile')).json()).toMatchObject({ name: '旧合成画像', stats: { total_sessions: 3 } })
  expect(await readFile(join(directory, 'data/users/entry-user/profile/profile.json'), 'utf8')).toBe(oldProfileBytes)
  const documentId=legacyPersonalId('document','legacy-document'),conversationId=legacyPersonalId('conversation','legacy-conversation')
  const documents=await (await second.request('/api/personal-agent/documents')).json(),document=documents.items.find((item:{document_id:string})=>item.document_id===documentId)
  expect(document).toMatchObject({status:'needs_reindex',filename:'notes.md'})
  const file=await second.request(`/api/personal-agent/documents/${documentId}/file?expected_hash=${document.source_hash}`)
  expect(file.status).toBe(200);expect(new Uint8Array(await file.arrayBuffer())).toEqual(original)
  const conversation=await (await second.request(`/api/personal-agent/conversations/${conversationId}`)).json()
  expect(conversation.messages[0].message_id).toBeString()
  const callsBefore=paidCalls
  expect((await second.request('/api/personal-agent/chat','POST',{message:'缺少身份',conversation_id:conversationId})).status).toBe(409);expect(paidCalls).toBe(callsBefore)
  const request={message:'真实入口个人输入',conversation_id:conversationId,request_id:crypto.randomUUID(),parent_message_id:conversation.messages.at(-1).message_id}
  const response=await second.request('/api/personal-agent/chat','POST',request);if(response.status!==200)throw new Error(`Personal chat failed: ${await response.text()}`)
  const reply=await response.json();expect(reply.message).toMatchObject({content:'合成模型成果',parent_message_id:expect.any(String)})
  expect(await (await second.request('/api/personal-agent/chat','POST',request)).json()).toMatchObject({...reply,cached:true})
  expect(paidCalls).toBe(callsBefore+1)
  const lateStart = await second.request('/api/interview/start', 'POST', { mode: 'resume', target_role: '合成岗位' }); expect(lateStart.status).toBe(200)
  const lateId = (await lateStart.json()).session_id as string
  const late = second.request('/api/interview/chat', 'POST', { session_id: lateId, message: '等待期间删除' })
  await waiting
  expect((await second.request(`/api/interview/session/${lateId}`, 'DELETE')).status).toBe(200)
  release(); expect((await late).status).toBe(404)
  const after = new Database(path, { readonly: true })
  try {
    expect(after.query('SELECT 1 FROM sessions WHERE session_id=?').all(lateId)).toHaveLength(0)
    const candidate = after.query<{ content: string }, [string]>('SELECT content FROM resume_state_candidates WHERE session_id=?').get(lateId)!
    expect(JSON.parse(candidate.content).messages.at(-1).content).toBe('合成模型成果')
    expect(candidate.content).not.toContain('source_base_hash')
  } finally { after.close() }
}, 25000)
