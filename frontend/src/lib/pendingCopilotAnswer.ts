import { CopilotClientMessageSchema } from '@techspar/contracts'
export type PendingCopilotAnswer = { type: 'retry_answer'; request_id: string; input_message_id: string; expected_revision: string }
const key = (account: string, session: string) => `techspar-copilot-answer:${JSON.stringify([account, session])}`
function parse(value: unknown): PendingCopilotAnswer {
  const request = CopilotClientMessageSchema.parse(value)
  if (request.type !== 'retry_answer') throw new Error('回答请求类型无效')
  return request
}
export function readPendingCopilotAnswer(account: string, session: string): PendingCopilotAnswer | null {
  const raw = localStorage.getItem(key(account, session)); if (raw === null) return null
  try { return parse(JSON.parse(raw)) } catch { throw new Error('待确认回答请求损坏，原记录保留，请先检查本机资料') }
}
export function savePendingCopilotAnswer(account: string, session: string, request: PendingCopilotAnswer): void {
  const previous = readPendingCopilotAnswer(account, session), value = parse(request)
  if (previous && JSON.stringify(previous) !== JSON.stringify(value)) throw new Error('上次回答请求尚未确认，请先查看原执行状态')
  localStorage.setItem(key(account, session), JSON.stringify(value))
}
export function clearPendingCopilotAnswer(account: string, session: string): void { localStorage.removeItem(key(account, session)) }
