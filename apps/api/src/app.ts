import { OpenAPIHono } from '@hono/zod-openapi'
import { HTTPException } from 'hono/http-exception'
import { logger } from 'hono/logger'
import { requestId } from 'hono/request-id'
import type { UpgradeWebSocket } from 'hono/ws'
import {
  AppError,
  DeviceNonceChallenge,
  type NativeAuthorizationUseCases,
  type SyncServerUseCases,
  type SyncBlobServerUseCases,
  type SourceMutationScope,
  type SourceWriter,
  type AuthPolicy,
  type AuthUseCases,
  type KnowledgeUseCases,
  type InterviewUseCases,
  type DrillUseCases,
  type QuotaUseCases,
  type ResumeUseCases,
  type ProfileUseCases,
  type PersonalAgentUseCases,
  type DataMigrationUseCases,
  type RecordingUseCases,
  type CopilotPrepUseCases,
  type CopilotRealtimeUseCases,
  type VoiceprintUseCases,
  type SettingsUseCases,
  type SettingsOperationsUseCases,
  type TokenService,
} from '@techspar/core'
import { registerAuthRoutes } from './routes/auth.ts'
import { registerSettingsRoutes } from './routes/settings.ts'
import { registerKnowledgeRoutes } from './routes/knowledge.ts'
import { registerResumeRoutes } from './routes/resume.ts'
import { registerInterviewRoutes } from './routes/interview.ts'
import { registerDrillRoutes } from './routes/drill.ts'
import { registerProfileRoutes } from './routes/profile.ts'
import { registerPersonalAgentRoutes } from './routes/personal-agent.ts'
import { registerDataMigrationRoutes } from './routes/data-migration.ts'
import { registerRecordingRoutes } from './routes/recording.ts'
import { registerCopilotRoutes, registerCopilotWebSocket } from './routes/copilot.ts'
import { registerVoiceprintRoutes } from './routes/voiceprint.ts'
import { registerStaticFrontend } from './http/static-frontend.ts'
import { createOpenApiDocument } from './http/openapi.ts'
import { fastApiValidationBody } from './http/validation.ts'
import { browserSessionMiddleware, type BrowserAuthentication } from './http/browser-session.ts'
import { registerNativeAuthorizationRoutes } from './routes/sync-devices.ts'
import { registerSyncRoutes } from './routes/sync.ts'
import { registerSyncBlobRoutes } from './routes/sync-blobs.ts'
import { registerPrivateSyncRoutes, type PrivateSyncHost } from './http/private-sync.ts'

export type AppDependencies = {
  auth: AuthUseCases
  registration: AuthPolicy
  settings: SettingsUseCases
  settingsOperations?: SettingsOperationsUseCases
  quota: QuotaUseCases
  tokens: TokenService
  browserAuthentication?: BrowserAuthentication
  nativeAuthorization?: NativeAuthorizationUseCases
  syncServer?: SyncServerUseCases
  syncBlobs?: SyncBlobServerUseCases
  localOrigin?: () => string
  privateSync?: PrivateSyncHost
  sourceMutation?: { scope: SourceMutationScope; writer: (c: import('hono').Context) => Promise<SourceWriter | undefined> }
  knowledge: KnowledgeUseCases
  resume: ResumeUseCases
  interview?: InterviewUseCases
  drill?: DrillUseCases
  profile?: ProfileUseCases
  personalAgent?: PersonalAgentUseCases
  migration?: DataMigrationUseCases
  recording?: RecordingUseCases
  copilotPrep?: CopilotPrepUseCases
  copilotRealtime?: CopilotRealtimeUseCases
  websocketUpgrade?: UpgradeWebSocket
  voiceprint?: VoiceprintUseCases
  /** 追加路由。必须在静态前端兜底之前注册,否则会被 app.get('*') 吃掉。 */
  extendRoutes?: (app: OpenAPIHono) => void
  webDir?: string
}

export function createApp(deps: AppDependencies): OpenAPIHono {
  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success) return c.json(fastApiValidationBody(result.target, result.error.issues, (result as { data?: unknown }).data), 422)
    },
  })

  app.use('*', requestId())
  app.use('/api/*', logger(message => console.log(message.replace(/(\/api\/auth\/authorize)\?[^\s]*/g, '$1'))))
  if (deps.browserAuthentication) {
    app.use('/api/*', browserSessionMiddleware(deps.browserAuthentication))
    app.use('/ws/*', browserSessionMiddleware(deps.browserAuthentication))
  }
  if (deps.localOrigin) app.use('*', async (c, next) => {
    const origin = deps.localOrigin!(), expected = new URL(origin)
    if ((c.req.header('host') ?? new URL(c.req.url).host) !== expected.host) throw new AppError('Request host does not match the local API', 403, 'invalid_host')
    if (c.req.header('origin') && c.req.header('origin') !== origin) throw new AppError('Cross-origin local API requests are not allowed', 403, 'invalid_origin')
    await next()
  })
  if (deps.nativeAuthorization && !deps.browserAuthentication) throw new Error('Native authorization requires browser sessions')
  if (deps.sourceMutation) app.use('/api/*', async (c, next) => {
    const writer = await deps.sourceMutation!.writer(c)
    if (writer) return deps.sourceMutation!.scope.run(writer, next)
    await next()
  })

  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      const response = error.getResponse()
      if (response.headers.get('content-type')?.includes('application/json')) return response
      return c.json({ detail: error.message }, error.status as 400)
    }
    if (error instanceof AppError) {
      if (error instanceof DeviceNonceChallenge) {
        c.header('DPoP-Nonce', error.nonce)
        c.header('WWW-Authenticate', 'DPoP error="use_dpop_nonce"')
      }
      return c.json({ detail: error.message, ...(error.code ? { code: error.code } : {}), ...(error.details || {}) }, error.status as 400)
    }
    console.error(error)
    return c.json({ detail: 'Internal Server Error' }, 500)
  })

  registerAuthRoutes(app, deps)
  if (deps.privateSync) registerPrivateSyncRoutes(app, deps.privateSync)
  if (deps.nativeAuthorization) registerNativeAuthorizationRoutes(app, deps.nativeAuthorization)
  if (deps.syncServer) {
    if (!deps.nativeAuthorization) throw new Error('Sync API requires native device authentication')
    registerSyncRoutes(app, deps.nativeAuthorization, deps.syncServer)
    if (deps.syncBlobs) registerSyncBlobRoutes(app, deps.nativeAuthorization, deps.syncBlobs)
  }
  if (deps.syncBlobs && !deps.syncServer) throw new Error('Sync blobs require the authenticated sync API')
  registerSettingsRoutes(app, deps)
  registerKnowledgeRoutes(app, deps)
  registerResumeRoutes(app, deps)
  if (deps.interview) registerInterviewRoutes(app, { interview: deps.interview, tokens: deps.tokens })
  if (deps.drill) registerDrillRoutes(app, { drill: deps.drill, tokens: deps.tokens })
  if (deps.profile) registerProfileRoutes(app, { profile: deps.profile, tokens: deps.tokens })
  if (deps.personalAgent) registerPersonalAgentRoutes(app, { personalAgent: deps.personalAgent, tokens: deps.tokens })
  if (deps.migration) registerDataMigrationRoutes(app, { migration: deps.migration, tokens: deps.tokens })
  if (deps.recording) registerRecordingRoutes(app, { recording: deps.recording, tokens: deps.tokens })
  if (deps.copilotPrep) registerCopilotRoutes(app, { prep: deps.copilotPrep, tokens: deps.tokens })
  if (deps.copilotRealtime) registerCopilotWebSocket(app, { realtime: deps.copilotRealtime, tokens: deps.tokens, upgrade: deps.websocketUpgrade, sourceMutation: deps.sourceMutation })
  if (deps.voiceprint) registerVoiceprintRoutes(app, { voiceprint: deps.voiceprint, tokens: deps.tokens })
  deps.extendRoutes?.(app)
  app.get('/openapi.json', (c) => c.json(createOpenApiDocument(app, deps.browserAuthentication ? 'cookie' : 'bearer')))
  if (deps.webDir) registerStaticFrontend(app, deps.webDir)
  return app
}
