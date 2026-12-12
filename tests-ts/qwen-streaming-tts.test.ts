import { expect, test } from 'bun:test'
import { ControlledAsrSocket, within } from './helpers/realtime-asr.ts'
import { QwenStreamingSpeechFactory } from '@techspar/providers'

function provider() {
  const socket = new ControlledAsrSocket()
  const controller = new AbortController()
  const audio: number[] = []
  const events: string[] = []
  const task = new QwenStreamingSpeechFactory({ createWebSocket(url, { headers }) {
    expect(url).toBe('wss://ws-123.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference')
    expect(headers.Authorization).toBe('Bearer key')
    return socket.asWebSocket()
  } }).create({
    apiKey: 'key', workspaceId: 'ws-123',
    options: { voice: 'xunanchuan_v3.1', rate: 1.15, tone: 'friendly' },
    onAudio: bytes => audio.push(...bytes), onError: error => events.push(error), onDone: () => events.push('done'),
  })
  const startup = task.start(controller.signal)
  socket.open()
  const task_id = (socket.sent[0]!.header as { task_id: string }).task_id
  const receive = (event: string) => socket.message({ header: { task_id, event, error_code: 'AccessDenied' } })
  const pcm = () => socket.dispatchEvent(new MessageEvent('message', { data: new Uint8Array([127, 0, 240, 0]).buffer }))
  return { socket, task, startup, controller, receive, pcm, audio, events }
}

test('Qwen voice streams multiple phrases on the same task and drains PCM before completion', async () => {
  const h = provider()
  expect(h.socket.sent[0]).toMatchObject({ header: { action: 'run-task' }, payload: {
    model: 'qwen-audio-3.1-tts-flash', parameters: { voice: 'xunanchuan_v3.1', rate: 1.15, sample_rate: 24000, format: 'pcm' },
  } })
  h.receive('task-started')
  await within(h.startup)
  h.task.append('你好，')
  h.pcm()
  h.task.append('请介绍下自己。')
  h.task.finish()
  h.pcm()
  expect(h.audio).toEqual([127, 0, 240, 0, 127, 0, 240, 0])
  expect(h.socket.sent[1]).toMatchObject({ header: { action: 'continue-task' }, payload: { input: { text: '你好，' } } })
  expect(h.socket.sent[3]).toMatchObject({ header: { action: 'finish-task' } })
  h.receive('task-finished')
  expect(h.events).toEqual(['done'])
  expect(h.socket.listenerCount).toBe(0)
})

test('interrupt cancels a live voice task and rejects late audio', async () => {
  const h = provider()
  h.receive('task-started')
  await within(h.startup)
  h.controller.abort()
  h.task.stop()
  h.pcm()
  expect(h.socket.sent.at(-1)).toMatchObject({ payload: { input: { directive: 'cancel' } } })
  expect(h.audio).toEqual([])
  expect(h.socket.closeCalls).toBe(1)
  expect(h.socket.listenerCount).toBe(0)
})

test('handshake rejection preserves the provider error, empty audio cannot succeed', async () => {
  const startup = provider()
  startup.receive('task-failed')
  await expect(within(startup.startup)).rejects.toThrow('AccessDenied')
  const h = provider()
  h.receive('task-started')
  await within(h.startup)
  h.task.finish()
  h.receive('task-finished')
  expect(h.events).toEqual(['语音合成未完整返回音频'])
})
