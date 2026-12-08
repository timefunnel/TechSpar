import { CopilotClientMessageSchema } from '@techspar/contracts'

export type PendingCopilotMessage = { type: 'manual' | 'candidate_response'; text: string; message_id: string; parent_message_id: string | null }
const key = (account: string, session: string) => `techspar-copilot-message:${JSON.stringify([account, session])}`
function parse(value: unknown): PendingCopilotMessage {
  if (!value || typeof value !== 'object' || Object.keys(value).some(field => !['type', 'text', 'message_id', 'parent_message_id'].includes(field))) throw new Error('发言请求字段无效')
  const message = CopilotClientMessageSchema.parse(value)
  if ((message.type !== 'manual' && message.type !== 'candidate_response') || !message.text?.trim() || !message.message_id || message.parent_message_id === undefined) throw new Error('发言请求缺少原输入或身份')
  return { type: message.type, text: message.text, message_id: message.message_id, parent_message_id: message.parent_message_id }
}
export function readPendingCopilotMessage(account: string, session: string): PendingCopilotMessage | null {
  const raw = localStorage.getItem(key(account, session)); if (raw === null) return null
  try { return parse(JSON.parse(raw)) } catch { throw new Error('待确认发言记录损坏，原记录保留，请先检查本机资料') }
}
export function savePendingCopilotMessage(account: string, session: string, message: PendingCopilotMessage): void {
  const previous = readPendingCopilotMessage(account, session), value = parse(message)
  if (previous && JSON.stringify(previous) !== JSON.stringify(value)) throw new Error('上次发言尚未确认，请先确认原请求')
  localStorage.setItem(key(account, session), JSON.stringify(value))
}
export function clearPendingCopilotMessage(account: string, session: string): void { localStorage.removeItem(key(account, session)) }
