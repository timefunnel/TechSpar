import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi'
import { bodyLimit } from 'hono/body-limit'
import { NativeAuthorizeParametersSchema, NativeTokenEnvelopeSchema, SyncDeviceSchema } from '@techspar/contracts'
import { AppError, type NativeAuthorizationUseCases } from '@techspar/core'
import { requireWebSession } from '../http/browser-session.ts'
import { validateResponse } from '../http/response.ts'

export function registerNativeAuthorizationRoutes(app: OpenAPIHono, native: NativeAuthorizationUseCases): void {
  const id = z.strictObject({ id: z.string().uuid() })
  const summary = z.strictObject({ id: z.string().uuid(), device_name: z.string(), device_id: z.string().uuid(),
    redirect_uri: z.string(), expires_at: z.number(), entity_types: z.array(z.string()) })
  app.get('/.well-known/oauth-authorization-server', c => c.json({ issuer: native.origin,
    authorization_endpoint: `${native.origin}/api/auth/authorize`, token_endpoint: `${native.origin}/api/auth/token`,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true, dpop_signing_alg_values_supported: ['ES256'],
    scopes_supported: ['sync:read', 'sync:write'] }))
  app.openapi(createRoute({ method: 'get', path: '/api/auth/authorize', request: { query: NativeAuthorizeParametersSchema },
    responses: { 302: { description: 'Continue approval in the web account' } } }), c => {
      const pending = native.begin(c.req.valid('query'))
      return c.redirect(`/sync/authorize?request=${pending.id}`, 302)
    })
  app.openapi(createRoute({ method: 'get', path: '/api/auth/requests/{id}', request: { params: id },
    responses: { 200: { description: 'Pending device approval', content: { 'application/json': { schema: summary } } } } }), c => {
      requireWebSession(c)
      const request = native.pending(c.req.valid('param').id)
      if (!request) throw new AppError('Device approval has expired', 404, 'approval_expired')
      return c.json({ id: request.id, device_name: request.deviceName, device_id: request.deviceId,
        redirect_uri: request.redirectUri, expires_at: request.expiresAt, entity_types: request.entityTypes })
    })
  app.openapi(createRoute({ method: 'post', path: '/api/auth/requests/{id}/approve', request: { params: id },
    responses: { 200: { description: 'Approved native callback', content: { 'application/json': { schema: z.strictObject({ redirect_uri: z.string() }) } } } } }), async c => {
      const redirect = await native.approve(c.req.valid('param').id, requireWebSession(c))
      return c.json({ redirect_uri: redirect })
    })
  app.use('/api/auth/token', bodyLimit({ maxSize: 8192 }))
  app.openapi(createRoute({ method: 'post', path: '/api/auth/token', responses: {
    200: { description: 'Sender-bound native credentials', content: { 'application/json': { schema: NativeTokenEnvelopeSchema } } },
  } }), async c => {
    if (c.req.header('content-type')?.split(';', 1)[0] !== 'application/x-www-form-urlencoded')
      throw new AppError('Token exchange requires form encoding', 415, 'invalid_request')
    const form = new URLSearchParams(await c.req.text()), body: Record<string, string> = {}
    for (const [key, value] of form) {
      if (Object.hasOwn(body, key)) throw new AppError('Duplicate token parameter', 400, 'invalid_request')
      body[key] = value
    }
    return c.json(validateResponse(NativeTokenEnvelopeSchema, await native.token(body, c.req.header('dpop') ?? ''), 'POST /api/auth/token', c.get('requestId')))
  })
  app.openapi(createRoute({ method: 'get', path: '/api/auth/devices', responses: {
    200: { description: 'Account devices', content: { 'application/json': { schema: z.array(SyncDeviceSchema) } } },
  } }), c => c.json(native.devices(requireWebSession(c).accountId).map(device => ({ id: device.id, name: device.name,
    entity_types: device.entityTypes, created_at: device.createdAt, expires_at: device.expiresAt, revoked_at: device.revokedAt, last_seen: device.lastSeen }))))
  app.openapi(createRoute({ method: 'delete', path: '/api/auth/devices/{id}', request: { params: id }, responses: {
    200: { description: 'Device revoked', content: { 'application/json': { schema: z.strictObject({ status: z.literal('ok') }) } } },
  } }), c => {
    native.revokeDevice(requireWebSession(c).accountId, c.req.valid('param').id)
    return c.json({ status: 'ok' as const })
  })
}
