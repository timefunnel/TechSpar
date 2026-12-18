import type { OpenAPIHono } from '@hono/zod-openapi'
import type { UpgradeWebSocket, WSContext } from 'hono/ws'
import { interviewPreview, VoiceCommandSchema, VoiceEventSchema, type VoiceEvent } from '@techspar/contracts/events'
import type {
  InterviewSessionRepository, InterviewSpeaker, InterviewSpeechFactory, ProviderSettingsRepository,
  InterviewRecognition, InterviewRecognitionFactory, TokenService,
} from '@techspar/core'

export type InterviewVoiceDependencies = {
  sessions: Pick<InterviewSessionRepository, 'get'>
  settings: Pick<ProviderSettingsRepository, 'loadProvider'>
  speech: InterviewSpeechFactory
  asr: InterviewRecognitionFactory
}

export function registerInterviewVoice(app: OpenAPIHono, deps: InterviewVoiceDependencies & { tokens: TokenService; upgrade: UpgradeWebSocket }) {
  // A single authenticated task per socket. Closing a socket also cancels pending startup.
  app.get('/ws/interview-voice', deps.upgrade((c) => {
    const controller = new AbortController()
    const { signal } = controller
    let ws: WSContext
    let state: 'new' | 'starting' | 'listening' | 'speaking' | 'finishing' = 'new'
    let asr: InterviewRecognition | undefined
    let speaker: InterviewSpeaker | undefined
    let timer: ReturnType<typeof setTimeout>
    let characters = 0
    const report = (code: string) => console.error({ operation: 'WS /ws/interview-voice', requestId: c.get('requestId'), code })
    function cleanup() {
      if (signal.aborted) return
      clearTimeout(timer)
      controller.abort()
      void asr?.stop().catch(() => report('asr_cleanup_failed'))
      try { speaker?.stop() } catch { report('tts_cleanup_failed') }
    }
    function send(value: VoiceEvent | Uint8Array) {
      if (signal.aborted || ws.readyState !== 1) return
      try { ws.send(value instanceof Uint8Array ? value.slice() : JSON.stringify(VoiceEventSchema.parse(value))) }
      catch { report('voice_send_failed'); cleanup(); ws.close(1011) }
    }
    function fail(message: string) {
      if (signal.aborted) return
      send({ type: 'error', message })
      cleanup()
      ws.close(1008)
    }
    function timeout(ms: number) {
      clearTimeout(timer)
      timer = setTimeout(() => fail('语音连接超时，请重新连接'), ms)
    }
    return {
      onOpen(_event, socket) { ws = socket; timeout(10000) },
      async onMessage({ data }) {
        if (signal.aborted) return
        try {
          if (typeof data !== 'string') {
            if (state !== 'listening' || !asr || !(data instanceof ArrayBuffer || ArrayBuffer.isView(data)) ||
                !data.byteLength || data.byteLength % 2 || data.byteLength > 32000) return fail('无效的麦克风音频帧')
            const pcm = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            if (!asr.sendAudio(pcm)) return fail('语音识别发送中断，请检查网络后重新开麦')
            timeout(15000)
            return
          }
          if (data.length > 24000) return fail('语音请求过长')
          let value: unknown
          try { value = JSON.parse(data) } catch { return fail('无效的语音请求') }
          const result = VoiceCommandSchema.safeParse(value)
          if (!result.success) return fail('无效的语音参数')
          const cmd = result.data
          if (cmd.type === 'finish' && state === 'listening' && asr) {
            state = 'finishing'
            timeout(6000)
            try { await asr.finish() }
            catch { return fail('未能确认最后一句识别结果，请核对字幕后提交') }
            if (signal.aborted) return
            send({ type: 'done' })
            cleanup()
            ws.close(1000)
            return
          }
          if (cmd.type === 'text' || cmd.type === 'finish') {
            if (state !== 'speaking' || !speaker) return fail('语音合成尚未就绪')
            if (cmd.type === 'text') {
              characters += cmd.text.length
              if (characters > 20000 || !cmd.text.trim()) return fail('面试提问为空或过长')
              speaker.append(cmd.text)
            } else {
              if (!characters) return fail('没有可朗读的提问')
              state = 'finishing'
              speaker.finish()
            }
            timeout(30000)
            return
          }
          if (state !== 'new') return fail('请勿重复启动语音任务')
          state = 'starting'
          timeout(15000)
          const userId = await deps.tokens.decode(cmd.token)
          if (!userId) return fail('登录已失效，请重新登录')
          if (cmd.type !== 'preview') {
            const session = await deps.sessions.get(cmd.sessionId, userId)
            if (session?.user_id !== userId || session.mode !== 'resume' || session.status !== 'ongoing' || session.meta.resume_drill_plan) {
              return fail('未找到进行中的实时模拟面试')
            }
          }
          const { services } = await deps.settings.loadProvider(userId)
          if (signal.aborted) return
          const credentials = { apiKey: services.dashscope_api_key.trim(), workspaceId: services.dashscope_workspace_id }
          if (!credentials.apiKey) return fail('请先在设置中配置阿里云百炼 DashScope API Key')
          if (cmd.type === 'listen') {
            asr = deps.asr.create({
              ...credentials,
              onInterim: async text => send({ type: 'interim', text }),
              onFinal: async text => send({ type: 'final', text }),
              onError: async () => fail('实时识别中断，请检查网络、百炼权限和余额后重新开麦'),
            })
            await asr.start(signal)
            if (signal.aborted) return
            state = 'listening'
            timeout(15000)
          } else {
            speaker = deps.speech.create({
              ...credentials, options: cmd.options,
              onAudio(pcm) {
                if (signal.aborted) return
                timeout(30000)
                send(pcm)
              },
              onDone() {
                if (signal.aborted) return
                send({ type: 'done' })
                cleanup()
                ws.close(1000)
              },
              onError: fail,
            })
            await speaker.start(signal)
            if (signal.aborted) return
            state = cmd.type === 'preview' ? 'finishing' : 'speaking'
            timeout(30000)
          }
          send({ type: 'ready' })
          if (cmd.type === 'preview' && !signal.aborted) {
            speaker!.append(interviewPreview)
            speaker!.finish()
          }
        } catch {
          if (signal.aborted) return
          report('voice_task_failed')
          fail('语音服务连接失败，请检查网络、百炼北京业务空间、密钥和模型权限')
        }
      },
      onClose: cleanup,
      onError: cleanup,
    }
  }))
}
