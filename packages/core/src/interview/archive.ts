import type { SyncSessionCheckpoint, SyncSessionPayload } from '@techspar/contracts'

export type SessionArchiveRecord = { id: string; header: Omit<SyncSessionPayload, 'checkpoint' | 'writer'> & { writer?: SyncSessionPayload['writer'] }; checkpoint: SyncSessionCheckpoint }
export type SessionArchiveSnapshot = { sessions: SessionArchiveRecord[] }
export interface SessionArchiveStore { import(userId: string, snapshot: SessionArchiveSnapshot, overwrite: boolean): Promise<{ imported: number; skipped: number }> }
