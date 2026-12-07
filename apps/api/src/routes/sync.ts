import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi'
import { bodyLimit } from 'hono/body-limit'
import { SYNC_MAX_PAGE_BYTES, SyncAckSchema, SyncCapabilitiesSchema, SyncChangesPageSchema, SyncCounterSchema, SyncPushSchema, SyncPushResultSchema, SyncSnapshotPageSchema, SyncValueSchema } from '@techspar/contracts'
import type { NativeAuthorizationUseCases, SyncServerUseCases } from '@techspar/core'
import { validateResponse } from '../http/response.ts'

export function registerSyncRoutes(app: OpenAPIHono, native: NativeAuthorizationUseCases, sync: SyncServerUseCases): void {
  // Contracts may be instantiated before Hono extends Zod. Invoke the public
  // metadata method on its prototype so the recursive JSON schema has a name.
  const json = z.ZodType.prototype.openapi.call(SyncValueSchema, 'SyncValue')
  app.openAPIRegistry.register('SyncValue', json)
  const principal = (c: import('hono').Context) => native.authenticate(c.req.header('authorization') ?? '', c.req.header('dpop') ?? '', c.req.method, c.req.path)
  app.use('/api/sync/*', bodyLimit({ maxSize: 4 * SYNC_MAX_PAGE_BYTES }))
  app.openapi(createRoute({ method: 'get', path: '/api/sync/v1/capabilities', responses: {
    200: { description: 'Authorized sync protocol and server identity', content: { 'application/json': { schema: SyncCapabilitiesSchema } } },
  } }), async c => c.json(validateResponse(SyncCapabilitiesSchema, sync.capabilities(await principal(c)), 'GET /api/sync/v1/capabilities', c.get('requestId'))))
  const changes = z.strictObject({ epoch: z.string().uuid(), cursor: SyncCounterSchema, high_water: SyncCounterSchema.optional() })
  app.openapi(createRoute({ method: 'get', path: '/api/sync/v1/changes', request: { query: changes }, responses: {
    200: { description: 'Fixed high-water change page', content: { 'application/json': { schema: SyncChangesPageSchema } } },
  } }), async c => {
    const query = c.req.valid('query')
    return c.json(validateResponse(SyncChangesPageSchema, sync.changes(await principal(c), query.epoch, query.cursor, 100, query.high_water), 'GET /api/sync/v1/changes', c.get('requestId')))
  })
  app.openapi(createRoute({ method: 'post', path: '/api/sync/v1/push', request: { body: { content: { 'application/json': { schema: SyncPushSchema } } } }, responses: {
    200: { description: 'Durable terminal receipts', content: { 'application/json': { schema: SyncPushResultSchema } } },
  } }), async c => c.json(validateResponse(SyncPushResultSchema, sync.push(await principal(c), c.req.valid('json')), 'POST /api/sync/v1/push', c.get('requestId'))))
  const snapshot = z.strictObject({ epoch: z.string().uuid(), snapshot_id: z.string().uuid().optional(), offset: z.coerce.number().int().nonnegative().default(0) })
  app.openapi(createRoute({ method: 'get', path: '/api/sync/v1/snapshot', request: { query: snapshot }, responses: {
    200: { description: 'Immutable bootstrap snapshot page', content: { 'application/json': { schema: SyncSnapshotPageSchema } } },
  } }), async c => {
    const query = c.req.valid('query')
    return c.json(validateResponse(SyncSnapshotPageSchema, sync.snapshot(await principal(c), query.epoch, query.snapshot_id, query.offset), 'GET /api/sync/v1/snapshot', c.get('requestId')))
  })
  app.openapi(createRoute({ method: 'post', path: '/api/sync/v1/ack', request: { body: { content: { 'application/json': { schema: SyncAckSchema } } } }, responses: {
    200: { description: 'Device cursor recorded', content: { 'application/json': { schema: z.strictObject({ status: z.literal('ok') }) } } },
  } }), async c => {
    const body = c.req.valid('json'); sync.acknowledgeCursor(await principal(c), body.epoch, body.cursor)
    return c.json({ status: 'ok' as const })
  })
}
