import { createHash, randomBytes } from 'node:crypto'
import { AppError, AuthenticationError, type SourceWriter } from '@techspar/core'

type Authorization = { accountId: string; writer?: SourceWriter; valid: () => Promise<boolean> }
type Ticket = Authorization & { sessionId: string; expiresAt: number }
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

/** Per-process, one-use transport capabilities. Restart invalidates outstanding tickets. */
export class CopilotSocketTickets {
  private readonly tickets = new Map<string, Ticket>()
  constructor(private readonly now: () => number = Date.now) {}
  issue(sessionId: string, authorization: Authorization): { ticket: string; expires_in: 20 } {
    for (const [key, value] of this.tickets) if (value.expiresAt <= this.now()) this.tickets.delete(key)
    if (this.tickets.size >= 1000) throw new AppError('实时连接授权请求过多，请稍后重试', 429, 'copilot_ticket_limit')
    const ticket = randomBytes(32).toString('base64url')
    this.tickets.set(digest(ticket), { ...authorization, sessionId, expiresAt: this.now() + 20_000 })
    return { ticket, expires_in: 20 }
  }
  async consume(ticket: string, sessionId: string): Promise<Authorization> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw new AuthenticationError('Invalid realtime ticket')
    const key = digest(ticket), record = this.tickets.get(key)
    if (!record || record.sessionId !== sessionId || record.expiresAt <= this.now()) throw new AuthenticationError('Realtime ticket expired or does not match the session')
    this.tickets.delete(key)
    if (!await record.valid()) throw new AuthenticationError('Realtime authorization revoked')
    return record
  }
}
