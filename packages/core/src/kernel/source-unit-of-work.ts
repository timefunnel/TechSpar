import type { SyncEntityKey } from '@techspar/contracts'

export interface SourceUnitOfWork { run<T>(accountId: string, keys: readonly SyncEntityKey[], action: () => T): T }
export type SourceWriter = Readonly<{ accountId: string; authVersion: number; expiresAt: number; guard: () => boolean }>
export interface SourceMutationScope {
  run<T>(writer: SourceWriter, action: () => T): T
  current(): SourceWriter | undefined
  permits(accountId: string): boolean
}
