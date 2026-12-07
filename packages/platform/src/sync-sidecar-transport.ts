import { SYNC_MAX_PAGE_BYTES, SyncBridgeRequestSchema, SyncCapabilitiesSchema, SyncChangesPageSchema, SyncPushResultSchema, SyncSnapshotPageSchema,
  type SyncBindingIdentity, type SyncChangesPage, type SyncHttpCommand, type SyncSnapshotPage } from '@techspar/contracts'
import { AppError, type SyncBinding, type SyncSnapshotTransport, type SyncTransport } from '@techspar/core'

export type PrivateSyncConnection = { origin: string; capability: string }
/** Cloud identity is public; this client can only call the per-launch typed main-process bridge. */
export class SidecarSyncTransport implements SyncTransport, SyncSnapshotTransport {
  constructor(private readonly connection: PrivateSyncConnection, private readonly identity: SyncBindingIdentity,
    private readonly network: typeof fetch = fetch) {
    const url = new URL(connection.origin)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.origin !== connection.origin ||
      !/^[A-Za-z0-9_-]{43}$/.test(connection.capability)) throw new Error('Private sync requires an exact loopback origin and launch capability')
  }
  private async execute(command: SyncHttpCommand): Promise<unknown> {
    const body = SyncBridgeRequestSchema.parse({ identity: this.identity, command })
    const response = await this.network(`${this.connection.origin}/private/sync/request`, { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-techspar-sync-capability': this.connection.capability },
      body: JSON.stringify(body), signal: AbortSignal.timeout(45_000) })
    const reader = response.body?.getReader()
    if (!reader) throw new AppError('同步主进程没有返回响应', 502, 'invalid_sync_response')
    let size = 0; const chunks: Uint8Array[] = []
    try {
      for (;;) {
        const part = await reader.read(); if (part.done) break
        size += part.value.byteLength
        if (size > 4 * SYNC_MAX_PAGE_BYTES) throw new AppError('同步响应超过大小限制', 502, 'sync_payload_too_large')
        chunks.push(part.value)
      }
    } finally { await reader.cancel(); reader.releaseLock() }
    const bytes = new Uint8Array(size); let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    let value: unknown
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
    catch { throw new AppError('同步主进程响应不是有效 JSON', 502, 'invalid_sync_response') }
    if (!response.ok) {
      const error = value as { code?: unknown; detail?: unknown } | null
      throw new AppError(typeof error?.detail === 'string' ? error.detail : '同步主进程请求失败', response.status,
        typeof error?.code === 'string' ? error.code : 'private_sync_failed')
    }
    return value
  }
  async capabilities() { return SyncCapabilitiesSchema.parse(await this.execute({ kind: 'capabilities' })) }
  async changes(binding: SyncBinding, highWater?: string) {
    return SyncChangesPageSchema.parse(await this.execute({ kind: 'changes', epoch: binding.epoch, cursor: binding.cursor, ...(highWater === undefined ? {} : { high_water: highWater }) }))
  }
  async push(request: import('@techspar/contracts').SyncPush) { return SyncPushResultSchema.parse(await this.execute({ kind: 'push', request })) }
  async snapshot(snapshotId?: string, offset = 0) {
    return SyncSnapshotPageSchema.parse(await this.execute({ kind: 'snapshot', epoch: this.identity.epoch, offset, ...(snapshotId ? { snapshot_id: snapshotId } : {}) }))
  }
  async ack(binding: SyncBinding): Promise<void> {
    const result = await this.execute({ kind: 'ack', epoch: binding.epoch, cursor: binding.cursor })
    if (!result || typeof result !== 'object' || Array.isArray(result) || Object.keys(result).length !== 1 || (result as { status?: unknown }).status !== 'ok')
      throw new AppError('云端未确认持久化游标', 502, 'invalid_sync_response')
  }
  async ensureAttachments(page: SyncChangesPage): Promise<void> {
    this.requireNoAttachments(page.changes.flatMap(change => change.event.kind === 'entity' ? [change.event.entity.content]
      : [change.event.conflict.base, change.event.conflict.local, change.event.conflict.server?.content]))
  }
  async ensureSnapshotAttachments(page: SyncSnapshotPage): Promise<void> {
    this.requireNoAttachments([...page.entities.map(entity => entity.content), ...page.conflicts.flatMap(conflict => [conflict.base, conflict.local, conflict.server?.content])])
  }
  private requireNoAttachments(contents: Array<import('@techspar/contracts').SyncContent | null | undefined>): void {
    if (contents.some(content => content?.blobs.length)) throw new AppError('附件传输尚未接入，本页未应用', 409, 'blob_unavailable')
  }
}
