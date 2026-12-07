import type { SyncEntityType } from '@techspar/contracts'
import type { AuthUser } from './model.ts'
import type { TokenService } from './ports.ts'
import type { SyncPrincipal } from '../sync/ports.ts'
import { AppError } from '../kernel/errors.ts'

export const NATIVE_SYNC_CLIENT_ID = 'techspar-desktop'
export const NATIVE_SYNC_SCOPE = 'sync:read sync:write'
export type WebSession = { id: string; accountId: string; authVersion: number; csrf: string; expiresAt: number; authenticatedAt: number }
export interface WebSessionRepository {
  create(input: { id: string; accountId: string; expectedAuthVersion?: number; token: string; csrf: string; expiresAt: number; authenticatedAt: number }): WebSession
  find(token: string): WebSession | undefined
  valid(session: WebSession): boolean
  revoke(token: string): void
}
export interface WebSessionUseCases extends TokenService {
  session(token: string): WebSession | undefined
  identity(token: string): Promise<{ user: AuthUser; session: WebSession } | undefined>
  valid(session: WebSession): boolean
  logout(token: string): void
}

export type NativeAuthorizationRequest = {
  id: string; clientId: string; deviceId: string; deviceName: string; redirectUri: string; state: string;
  challenge: string; keyThumbprint: string; entityTypes: SyncEntityType[]; expiresAt: number;
  replicaInstanceId?: string;
}
export type ApprovedNativeRequest = NativeAuthorizationRequest & { accountId: string; authVersion: number }
export type StoredNativeCode = ApprovedNativeRequest & { codeId: string; codeExpiresAt: number }
export type DeviceGrant = {
  id: string; accountId: string; name: string; keyThumbprint: string; authVersion: number; generation: string;
  entityTypes: SyncEntityType[]; createdAt: number; expiresAt: number; revokedAt: number | null; lastSeen: number;
  replicaInstanceId?: string;
}
export type NativeTokenEnvelope = {
  token_type: 'DPoP'; access_token: string; refresh_token: string; expires_in: number; scope: string;
  device_id: string; cloud_account_id: string; server_instance_id: string; epoch: string; replica_generation: string;
  replica_instance_id?: string;
}
export type StoredRefreshToken = { id: string; grant: DeviceGrant; familyId: string; expiresAt: number; consumedAt: number | null }
export type NewDeviceTokens = { accessToken: string; refreshToken: string; accessExpiresAt: number; refreshExpiresAt: number }
export type VerifiedDeviceProof = { keyThumbprint: string; jti: string; issuedAt: number; nonce?: string }
export interface SyncSecretCodec { encrypt(value: string): string; decrypt(value: string): string }

export interface NativeGrantRepository {
  request(input: NativeAuthorizationRequest): void
  pending(id: string): NativeAuthorizationRequest | undefined
  approve(id: string, session: WebSession): ApprovedNativeRequest
  saveCode(request: ApprovedNativeRequest, code: string, expiresAt: number): StoredNativeCode
  code(code: string): StoredNativeCode | undefined
  reserveCode(codeId: string, attemptId: string): boolean
  denyCode(codeId: string, attemptId: string): void
  issueCodeTokens(codeId: string, attemptId: string, tokens: NewDeviceTokens, keyThumbprint: string): NativeTokenEnvelope
  refresh(token: string): StoredRefreshToken | undefined
  reserveRefresh(tokenId: string, attemptId: string): boolean
  issueRefreshTokens(tokenId: string, attemptId: string, tokens: NewDeviceTokens, keyThumbprint: string): NativeTokenEnvelope
  recoverRefresh(tokenId: string, attemptId: string, keyThumbprint: string): NativeTokenEnvelope | undefined
  revokeFamily(familyId: string): void
  access(token: string): (SyncPrincipal & { keyThumbprint: string; tokenId: string; expiresAt: number }) | undefined
  validPrincipal(principal: SyncPrincipal): boolean
  acceptProof(proof: VerifiedDeviceProof): { accepted: true } | { accepted: false; nonce?: string }
  devices(accountId: string): DeviceGrant[]
  revokeDevice(accountId: string, deviceId: string): void
}

export interface DeviceProofVerifier {
  verify(proof: string, input: { method: string; url: string; accessToken?: string }): Promise<VerifiedDeviceProof>
}

export class DeviceNonceChallenge extends AppError {
  constructor(readonly nonce: string) { super('DPoP nonce required', 401, 'use_dpop_nonce') }
}

export interface NativeAuthorizationUseCases {
  readonly origin: string
  begin(input: import('@techspar/contracts').NativeAuthorizeParameters): NativeAuthorizationRequest
  pending(id: string): NativeAuthorizationRequest | undefined
  approve(id: string, session: WebSession): Promise<string>
  token(body: Record<string, string>, proof: string): Promise<NativeTokenEnvelope>
  authenticate(authorization: string, proof: string, method: string, pathname: string): Promise<SyncPrincipal>
  devices(accountId: string): DeviceGrant[]
  revokeDevice(accountId: string, deviceId: string): void
}
