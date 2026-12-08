import { createRoute, type OpenAPIHono } from '@hono/zod-openapi'
import type { UpgradeWebSocket, WSContext, WSMessageReceive } from 'hono/ws'
import { z } from 'zod'
import { decodeCopilotAudio, CopilotClientMessageSchema, CopilotPrepCreateSchema, CopilotPrepRetrySchema, CopilotPrepCreatedSchema, CopilotSocketTicketSchema, CopilotAnswerStatusSchema, CopilotSessionSummarySchema, CopilotSessionViewSchema, CopilotPrepListSchema, CopilotPrepObjectSchema, OkSchema } from '@techspar/contracts'
import { AuthenticationError, type CopilotPrepUseCases, type CopilotRealtimeConnection, type CopilotRealtimeUseCases, type RequestContext, type SourceMutationScope, type SourceWriter, type TokenService } from '@techspar/core'
import { copilotSender } from '../http/events.ts'
import { authenticatedContext } from '../http/context.ts'
import { browserAuthentication, requireWebSession } from '../http/browser-session.ts'
import { CopilotSocketTickets } from '../http/copilot-ticket.ts'

const PrepPath = z.object({ prep_id: z.string() })

export function registerCopilotRoutes(app: OpenAPIHono, deps: { prep: CopilotPrepUseCases; tokens: TokenService }): void {
  app.openapi(createRoute({ method: 'get', path: '/api/copilot/sessions/{session_id}/requests/{request_id}', request: { params: z.object({ session_id: z.string().min(1).max(200), request_id: z.uuid() }) }, responses: { 200: { content: { 'application/json': { schema: CopilotAnswerStatusSchema } }, description: 'Local answer execution receipt; never starts model work' } } }),
    async c => c.json(await deps.prep.answerStatus(await authenticatedContext(c, deps.tokens), c.req.valid('param').session_id, c.req.valid('param').request_id)))
  app.openapi(createRoute({ method: 'get', path: '/api/copilot/prep/{prep_id}/sessions', request: { params: PrepPath }, responses: { 200: { content: { 'application/json': { schema: z.array(CopilotSessionSummarySchema) } }, description: 'Saved Copilot sessions' } } }),
    async c => c.json(await deps.prep.sessions(await authenticatedContext(c, deps.tokens), c.req.valid('param').prep_id)))
  app.openapi(createRoute({ method: 'get', path: '/api/copilot/sessions/{session_id}', request: { params: z.object({ session_id: z.string().min(1).max(200) }) }, responses: { 200: { content: { 'application/json': { schema: CopilotSessionViewSchema } }, description: 'Saved Copilot inputs and accepted model materials' } } }),
    async c => c.json(await deps.prep.session(await authenticatedContext(c, deps.tokens), c.req.valid('param').session_id)))
  app.openapi(createRoute({ method: 'post', path: '/api/copilot/prep', request: { body: { content: { 'application/x-www-form-urlencoded': { schema: CopilotPrepCreateSchema }, 'multipart/form-data': { schema: CopilotPrepCreateSchema } } } }, responses: { 200: { content: { 'application/json': { schema: CopilotPrepCreatedSchema } }, description: 'Queued Copilot preparation' } } }),
    async (c) => c.json(await deps.prep.start(await authenticatedContext(c, deps.tokens), c.req.valid('form'))))
  app.openapi(createRoute({ method: 'get', path: '/api/copilot/preps', responses: { 200: { content: { 'application/json': { schema: CopilotPrepListSchema } }, description: 'Copilot preparations' } } }),
    async (c) => c.json(await deps.prep.list(await authenticatedContext(c, deps.tokens))))
  app.openapi(createRoute({ method: 'post', path: '/api/copilot/prep/{prep_id}/retry', request: { params: PrepPath, body: { content: { 'application/json': { schema: CopilotPrepRetrySchema } } } }, responses: { 200: { content: { 'application/json': { schema: CopilotPrepCreatedSchema } }, description: 'Retry binding the saved Copilot result without new model calls' } } }),
    async (c) => c.json(await deps.prep.retry(await authenticatedContext(c, deps.tokens), c.req.valid('param').prep_id, c.req.valid('json'))))
  app.openapi(createRoute({ method: 'get', path: '/api/copilot/prep/{prep_id}', request: { params: PrepPath }, responses: { 200: { content: { 'application/json': { schema: CopilotPrepObjectSchema } }, description: 'Copilot preparation status' } } }),
    async (c) => c.json(await deps.prep.get(await authenticatedContext(c, deps.tokens), c.req.valid('param').prep_id)))
  app.openapi(createRoute({ method: 'get', path: '/api/copilot/prep/{prep_id}/tree', request: { params: PrepPath }, responses: { 200: { content: { 'application/json': { schema: CopilotPrepObjectSchema } }, description: 'Copilot strategy tree' } } }),
    async (c) => c.json(await deps.prep.tree(await authenticatedContext(c, deps.tokens), c.req.valid('param').prep_id)))
  app.openapi(createRoute({ method: 'delete', path: '/api/copilot/prep/{prep_id}', request: { params: PrepPath }, responses: { 200: { content: { 'application/json': { schema: OkSchema } }, description: 'Deleted Copilot preparation' } } }),
    async (c) => c.json(await deps.prep.delete(await authenticatedContext(c, deps.tokens), c.req.valid('param').prep_id)))
}

function bytes(value: WSMessageReceive): Uint8Array | undefined {
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  return undefined
}

export function registerCopilotWebSocket(app: OpenAPIHono, deps: { realtime: CopilotRealtimeUseCases; tokens: TokenService; upgrade?: UpgradeWebSocket; sourceMutation?: { scope: SourceMutationScope } }): void {
  const tickets = new CopilotSocketTickets()
  const SessionPath = z.object({ session_id: z.string().min(1).max(200) })
  app.openapi(createRoute({ method: 'post', path: '/api/copilot/sessions/{session_id}/ticket', request: { params: SessionPath }, responses: { 200: { content: { 'application/json': { schema: CopilotSocketTicketSchema } }, description: 'One-use realtime connection ticket' } } }), async c => {
    const context = await authenticatedContext(c, deps.tokens), browser = browserAuthentication(c), session = browser ? requireWebSession(c) : undefined
    const writer = deps.sourceMutation?.scope.current()
    if (deps.sourceMutation && !writer) throw new AuthenticationError('Realtime source authorization required')
    const bearer = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1] ?? ''
    const valid = writer ? async () => deps.sourceMutation!.scope.run({ ...writer, signal: undefined }, () => deps.sourceMutation!.scope.permits(context.userId!))
      : session ? async () => browser!.sessions.valid(session) : async () => await deps.tokens.decode(bearer) === context.userId
    if (!await valid()) throw new AuthenticationError()
    return c.json(tickets.issue(c.req.valid('param').session_id, { accountId: context.userId!, ...(writer ? { writer: { ...writer, signal: undefined } } : {}), valid }))
  })
  const upgrade = deps.upgrade
  if (!upgrade) return
  app.get('/ws/copilot/:session_id', upgrade(async (c) => {
    if (c.req.query('token') || c.req.header('authorization')) throw new AuthenticationError('Realtime connections require a one-use ticket')
    const authorization = await tickets.consume(c.req.query('ticket') ?? '', c.req.param('session_id') ?? '')
    const userId = authorization.accountId
    let socket: WSContext | undefined
    let connection: CopilotRealtimeConnection | undefined
    let dualAudio = false
    const controller = new AbortController()
    const requestId = c.get('requestId') as string
    let cleanupPromise: Promise<void> | undefined
    let watchdog: ReturnType<typeof setInterval> | undefined
    const cleanup = () => {
      controller.abort()
      clearInterval(watchdog)
      return cleanupPromise ||= Promise.resolve().then(() => connection?.close()).catch(() => {
        console.error({ operation: 'WS /ws/copilot/{session_id}', requestId, code: 'cleanup_failed' })
      })
    }
    const sendEvent = copilotSender({
      requestId,
      closed: () => controller.signal.aborted || !socket || socket.readyState !== 1,
      send: (data) => socket?.send(data),
      fail: () => {
        // Never await connection.close() from inside emit: close waits for the
        // current handle chain, which may itself be awaiting this callback.
        void cleanup()
        socket?.close(1011, 'Internal Server Error')
      },
    })
    const authorized = async () => {
      if (controller.signal.aborted) return false
      if (await authorization.valid()) return true
      socket?.close(1008, 'Authentication expired'); void cleanup(); return false
    }
    const emit: Parameters<CopilotRealtimeUseCases['connect']>[2] = async event => { if (await authorized()) await sendEvent(event) }
    const writer: SourceWriter | undefined = authorization.writer ? { ...authorization.writer, signal: controller.signal } : undefined
    const scoped = <T>(action: () => T): T => writer ? deps.sourceMutation!.scope.run(writer, action) : action()
    if (userId) {
      const context: RequestContext = { requestId, userId, signal: controller.signal }
      connection = scoped(() => deps.realtime.connect(context, c.req.param('session_id') || '', emit))
    }
    return {
      onOpen(_event, ws) { socket = ws; watchdog = setInterval(() => { void authorized().catch(() => { ws.close(1011, 'Authorization check failed'); void cleanup() }) }, 1000); watchdog.unref?.() },
      async onMessage(event) {
        if (!connection || controller.signal.aborted) return
        if (!await authorized()) { await cleanup(); return }
        try {
          if (typeof event.data !== 'string') {
            const value = bytes(event.data)
            if (value) {
              if (dualAudio) { const { source, pcm } = decodeCopilotAudio(value); scoped(() => connection!.audio(pcm, source)) }
              else scoped(() => connection!.audio(value))
            }
            return
          }
          const parsed = CopilotClientMessageSchema.safeParse((() => { try { return JSON.parse(event.data) } catch { return undefined } })())
          if (!parsed.success) { await emit({ type: 'error', message: 'Invalid message' }); return }
          if (parsed.data.type === 'start') dualAudio = parsed.data.audio_mode === 'dual'
          await scoped(() => connection!.handle(parsed.data))
        } catch (error) { await emit({ type: 'error', message: error instanceof Error ? error.message : String(error) }) }
      },
      async onClose() { await cleanup() },
      async onError() { await cleanup() },
    }
  }))
}
