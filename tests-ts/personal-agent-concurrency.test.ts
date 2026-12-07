import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PersonalAgentService, defaultProfile, type AgentMessage, type ChatMessage,
  type ProfileUseCases, type RequestContext, type TextGenerationUseCases,
} from '@techspar/core'
import { BunPersonalAgentRepository } from '@techspar/db'
import { boundaryApp, jsonHeaders, unavailable } from './contracts/test-app.ts'
import { dependencyStub } from './contracts/real-service-harness.ts'

class ControlledAi implements TextGenerationUseCases {
  requests: Array<{ messages: ChatMessage[]; resolve: (value: string) => void; reject: (reason: Error) => void }> = []
  private changed = Promise.withResolvers<void>()

  complete(_context: RequestContext, messages: readonly ChatMessage[]): Promise<string> {
    return new Promise((resolve, reject) => {
      this.requests.push({ messages: [...messages], resolve, reject })
      this.changed.resolve()
      this.changed = Promise.withResolvers<void>()
    })
  }

  async waitForCalls(count: number): Promise<void> {
    while (this.requests.length < count) await this.changed.promise
  }

  async *stream(): AsyncIterable<string> { throw new Error('unexpected streaming call') }
}

describe('personal Agent conversation persistence', () => {
  let root: string
  let path: string
  let repository: BunPersonalAgentRepository
  let repositories: BunPersonalAgentRepository[]
  let service: PersonalAgentService
  let ai: ControlledAi
  const context: RequestContext = { requestId: 'chat-test', userId: 'user-a', signal: new AbortController().signal }
  const history: AgentMessage[] = [
    { role: 'user', content: '初始问题', created_at: '2026-01-01T00:00:00.000Z' },
    { role: 'assistant', content: '初始回答', created_at: '2026-01-01T00:00:00.000Z', sources: [] },
  ]

  function openRepository() {
    const value = new BunPersonalAgentRepository(path)
    value.initialize()
    repositories.push(value)
    return value
  }

  function agent(value = repository) {
    return new PersonalAgentService({ repository: value, ai,
      profile: dependencyStub<ProfileUseCases>({ async get() { return defaultProfile() }, async dueReviews() { return [] } }),
      files: unavailable as never, extractor: unavailable as never,
      embeddings: { async embed(_request, texts) { return texts.map(() => Float32Array.from([1, 0])) },
        async signature() { return 'synthetic' }, reset() {} },
      ids: { next: () => 'unused' },
    })
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'techspar-agent-concurrency-'))
    path = join(root, 'agent.db')
    repositories = []
    repository = openRepository()
    ai = new ControlledAi()
    service = agent()
    await repository.createConversation({ conversationId: 'conversation-a', userId: 'user-a', title: '合成会话' })
    await repository.saveConversation('conversation-a', 'user-a', structuredClone(history))
  })

  afterEach(async () => {
    for (const value of repositories) value.close()
    await rm(root, { recursive: true, force: true })
  })

  test('rejects a concurrent turn across SQLite connections before another paid call', async () => {
    const pending=service.chat(context,'问题一','conversation-a')
    await ai.waitForCalls(1)
    await expect(agent(openRepository()).chat(context,'问题二','conversation-a')).rejects.toMatchObject({code:'personal_execution_busy'})
    expect(ai.requests).toHaveLength(1)
    ai.requests[0]!.resolve('回答一');await pending
    expect((await service.conversation(context,'conversation-a')).messages.map(message=>message.content)).toEqual(['初始问题','初始回答','问题一','回答一'])
  })
  test('fences a response after another source mutation and preserves the model result',async()=>{
    const pending=service.chat(context,'较慢的问题','conversation-a')
    const rejected=pending.catch(error=>error)
    await ai.waitForCalls(1)
    const external=openRepository(), current=(await external.getConversation('conversation-a','user-a'))!
    await external.appendConversationMessages('conversation-a','user-a',[{role:'user',content:'另一个输入',created_at:history[0]!.created_at}])
    ai.requests[0]!.resolve('较慢的回答');expect(await rejected).toMatchObject({code:'personal_result_preserved'})
    expect((await service.conversation(context,'conversation-a')).messages.map(message=>message.content)).toEqual([...current.messages.map(message=>message.content),'另一个输入'])
  })
  test('returns HTTP 404 when the conversation is deleted during generation', async () => {
    const app = boundaryApp({ personalAgent: service })
    const pending = app.request('/api/personal-agent/chat', { method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ message: '正在生成的问题', conversation_id: 'conversation-a' }) })
    await ai.waitForCalls(1)
    expect(await repository.deleteConversation('conversation-a', 'user-a')).toBeTrue()
    ai.requests[0]!.resolve('不应报告为已保存的回答')
    const response = await pending
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({detail:expect.stringContaining('对话不存在')})
    expect(await repository.getConversation('conversation-a', 'user-a')).toBeUndefined()
  })

  test('rejects another user without calling the model or changing the conversation', async () => {
    await expect(service.chat({ ...context, userId: 'user-b' }, '其他用户的问题', 'conversation-a')).rejects.toMatchObject({ status: 404 })
    expect(ai.requests).toHaveLength(0)
    expect((await repository.getConversation('conversation-a', 'user-a'))!.messages.map(message=>message.content)).toEqual(history.map(message=>message.content))
  })

  test('preserves the input when model generation fails', async () => {
    const pending = service.chat(context, '失败的问题', 'conversation-a')
    await ai.waitForCalls(1)
    ai.requests[0]!.reject(new Error('model unavailable'))
    await expect(pending).rejects.toThrow('model unavailable')
    expect((await service.conversation(context, 'conversation-a')).messages.map(message=>message.content)).toEqual([...history.map(message=>message.content),'失败的问题'])
  })

  test('preserves the input for an empty model response', async () => {
    const pending = service.chat(context, '空回答的问题', 'conversation-a')
    await ai.waitForCalls(1)
    ai.requests[0]!.resolve('  ')
    await expect(pending).rejects.toMatchObject({ status: 500, message: '模型没有返回内容' })
    expect((await service.conversation(context, 'conversation-a')).messages.map(message=>message.content)).toEqual([...history.map(message=>message.content),'空回答的问题'])
  })

  test('an identical request recovers the committed response without another provider call',async()=>{
    const requestId=crypto.randomUUID(),pending=service.chat(context,'幂等问题','conversation-a',{requestId})
    await ai.waitForCalls(1);ai.requests[0]!.resolve('幂等回答');const first=await pending
    expect(await agent(openRepository()).chat(context,'幂等问题','conversation-a',{requestId})).toMatchObject({...first,cached:true})
    expect(ai.requests).toHaveLength(1)
    await expect(service.chat(context,'不同输入','conversation-a',{requestId})).rejects.toMatchObject({code:'personal_request_mismatch'})
  })
  test('a failed request is not replayed and an explicit retry reuses the saved user message',async()=>{
    const requestId=crypto.randomUUID(),pending=service.chat(context,'原始输入','conversation-a',{requestId})
    const rejected=pending.catch(error=>error);await ai.waitForCalls(1);ai.requests[0]!.reject(new Error('model unavailable'));expect((await rejected).message).toBe('model unavailable')
    await expect(service.chat(context,'原始输入','conversation-a',{requestId})).rejects.toMatchObject({code:'personal_execution_unconfirmed'})
    expect(ai.requests).toHaveLength(1)
    const user=(await repository.getConversation('conversation-a','user-a'))!.messages.at(-1)!
    const retry=service.chat(context,'原始输入','conversation-a',{requestId:crypto.randomUUID(),parentMessageId:user.message_id!,retryMessageId:user.message_id!})
    await ai.waitForCalls(2);ai.requests[1]!.resolve('重试回答');await retry
    expect((await repository.getConversation('conversation-a','user-a'))!.messages.filter(message=>message.content==='原始输入')).toHaveLength(1)
    expect(ai.requests[1]!.messages.filter(message=>message.content==='原始输入')).toHaveLength(1)
    expect(ai.requests[1]!.messages.every(message=>Object.keys(message).every(key=>key==='role'||key==='content'))).toBeTrue()
  })
  test('persists a new conversation before a successful HTTP response and survives reopening', async () => {
    const app = boundaryApp({ personalAgent: service })
    const pending = app.request('/api/personal-agent/chat', { method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ message: '新的会话问题' }) })
    await ai.waitForCalls(1)
    ai.requests[0]!.resolve('新的会话回答')
    const response = await pending
    expect(response.status).toBe(200)
    const result = await response.json() as { conversation_id: string; message: AgentMessage }
    expect(result.message).toMatchObject({ role: 'assistant', content: '新的会话回答', sources: [] })
    const reopened = openRepository()
    const stored = await reopened.getConversation(result.conversation_id, 'user-a')
    expect(stored!.messages.map(message => message.content)).toEqual(['新的会话问题', '新的会话回答'])
    expect(stored!.messages[1]).toEqual(result.message)
    expect(await reopened.getConversation(result.conversation_id, 'user-b')).toBeUndefined()
  })
})
