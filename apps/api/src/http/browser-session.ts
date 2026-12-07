import type { Context, MiddlewareHandler } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { AppError, AuthenticationError, type WebSession, type WebSessionUseCases } from '@techspar/core'

export const WEB_SESSION_COOKIE = '__Host-techspar-session'
export type BrowserAuthentication = { sessions: WebSessionUseCases; origin: string }
const publicWrites = new Set(['/api/auth/login', '/api/auth/register', '/api/auth/token'])

export function browserAuthentication(c: Context): BrowserAuthentication | undefined { return c.get('browserAuthentication') }
export function sessionToken(c: Context): string { return getCookie(c, WEB_SESSION_COOKIE) ?? '' }
export function requireWebSession(c: Context): WebSession {
  const auth = browserAuthentication(c)
  if (!auth) throw new AppError('Web sessions are unavailable on this host', 400, 'web_session_unavailable')
  if (c.req.header('authorization')) throw new AuthenticationError('Web endpoints require the browser session')
  const session = auth.sessions.session(sessionToken(c))
  if (!session) throw new AuthenticationError()
  return session
}
export function setSessionCookie(c: Context, token: string): void {
  setCookie(c, WEB_SESSION_COOKIE, token, { secure: true, httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 7 * 86400 })
}
export function clearSessionCookie(c: Context): void { deleteCookie(c, WEB_SESSION_COOKIE, { secure: true, httpOnly: true, sameSite: 'Lax', path: '/' }) }

/** Canonical Host is configured explicitly; forwarded headers never select an issuer. */
export function browserSessionMiddleware(auth: BrowserAuthentication): MiddlewareHandler {
  const canonical = new URL(auth.origin)
  if (canonical.protocol !== 'https:' || canonical.origin !== auth.origin) throw new Error('Web authentication requires an exact HTTPS origin')
  return async (c, next) => {
    c.set('browserAuthentication', auth)
    if (c.req.path.startsWith('/api/')) c.header('Cache-Control', 'no-store')
    const host = c.req.header('host') ?? new URL(c.req.url).host
    if (host !== canonical.host) throw new AppError('Request host is not the configured host', 403, 'invalid_host')
    const origin = c.req.header('origin')
    if (origin && origin !== auth.origin) throw new AppError('Cross-origin requests are not allowed', 403, 'invalid_origin')
    const path = c.req.path
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && !path.startsWith('/api/sync/') && path !== '/api/sync') {
      if (path !== '/api/auth/token' && origin !== auth.origin) throw new AppError('An exact browser origin is required', 403, 'invalid_origin')
      if (!publicWrites.has(path)) {
        const session = requireWebSession(c)
        if (c.req.header('x-csrf-token') !== session.csrf) throw new AppError('CSRF token is missing or invalid', 403, 'invalid_csrf')
      }
    }
    await next()
  }
}
