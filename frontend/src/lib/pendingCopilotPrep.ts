import { CopilotPrepCreateSchema, CopilotPrepRetrySchema } from '@techspar/contracts'

export type PendingCopilotPrep =
  | { kind: 'start'; body: ReturnType<typeof CopilotPrepCreateSchema.parse> }
  | { kind: 'retry'; prep_id: string; body: ReturnType<typeof CopilotPrepRetrySchema.parse> }
function parse(value: unknown): PendingCopilotPrep {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid pending Copilot request')
  const request = value as Record<string, unknown>, fields = request.kind === 'start' ? ['kind', 'body'] : ['kind', 'body', 'prep_id']
  if (Object.keys(request).some(field => !fields.includes(field))) throw new Error('Unknown pending Copilot field')
  if (request.kind === 'start') return { kind: 'start', body: CopilotPrepCreateSchema.strict().parse(request.body) }
  if (request.kind === 'retry') return { kind: 'retry', prep_id: CopilotPrepCreateSchema.shape.request_id.parse(request.prep_id), body: CopilotPrepRetrySchema.parse(request.body) }
  throw new Error('Unknown pending Copilot request')
}
const key = (account: string) => `techspar-copilot-pending:${account}`
export function readPendingCopilotPrep(account: string): PendingCopilotPrep | null {
  const raw = localStorage.getItem(key(account))
  if (raw === null) return null
  try { return parse(JSON.parse(raw)) }
  catch { throw new Error('待确认的面试准备记录损坏，原记录保留；请先导出本机资料后检查该记录') }
}
export function savePendingCopilotPrep(account: string, value: PendingCopilotPrep): void {
  const previous = readPendingCopilotPrep(account), parsed = parse(value)
  if (previous && JSON.stringify(previous) !== JSON.stringify(parsed)) throw new Error('已有尚未确认的准备请求，请先确认原结果')
  localStorage.setItem(key(account), JSON.stringify(parsed))
}
export function clearPendingCopilotPrep(account: string): void { localStorage.removeItem(key(account)) }
