import { SYNC_MAX_OPERATIONS, SYNC_PROTOCOL_VERSION, SyncChangesPageSchema, SyncPushResultSchema } from '@techspar/contracts'
import { AppError } from '../kernel/errors.ts'
import type { SyncBinding, SyncReplicaStore, SyncTransport } from './ports.ts'

export class SyncReplicaService {
  private running?: Promise<{ edits: number; conflicts: number }>
  constructor(private readonly accountId: string, private readonly store: SyncReplicaStore, private readonly transport: SyncTransport) {}

  synchronize(): Promise<{ edits: number; conflicts: number }> {
    if (this.running) return this.running
    const operation = this.run()
    const tracked = operation.finally(() => { if (this.running === tracked) this.running = undefined })
    this.running = tracked
    return tracked
  }

  private async pull(): Promise<void> {
    let highWater: string | undefined
    for (;;) {
      const binding = this.store.binding(this.accountId)
      if (!binding) throw new AppError('Workspace is not bound', 409, 'sync_not_bound')
      const page = SyncChangesPageSchema.parse(await this.transport.changes(binding, highWater))
      if (page.epoch !== binding.epoch || page.from_cursor !== binding.cursor ||
          BigInt(page.next_cursor) < BigInt(page.from_cursor) ||
          (page.has_more && page.next_cursor === page.from_cursor)) throw new AppError('Invalid sync cursor', 409, 'reset_required')
      if (highWater !== undefined && highWater !== page.high_water) throw new AppError('Sync high water changed between pages', 502, 'invalid_sync_response')
      highWater = page.high_water
      await this.transport.ensureAttachments(page)
      this.assertBinding(binding)
      this.store.apply(this.accountId, page)
      const persisted = this.store.binding(this.accountId)!
      await this.transport.ack(persisted)
      if (!page.has_more) return
    }
  }
  private assertBinding(expected: SyncBinding): void {
    const current = this.store.binding(this.accountId)
    if (!current || current.cloudAccountId !== expected.cloudAccountId || current.serverInstanceId !== expected.serverInstanceId ||
      current.deviceId !== expected.deviceId || current.epoch !== expected.epoch || current.generation !== expected.generation)
      throw new AppError('Workspace binding changed during synchronization', 409, 'reset_required')
  }

  private async run(): Promise<{ edits: number; conflicts: number }> {
    const binding = this.store.binding(this.accountId)
    if (!binding) throw new AppError('Workspace is not bound', 409, 'sync_not_bound')
    const capabilities = await this.transport.capabilities()
    if (capabilities.protocolVersion !== SYNC_PROTOCOL_VERSION) throw new AppError('Sync client upgrade required', 409, 'upgrade_required')
    if (capabilities.instanceId !== binding.serverInstanceId || capabilities.epoch !== binding.epoch)
      throw new AppError('Server baseline changed; local edits are retained', 409, 'reset_required')
    await this.pull()
    // A bounded round yields to the host. New local edits remain durable for the next round.
    for (let round = 0; round < 10; round++) {
      const operations = this.store.prepare(this.accountId, SYNC_MAX_OPERATIONS)
      if (!operations.length) break
      const result = SyncPushResultSchema.parse(await this.transport.push({
        protocol_version: SYNC_PROTOCOL_VERSION, epoch: binding.epoch, replica_generation: binding.generation,
        group_id: operations[0]!.groupId,
        operations: operations.map(item => item.operation),
      }))
      const expected = new Set(operations.map(item => item.operation.op_id))
      if (result.receipts.length !== expected.size || result.receipts.some(receipt => !expected.delete(receipt.op_id)))
        throw new AppError('Incomplete sync receipts', 502, 'invalid_sync_response')
      this.assertBinding(binding)
      this.store.acknowledge(this.accountId, result.receipts)
      await this.pull()
    }
    return this.store.pending(this.accountId)
  }
}
