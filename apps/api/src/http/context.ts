import type { Context } from 'hono'
import { AuthenticationError, type RequestContext, type TokenService } from '@techspar/core'
import { browserAuthentication, requireWebSession } from './browser-session.ts'

export async function authenticatedContext(c: Context, tokens: TokenService): Promise<RequestContext> {
  if (browserAuthentication(c)) {
    const session = requireWebSession(c)
    return { requestId: crypto.randomUUID(), userId: session.accountId, signal: c.req.raw.signal }
  }
  const authorization = c.req.header('authorization') || ''
  const [scheme, token] = authorization.split(' ', 2)
  if (scheme?.toLowerCase() !== 'bearer' || !token) throw new AuthenticationError()
  const userId = await tokens.decode(token)
  if (!userId) throw new AuthenticationError()
  return { requestId: crypto.randomUUID(), userId, signal: c.req.raw.signal }
}
