import { sameSyncIdentity } from '@techspar/core'
import type { SyncBindingIdentity, SyncWorkspaceCommand, SyncWorkspaceStatus } from '@techspar/contracts'
import type { DesktopSyncStatus } from '../contracts.ts'
import { NativeHttpError } from './native-oauth-client.ts'

export type SyncClock = { now(): number; random(): number; schedule(action: () => void, delay: number): unknown; cancel(handle: unknown): void }
const clock: SyncClock = { now: Date.now, random: Math.random, schedule: (action, delay) => setTimeout(action, delay), cancel: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) }

/** One cloud run at a time. Local status polling does not perform cloud network calls. */
export class SyncScheduler {
  private timer?: unknown
  private running?: Promise<void>
  private stopped = true
  private generation = 0
  private lastLocalSequence?: string
  private nextCloudCheck = 0
  private failures = 0
  private forced = false
  private state: DesktopSyncStatus = { phase: 'disconnected', edits: 0, conflicts: 0, recovery: 0 }
  constructor(private readonly identity: () => SyncBindingIdentity | undefined,
    private readonly client: { execute(command: SyncWorkspaceCommand): Promise<SyncWorkspaceStatus> },
    private readonly changed: (state: DesktopSyncStatus) => void, private readonly time: SyncClock = clock, private readonly expectedInstance?: () => string | undefined) {}
  status(): DesktopSyncStatus { return structuredClone(this.state) }
  start(): void { if (!this.stopped) return; this.stopped = false; this.nextCloudCheck = 0; this.schedule(0) }
  stop(): void { this.stopped = true; this.generation++; this.clearTimer() }
  wake(): void { if (this.stopped) return; this.forced = true; this.schedule(0) }
  private clearTimer(): void { if (this.timer !== undefined) this.time.cancel(this.timer); this.timer = undefined }
  private schedule(delay: number): void {
    this.clearTimer()
    if (!this.stopped && !this.running) this.timer = this.time.schedule(() => { this.timer = undefined; void this.tick() }, delay)
  }
  private update(state: DesktopSyncStatus): void { this.state = state; this.changed(this.status()) }
  private async tick(): Promise<void> {
    if (this.stopped || this.running) return
    const generation = this.generation
    const operation = this.run(generation).finally(() => {
      if (this.running === operation) this.running = undefined
      if (!this.stopped && generation === this.generation) this.schedule(this.forced ? 0 : 1000)
    })
    this.running = operation
    await operation
  }
  private async run(generation: number): Promise<void> {
    let identity: SyncBindingIdentity | undefined
    const active = () => !this.stopped && generation === this.generation && identity && this.identity() && sameSyncIdentity(identity, this.identity()!)
    try {
      identity = this.identity()
      if (!identity) { this.forced = false; this.lastLocalSequence = undefined; this.update({ phase: 'disconnected', edits: 0, conflicts: 0, recovery: 0 }); return }
      const forced = this.forced; this.forced = false
      if (this.state.identity && !sameSyncIdentity(identity, this.state.identity)) { this.lastLocalSequence = undefined; this.nextCloudCheck = 0; this.failures = 0 }
      const local = await this.client.execute({ kind: 'status', account_id: identity.localAccountId })
      if (!active()) return
      this.state = { ...this.state, identity, edits: local.edits, conflicts: local.conflicts, recovery: local.recovery, cursor: local.cursor }
      if (this.expectedInstance) {
        const expected = this.expectedInstance()
        if (!expected) throw new NativeHttpError(409, 'source_owner_unbound', '工作区身份尚未绑定，请重新授权')
        if (local.instanceId !== expected) throw new NativeHttpError(409, 'sync_workspace_mismatch', '同步凭据属于其他工作区，请检查恢复的数据并重新授权')
      }
      const localChanged = this.lastLocalSequence !== undefined && this.lastLocalSequence !== local.localSequence
      this.lastLocalSequence = local.localSequence
      const due = forced || (this.state.phase !== 'paused' && (this.time.now() >= this.nextCloudCheck || (localChanged && !this.failures)))
      if (!due) { this.changed(this.status()); return }
      this.update({ ...this.state, phase: local.phase === 'bound' ? 'synchronizing' : 'aligning', error: undefined })
      const result = await this.client.execute({ kind: 'synchronize', identity })
      if (!active()) return
      this.failures = 0
      this.lastLocalSequence = result.localSequence
      this.nextCloudCheck = this.time.now() + (result.phase === 'aligning' || result.edits > 0 ? 1000 : 30_000)
      this.update({ ...this.state, edits: result.edits, conflicts: result.conflicts, recovery: result.recovery, cursor: result.cursor,
        phase: result.phase === 'aligning' ? 'aligning' : result.conflicts > 0 ? 'conflict' : result.edits > 0 ? 'synchronizing' : 'synced',
        ...(result.phase === 'bound' ? { lastConfirmedAt: this.time.now() } : {}), error: undefined })
    } catch (error) {
      if (this.stopped || generation !== this.generation) return
      const code = error instanceof NativeHttpError ? error.code : 'sync_network_unavailable'
      const retryable = error instanceof NativeHttpError ? error.status === 408 || error.status === 429 || error.status >= 500 &&
        !['invalid_sync_response', 'private_sync_failed', 'sync_payload_too_large'].includes(code) : error instanceof TypeError || error instanceof DOMException && ['TimeoutError', 'AbortError'].includes(error.name)
      if (retryable) { this.failures++; this.nextCloudCheck = this.time.now() + Math.min(60_000, 1000 * 2 ** Math.min(6, this.failures - 1)) * (0.8 + this.time.random() * 0.4) }
      this.update({ ...this.state, ...(identity ? { identity } : {}), phase: retryable ? 'offline' : 'paused',
        error: { code, message: error instanceof Error ? error.message : '同步操作失败' } })
    }
  }
}
