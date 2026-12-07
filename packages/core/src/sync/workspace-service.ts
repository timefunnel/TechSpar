import { SYNC_PROTOCOL_VERSION, SyncBindingIdentitySchema, SyncCapabilitiesSchema, SyncSnapshotPageSchema,
  type SyncBindingIdentity, type SyncWorkspaceStatus } from '@techspar/contracts'
import { AppError } from '../kernel/errors.ts'
import { canonicalSyncJson } from './model.ts'
import { SyncReplicaService } from './replica-service.ts'
import type { SyncBinding, SyncSnapshotTransport, SyncTransport, SyncWorkspaceStore, SyncWorkspaceUseCases } from './ports.ts'

export function sameSyncIdentity(left: SyncBindingIdentity, right: SyncBindingIdentity): boolean {
  return canonicalSyncJson(SyncBindingIdentitySchema.parse(left)) === canonicalSyncJson(SyncBindingIdentitySchema.parse(right))
}
const identityOf = ({ cursor: _, ...identity }: SyncBinding): SyncBindingIdentity => identity

/** The Bun host owns synchronous source transactions; the transport owns no cloud credentials. */
export class SyncWorkspaceService implements SyncWorkspaceUseCases {
  private readonly generations = new Map<string, number>()
  private readonly running = new Map<string, { identity: SyncBindingIdentity; operation: Promise<SyncWorkspaceStatus> }>()
  constructor(private readonly store: SyncWorkspaceStore,
    private readonly transport: (identity: SyncBindingIdentity, assertActive: () => void) => SyncTransport & SyncSnapshotTransport,
    private readonly beforeFirstAlignment: (identity: SyncBindingIdentity) => Promise<void>) {}

  status(accountId: string): SyncWorkspaceStatus { return this.store.workspaceStatus(accountId) }
  cancelAlignment(accountId: string): SyncWorkspaceStatus {
    this.generations.set(accountId, (this.generations.get(accountId) ?? 0) + 1)
    this.store.cancelBootstrap(accountId)
    return this.status(accountId)
  }
  synchronize(input: SyncBindingIdentity): Promise<SyncWorkspaceStatus> {
    const identity = SyncBindingIdentitySchema.parse(input), accountId = identity.localAccountId
    const existing = this.running.get(accountId)
    if (existing) {
      if (!sameSyncIdentity(identity, existing.identity)) return Promise.reject(new AppError('同步绑定已变化，请等待当前操作停止', 409, 'sync_binding_changed'))
      return existing.operation
    }
    const generation = this.generations.get(accountId) ?? 0
    const assertActive = () => {
      if ((this.generations.get(accountId) ?? 0) !== generation) throw new AppError('首次对齐已取消，本地资料保留', 409, 'sync_cancelled')
      const binding = this.store.binding(accountId), staged = this.store.bootstrapState(accountId)
      if ((binding && !sameSyncIdentity(identity, identityOf(binding))) || (staged && !sameSyncIdentity(identity, identityOf(staged.binding))))
        throw new AppError('工作区绑定已变化，迟到响应未应用', 409, 'sync_binding_changed')
    }
    const raw = this.transport(identity, assertActive)
    const guard = async <T>(operation: () => Promise<T>): Promise<T> => { assertActive(); const result = await operation(); assertActive(); return result }
    const transport: SyncTransport & SyncSnapshotTransport = {
      capabilities: () => guard(() => raw.capabilities()), changes: (binding, highWater) => guard(() => raw.changes(binding, highWater)),
      push: request => guard(() => raw.push(request)), ack: binding => guard(() => raw.ack(binding)),
      ensureAttachments: page => guard(() => raw.ensureAttachments(page)), snapshot: (id, offset) => guard(() => raw.snapshot(id, offset)),
      ensureSnapshotAttachments: page => guard(() => raw.ensureSnapshotAttachments(page)),
    }
    const operation = this.run(identity, transport, assertActive).finally(() => {
      if (this.running.get(accountId)?.operation === operation) this.running.delete(accountId)
    })
    this.running.set(accountId, { identity, operation })
    return operation
  }
  private async run(identity: SyncBindingIdentity, transport: SyncTransport & SyncSnapshotTransport, assertActive: () => void): Promise<SyncWorkspaceStatus> {
    const verify = async () => {
      const raw = await transport.capabilities()
      if (raw.protocolVersion !== SYNC_PROTOCOL_VERSION) throw new AppError('请升级桌面客户端后继续同步', 409, 'upgrade_required')
      const parsed = SyncCapabilitiesSchema.safeParse(raw)
      if (!parsed.success) throw new AppError('同步服务能力响应无效，本地资料保留', 502, 'invalid_sync_response')
      const capabilities = parsed.data
      if (capabilities.instanceId !== identity.serverInstanceId || capabilities.epoch !== identity.epoch)
        throw new AppError('服务器基线已变化，本地编辑保留；需要重新授权和对齐', 409, 'reset_required')
    }
    const accountId = identity.localAccountId
    await verify()
    if (!this.store.binding(accountId)) {
      let staged = this.store.bootstrapState(accountId)
      if (!staged) { await this.beforeFirstAlignment(identity); assertActive() }
      const binding: SyncBinding = staged?.binding ?? { ...identity, cursor: '0' }
      // A bounded run lets the scheduler resume a large persisted snapshot on its next round.
      for (let pageNumber = 0; pageNumber < 20 && !staged?.complete; pageNumber++) {
        const parsed = SyncSnapshotPageSchema.safeParse(await transport.snapshot(staged?.snapshotId, staged?.nextOffset ?? 0))
        if (!parsed.success) throw new AppError('同步快照响应无效，本地资料保留', 502, 'invalid_sync_response')
        const page = parsed.data
        await transport.ensureSnapshotAttachments(page)
        assertActive()
        this.store.stageBootstrap(binding, page)
        staged = this.store.bootstrapState(accountId)
      }
      if (!staged?.complete) return this.status(accountId)
      await verify(); assertActive()
      this.store.activateBootstrap(accountId)
    }
    await new SyncReplicaService(accountId, this.store, transport).synchronize()
    assertActive()
    return this.status(accountId)
  }
}
