import { ProfileBaselineIdSchema, ProfileFactIdSchema, SyncBlobReferenceSchema, SyncContentSchema, SyncEntityKeySchema, SyncProfileBaselinePayloadSchema,
  type SyncBlobReference, type SyncContent } from '@techspar/contracts'
import { AppError } from '../kernel/errors.ts'
import { canonicalSyncJson } from '../sync/model.ts'
import { decodeProfileArtifact, decodeProfileEvent, decodeProfileHistory, orderProfileEvents } from './sync-codec.ts'
import { profileCommandDigest } from './source-commands.ts'
import type { ProfileSourceArtifact, ProfileSourceEvent } from './source-projection.ts'

export type ProfileArchiveKind = 'profile_baseline' | 'profile_event' | 'profile_artifact'
export type ProfileArchiveSnapshot = { sources: Array<{ key: { type: ProfileArchiveKind; id: string }; content: SyncContent }>; blobs: Array<{ reference: SyncBlobReference; bytes: Uint8Array }> }
export interface ProfileArchiveStore {
  prepareLegacy(sourceUserId: string, files: ReadonlyMap<string, Uint8Array>, sessionIds: readonly string[]): Promise<ProfileArchiveSnapshot | undefined>
  import(userId: string, snapshot: ProfileArchiveSnapshot, overwriteIdentity: boolean): Promise<{ imported: number; skipped: number; requires_choice: boolean }>
  invalidate(userId: string): Promise<void>
}
const canonical = (value: unknown) => canonicalSyncJson(value as Parameters<typeof canonicalSyncJson>[0])
function fail(message: string): never { throw new AppError(message, 400, 'invalid_archive_profile') }

/** Preflight all immutable records and original attachments before any target source is modified. */
export async function validateProfileArchive(snapshot: ProfileArchiveSnapshot): Promise<void> {
  const blobs = new Map<string, { reference: SyncBlobReference; bytes: Uint8Array }>()
  for (const blob of snapshot.blobs) {
    const reference = SyncBlobReferenceSchema.parse(blob.reference)
    if (blobs.has(reference.handle) || !(blob.bytes instanceof Uint8Array) || blob.bytes.length !== reference.size) fail('归档画像附件重复或字节数无效')
    const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(blob.bytes))
    if ([...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('') !== reference.hash) fail('归档画像原材料附件 hash 无效')
    blobs.set(reference.handle, blob)
  }
  const read = (reference: SyncBlobReference) => {
    const blob = blobs.get(reference.handle)
    if (!blob || canonical(blob.reference) !== canonical(reference)) fail('归档画像缺少已验证的原材料附件')
    return blob.bytes
  }
  const keys = new Set<string>(), used = new Set<string>(), histories = new Set<string>(), events: ProfileSourceEvent[] = [], artifacts: ProfileSourceArtifact[] = []
  let selection: Extract<ReturnType<typeof SyncProfileBaselinePayloadSchema.parse>, { kind: 'selection' }> | undefined, identity = false
  for (const record of snapshot.sources) {
    SyncEntityKeySchema.parse(record.key)
    if (!['profile_baseline', 'profile_event', 'profile_artifact'].includes(record.key.type)) fail('归档夹带其他模块的画像源')
    const key = `${record.key.type}/${record.key.id}`, content = SyncContentSchema.parse(record.content)
    if (keys.has(key) || content.deleted) fail('归档画像源身份重复或包含不可删除的材料墓碑')
    keys.add(key)
    for (const reference of content.blobs) { read(reference); used.add(reference.handle) }
    if (record.key.type === 'profile_baseline') {
      const payload = SyncProfileBaselinePayloadSchema.parse(content.payload)
      if (payload.kind === 'history') {
        ProfileBaselineIdSchema.parse(record.key.id)
        if (await profileCommandDigest(decodeProfileHistory(content, read)) !== record.key.id) fail('归档画像历史身份与原材料不一致')
        histories.add(record.key.id)
      } else {
        if (record.key.id !== payload.kind || content.blobs.length) fail('归档画像身份或基线选择键无效')
        if (payload.kind === 'selection') selection = payload
        else identity = true
      }
    } else {
      ProfileFactIdSchema.parse(record.key.id)
      if (record.key.type === 'profile_event') events.push({ id: record.key.id, ...decodeProfileEvent(content, read) })
      else artifacts.push({ id: record.key.id, ...decodeProfileArtifact(content, read) })
    }
  }
  if (used.size !== blobs.size) fail('归档画像包含未关联的额外附件')
  if (!snapshot.sources.length) return
  if (!selection || !identity || !histories.has(selection.baseline_id) || selection.acknowledged_baselines.some(id => !histories.has(id))) fail('归档画像基线选择、身份或历史分支不完整')
  orderProfileEvents(events)
  const eventMap = new Map(events.map(event => [event.id, event])), artifactMap = new Map(artifacts.map(artifact => [artifact.id, artifact]))
  for (const artifact of artifacts) if (!histories.has(artifact.meta.baseline_id) || artifact.meta.profile_basis.heads.some(id => eventMap.get(id)?.meta.baseline_id !== artifact.meta.baseline_id)) fail('归档画像成果缺少原始历史分支或输入事件')
  for (const event of events) {
    if (!histories.has(event.meta.baseline_id)) fail('归档画像事件缺少原历史分支')
    if (event.meta.artifact_id) {
      const artifact = artifactMap.get(event.meta.artifact_id)
      if (!artifact || artifact.meta.baseline_id !== event.meta.baseline_id || artifact.body.kind !== event.body.kind || canonical([...event.meta.parents].sort()) !== canonical([...artifact.meta.profile_basis.heads].sort())) fail('归档画像事件与原成果或输入祖先不一致')
    }
  }
}
