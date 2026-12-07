import type { SyncEntityKey } from '@techspar/contracts'

export interface SourceUnitOfWork { run<T>(accountId: string, keys: readonly SyncEntityKey[], action: () => T): T }
export type SourceWriterFence = Readonly<{ key: SyncEntityKey; revision: string; writerInstanceId: string; writerGeneration: string }>
export type SourceWriter = Readonly<{ accountId: string; authVersion: number; expiresAt: number; webSessionId?: string; signal?: AbortSignal; guard: () => boolean;
  task?: Readonly<{ token: string; fences: readonly SourceWriterFence[] }> }>
export interface SourceMutationScope {
  run<T>(writer: SourceWriter, action: () => T): T
  current(): SourceWriter | undefined
  permits(accountId: string): boolean
}
