import { z } from 'zod'

export const interviewVoices = {
  'xunanchuan_v3.1': '许南川 · 男声',
  'longanlingxin_v3.1': '龙安灵心 · 女声',
  'longanhuan_v3.1': '龙安欢 · 女声',
  'longanfengyue_v3.1': '龙安风悦 · 女声',
} as const
export const interviewTones = { professional: '专业沉稳', friendly: '温和亲切', direct: '简洁干练' } as const
export const interviewPreview = '你好，欢迎参加今天的面试。能聊聊你最近解决的一个技术难题吗？'
export const speechFormat = { outputRate: 24000, inputRate: 16000 } as const
const options = z.strictObject({
  voice: z.enum(Object.keys(interviewVoices) as [keyof typeof interviewVoices]),
  tone: z.enum(Object.keys(interviewTones) as [keyof typeof interviewTones]),
  rate: z.number().min(0.5).max(2),
})
export type InterviewSpeechOptions = z.infer<typeof options>
const token = z.string().min(1).max(8192)
const sessionId = z.string().min(1).max(128)
export const VoiceCommandSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('preview'), token, options }),
  z.strictObject({ type: z.literal('speak'), token, sessionId, options }),
  z.strictObject({ type: z.literal('listen'), token, sessionId }),
  z.strictObject({ type: z.literal('text'), text: z.string().min(1).max(20000) }),
  z.strictObject({ type: z.literal('finish') }),
])
export type VoiceCommand = z.infer<typeof VoiceCommandSchema>
export const VoiceEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({ type: z.literal('interim'), text: z.string() }),
  z.strictObject({ type: z.literal('final'), text: z.string().min(1) }),
  z.strictObject({ type: z.literal('done') }),
  z.strictObject({ type: z.literal('error'), message: z.string() }),
])
export type VoiceEvent = z.infer<typeof VoiceEventSchema>
