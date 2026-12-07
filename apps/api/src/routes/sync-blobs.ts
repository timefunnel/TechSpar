import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi'
import { SyncBlobChunkSchema, SyncBlobReferenceSchema, SyncBlobStatusSchema } from '@techspar/contracts'
import type { NativeAuthorizationUseCases, SyncBlobServerUseCases } from '@techspar/core'

export function registerSyncBlobRoutes(app: OpenAPIHono, native: NativeAuthorizationUseCases, blobs: SyncBlobServerUseCases): void {
  const principal = (c: import('hono').Context) => native.authenticate(c.req.header('authorization') ?? '', c.req.header('dpop') ?? '', c.req.method, c.req.path)
  const epoch = z.string().uuid(), handle = z.string().uuid()
  app.openapi(createRoute({ method: 'post', path: '/api/sync/v1/blob_begin', request: { body: { content: { 'application/json': { schema: z.strictObject({ epoch, reference: SyncBlobReferenceSchema }) } } } }, responses: {
    200: { description: 'Persisted immutable blob upload', content: { 'application/json': { schema: SyncBlobStatusSchema } } },
  } }), async c => { const input = c.req.valid('json'); return c.json(SyncBlobStatusSchema.parse(blobs.begin(await principal(c), input.epoch, input.reference))) })
  app.openapi(createRoute({ method: 'post', path: '/api/sync/v1/blob_write', request: { body: { content: { 'application/json': { schema: z.strictObject({ epoch, chunk: SyncBlobChunkSchema }) } } } }, responses: {
    200: { description: 'Persisted chunk progress', content: { 'application/json': { schema: SyncBlobStatusSchema } } },
  } }), async c => { const input = c.req.valid('json'); return c.json(SyncBlobStatusSchema.parse(blobs.write(await principal(c), input.epoch, input.chunk))) })
  app.openapi(createRoute({ method: 'post', path: '/api/sync/v1/blob_finish', request: { body: { content: { 'application/json': { schema: z.strictObject({ epoch, handle }) } } } }, responses: {
    200: { description: 'Hash-verified complete blob', content: { 'application/json': { schema: SyncBlobStatusSchema } } },
  } }), async c => { const input = c.req.valid('json'); return c.json(SyncBlobStatusSchema.parse(blobs.finish(await principal(c), input.epoch, input.handle))) })
  app.openapi(createRoute({ method: 'get', path: '/api/sync/v1/blob_status', request: { query: z.strictObject({ epoch, handle }) }, responses: {
    200: { description: 'Current account blob status only', content: { 'application/json': { schema: SyncBlobStatusSchema.nullable() } } },
  } }), async c => { const input = c.req.valid('query'); return c.json(SyncBlobStatusSchema.nullable().parse(blobs.status(await principal(c), input.epoch, input.handle))) })
  app.openapi(createRoute({ method: 'get', path: '/api/sync/v1/blob_read', request: { query: z.strictObject({ epoch, handle, offset: z.coerce.number().int().nonnegative().max(50 * 1024 * 1024) }) }, responses: {
    200: { description: 'One bounded chunk of a verified blob', content: { 'application/json': { schema: SyncBlobChunkSchema } } },
  } }), async c => { const input = c.req.valid('query'); return c.json(SyncBlobChunkSchema.parse(blobs.chunk(await principal(c), input.epoch, input.handle, input.offset))) })
}
