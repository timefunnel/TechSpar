import type { OpenAPIHono } from '@hono/zod-openapi'
import { timingSafeEqual } from 'node:crypto'
import { bodyLimit } from 'hono/body-limit'
import { SyncWorkspaceCommandSchema, SyncWorkspaceStatusSchema } from '@techspar/contracts'
import { AppError, type SyncWorkspaceUseCases } from '@techspar/core'

export type PrivateSyncHost = { capability: string; expectedHost: () => string; workspace: SyncWorkspaceUseCases }
/** This endpoint is absent on the server and is inaccessible to browser-origin requests. */
export function registerPrivateSyncRoutes(app: OpenAPIHono, host: PrivateSyncHost): void {
  if (!/^[A-Za-z0-9_-]{43}$/.test(host.capability)) throw new Error('A per-launch private sync capability is required')
  app.use('/private/sync/*', async (c, next) => {
    const supplied = c.req.header('x-techspar-sync-capability')
    if (c.req.header('host') !== host.expectedHost() || c.req.header('origin') || c.req.header('cookie') || c.req.header('authorization') ||
      !supplied || !/^[A-Za-z0-9_-]{43}$/.test(supplied) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(host.capability)))
      throw new AppError('私有同步入口需要本次启动能力', 401, 'private_sync_authentication_required')
    c.header('Cache-Control', 'no-store')
    await next()
  })
  app.use('/private/sync/*', bodyLimit({ maxSize: 16_384 }))
  app.post('/private/sync/workspace', async c => {
    if (c.req.header('content-type')?.split(';', 1)[0] !== 'application/json') throw new AppError('私有同步命令必须使用 JSON', 422, 'invalid_private_sync_request')
    let json: unknown
    try { json = await c.req.json() } catch { throw new AppError('私有同步 JSON 无效', 422, 'invalid_private_sync_request') }
    const parsed = SyncWorkspaceCommandSchema.safeParse(json)
    if (!parsed.success) throw new AppError('私有同步命令无法识别', 422, 'invalid_private_sync_request')
    const command = parsed.data
    const result = command.kind === 'synchronize' ? await host.workspace.synchronize(command.identity)
      : command.kind === 'cancel_alignment' ? host.workspace.cancelAlignment(command.account_id) : host.workspace.status(command.account_id)
    return c.json(SyncWorkspaceStatusSchema.parse(result))
  })
}
