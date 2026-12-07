import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import {
  AuthConfigSchema,
  AuthIdentitySchema,
  AuthResponseSchema,
  ChangePasswordRequestSchema,
  ChangePasswordResponseSchema,
  LoginRequestSchema,
  RegisterRequestSchema,
  ServiceInfoSchema,
} from '@techspar/contracts'
import { AuthenticationError, type AuthPolicy, type AuthUseCases, type TokenService } from '@techspar/core'
import { authenticatedContext } from '../http/context.ts'
import { SERVICE_VERSION } from '../version.ts'
import { browserAuthentication, sessionToken, requireWebSession, setSessionCookie, clearSessionCookie } from '../http/browser-session.ts'

export function registerAuthRoutes(
  app: OpenAPIHono,
  deps: { auth: AuthUseCases; registration: AuthPolicy; tokens: TokenService },
): void {
  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/auth/me',
      responses: { 200: { content: { 'application/json': { schema: AuthIdentitySchema } }, description: 'Verified token identity' } },
    }),
    async (c) => {
      const browser = browserAuthentication(c)
      if (browser) {
        requireWebSession(c)
        const identity = await browser.sessions.identity(sessionToken(c))
        if (!identity) throw new AuthenticationError()
        return c.json(AuthIdentitySchema.parse({ id: identity.user.id, user: identity.user,
          session_mode: 'cookie', csrf_token: identity.session.csrf }))
      }
      const context = await authenticatedContext(c, deps.tokens)
      return c.json(AuthIdentitySchema.parse({ id: context.userId }))
    },
  )

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/',
      responses: { 200: { content: { 'application/json': { schema: ServiceInfoSchema } }, description: 'Service info' } },
    }),
    (c) => c.json({ service: 'TechSpar' as const, version: SERVICE_VERSION }),
  )

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/auth/password',
      request: { body: { content: { 'application/json': { schema: ChangePasswordRequestSchema } } } },
      responses: { 200: { content: { 'application/json': { schema: ChangePasswordResponseSchema } }, description: 'Password changed' } },
    }),
    async (c) => {
      const context = await authenticatedContext(c, deps.tokens)
      const body = c.req.valid('json')
      const result = await deps.auth.changePassword(context.userId!, body.current_password, body.new_password)
      if (browserAuthentication(c)) clearSessionCookie(c)
      return c.json(result)
    },
  )

  app.openapi(
    createRoute({
      method: 'get',
      path: '/api/auth/config',
      responses: { 200: { content: { 'application/json': { schema: AuthConfigSchema } }, description: 'Registration configuration' } },
    }),
    (c) => c.json({ allow_registration: deps.registration.allowRegistration,
      ...(browserAuthentication(c) ? { session_mode: 'cookie' as const } : {}) }),
  )

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/auth/login',
      request: { body: { content: { 'application/json': { schema: LoginRequestSchema } } } },
      responses: { 200: { content: { 'application/json': { schema: AuthResponseSchema } }, description: 'Authenticated user' } },
    }),
    async (c) => {
      const body = c.req.valid('json')
      const result = await deps.auth.login(body.email, body.password)
      const browser = browserAuthentication(c)
      if (!browser) return c.json(result)
      const session = browser.sessions.session(result.token)
      if (!session) throw new Error('Login did not create a valid web session')
      browser.sessions.logout(sessionToken(c))
      setSessionCookie(c, result.token)
      return c.json({ session_mode: 'cookie' as const, csrf_token: session.csrf, user: result.user })
    },
  )

  app.openapi(
    createRoute({
      method: 'post',
      path: '/api/auth/register',
      request: { body: { content: { 'application/json': { schema: RegisterRequestSchema } } } },
      responses: { 200: { content: { 'application/json': { schema: AuthResponseSchema } }, description: 'Registered user' } },
    }),
    async (c) => {
      const body = c.req.valid('json')
      const result = await deps.auth.register(body.email, body.password, body.name)
      const browser = browserAuthentication(c)
      if (!browser) return c.json(result)
      const session = browser.sessions.session(result.token)
      if (!session) throw new Error('Registration did not create a valid web session')
      browser.sessions.logout(sessionToken(c))
      setSessionCookie(c, result.token)
      return c.json({ session_mode: 'cookie' as const, csrf_token: session.csrf, user: result.user })
    },
  )

  app.openapi(createRoute({ method: 'post', path: '/api/auth/logout', responses: {
    200: { description: 'Web session revoked', content: { 'application/json': { schema: ChangePasswordResponseSchema } } },
  } }), c => {
    const browser = browserAuthentication(c)
    requireWebSession(c)
    browser!.sessions.logout(sessionToken(c))
    clearSessionCookie(c)
    return c.json({ status: 'ok' as const })
  })
}
