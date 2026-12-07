import type { Context } from 'hono'
import type { SourceWriter, WebSessionUseCases } from '@techspar/core'
import { sessionToken } from './browser-session.ts'

type TokenPrincipalReader = { principal(token: string): Promise<{ accountId: string; authVersion: number; expiresAt: number } | undefined> }
export function sourceWriterResolver(auth: { mode: 'cookie'; sessions: WebSessionUseCases } | { mode: 'bearer'; tokens: TokenPrincipalReader }) {
  return async (c: Context): Promise<SourceWriter | undefined> => {
    if (auth.mode === 'cookie') {
      if (c.req.header('authorization')) return undefined
      const session = auth.sessions.session(sessionToken(c))
      return session ? { accountId: session.accountId, authVersion: session.authVersion, expiresAt: session.expiresAt, webSessionId: session.id, signal: c.req.raw.signal, guard: () => auth.sessions.valid(session) } : undefined
    }
    const match = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')
    const principal = match ? await auth.tokens.principal(match[1]!) : undefined
    return principal ? { ...principal, signal: c.req.raw.signal, guard: () => true } : undefined
  }
}
