import { resolve } from 'node:path'
import bcrypt from 'bcryptjs'
import { errors, jwtVerify, SignJWT } from 'jose'
import { AuthenticationError, type IdGenerator, type PasswordHasher, type ResolvedLlmConfig, type TokenService } from '@techspar/core'

export type AppConfig = {
  baseDir: string
  dataDir: string
  dbPath: string
  jwtSecret: string
  defaultEmail: string
  defaultPassword: string
  defaultName: string
  allowRegistration: boolean
  platformLlmApiBase: string
  platformLlmApiKey: string
  platformLlmModel: string
  copilotLlm?: ResolvedLlmConfig
  copilotAsr?: { apiKey: string; workspaceId: string }
  platformEmbeddingApiBase: string
  platformEmbeddingApiKey: string
  platformEmbeddingModel: string
  platformDailyCallLimit: number
  platformTokenLimit: number
  platformTokenWindow: 'day' | 'month'
  voiceprintEncryptionKey: string
  host: string
  port: number
  webDir?: string
  webAuthentication?: { origin: string; tokenRecoveryKey: string }
  allowSourceMigration: boolean
  syncAccountByteLimit: number
}

const truthy = new Set(['1', 'true', 'yes', 'on'])

/**
 * 解析非负数字型环境变量。空值回退到默认值；非法值直接抛错。
 *
 * 不能用 `Number(raw || fallback)`:填错(如 `PLATFORM_TOKEN_LIMIT=abc`)会得到
 * `NaN`,而 `NaN > 0` 和 `used >= NaN` 都恒为 false,配额检查会静默失效——
 * 等于把平台 key 敞开给全网,恰恰是 .env.example 反复警告的事故。启动期
 * 抛出让部署者立刻看到拼写错误,比静默放行安全得多。
 */
function parseNonNegativeNumber(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`环境变量 ${name} 必须是非负数字,当前值: ${JSON.stringify(raw)}`)
  }
  return value
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const baseDir = resolve(env.TECHSPAR_BASE_DIR || process.cwd())
  const dataDir = resolve(baseDir, env.TECHSPAR_DATA_DIR || 'data')
  const authMode = env.TECHSPAR_AUTH_MODE ?? 'bearer'
  const migration = env.TECHSPAR_SOURCE_MIGRATION ?? '0'
  if (migration !== '0' && migration !== '1') throw new Error('TECHSPAR_SOURCE_MIGRATION must be 0 or 1')
  const syncAccountByteLimit = Number(env.TECHSPAR_SYNC_ACCOUNT_BYTE_LIMIT ?? 2 * 1024 * 1024 * 1024)
  if (!Number.isSafeInteger(syncAccountByteLimit) || syncAccountByteLimit < 50 * 1024 * 1024) throw new Error('TECHSPAR_SYNC_ACCOUNT_BYTE_LIMIT must be a safe integer of at least 50 MiB')
  if (authMode !== 'bearer' && authMode !== 'cookie') throw new Error('TECHSPAR_AUTH_MODE must be bearer or cookie')
  if (env.TECHSPAR_DESKTOP_MODE === '1' && authMode !== 'bearer') throw new Error('Desktop sidecar requires local bearer authentication')
  let webAuthentication: AppConfig['webAuthentication']
  if (authMode === 'cookie') {
    const origin = env.TECHSPAR_SYNC_ORIGIN ?? '', key = env.SYNC_TOKEN_RECOVERY_KEY ?? ''
    const parsed = new URL(origin)
    if (parsed.protocol !== 'https:' || parsed.origin !== origin) throw new Error('TECHSPAR_SYNC_ORIGIN must be an exact HTTPS origin')
    if (!/^[A-Za-z0-9_-]{43}$/.test(key) || Buffer.from(key, 'base64url').length !== 32) throw new Error('SYNC_TOKEN_RECOVERY_KEY must encode 32 random bytes in base64url')
    webAuthentication = { origin, tokenRecoveryKey: key }
  } else if (env.TECHSPAR_SYNC_ORIGIN || env.SYNC_TOKEN_RECOVERY_KEY) throw new Error('Sync authorization requires TECHSPAR_AUTH_MODE=cookie')
  return {
    baseDir,
    dataDir,
    dbPath: resolve(baseDir, env.DB_PATH || 'data/interviews.db'),
    jwtSecret: env.JWT_SECRET || 'change-me-in-production',
    defaultEmail: env.DEFAULT_EMAIL || 'admin@techspar.local',
    defaultPassword: env.DEFAULT_PASSWORD || 'admin123',
    defaultName: env.DEFAULT_NAME || 'Admin',
    allowRegistration: truthy.has((env.ALLOW_REGISTRATION || '').toLowerCase()),
    platformLlmApiBase: env.PLATFORM_LLM_API_BASE || '',
    platformLlmApiKey: env.PLATFORM_LLM_API_KEY || '',
    platformLlmModel: env.PLATFORM_LLM_MODEL || '',
    ...(env.COPILOT_LLM_API_KEY ? { copilotLlm: {
      api_base: env.COPILOT_LLM_API_BASE || 'https://api.deepseek.com',
      api_key: env.COPILOT_LLM_API_KEY,
      model: env.COPILOT_LLM_MODEL || 'deepseek-flash',
      compatibility: 'deepseek' as const, temperature: 0.7, use_platform: true, source: 'platform' as const,
    } } : {}),
    ...(env.COPILOT_DASHSCOPE_API_KEY ? { copilotAsr: {
      apiKey: env.COPILOT_DASHSCOPE_API_KEY,
      workspaceId: env.COPILOT_DASHSCOPE_WORKSPACE_ID || '',
    } } : {}),
    platformEmbeddingApiBase: env.PLATFORM_EMBEDDING_API_BASE || '',
    platformEmbeddingApiKey: env.PLATFORM_EMBEDDING_API_KEY || '',
    platformEmbeddingModel: env.PLATFORM_EMBEDDING_MODEL || '',
    platformDailyCallLimit: parseNonNegativeNumber(env.PLATFORM_DAILY_CALL_LIMIT, 0, 'PLATFORM_DAILY_CALL_LIMIT'),
    platformTokenLimit: parseNonNegativeNumber(env.PLATFORM_TOKEN_LIMIT, 0, 'PLATFORM_TOKEN_LIMIT'),
    platformTokenWindow: env.PLATFORM_TOKEN_WINDOW === 'month' ? 'month' : 'day',
    voiceprintEncryptionKey: env.VOICEPRINT_ENCRYPTION_KEY || env.JWT_SECRET || 'change-me-in-production',
    host: env.HOST || '0.0.0.0',
    port: parseNonNegativeNumber(env.PORT, 8000, 'PORT'),
    ...(env.TECHSPAR_WEB_DIR ? { webDir: resolve(env.TECHSPAR_WEB_DIR) } : {}),
    ...(webAuthentication ? { webAuthentication } : {}),
    allowSourceMigration: migration === '1',
    syncAccountByteLimit,
  }
}

function jwtKey(secret: string): Uint8Array {
  return new TextEncoder().encode(secret)
}

export class BcryptPasswordHasher implements PasswordHasher {
  async hash(password: string): Promise<string> {
    return bcrypt.hash(password, 12)
  }

  async verify(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash)
  }
}

export class JoseTokenService implements TokenService {
  constructor(
    private readonly secret: string,
    private readonly now: () => number = Date.now,
    private readonly authorizationVersion?: (userId: string) => number | undefined,
  ) {}

  async create(userId: string, expectedAuthVersion?: number): Promise<string> {
    const now = Math.floor(this.now() / 1000)
    const version = this.authorizationVersion?.(userId)
    if (this.authorizationVersion && (version === undefined || (expectedAuthVersion !== undefined && expectedAuthVersion !== version))) throw new AuthenticationError('Account authorization changed')
    const token = await new SignJWT(version === undefined ? {} : { av: version })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuedAt(now)
      .setExpirationTime(now + 7 * 24 * 60 * 60)
      .sign(jwtKey(this.secret))
    if (this.authorizationVersion && this.authorizationVersion(userId) !== version) throw new AuthenticationError('Account authorization changed')
    return token
  }

  async decode(token: string): Promise<string | undefined> {
    try {
      const { payload } = await jwtVerify(token, jwtKey(this.secret), { algorithms: ['HS256'], currentDate: new Date(this.now()) })
      if (this.authorizationVersion && (!payload.sub || typeof payload.av !== 'number' || this.authorizationVersion(payload.sub) !== payload.av)) return undefined
      return payload.sub
    } catch (error) {
      if (error instanceof errors.JOSEError) return undefined
      throw error
    }
  }
  async principal(token: string): Promise<{ accountId: string; authVersion: number; expiresAt: number } | undefined> {
    try {
      const { payload } = await jwtVerify(token, jwtKey(this.secret), { algorithms: ['HS256'], currentDate: new Date(this.now()), requiredClaims: ['sub', 'exp', 'av'] })
      if (!payload.sub || typeof payload.av !== 'number' || !Number.isSafeInteger(payload.av) || payload.av < 0 || typeof payload.exp !== 'number' ||
        !Number.isSafeInteger(payload.exp * 1000) || !this.authorizationVersion || this.authorizationVersion(payload.sub) !== payload.av) return undefined
      return { accountId: payload.sub, authVersion: payload.av, expiresAt: payload.exp * 1000 }
    } catch (error) { if (error instanceof errors.JOSEError) return undefined; throw error }
  }
}

export class ShortUuidGenerator implements IdGenerator {
  next(): string {
    return crypto.randomUUID().replaceAll('-', '').slice(0, 8)
  }
}

export * from './provider-settings-repository.ts'
export * from './knowledge-store.ts'
export * from './resume-store.ts'
export * from './profile-repository.ts'
export * from './personal-document-store.ts'
export * from './data-archive.ts'
export * from './system-restore.ts'
export * from './voiceprint-repository.ts'
export * from './sync-secret-codec.ts'
export * from './device-proof-verifier.ts'
export * from './native-oauth-protocol.ts'
export * from './source-mutation-scope.ts'
export * from './training-source-migration.ts'
export * from './sync-sidecar-transport.ts'
export * from './resume-source-migration.ts'
export * from './knowledge-source-migration.ts'

export * from './personal-source-migration.ts'
export * from './profile-source-migration.ts'
