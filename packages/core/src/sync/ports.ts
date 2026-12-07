import type { SyncBindingIdentity, SyncChangesPage, SyncEntityKey, SyncOperation, SyncPush, SyncReceipt, SyncSnapshotPage, SyncWorkspaceStatus } from '@techspar/contracts'

export type SyncBinding = {
  localAccountId: string; cloudAccountId: string; serverInstanceId: string; origin: string;
  deviceId: string; epoch: string; generation: string; cursor: string;
}
export type SyncPrincipal = { accountId: string; deviceId: string; generation: string; authVersion: number; tokenId?: string; expiresAt?: number; replicaInstanceId?: string }
export type PreparedSyncOperation = { operation: SyncOperation; localSequence: string; groupId: string }

export interface SyncReplicaStore {
  binding(localAccountId: string): SyncBinding | undefined
  prepare(localAccountId: string, limit: number): PreparedSyncOperation[]
  apply(localAccountId: string, page: SyncChangesPage): void
  acknowledge(localAccountId: string, receipts: readonly SyncReceipt[]): void
  pending(localAccountId: string): { edits: number; conflicts: number }
}
export interface SyncTransport {
  capabilities(): Promise<{ instanceId: string; epoch: string; protocolVersion: number }>
  changes(binding: SyncBinding, highWater?: string): Promise<SyncChangesPage>
  push(request: SyncPush): Promise<{ receipts: SyncReceipt[] }>
  ack(binding: SyncBinding): Promise<void>
  ensureAttachments(page: SyncChangesPage): Promise<void>
}
export interface SyncSnapshotTransport {
  snapshot(snapshotId?: string, offset?: number): Promise<SyncSnapshotPage>
  ensureSnapshotAttachments(page: SyncSnapshotPage): Promise<void>
}
export interface SyncWorkspaceStore extends SyncReplicaStore {
  bootstrapState(accountId: string): { binding: SyncBinding; snapshotId: string; nextOffset: number; complete: boolean } | undefined
  stageBootstrap(binding: SyncBinding, page: SyncSnapshotPage): void
  activateBootstrap(accountId: string): void
  cancelBootstrap(accountId: string): void
  workspaceStatus(accountId: string): SyncWorkspaceStatus
}
export interface SyncWorkspaceUseCases {
  synchronize(identity: SyncBindingIdentity): Promise<SyncWorkspaceStatus>
  status(accountId: string): SyncWorkspaceStatus
  cancelAlignment(accountId: string): SyncWorkspaceStatus
}
export type SyncSourceMutation = { key: SyncEntityKey; deleted: boolean }

export interface SyncServerUseCases {
  capabilities(principal: SyncPrincipal): { instanceId: string; epoch: string; protocolVersion: number }
  changes(principal: SyncPrincipal, epoch: string, cursor: string, limit?: number, highWater?: string): SyncChangesPage
  push(principal: SyncPrincipal, request: SyncPush): { receipts: SyncReceipt[] }
  snapshot(principal: SyncPrincipal, epoch: string, snapshotId?: string, offset?: number): SyncSnapshotPage
  acknowledgeCursor(principal: SyncPrincipal, epoch: string, cursor: string): void
}
