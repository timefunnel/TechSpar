import { randomUUID } from 'node:crypto'
import { speechFormat, type InterviewSpeaker, type InterviewSpeechFactory } from '@techspar/core'
import { dashScopeSocket, type DashScopeSocketOptions } from './dashscope-socket.ts'

const instructions = {
  professional: '请用专业沉稳的面试官语气提问，吐字清楚，停顿自然。',
  friendly: '请像一位耐心亲切的面试官，用温和鼓励的语气说话。',
  direct: '请用简洁干练、专注认真的面试官语气提问，重点清晰。',
}
type Input = Parameters<InterviewSpeechFactory['create']>[0]

class QwenSpeaker implements InterviewSpeaker {
  private readonly id = randomUUID()
  private state: 'new' | 'connecting' | 'ready' | 'finishing' | 'closed' = 'new'
  private socket?: WebSocket
  private cleanup?: () => void
  private receivedAudio = false

  constructor(private input: Input, private options: DashScopeSocketOptions) {}

  private send(action: string, payload: object) {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new Error('语音合成连接已关闭')
    this.socket.send(JSON.stringify({ header: { action, task_id: this.id, streaming: 'duplex' }, payload }))
  }

  async start(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (this.state !== 'new') throw new Error('语音合成任务已经启动')
    const socket = this.socket = dashScopeSocket(this.input, this.options)
    socket.binaryType = 'arraybuffer'
    this.state = 'connecting'
    return new Promise<void>((resolve, reject) => {
      const fail = (message: string) => {
        if (this.state === 'closed') return
        const starting = this.state === 'connecting'
        if (starting) reject(new Error(message))
        this.close()
        if (!starting) this.input.onError(message)
      }
      const timer = setTimeout(() => fail('语音合成启动超时'), this.options.handshakeTimeoutMs ?? 10000)
      const abort = () => this.stop()
      const error = () => fail('语音合成连接中断，请检查网络、百炼密钥和业务空间')
      const open = () => {
        const { voice, rate, tone } = this.input.options
        try {
          this.send('run-task', {
            task_group: 'audio', task: 'tts', function: 'SpeechSynthesizer', model: 'qwen-audio-3.1-tts-flash',
            parameters: {
              text_type: 'PlainText', format: 'pcm', sample_rate: speechFormat.outputRate,
              voice, rate, instruction: instructions[tone], enable_markdown_filter: true,
            }, input: {},
          })
        } catch { error() }
      }
      const message = (event: MessageEvent) => {
        try {
          if (typeof event.data !== 'string') {
            const bytes = new Uint8Array(event.data)
            if (!bytes.length || bytes.length % 2 || this.state === 'connecting') return fail('语音合成返回了无效音频')
            this.receivedAudio = true
            this.input.onAudio(bytes)
            return
          }
          const { header } = JSON.parse(event.data)
          if (header?.task_id !== this.id) return
          if (header.event === 'task-started' && this.state === 'connecting') {
            clearTimeout(timer)
            this.state = 'ready'
            resolve()
          } else if (header.event === 'task-failed') {
            const code = /^[\w.-]{1,72}$/.test(header.error_code || '') ? '（' + header.error_code + '）' : ''
            fail('百炼语音合成失败' + code + '，请检查模型权限和余额')
          } else if (header.event === 'task-finished') {
            if (this.state !== 'finishing' || !this.receivedAudio) return fail('语音合成未完整返回音频')
            this.close()
            this.input.onDone()
          }
        } catch { fail('处理语音合成响应失败') }
      }
      this.cleanup = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        socket.removeEventListener('open', open)
        socket.removeEventListener('message', message)
        socket.removeEventListener('error', error)
        socket.removeEventListener('close', error)
        if (this.state === 'connecting') reject(new Error('语音合成已取消'))
      }
      socket.addEventListener('open', open)
      socket.addEventListener('message', message)
      socket.addEventListener('error', error)
      socket.addEventListener('close', error)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }

  append(text: string) {
    if (this.state !== 'ready') throw new Error('语音合成尚未就绪')
    this.send('continue-task', { input: { text } })
  }

  finish() {
    if (this.state !== 'ready') throw new Error('语音合成尚未就绪')
    this.send('finish-task', { input: {} })
    this.state = 'finishing'
  }

  private close() {
    this.cleanup?.()
    this.state = 'closed'
    this.socket?.close()
  }

  stop() {
    if (this.state === 'closed') return
    try {
      if (this.state === 'ready' && this.socket?.readyState === WebSocket.OPEN) {
        this.send('finish-task', { input: { directive: 'cancel' } })
      }
    } finally { this.close() }
  }
}

export class QwenStreamingSpeechFactory implements InterviewSpeechFactory {
  constructor(private options: DashScopeSocketOptions = {}) {}
  create(input: Input) { return new QwenSpeaker(input, this.options) }
}
