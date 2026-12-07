import type { SyncContent, SyncEntityKey, SyncValue } from '@techspar/contracts'
import { AppError } from '../kernel/errors.ts'

/** Canonical JSON is used for equality and idempotency, never to order edits by device time. */
export function canonicalSyncJson(value: SyncValue): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new AppError('Non-finite sync number', 422, 'invalid_sync_content')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalSyncJson).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalSyncJson(value[key]!)}`).join(',')}}`
}

export function sameSyncContent(left: SyncContent | null, right: SyncContent | null): boolean {
  return canonicalSyncJson(left) === canonicalSyncJson(right)
}

export const deletedSyncContent = (): SyncContent => ({ schema_version: 1, deleted: true, payload: null, blobs: [] })

export type SyncMergeResult = { merged: true; content: SyncContent } | { merged: false }

/** Only these independently-owned fields have a defined three-way merge contract. */
const resumeFields = new Set(['title', 'basic', 'globalSettings', 'menuSections', 'education', 'experience',
  'projects', 'skills', 'certificates', 'languages', 'interests', 'customSections'])
const preferenceFields = new Set(['num_questions', 'divergence'])

export function syncIndependentFields(key: SyncEntityKey): ReadonlySet<string> | undefined {
  return key.type === 'training_preferences' ? preferenceFields : key.type === 'resume_document' ? resumeFields : undefined
}

/** Reconstruct only locally edited fields. Remote material in the working view is not a local edit. */
export function syncLocalIntent(key: SyncEntityKey, base: SyncContent | null, local: SyncContent, intents: Readonly<Record<string, string>>): SyncContent {
  const allowed = syncIndependentFields(key)
  const object = (value: SyncValue): value is Record<string, SyncValue> => value !== null && typeof value === 'object' && !Array.isArray(value)
  if (!allowed || Object.hasOwn(intents, '$entity') || !base || base.deleted || local.deleted ||
    !object(base.payload) || !object(local.payload)) return local
  const payload = { ...base.payload }
  for (const field of Object.keys(intents)) {
    if (!allowed.has(field)) throw new AppError('Invalid local field intent', 500, 'invalid_sync_state')
    if (Object.hasOwn(local.payload, field)) payload[field] = local.payload[field]!
    else delete payload[field]
  }
  return { ...local, payload }
}

export function mergeSyncContent(key: SyncEntityKey, base: SyncContent | null, local: SyncContent, server: SyncContent | null): SyncMergeResult {
  if (sameSyncContent(local, server)) return { merged: true, content: local }
  if (base && server && sameSyncContent(local, base)) return { merged: true, content: server }
  if (base && sameSyncContent(server, base)) return { merged: true, content: local }
  if (!base || !server || base.deleted || local.deleted || server.deleted ||
      !sameSyncContent({ ...base, payload: null }, { ...local, payload: null }) ||
      !sameSyncContent({ ...base, payload: null }, { ...server, payload: null })) return { merged: false }
  const allowed = syncIndependentFields(key)
  if (!allowed) return { merged: false }
  const object = (value: SyncValue): value is Record<string, SyncValue> => value !== null && typeof value === 'object' && !Array.isArray(value)
  if (!object(base.payload) || !object(local.payload) || !object(server.payload)) return { merged: false }
  const result: Record<string, SyncValue> = { ...server.payload }
  for (const field of new Set([...Object.keys(base.payload), ...Object.keys(local.payload), ...Object.keys(server.payload)])) {
    // Missing is distinct from JSON null. Do not guess how an unknown field is owned.
    const equal = (left: Record<string, SyncValue>, right: Record<string, SyncValue>) =>
      Object.hasOwn(left, field) === Object.hasOwn(right, field) &&
      (!Object.hasOwn(left, field) || canonicalSyncJson(left[field]!) === canonicalSyncJson(right[field]!))
    const localChanged = !equal(local.payload, base.payload)
    const remoteChanged = !equal(server.payload, base.payload)
    if (localChanged && remoteChanged && !equal(local.payload, server.payload)) return { merged: false }
    if ((localChanged || remoteChanged) && !allowed.has(field)) return { merged: false }
    if (localChanged) {
      if (Object.hasOwn(local.payload, field)) result[field] = local.payload[field]!
      else delete result[field]
    }
  }
  return { merged: true, content: { ...local, payload: result } }
}
