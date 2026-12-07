import type { SyncBlobReference, SyncContent } from '@techspar/contracts'
import type { SyncPrincipal, SyncSnapshotTransport, SyncTransport } from '@techspar/core'
import type { BunSyncBlobRepository, BunSyncRepository } from '@techspar/db'

type Host = { accountId: string; sync: BunSyncRepository; blobs: BunSyncBlobRepository }
export function blobTransport(server: Host, desktop: Host, guard: () => void): SyncTransport & SyncSnapshotTransport {
  const info = server.sync.info(), principal: SyncPrincipal = { accountId: server.accountId, deviceId: '1509325e-b438-4f0f-8ab5-7b67dc7166f4', generation: '1', authVersion: 0, replicaInstanceId: desktop.sync.info().instanceId }
  const target = desktop.blobs.replicaSink(desktop.accountId, guard)
  const references = (contents: Array<SyncContent | null | undefined>) => [...new Map(contents.flatMap(content => content?.blobs ?? []).map(reference => [reference.handle, reference])).values()]
  const download = (ref: SyncBlobReference) => {
    let status = target.begin(ref)
    while (status.received_bytes < ref.size) status = target.write(server.blobs.chunk(principal, info.epoch, ref.handle, status.received_bytes))
    target.finish(ref.handle)
  }
  const upload = (ref: SyncBlobReference) => {
    let status = server.blobs.begin(principal, info.epoch, ref)
    while (status.received_bytes < ref.size) status = server.blobs.write(principal, info.epoch, target.chunk(ref.handle, status.received_bytes))
    server.blobs.finish(principal, info.epoch, ref.handle)
  }
  return { async capabilities() { return server.sync.capabilities(principal) }, async snapshot(id, offset) { return server.sync.snapshot(principal, info.epoch, id, offset) },
    async changes(binding, highWater) { return server.sync.changes(principal, binding.epoch, binding.cursor, 100, highWater) },
    async ensureAttachments(page) { for (const ref of references(page.changes.flatMap(change => change.event.kind === 'entity' ? [change.event.entity.content] : [change.event.conflict.base, change.event.conflict.local, change.event.conflict.server?.content]))) download(ref) },
    async ensureSnapshotAttachments(page) { for (const ref of references([...page.entities.map(entity => entity.content), ...page.conflicts.flatMap(conflict => [conflict.base, conflict.local, conflict.server?.content])])) download(ref) },
    async push(request) { for (const ref of references(request.operations.flatMap(operation => [operation.base_content, operation.content]))) upload(ref)
      const result = server.sync.push(principal, request)
      for (const ref of references(result.receipts.flatMap(receipt => receipt.status === 'accepted' ? [receipt.entity.content] : [receipt.conflict.base, receipt.conflict.local, receipt.conflict.server?.content]))) download(ref)
      return result
    }, async ack(binding) { server.sync.acknowledgeCursor(principal, binding.epoch, binding.cursor) } }
}
