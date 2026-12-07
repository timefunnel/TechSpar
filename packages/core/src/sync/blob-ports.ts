import type { SyncBlobChunk, SyncBlobReference, SyncBlobStatus } from '@techspar/contracts'
import type { SyncPrincipal } from './ports.ts'

export interface SyncBlobServerUseCases {
  begin(principal: SyncPrincipal, epoch: string, reference: SyncBlobReference): SyncBlobStatus
  write(principal: SyncPrincipal, epoch: string, chunk: SyncBlobChunk): SyncBlobStatus
  finish(principal: SyncPrincipal, epoch: string, handle: string): SyncBlobStatus
  status(principal: SyncPrincipal, epoch: string, handle: string): SyncBlobStatus | null
  chunk(principal: SyncPrincipal, epoch: string, handle: string, offset: number): SyncBlobChunk
}
export interface ReplicaBlobSink {
  status(handle: string): SyncBlobStatus | null
  begin(reference: SyncBlobReference): SyncBlobStatus
  write(chunk: SyncBlobChunk): SyncBlobStatus
  finish(handle: string): SyncBlobStatus
  chunk(handle: string, offset: number): SyncBlobChunk
}
