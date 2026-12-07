import type { SyncBlobReference, SyncContent, SyncEntityKey, SyncValue } from '@techspar/contracts'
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
  'projects', 'skills', 'certificates', 'languages', 'interests', 'customSections', 'templateId', 'customData', 'skillContent', 'selfEvaluationContent'])
const preferenceFields = new Set(['num_questions', 'divergence'])
const topicFields = new Set(['name', 'icon'])
const profileIdentityFields = new Set(['name', 'target_role'])

export function syncIndependentFields(key: SyncEntityKey): ReadonlySet<string> | undefined {
  return key.type === 'training_preferences' ? preferenceFields : key.type === 'resume_document' ? resumeFields : key.type === 'knowledge_topic' ? topicFields : key.type === 'profile_baseline' && key.id === 'identity' ? profileIdentityFields : undefined
}

function object(value: SyncValue): value is Record<string, SyncValue> { return value !== null && typeof value === 'object' && !Array.isArray(value) }
export function syncFieldBlobHandle(value: SyncValue | undefined): string | undefined {
  return value !== undefined && object(value) && Object.keys(value).length === 1 && typeof value.$blob === 'string' ? value.$blob : undefined
}
export function syncSelectedFieldBlobs(payload: SyncValue, candidates: readonly SyncContent[]): SyncBlobReference[] {
  const available = new Map<string, SyncBlobReference>()
  for (const candidate of candidates) for (const reference of candidate.blobs) {
    const previous = available.get(reference.handle)
    if (previous && canonicalSyncJson(previous) !== canonicalSyncJson(reference)) throw new AppError('附件句柄对应不同内容', 422, 'blob_identity_mismatch')
    available.set(reference.handle, reference)
  }
  const selected = new Map<string, SyncBlobReference>()
  if (object(payload)) for (const value of Object.values(payload)) {
    const handle = syncFieldBlobHandle(value)
    if (!handle) continue
    const reference = available.get(handle)
    if (!reference) throw new AppError('简历分区缺少附件引用', 422, 'invalid_sync_content')
    selected.set(handle, reference)
  }
  return [...selected.values()].sort((left, right) => left.handle < right.handle ? -1 : left.handle > right.handle ? 1 : 0)
}
function normalizedResumeContent(content: SyncContent, ignoreTimestamp = false): SyncContent {
  const references = syncSelectedFieldBlobs(content.payload, [content])
  if (references.length !== content.blobs.length) throw new AppError('简历包含未关联或重复的附件引用', 422, 'invalid_sync_content')
  if (!object(content.payload)) return content
  const payload = { ...content.payload }
  if (ignoreTimestamp) delete payload.updatedAt
  for (const [field, value] of Object.entries(payload)) {
    const handle = syncFieldBlobHandle(value)
    if (handle) {
      const { hash, size, media_type } = references.find(reference => reference.handle === handle)!
      payload[field] = { $blob: { hash, size, media_type } }
    }
  }
  return { ...content, payload, blobs: [] }
}
function normalizedProfileArtifact(content: SyncContent): SyncContent {
  if (content.deleted || !object(content.payload)) return content
  const body = syncFieldBlobHandle(content.payload.body), reference = content.blobs.find(ref => ref.handle === body)
  if (!reference) throw new AppError('画像成果正文缺少附件引用', 422, 'invalid_sync_content')
  const payload: Record<string, SyncValue> = { ...content.payload, body: { $blob: { hash: reference.hash, size: reference.size, media_type: reference.media_type } } }
  const input = payload.review_input
  if (input !== undefined && object(input) && input.source !== undefined && object(input.source)) payload.review_input = { ...input, source: normalizedResumeContent(input.source as SyncContent) as unknown as SyncValue }
  const history = payload.history_input
  if (history !== undefined && object(history) && Array.isArray(history.sessions)) payload.history_input = { ...history, sessions: history.sessions.map(input => {
    if (!object(input) || input.source === undefined || !object(input.source)) throw new AppError('画像回顾原会话输入无效', 422, 'invalid_sync_content')
    return { ...input, source: normalizedResumeContent(input.source as SyncContent) as unknown as SyncValue }
  }) }
  return { ...content, payload, blobs: [] }
}
export function sameSyncEntityContent(key: SyncEntityKey, left: SyncContent | null, right: SyncContent | null): boolean {
  if (key.type === 'profile_artifact') return sameSyncContent(left ? normalizedProfileArtifact(left) : null, right ? normalizedProfileArtifact(right) : null)
  const hasFieldBlobs = ['resume_document', 'resume_pdf', 'knowledge_document', 'high_frequency', 'interview_session', 'profile_baseline', 'profile_event', 'profile_artifact', 'copilot_prep', 'copilot_session'].includes(key.type)
  return sameSyncContent(hasFieldBlobs && left ? normalizedResumeContent(left, key.type === 'resume_document') : left,
    hasFieldBlobs && right ? normalizedResumeContent(right, key.type === 'resume_document') : right)
}
export function sameSyncEntityMetadata(key: SyncEntityKey, left: SyncContent, right: SyncContent): boolean {
  if (key.type !== 'resume_document') return sameSyncContent({ ...left, payload: null }, { ...right, payload: null })
  normalizedResumeContent(left); normalizedResumeContent(right)
  return sameSyncContent({ ...left, payload: null, blobs: [] }, { ...right, payload: null, blobs: [] })
}
export function sameSyncField(key: SyncEntityKey, left: SyncContent, right: SyncContent, field: string): boolean {
  if (key.type === 'resume_document' && field === 'updatedAt') return true // Origin metadata never decides field ownership or conflicts.
  if (!object(left.payload) || !object(right.payload)) return false
  if (Object.hasOwn(left.payload, field) !== Object.hasOwn(right.payload, field)) return false
  if (!Object.hasOwn(left.payload, field)) return true
  const a = key.type === 'resume_document' ? normalizedResumeContent(left).payload as Record<string, SyncValue> : left.payload
  const b = key.type === 'resume_document' ? normalizedResumeContent(right).payload as Record<string, SyncValue> : right.payload
  return canonicalSyncJson(a[field]!) === canonicalSyncJson(b[field]!)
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
  if (key.type === 'resume_document' && Object.hasOwn(local.payload, 'updatedAt')) payload.updatedAt = local.payload.updatedAt!
  return { ...local, payload, ...(key.type === 'resume_document' ? { blobs: syncSelectedFieldBlobs(payload, [base, local]) } : {}) }
}

export function mergeSyncContent(key: SyncEntityKey, base: SyncContent | null, local: SyncContent, server: SyncContent | null): SyncMergeResult {
  if (sameSyncEntityContent(key, local, server)) return { merged: true, content: server ?? local }
  if (base && server && sameSyncEntityContent(key, local, base)) return { merged: true, content: server }
  if (base && sameSyncEntityContent(key, server, base)) return { merged: true, content: local }
  if (!base || !server || base.deleted || local.deleted || server.deleted ||
      !sameSyncEntityMetadata(key, base, local) ||
      !sameSyncEntityMetadata(key, base, server)) return { merged: false }
  const allowed = syncIndependentFields(key)
  if (!allowed) return { merged: false }
  const object = (value: SyncValue): value is Record<string, SyncValue> => value !== null && typeof value === 'object' && !Array.isArray(value)
  if (!object(base.payload) || !object(local.payload) || !object(server.payload)) return { merged: false }
  const result: Record<string, SyncValue> = { ...server.payload }
  for (const field of new Set([...Object.keys(base.payload), ...Object.keys(local.payload), ...Object.keys(server.payload)])) {
    if (key.type === 'resume_document' && field === 'updatedAt') continue
    // Missing is distinct from JSON null. Do not guess how an unknown field is owned.
    const localChanged = !sameSyncField(key, local, base, field)
    const remoteChanged = !sameSyncField(key, server, base, field)
    if (localChanged && remoteChanged && !sameSyncField(key, local, server, field)) return { merged: false }
    if ((localChanged || remoteChanged) && !allowed.has(field)) return { merged: false }
    if (localChanged) {
      if (Object.hasOwn(local.payload, field)) result[field] = local.payload[field]!
      else delete result[field]
    }
  }
  if (key.type === 'resume_document' && Object.hasOwn(local.payload, 'updatedAt')) result.updatedAt = local.payload.updatedAt!
  return { merged: true, content: { ...local, payload: result, ...(key.type === 'resume_document' ? { blobs: syncSelectedFieldBlobs(result, [base, local, server]) } : {}) } }
}
