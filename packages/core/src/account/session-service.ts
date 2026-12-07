import type { AuthUser } from './model.ts'
import type { UserRepository } from './ports.ts'
import type { WebSession, WebSessionRepository, WebSessionUseCases } from './sync-auth-ports.ts'

function secret(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map(value => value.toString(16).padStart(2, '0')).join('')
}

/** Web tokens are issued to HttpOnly cookies by the host, never to Renderer storage. */
export class WebSessionService implements WebSessionUseCases {
  constructor(private readonly users: UserRepository, private readonly repository: WebSessionRepository, private readonly now: () => number = Date.now) {}
  async create(accountId: string, expectedAuthVersion?: number): Promise<string> {
    const token = secret(), now = this.now()
    this.repository.create({ id: crypto.randomUUID(), accountId, expectedAuthVersion, token, csrf: secret(),
      expiresAt: now + 7 * 24 * 60 * 60_000, authenticatedAt: now })
    return token
  }
  async decode(token: string): Promise<string | undefined> { return this.repository.find(token)?.accountId }
  session(token: string): WebSession | undefined { return this.repository.find(token) }
  valid(session: WebSession): boolean { return this.repository.valid(session) }
  logout(token: string): void { this.repository.revoke(token) }
  async identity(token: string): Promise<{ user: AuthUser; session: WebSession } | undefined> {
    const session = this.repository.find(token)
    if (!session) return undefined
    const user = await this.users.findById(session.accountId)
    return user && this.repository.valid(session) ? { user, session } : undefined
  }
}
