import { ProfileFactIdSchema, SyncValueSchema, SyncContentSchema, SyncProfileBaselinePayloadSchema, SyncProfileEventBodySchema, SyncProfileEventPayloadSchema, SyncProfileArtifactBodySchema, SyncProfileArtifactPayloadSchema, SyncProfileHistoryCapsuleSchema,
  type SyncBlobReference, type SyncContent, type SyncProfileHistoryCapsule, type SyncProfileEventBody, type SyncProfileEventPayload, type SyncProfileArtifactBody, type SyncProfileArtifactPayload } from '@techspar/contracts'
import { AppError } from '../kernel/errors.ts'
import { assertJsonStructure } from '../kernel/json-structure.ts'
import { canonicalSyncJson } from '../sync/model.ts'
import { decodeSessionSource } from '../interview/sync-codec.ts'
const MAX_CAPSULE_BYTES = 50 * 1024 * 1024
function fail(message: string): never { throw new AppError(message, 422, 'invalid_profile_source') }
function validateStructure(value:unknown):void {
  assertJsonStructure(value)
  const pending=[value]
  while(pending.length){const current=pending.pop();if(Array.isArray(current)){for(const child of current)pending.push(child)}else if(current&&typeof current==='object'){for(const key of Object.keys(current)){if(['__proto__','prototype','constructor'].includes(key))fail('画像材料含不安全的对象键，原材料保留');pending.push((current as Record<string,unknown>)[key])}}}
  SyncValueSchema.parse(value)
}
type Put = (bytes: Uint8Array, media: string) => SyncBlobReference
function encode(value: unknown, put: Put): SyncBlobReference {
  validateStructure(value)
  const bytes = new TextEncoder().encode(canonicalSyncJson(value as Parameters<typeof canonicalSyncJson>[0]))
  if (bytes.length > MAX_CAPSULE_BYTES) throw new AppError('画像材料超过 50 MiB，原材料保留', 413, 'profile_source_too_large')
  const ref = put(bytes, 'application/json')
  if (ref.size !== bytes.length || ref.media_type !== 'application/json') fail('画像材料附件与已编码内容不一致')
  return ref
}
function reference(content: SyncContent, handle: string): SyncBlobReference {
  const source = SyncContentSchema.parse(content), ref = source.blobs[0]
  if (source.deleted || source.blobs.length !== 1 || !ref || ref.handle !== handle || ref.media_type !== 'application/json' || ref.size > MAX_CAPSULE_BYTES) fail('画像材料附件引用无效')
  return ref
}
function decode(ref: SyncBlobReference, read: (ref: SyncBlobReference) => Uint8Array): unknown {
  const bytes = read(ref)
  if (bytes.length !== ref.size) fail('画像材料字节数不一致')
  let value: unknown
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { fail('画像材料 UTF-8 或 JSON 无效，原材料保留') }
  validateStructure(value)
  if (!Buffer.from(canonicalSyncJson(value as Parameters<typeof canonicalSyncJson>[0])).equals(Buffer.from(bytes))) fail('画像材料必须使用规范 JSON 编码')
  return value
}
export function encodeProfileHistory(capsule: SyncProfileHistoryCapsule, put: Put): SyncContent {
  validateStructure(capsule)
  const parsed = SyncProfileHistoryCapsuleSchema.parse(capsule), ref = encode(parsed, put)
  return { schema_version: 1, deleted: false, payload: { kind: 'history', body: { $blob: ref.handle } }, blobs: [ref] }
}
export function decodeProfileHistory(content: SyncContent, read: (ref: SyncBlobReference) => Uint8Array): SyncProfileHistoryCapsule {
  const payload = SyncProfileBaselinePayloadSchema.parse(content.payload)
  if (payload.kind !== 'history') fail('不是画像历史基线')
  return SyncProfileHistoryCapsuleSchema.parse(decode(reference(content, payload.body.$blob), read))
}
export function encodeProfileEvent(meta: Omit<SyncProfileEventPayload, 'kind' | 'body'>, body: SyncProfileEventBody, put: Put): SyncContent {
  validateStructure(body)
  const data = SyncProfileEventBodySchema.parse(body)
  if (meta.event_type !== data.kind || ('artifact_id' in data ? data.artifact_id !== meta.artifact_id : meta.artifact_id !== undefined)) fail('画像事件类型与材料不一致')
  const ref = encode(data, put), payload = SyncProfileEventPayloadSchema.parse({ ...meta, kind: 'event', body: { $blob: ref.handle } })
  return { schema_version: 1, deleted: false, payload, blobs: [ref] }
}
export function decodeProfileEvent(content: SyncContent, read: (ref: SyncBlobReference) => Uint8Array): { meta: SyncProfileEventPayload; body: SyncProfileEventBody } {
  const meta = SyncProfileEventPayloadSchema.parse(content.payload), body = SyncProfileEventBodySchema.parse(decode(reference(content, meta.body.$blob), read))
  if (meta.event_type !== body.kind || ('artifact_id' in body ? body.artifact_id !== meta.artifact_id : meta.artifact_id !== undefined)) fail('画像事件类型与材料不一致')
  return { meta, body }
}
function validateReviewInput(meta: SyncProfileArtifactPayload['review_input'], body: SyncProfileArtifactBody, read: (ref: SyncBlobReference) => Uint8Array): void {
  if (!meta) return
  if (body.kind !== 'review' || meta.session_id !== body.session.session_id || meta.source.blobs[0]?.hash !== body.session.source_hash) fail('画像成果与保留的原会话输入不一致')
  const { payload } = decodeSessionSource(meta.source, read)
  if (payload.mode !== body.session.mode || payload.topic !== body.session.topic) fail('画像成果与原会话输入的模式或领域不一致')
}
function validateHistoryInput(meta: SyncProfileArtifactPayload['history_input'], body: SyncProfileArtifactBody, read: (ref: SyncBlobReference) => Uint8Array): void {
  if (!meta) return
  if (body.kind !== 'retrospective' || canonicalSyncJson(meta.sessions.map(input => input.session_id)) !== canonicalSyncJson(body.session_ids) || (meta.topic_name || body.topic) !== body.topic_name) fail('画像回顾与原历史清单或领域名称不一致')
  for (const input of meta.sessions) if (decodeSessionSource(input.source, read).payload.topic !== body.topic) fail('画像回顾的原会话不属于该领域')
}
function inputReferences(meta: Pick<SyncProfileArtifactPayload, 'review_input' | 'history_input'>): SyncBlobReference[] {
  const references = [...(meta.review_input?.source.blobs ?? []), ...(meta.history_input?.sessions.flatMap(input => input.source.blobs) ?? [])], unique = new Map<string, SyncBlobReference>()
  for (const reference of references) {
    const previous = unique.get(reference.handle)
    if (previous && canonicalSyncJson(previous) !== canonicalSyncJson(reference)) fail('画像原输入同一附件句柄对应不同材料')
    unique.set(reference.handle, reference)
  }
  return [...unique.values()]
}
export function profileArtifactReferences(content: SyncContent): { meta: SyncProfileArtifactPayload; bodyReference: SyncBlobReference } {
  const source = SyncContentSchema.parse(content), meta = SyncProfileArtifactPayloadSchema.parse(source.payload), ref = source.blobs.find(ref => ref.handle === meta.body.$blob)
  if (source.deleted || !ref || ref.media_type !== 'application/json' || ref.size > MAX_CAPSULE_BYTES) fail('画像成果正文附件无效')
  const inputs = inputReferences(meta), expected = new Map([[ref.handle, ref], ...inputs.map(input => [input.handle, input] as const)])
  if (expected.size !== inputs.length + 1 || source.blobs.length !== expected.size || source.blobs.some(value => canonicalSyncJson(value) !== canonicalSyncJson(expected.get(value.handle) ?? null))) fail('画像成果原输入的附件引用无效')
  return { meta, bodyReference: ref }
}
export function encodeProfileArtifact(meta: Omit<SyncProfileArtifactPayload, 'kind' | 'body'>, body: SyncProfileArtifactBody, put: Put, readInput?: (ref: SyncBlobReference) => Uint8Array): SyncContent {
  validateStructure(body)
  const data = SyncProfileArtifactBodySchema.parse(body)
  if (meta.artifact_type !== data.kind) fail('画像成果类型与材料不一致')
  if (meta.review_input || meta.history_input) {
    if (!readInput) fail('画像原会话输入缺少真实附件读取端口')
    validateReviewInput(meta.review_input, data, readInput)
    validateHistoryInput(meta.history_input, data, readInput)
  }
  const ref = encode(data, put), payload = SyncProfileArtifactPayloadSchema.parse({ ...meta, kind: 'artifact', body: { $blob: ref.handle } })
  const content: SyncContent = { schema_version: 1, deleted: false, payload, blobs: [ref, ...inputReferences(meta)] }
  profileArtifactReferences(content); return content
}
export function decodeProfileArtifact(content: SyncContent, read: (ref: SyncBlobReference) => Uint8Array): { meta: SyncProfileArtifactPayload; body: SyncProfileArtifactBody } {
  const { meta, bodyReference } = profileArtifactReferences(content), body = SyncProfileArtifactBodySchema.parse(decode(bodyReference, read))
  if (meta.artifact_type !== body.kind) fail('画像成果类型与材料不一致')
  validateReviewInput(meta.review_input, body, read)
  validateHistoryInput(meta.history_input, body, read)
  return { meta, body }
}
/** Causality precedes actor/identity tie-breaking. Wall-clock timestamps never settle concurrent writes. */
export function orderProfileEvents<T extends { id: string; meta: SyncProfileEventPayload }>(values: readonly T[]): T[] {
  const records = new Map<string, T>()
  for (const value of values) { ProfileFactIdSchema.parse(value.id); if (records.has(value.id)) fail('画像事件身份重复'); SyncProfileEventPayloadSchema.parse(value.meta); records.set(value.id, value) }
  for (const value of values) for (const id of value.meta.parents) {
    const parent = records.get(id)
    if (!parent || parent.meta.baseline_id !== value.meta.baseline_id || BigInt(parent.meta.counter) >= BigInt(value.meta.counter)) fail('画像事件缺少同基线的合法祖先，原材料保留')
  }
  return [...values].sort((left, right) => {
    const a = BigInt(left.meta.counter), b = BigInt(right.meta.counter)
    return a < b ? -1 : a > b ? 1 : left.meta.actor < right.meta.actor ? -1 : left.meta.actor > right.meta.actor ? 1 : left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })
}
