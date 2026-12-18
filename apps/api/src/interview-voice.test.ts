import { afterEach, expect, test } from 'bun:test'
import { createBunWebSocket } from 'hono/bun'
import { emptyServiceSettings, type InterviewSession } from '@techspar/core'
import { interviewPreview, VoiceEventSchema } from '@techspar/contracts/events'
import { boundaryApp, TEST_TOKEN as token } from '../../../tests-ts/contracts/test-app.ts'
import { loadTextFixture } from '../../../tests-ts/contracts/fixture.ts'
import { within } from '../../../tests-ts/helpers/realtime-asr.ts'

const cleanups: Array<() => void> = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })
const options = { voice: 'xunanchuan_v3.1', rate: 1, tone: 'professional' }
const sessionId = 'current'
const speak = { type: 'speak', token, sessionId, options }
const listen = { type: 'listen', token, sessionId }

async function harness(key = 'user-secret') {
  const { upgradeWebSocket, websocket } = createBunWebSocket()
  const phrases: string[] = []
  const audio: number[] = []
  let started = 0
  let stopped = false
  let credentials: string | undefined
  const app = boundaryApp({ websocketUpgrade: upgradeWebSocket, interviewVoice: {
    sessions: { async get(id, userId) {
      return { user_id: id === 'foreign' ? 'user-b' : userId, mode: id === 'drill' ? 'topic_drill' : 'resume',
        status: id === 'past' ? 'ended' : 'ongoing', meta: {} } as InterviewSession
    } },
    settings: { async loadProvider(id) {
      return { services: { ...emptyServiceSettings(), dashscope_api_key: id === 'user-a' ? key : '' } }
    } },
    speech: { create(input) {
      credentials = input.apiKey
      return {
        async start() { started++ },
        append(text) { phrases.push(text); input.onAudio(new Uint8Array([42, 0])) },
        finish() { input.onDone() },
        stop() { stopped = true },
      }
    } },
    asr: { create(input) {
      credentials = input.apiKey
      return {
        async start() { started++ },
        sendAudio(bytes) {
          audio.push(...bytes)
          void input.onInterim('我负责')
          void input.onFinal('我负责订单服务。')
          return true
        },
        async finish() { await input.onFinal('最后一句。') },
        async stop() { stopped = true },
      }
    } },
  } })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch, websocket })
  const socket = new WebSocket('ws://127.0.0.1:' + server.port + '/ws/interview-voice')
  cleanups.push(() => { socket.close(); void server.stop(true); server.unref() })
  const received: unknown[] = []
  socket.binaryType = 'arraybuffer'
  socket.onmessage = ({ data }) => received.push(typeof data === 'string' ? VoiceEventSchema.parse(JSON.parse(data)) : [...new Uint8Array(data)])
  await within(new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = reject }))
  return {
    phrases, audio, socket, received,
    get credentials() { return credentials }, get started() { return started }, get stopped() { return stopped },
    send(data: unknown) { socket.send(JSON.stringify(data)) },
    async until(check: () => boolean) {
      for (let i = 0; i < 200; i++) { if (check()) return; await Bun.sleep(5) }
      throw new Error('Timed out waiting for voice event')
    },
  }
}

test('documents each voice event and sends authenticated phrases as PCM', async () => {
  const fixtures = JSON.parse(await loadTextFixture('interview/voice.json')) as unknown[]
  expect<unknown>(fixtures.map(event => VoiceEventSchema.parse(event))).toEqual(fixtures)
  const h = await harness()
  h.send(speak)
  await h.until(() => h.received.length > 0)
  h.send({ type: 'text', text: '你好，' })
  h.send({ type: 'text', text: '能介绍下项目吗？' })
  h.send({ type: 'finish' })
  await h.until(() => h.stopped)
  await h.until(() => h.received.length === 4)
  expect(h.phrases).toEqual(['你好，', '能介绍下项目吗？'])
  expect(h.received).toEqual([{ type: 'ready' }, [42, 0], [42, 0], { type: 'done' }])
  expect(h.credentials).toBe('user-secret')
  expect(h.started).toBe(1)
})

test('preview speaks only the fixed sample', async () => {
  const h = await harness()
  h.send({ type: 'preview', token, options })
  await h.until(() => h.received.length === 3)
  expect(h.phrases).toEqual([interviewPreview])
  expect(h.received).toEqual([{ type: 'ready' }, [42, 0], { type: 'done' }])
})

const invalidRequests: Record<string, unknown>[] = [
  { ...speak, token: 'wrong' }, { ...listen, sessionId: 'foreign' }, { ...speak, sessionId: 'drill' },
  { ...listen, sessionId: 'past' }, { type: 'preview', token, options, text: 'unexpected' },
  { ...speak, options: { ...options, rate: 4 } }, { type: 'text', text: 'unauthenticated' },
]
test.each(invalidRequests)('rejects invalid or unauthorized requests before contacting providers %#', async request => {
  const h = await harness()
  h.send(request)
  await h.until(() => h.received.length > 0)
  expect(h.received[0]).toMatchObject({ type: 'error' })
  expect(h.started).toBe(0)
  expect(h.credentials).toBeUndefined()
})

test('returns an actionable error when no user key is configured', async () => {
  const h = await harness('')
  h.send(listen)
  await h.until(() => h.received.length > 0)
  expect(JSON.stringify(h.received)).toContain('DashScope API Key')
  expect(h.started).toBe(0)
})

test('transcribes PCM, reports invalid audio and closes the active microphone', async () => {
  const h = await harness()
  h.send(listen)
  await h.until(() => h.received.length > 0)
  h.socket.send(new Uint8Array([3, 0, 1, 0]))
  await h.until(() => h.received.length === 3)
  expect(h.audio).toEqual([3, 0, 1, 0])
  expect(h.received).toEqual([{ type: 'ready' }, { type: 'interim', text: '我负责' }, { type: 'final', text: '我负责订单服务。' }])
  h.socket.send(new Uint8Array([1]))
  await h.until(() => h.received.length === 4 && h.stopped)
  expect(h.received[3]).toMatchObject({ type: 'error' })
})

test.each([speak, listen])('disconnect cancels the active provider %#', async request => {
  const h = await harness()
  h.send(request)
  await h.until(() => h.received.length > 0)
  h.socket.close()
  await h.until(() => h.stopped)
  expect(h.started).toBe(1)
})

test('finishing recognition delivers the last sentence before done and releases the task', async () => {
  const h = await harness()
  h.send(listen)
  await h.until(() => h.received.length === 1)
  h.send({ type: 'finish' })
  await h.until(() => h.received.length === 3)
  expect(h.received).toEqual([{ type: 'ready' }, { type: 'final', text: '最后一句。' }, { type: 'done' }])
  expect(h.stopped).toBeTrue()
})
