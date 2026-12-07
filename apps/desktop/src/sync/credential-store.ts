import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { NativeTokenEnvelopeSchema } from '@techspar/contracts'

export type NativeCredential = {
  version: 1; origin: string; localAccountId: string; deviceId: string; deviceName: string;
  replicaInstanceId?: string;
  key: { kty: 'EC'; crv: 'P-256'; x: string; y: string; d: string };
  tokens?: ReturnType<typeof NativeTokenEnvelopeSchema.parse>; accessExpiresAt?: number; refreshAttemptId?: string;
}
export interface PrivateCredentialCipher {
  available(): boolean
  encrypt(value: string): Uint8Array
  decrypt(value: Uint8Array): string
}
export interface NativeCredentialStore { load(): NativeCredential | undefined; save(value: NativeCredential): void; clear(): void }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const field = /^[A-Za-z0-9_-]{43}$/
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) }

export function parseNativeCredential(value: unknown): NativeCredential {
  if (!object(value) || Object.keys(value).some(key => !['version', 'origin', 'localAccountId', 'deviceId', 'deviceName', 'replicaInstanceId', 'key', 'tokens', 'accessExpiresAt', 'refreshAttemptId'].includes(key)) ||
    value.version !== 1 || typeof value.origin !== 'string' || typeof value.localAccountId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(value.localAccountId) ||
    typeof value.deviceId !== 'string' || !uuid.test(value.deviceId) || typeof value.deviceName !== 'string' || !value.deviceName.trim() || value.deviceName.length > 120 ||
    [...value.deviceName].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
    !object(value.key) || Object.keys(value.key).some(key => !['kty', 'crv', 'x', 'y', 'd'].includes(key)) || value.key.kty !== 'EC' || value.key.crv !== 'P-256' ||
    !['x', 'y', 'd'].every(key => typeof (value.key as Record<string, unknown>)[key] === 'string' && field.test((value.key as Record<string, string>)[key]!)))
    throw new Error('桌面同步凭据损坏，请保留该文件并重新连接')
  const origin = new URL(value.origin)
  if (origin.protocol !== 'https:' || origin.origin !== value.origin) throw new Error('桌面同步 origin 无效')
  if (value.refreshAttemptId !== undefined && (typeof value.refreshAttemptId !== 'string' || !uuid.test(value.refreshAttemptId))) throw new Error('同步令牌轮换记录无效')
  if (value.replicaInstanceId !== undefined && (typeof value.replicaInstanceId !== 'string' || !uuid.test(value.replicaInstanceId))) throw new Error('同步工作区身份无效')
  if (value.tokens !== undefined) {
    const tokens = NativeTokenEnvelopeSchema.parse(value.tokens)
    if (tokens.device_id !== value.deviceId || tokens.replica_instance_id !== value.replicaInstanceId || !Number.isSafeInteger(value.accessExpiresAt) || Number(value.accessExpiresAt) <= 0) throw new Error('同步凭据与设备或工作区绑定不一致')
    return { ...(value as NativeCredential), tokens }
  }
  if (value.accessExpiresAt !== undefined || value.refreshAttemptId !== undefined) throw new Error('未授权设备不能保存令牌状态')
  return value as NativeCredential
}

/** Small synchronous writes keep the refresh attempt and encrypted replacement atomic in the main process. */
export class OsProtectedCredentialStore implements NativeCredentialStore {
  constructor(private readonly path: string, private readonly cipher: PrivateCredentialCipher) {}
  private requireCipher(): void { if (!this.cipher.available()) throw new Error('系统凭据加密不可用，暂时无法连接云端；请启用系统钥匙串后重试') }
  load(): NativeCredential | undefined {
    this.requireCipher()
    if (!existsSync(this.path)) return undefined
    chmodSync(this.path, 0o600)
    return parseNativeCredential(JSON.parse(this.cipher.decrypt(readFileSync(this.path))))
  }
  save(value: NativeCredential): void {
    this.requireCipher(); const credential = parseNativeCredential(value)
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const temporary = join(dirname(this.path), `.${basename(this.path)}.${randomUUID()}.tmp`)
    try {
      const descriptor = openSync(temporary, 'wx', 0o600)
      try { writeFileSync(descriptor, this.cipher.encrypt(JSON.stringify(credential))); fsyncSync(descriptor) } finally { closeSync(descriptor) }
      renameSync(temporary, this.path)
      this.syncDirectory()
    } finally { if (existsSync(temporary)) unlinkSync(temporary) }
  }
  clear(): void {
    if (existsSync(this.path)) { unlinkSync(this.path); this.syncDirectory() }
  }
  private syncDirectory(): void {
    // Windows does not expose POSIX directory fsync; the file is flushed before its atomic rename.
    if (process.platform === 'win32') return
    const descriptor = openSync(dirname(this.path), 'r')
    try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
  }
}
