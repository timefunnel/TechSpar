import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { SyncCapabilitiesSchema, SyncEntityTypeSchema } from '@techspar/contracts'
import {
  AppError, NATIVE_SYNC_CLIENT_ID, NATIVE_SYNC_SCOPE,
  type ApprovedNativeRequest, type DeviceGrant, type NativeAuthorizationRequest, type NativeGrantRepository,
  type NativeTokenEnvelope, type NewDeviceTokens, type StoredNativeCode, type StoredRefreshToken,
  type SyncPrincipal, type SyncSecretCodec, type VerifiedDeviceProof, type WebSession,
} from '@techspar/core'
import { authTokenHash } from './auth-session-repository.ts'

type GrantRow = { account_id: string; device_id: string; name: string; key_thumbprint: string; auth_version: number;
  generation: string; entity_types: string; created_at: number; expires_at: number; revoked_at: number | null; last_seen: number; replica_instance_id: string | null }
type CodeRow = { code_id: string; request: string; expires_at: number; status: string; attempt_id: string | null }
type RefreshRow = { token_hash: string; account_id: string; device_id: string; family_id: string; expires_at: number;
  consumed_at: number | null; attempt_id: string | null; recovery: string | null; recovery_until: number | null; reserved: number }
const DAY = 86400_000

function grant(row: GrantRow): DeviceGrant {
  return { id: row.device_id, accountId: row.account_id, name: row.name, keyThumbprint: row.key_thumbprint,
    authVersion: row.auth_version, generation: row.generation, entityTypes: JSON.parse(row.entity_types).map((value: unknown) => SyncEntityTypeSchema.parse(value)),
    createdAt: row.created_at, expiresAt: row.expires_at, revokedAt: row.revoked_at, lastSeen: row.last_seen,
    ...(row.replica_instance_id ? { replicaInstanceId: SyncCapabilitiesSchema.shape.instanceId.parse(row.replica_instance_id) } : {}) }
}

export class BunNativeGrantRepository implements NativeGrantRepository {
  private cleanupAt = 0
  constructor(readonly database: Database, private readonly codec: SyncSecretCodec,
    private readonly host: () => { instanceId: string; epoch: string }, private readonly now: () => number = Date.now) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS native_authorization_requests (
        id TEXT PRIMARY KEY, request TEXT NOT NULL, approval TEXT, expires_at INTEGER NOT NULL, completed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS native_authorization_codes (
        code_hash TEXT PRIMARY KEY, code_id TEXT NOT NULL UNIQUE, request TEXT NOT NULL, expires_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', attempt_id TEXT
      );
      CREATE TABLE IF NOT EXISTS sync_devices (
        account_id TEXT NOT NULL, device_id TEXT NOT NULL, name TEXT NOT NULL, key_thumbprint TEXT NOT NULL,
        auth_version INTEGER NOT NULL, generation TEXT NOT NULL, entity_types TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER, last_seen INTEGER NOT NULL, replica_instance_id TEXT,
        PRIMARY KEY(account_id,device_id)
      );
      CREATE TABLE IF NOT EXISTS sync_token_families (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, device_id TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS sync_access_tokens (
        token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, device_id TEXT NOT NULL, family_id TEXT NOT NULL,
        auth_version INTEGER NOT NULL, generation TEXT NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_refresh_tokens (
        token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, device_id TEXT NOT NULL, family_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL, consumed_at INTEGER, attempt_id TEXT, recovery TEXT, recovery_until INTEGER,
        reserved INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS sync_dpop_nonces (key_thumbprint TEXT PRIMARY KEY, nonce TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_dpop_proofs (key_thumbprint TEXT NOT NULL,jti TEXT NOT NULL,expires_at INTEGER NOT NULL,PRIMARY KEY(key_thumbprint,jti));
      CREATE INDEX IF NOT EXISTS idx_native_request_expiry ON native_authorization_requests(expires_at);
      CREATE INDEX IF NOT EXISTS idx_native_code_expiry ON native_authorization_codes(expires_at);
      CREATE INDEX IF NOT EXISTS idx_sync_access_expiry ON sync_access_tokens(expires_at);
      CREATE INDEX IF NOT EXISTS idx_sync_refresh_expiry ON sync_refresh_tokens(expires_at);
      CREATE INDEX IF NOT EXISTS idx_sync_proof_expiry ON sync_dpop_proofs(expires_at);
    `)
    if (!database.query<{ name: string }, []>('PRAGMA table_info(sync_devices)').all().some(column => column.name === 'replica_instance_id')) database.exec('ALTER TABLE sync_devices ADD COLUMN replica_instance_id TEXT')
  }
  private cleanup(): void {
    const now = this.now()
    if (this.cleanupAt > now) return
    this.database.transaction(() => {
      for (const table of ['native_authorization_requests', 'native_authorization_codes', 'sync_access_tokens', 'sync_refresh_tokens', 'sync_dpop_nonces', 'sync_dpop_proofs'])
        this.database.query(`DELETE FROM ${table} WHERE expires_at<=?`).run(now)
      this.database.query('UPDATE sync_refresh_tokens SET recovery=NULL,recovery_until=NULL WHERE recovery_until<=?').run(now)
      this.database.exec(`DELETE FROM sync_token_families WHERE NOT EXISTS (SELECT 1 FROM sync_access_tokens WHERE family_id=sync_token_families.id)
        AND NOT EXISTS (SELECT 1 FROM sync_refresh_tokens WHERE family_id=sync_token_families.id)`)
    }).immediate()
    this.cleanupAt = now + 60_000
  }
  private current(accountId: string, authVersion: number): boolean {
    const row = this.database.query<{ auth_version: number; disabled: number }, [string]>('SELECT auth_version,disabled FROM users WHERE id=?').get(accountId)
    return Boolean(row && !row.disabled && row.auth_version === authVersion)
  }
  private getGrant(accountId: string, deviceId: string): DeviceGrant | undefined {
    const row = this.database.query<GrantRow, [string, string]>('SELECT * FROM sync_devices WHERE account_id=? AND device_id=?').get(accountId, deviceId)
    return row ? grant(row) : undefined
  }
  private validGrant(value: DeviceGrant): boolean {
    return value.revokedAt === null && value.expiresAt > this.now() && this.current(value.accountId, value.authVersion)
  }
  private requireGrant(accountId: string, deviceId: string): DeviceGrant {
    const value = this.getGrant(accountId, deviceId)
    if (!value || !this.validGrant(value)) throw new AppError('Device authorization has expired or been revoked', 401, 'device_revoked')
    return value
  }
  request(input: NativeAuthorizationRequest): void {
    if (input.replicaInstanceId !== undefined && (!SyncCapabilitiesSchema.shape.instanceId.safeParse(input.replicaInstanceId).success || input.replicaInstanceId === this.host().instanceId))
      throw new AppError('桌面工作区身份无效或冒用了服务器身份', 422, 'invalid_replica_identity')
    this.cleanup()
    this.database.query('INSERT INTO native_authorization_requests(id,request,expires_at) VALUES (?,?,?)').run(input.id, JSON.stringify(input), input.expiresAt)
  }
  pending(id: string): NativeAuthorizationRequest | undefined {
    const row = this.database.query<{ request: string; expires_at: number; completed: number }, [string]>('SELECT * FROM native_authorization_requests WHERE id=?').get(id)
    return row && !row.completed && row.expires_at > this.now() ? JSON.parse(row.request) as NativeAuthorizationRequest : undefined
  }
  approve(id: string, session: WebSession): ApprovedNativeRequest {
    return this.database.transaction(() => {
      const request = this.pending(id)
      const sessionValid = this.database.query<{ authenticated_at: number }, [string, string, number, number]>(`SELECT authenticated_at FROM web_auth_sessions
        WHERE id=? AND account_id=? AND auth_version=? AND revoked=0 AND expires_at>?`).get(session.id, session.accountId, session.authVersion, this.now())
      if (!request || !sessionValid || !this.current(session.accountId, session.authVersion) || sessionValid.authenticated_at < this.now() - 5 * 60_000)
        throw new AppError('Recent web authentication is required to approve a device', 401, 'recent_authentication_required')
      const approved = { ...request, accountId: session.accountId, authVersion: session.authVersion }
      this.database.query('UPDATE native_authorization_requests SET approval=? WHERE id=?').run(JSON.stringify(approved), id)
      return approved
    }).immediate()
  }
  saveCode(request: ApprovedNativeRequest, code: string, expiresAt: number): StoredNativeCode {
    return this.database.transaction(() => {
      const approval = this.database.query<{ approval: string | null; completed: number; expires_at: number }, [string]>(
        'SELECT approval,completed,expires_at FROM native_authorization_requests WHERE id=?').get(request.id)
      if (!approval || approval.completed || approval.expires_at <= this.now() || approval.approval !== JSON.stringify(request) || !this.current(request.accountId, request.authVersion))
        throw new AppError('Device approval is no longer valid', 401, 'invalid_grant')
      const codeId = crypto.randomUUID()
      const end = Math.min(expiresAt, this.now() + 120_000)
      this.database.query('INSERT INTO native_authorization_codes(code_hash,code_id,request,expires_at) VALUES (?,?,?,?)')
        .run(authTokenHash(code), codeId, JSON.stringify(request), end)
      this.database.query('UPDATE native_authorization_requests SET completed=1 WHERE id=?').run(request.id)
      return { ...request, codeId, codeExpiresAt: end }
    }).immediate()
  }
  code(raw: string): StoredNativeCode | undefined {
    const row = this.database.query<CodeRow, [string]>('SELECT * FROM native_authorization_codes WHERE code_hash=?').get(authTokenHash(raw))
    if (!row || row.status !== 'pending' || row.expires_at <= this.now()) return undefined
    const request = JSON.parse(row.request) as ApprovedNativeRequest
    return this.current(request.accountId, request.authVersion) ? { ...request, codeId: row.code_id, codeExpiresAt: row.expires_at } : undefined
  }
  reserveCode(codeId: string, attemptId: string): boolean {
    return this.database.transaction(() => this.database.query(`UPDATE native_authorization_codes SET status='reserved',attempt_id=?
      WHERE code_id=? AND status='pending' AND expires_at>?`).run(attemptId, codeId, this.now()).changes === 1).immediate()
  }
  denyCode(codeId: string, attemptId: string): void {
    this.database.query(`UPDATE native_authorization_codes SET status='denied' WHERE code_id=? AND attempt_id=? AND status='reserved'`).run(codeId, attemptId)
  }
  issueCodeTokens(codeId: string, attemptId: string, tokens: NewDeviceTokens, keyThumbprint: string): NativeTokenEnvelope {
    return this.database.transaction(() => {
      const row = this.database.query<CodeRow, [string]>('SELECT * FROM native_authorization_codes WHERE code_id=?').get(codeId)
      if (!row || row.status !== 'reserved' || row.attempt_id !== attemptId || row.expires_at <= this.now()) throw new AppError('Code cannot be consumed', 401, 'invalid_grant')
      const approved = JSON.parse(row.request) as ApprovedNativeRequest
      if (approved.keyThumbprint !== keyThumbprint || approved.clientId !== NATIVE_SYNC_CLIENT_ID || !this.current(approved.accountId, approved.authVersion))
        throw new AppError('Code binding or account authorization changed', 401, 'invalid_grant')
      const prior = this.getGrant(approved.accountId, approved.deviceId)
      if (prior && (prior.keyThumbprint !== keyThumbprint || prior.replicaInstanceId !== approved.replicaInstanceId)) throw new AppError('Device key or workspace changed; use a new device identity', 401, 'invalid_grant')
      if (approved.replicaInstanceId && this.database.query('SELECT 1 FROM sync_devices WHERE account_id=? AND replica_instance_id=? AND device_id<>? AND revoked_at IS NULL AND expires_at>? AND auth_version=?').get(approved.accountId, approved.replicaInstanceId, approved.deviceId, this.now(), approved.authVersion))
        throw new AppError('此工作区已有有效设备授权，请先撤销原设备再重新连接', 409, 'replica_already_authorized')
      const now = this.now(), generation = String(BigInt(prior?.generation ?? '0') + 1n)
      this.database.query('UPDATE sync_token_families SET revoked=1 WHERE account_id=? AND device_id=?').run(approved.accountId, approved.deviceId)
      this.database.query(`INSERT INTO sync_devices(account_id,device_id,name,key_thumbprint,auth_version,generation,entity_types,created_at,expires_at,revoked_at,last_seen,replica_instance_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,device_id) DO UPDATE SET
        name=excluded.name,auth_version=excluded.auth_version,generation=excluded.generation,entity_types=excluded.entity_types,
        created_at=excluded.created_at,expires_at=excluded.expires_at,revoked_at=NULL,last_seen=excluded.last_seen,replica_instance_id=excluded.replica_instance_id`)
        .run(approved.accountId, approved.deviceId, approved.deviceName, keyThumbprint, approved.authVersion, generation,
          JSON.stringify(approved.entityTypes), now, now + 90 * DAY, null, now, approved.replicaInstanceId ?? null)
      const device = this.requireGrant(approved.accountId, approved.deviceId), familyId = crypto.randomUUID()
      this.database.query('INSERT INTO sync_token_families(id,account_id,device_id) VALUES (?,?,?)').run(familyId, device.accountId, device.id)
      const envelope = this.persistTokens(device, familyId, tokens)
      this.database.query(`UPDATE native_authorization_codes SET status='consumed' WHERE code_id=?`).run(codeId)
      return envelope
    }).immediate()
  }
  private persistTokens(device: DeviceGrant, familyId: string, tokens: NewDeviceTokens): NativeTokenEnvelope {
    if (!/^[A-Za-z0-9_-]{43}$/.test(tokens.accessToken) || !/^[A-Za-z0-9_-]{43}$/.test(tokens.refreshToken) ||
      tokens.accessToken === tokens.refreshToken || !Number.isSafeInteger(tokens.accessExpiresAt) || !Number.isSafeInteger(tokens.refreshExpiresAt))
      throw new AppError('Device token generation produced invalid attributes', 500, 'invalid_token_generation')
    const now = this.now(), accessEnd = Math.min(tokens.accessExpiresAt, now + 600_000, device.expiresAt)
    const refreshEnd = Math.min(tokens.refreshExpiresAt, now + 30 * DAY, device.expiresAt)
    if (accessEnd - now < 1000 || refreshEnd <= now) throw new AppError('Tokens have already expired', 401, 'invalid_grant')
    this.database.query('INSERT INTO sync_access_tokens VALUES (?,?,?,?,?,?,?)').run(authTokenHash(tokens.accessToken), device.accountId,
      device.id, familyId, device.authVersion, device.generation, accessEnd)
    this.database.query('INSERT INTO sync_refresh_tokens(token_hash,account_id,device_id,family_id,expires_at) VALUES (?,?,?,?,?)')
      .run(authTokenHash(tokens.refreshToken), device.accountId, device.id, familyId, refreshEnd)
    return { token_type: 'DPoP', access_token: tokens.accessToken, refresh_token: tokens.refreshToken, expires_in: Math.floor((accessEnd - now) / 1000),
      scope: NATIVE_SYNC_SCOPE, device_id: device.id, cloud_account_id: device.accountId,
      server_instance_id: this.host().instanceId, epoch: this.host().epoch, replica_generation: device.generation,
      ...(device.replicaInstanceId ? { replica_instance_id: device.replicaInstanceId } : {}) }
  }
  refresh(raw: string): StoredRefreshToken | undefined {
    const row = this.database.query<RefreshRow, [string]>('SELECT * FROM sync_refresh_tokens WHERE token_hash=?').get(authTokenHash(raw))
    if (!row || row.expires_at <= this.now()) return undefined
    const device = this.getGrant(row.account_id, row.device_id)
    const family = this.database.query<{ revoked: number }, [string]>('SELECT revoked FROM sync_token_families WHERE id=?').get(row.family_id)
    if (!device || !this.validGrant(device) || !family || family.revoked) return undefined
    return { id: row.token_hash, grant: device, familyId: row.family_id, expiresAt: row.expires_at, consumedAt: row.consumed_at }
  }
  reserveRefresh(id: string, attemptId: string): boolean {
    return this.database.transaction(() => this.database.query(`UPDATE sync_refresh_tokens SET reserved=1,attempt_id=?
      WHERE token_hash=? AND consumed_at IS NULL AND (reserved=0 OR attempt_id=?) AND expires_at>?`).run(attemptId, id, attemptId, this.now()).changes === 1).immediate()
  }
  issueRefreshTokens(id: string, attemptId: string, tokens: NewDeviceTokens, keyThumbprint: string): NativeTokenEnvelope {
    return this.database.transaction(() => {
      const row = this.database.query<RefreshRow, [string]>('SELECT * FROM sync_refresh_tokens WHERE token_hash=?').get(id)
      if (!row || !row.reserved || row.consumed_at !== null || row.attempt_id !== attemptId || row.expires_at <= this.now())
        throw new AppError('Refresh token is no longer usable', 401, 'invalid_grant')
      const device = this.requireGrant(row.account_id, row.device_id)
      const family = this.database.query<{ revoked: number }, [string]>('SELECT revoked FROM sync_token_families WHERE id=?').get(row.family_id)
      if (!family || family.revoked || device.keyThumbprint !== keyThumbprint) throw new AppError('Refresh binding changed', 401, 'invalid_grant')
      const result = this.persistTokens(device, row.family_id, tokens)
      this.database.query('UPDATE sync_refresh_tokens SET consumed_at=?,recovery=?,recovery_until=? WHERE token_hash=?')
        .run(this.now(), this.codec.encrypt(JSON.stringify(result)), this.now() + 30_000, id)
      this.database.query('UPDATE sync_devices SET last_seen=? WHERE account_id=? AND device_id=?').run(this.now(), device.accountId, device.id)
      return result
    }).immediate()
  }
  recoverRefresh(id: string, attemptId: string, keyThumbprint: string): NativeTokenEnvelope | undefined {
    const row = this.database.query<RefreshRow, [string]>('SELECT * FROM sync_refresh_tokens WHERE token_hash=?').get(id)
    if (!row || row.consumed_at === null) return undefined
    const device = this.requireGrant(row.account_id, row.device_id)
    if (device.keyThumbprint !== keyThumbprint) throw new AppError('Refresh sender binding is invalid', 401, 'invalid_grant')
    const family = this.database.query<{ revoked: number }, [string]>('SELECT revoked FROM sync_token_families WHERE id=?').get(row.family_id)
    if (family && !family.revoked && row.attempt_id === attemptId && row.recovery && row.recovery_until! > this.now())
      return JSON.parse(this.codec.decrypt(row.recovery)) as NativeTokenEnvelope
    this.revokeFamily(row.family_id)
    throw new AppError('Consumed refresh token reused; authorization revoked', 401, 'invalid_grant')
  }
  revokeFamily(id: string): void { this.database.query('UPDATE sync_token_families SET revoked=1 WHERE id=?').run(id) }
  access(raw: string): (SyncPrincipal & { keyThumbprint: string; tokenId: string; expiresAt: number }) | undefined {
    const id = authTokenHash(raw)
    const row = this.database.query<{ account_id: string; device_id: string; generation: string; auth_version: number; expires_at: number }, [string]>(
      'SELECT * FROM sync_access_tokens WHERE token_hash=?').get(id)
    if (!row) return undefined
    const principal = { accountId: row.account_id, deviceId: row.device_id, generation: row.generation, authVersion: row.auth_version, tokenId: id, expiresAt: row.expires_at }
    const device = this.getGrant(principal.accountId, principal.deviceId)
    const owned = { ...principal, ...(device?.replicaInstanceId ? { replicaInstanceId: device.replicaInstanceId } : {}) }
    return device && this.validPrincipal(owned) ? { ...owned, keyThumbprint: device.keyThumbprint } : undefined
  }
  validPrincipal(principal: SyncPrincipal): boolean {
    if (!principal.tokenId) return false
    const token = this.database.query<{ auth_version: number; generation: string; expires_at: number; revoked: number }, [string, string, string]>(
      `SELECT t.auth_version,t.generation,t.expires_at,f.revoked FROM sync_access_tokens t JOIN sync_token_families f ON f.id=t.family_id AND f.account_id=t.account_id AND f.device_id=t.device_id
       WHERE t.token_hash=? AND t.account_id=? AND t.device_id=?`).get(principal.tokenId, principal.accountId, principal.deviceId)
    const device = this.getGrant(principal.accountId, principal.deviceId)
    return Boolean(token && !token.revoked && token.expires_at > this.now() && token.auth_version === principal.authVersion &&
      token.generation === principal.generation && device && this.validGrant(device) && device.authVersion === principal.authVersion && device.generation === principal.generation &&
      device.replicaInstanceId === principal.replicaInstanceId &&
      SyncEntityTypeSchema.options.every(type => device.entityTypes.includes(type)))
  }
  acceptProof(proof: VerifiedDeviceProof): { accepted: true } | { accepted: false; nonce?: string } {
    this.cleanup()
    return this.database.transaction(() => {
      const row = this.database.query<{ nonce: string; expires_at: number }, [string]>('SELECT * FROM sync_dpop_nonces WHERE key_thumbprint=?').get(proof.keyThumbprint)
      if (!row || row.expires_at <= this.now() || row.nonce !== proof.nonce) {
        const nonce = row && row.expires_at > this.now() ? row.nonce : randomBytes(32).toString('base64url')
        this.database.query('INSERT INTO sync_dpop_nonces VALUES (?,?,?) ON CONFLICT(key_thumbprint) DO UPDATE SET nonce=excluded.nonce,expires_at=excluded.expires_at')
          .run(proof.keyThumbprint, nonce, this.now() + 5 * 60_000)
        return { accepted: false, nonce }
      }
      if (Math.abs(this.now() - proof.issuedAt * 1000) > 120_000) return { accepted: false }
      const accepted = this.database.query('INSERT OR IGNORE INTO sync_dpop_proofs VALUES (?,?,?)')
        .run(proof.keyThumbprint, proof.jti, this.now() + 5 * 60_000).changes === 1
      return accepted ? { accepted: true } : { accepted: false }
    }).immediate()
  }
  devices(accountId: string): DeviceGrant[] {
    return this.database.query<GrantRow, [string]>('SELECT * FROM sync_devices WHERE account_id=? ORDER BY created_at DESC LIMIT 100').all(accountId).map(grant)
  }
  revokeDevice(accountId: string, deviceId: string): void {
    this.database.transaction(() => {
      const changed = this.database.query('UPDATE sync_devices SET revoked_at=? WHERE account_id=? AND device_id=?').run(this.now(), accountId, deviceId).changes
      if (changed !== 1) throw new AppError('Device was not found in this account', 404, 'device_not_found')
      this.database.query('UPDATE sync_token_families SET revoked=1 WHERE account_id=? AND device_id=?').run(accountId, deviceId)
    }).immediate()
  }
}
