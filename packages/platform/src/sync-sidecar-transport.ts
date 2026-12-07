import { SYNC_MAX_PAGE_BYTES, SyncBridgeRequestSchema, SyncCapabilitiesSchema, SyncChangesPageSchema, SyncPushResultSchema, SyncSnapshotPageSchema,
  SyncBlobChunkSchema, SyncBlobStatusSchema, type SyncBlobReference, type SyncBindingIdentity, type SyncChangesPage, type SyncHttpCommand, type SyncSnapshotPage } from '@techspar/contracts'
import { AppError, canonicalSyncJson, type ReplicaBlobSink, type SyncBinding, type SyncSnapshotTransport, type SyncTransport } from '@techspar/core'

export type PrivateSyncConnection = { origin: string; capability: string }
/** Cloud identity is public; this client can only call the per-launch typed main-process bridge. */
export class SidecarSyncTransport implements SyncTransport, SyncSnapshotTransport {
  constructor(private readonly connection: PrivateSyncConnection, private readonly identity: SyncBindingIdentity,
    private readonly network: typeof fetch = fetch, private readonly blobs?: ReplicaBlobSink) {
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
  async push(request: import('@techspar/contracts').SyncPush) {
    for (const reference of this.references(request.operations.flatMap(operation => [operation.base_content, operation.content]))) await this.upload(reference)
    const result = SyncPushResultSchema.parse(await this.execute({ kind: 'push', request }))
    for (const reference of this.references(result.receipts.flatMap(receipt => receipt.status === 'accepted' ? [receipt.entity.content]
      : [receipt.conflict.base, receipt.conflict.local, receipt.conflict.server?.content]))) await this.download(reference)
    return result
  }
  async snapshot(snapshotId?: string, offset = 0) {
    return SyncSnapshotPageSchema.parse(await this.execute({ kind: 'snapshot', epoch: this.identity.epoch, offset, ...(snapshotId ? { snapshot_id: snapshotId } : {}) }))
  }
  async ack(binding: SyncBinding): Promise<void> {
    const result = await this.execute({ kind: 'ack', epoch: binding.epoch, cursor: binding.cursor })
    if (!result || typeof result !== 'object' || Array.isArray(result) || Object.keys(result).length !== 1 || (result as { status?: unknown }).status !== 'ok')
      throw new AppError('云端未确认持久化游标', 502, 'invalid_sync_response')
  }
  async ensureAttachments(page: SyncChangesPage): Promise<void> {
    for (const reference of this.references(page.changes.flatMap(change => change.event.kind === 'entity' ? [change.event.entity.content]
      : [change.event.conflict.base, change.event.conflict.local, change.event.conflict.server?.content]))) await this.download(reference)
  }
  async ensureSnapshotAttachments(page: SyncSnapshotPage): Promise<void> {
    for (const reference of this.references([...page.entities.map(entity => entity.content), ...page.conflicts.flatMap(conflict => [conflict.base, conflict.local, conflict.server?.content])])) await this.download(reference)
  }
  private references(contents: Array<import('@techspar/contracts').SyncContent | null | undefined>): SyncBlobReference[] {
    const references = new Map<string, SyncBlobReference>()
    for (const content of contents) for (const reference of content?.blobs ?? []) {
      const prior = references.get(reference.handle)
      if (prior && canonicalSyncJson(prior) !== canonicalSyncJson(reference)) throw new AppError('同一附件句柄对应不同内容，本页未应用', 409, 'blob_identity_mismatch')
      references.set(reference.handle, reference)
    }
    return [...references.values()]
  }
  private async download(reference: SyncBlobReference): Promise<void> {
    if (!this.blobs) throw new AppError('附件存储未配置，本页未应用', 409, 'blob_unavailable')
    let local = this.blobs.begin(reference)
    if (local.complete) return
    const remote = SyncBlobStatusSchema.nullable().parse(await this.execute({ kind: 'blob_status', epoch: this.identity.epoch, handle: reference.handle }))
    if (!remote?.complete || canonicalSyncJson(remote.reference) !== canonicalSyncJson(reference)) throw new AppError('远端附件尚未完整可用，本页未应用', 409, 'blob_unavailable')
    while (local.received_bytes < reference.size) {
      const offset = local.received_bytes, chunk = SyncBlobChunkSchema.parse(await this.execute({ kind: 'blob_read', epoch: this.identity.epoch, handle: reference.handle, offset }))
      if (chunk.handle !== reference.handle || chunk.offset !== offset) throw new AppError('附件响应位置不匹配，本页未应用', 502, 'invalid_sync_response')
      local = this.blobs.write(chunk)
    }
    this.blobs.finish(reference.handle)
  }
  private async upload(reference: SyncBlobReference): Promise<void> {
    const local = this.blobs?.status(reference.handle)
    if (!this.blobs || !local?.complete || canonicalSyncJson(local.reference) !== canonicalSyncJson(reference)) throw new AppError('待传源的本地附件尚未完整可用', 409, 'blob_unavailable')
    let remote = SyncBlobStatusSchema.parse(await this.execute({ kind: 'blob_begin', epoch: this.identity.epoch, reference }))
    while (!remote.complete && remote.received_bytes < reference.size) {
      const offset = remote.received_bytes, chunk = this.blobs.chunk(reference.handle, offset)
      const next = SyncBlobStatusSchema.parse(await this.execute({ kind: 'blob_write', epoch: this.identity.epoch, chunk }))
      if (canonicalSyncJson(next.reference) !== canonicalSyncJson(reference) || next.received_bytes <= offset) throw new AppError('云端未确认附件分块，本地编辑保留', 502, 'invalid_sync_response')
      remote = next
    }
    const complete = SyncBlobStatusSchema.parse(await this.execute({ kind: 'blob_finish', epoch: this.identity.epoch, handle: reference.handle }))
    if (!complete.complete || canonicalSyncJson(complete.reference) !== canonicalSyncJson(reference)) throw new AppError('云端未确认完整附件，本地编辑保留', 502, 'invalid_sync_response')
  }
}
