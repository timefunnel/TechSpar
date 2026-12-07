import { SYNC_RESUME_SECTION_FIELDS, SyncEntityKeySchema, SyncResumeBasicSchema, SyncResumePayloadSchema, SyncValueSchema, type SyncBlobReference, type SyncContent, type SyncValue } from '@techspar/contracts'
import { AppError } from '../kernel/errors.ts'
import { canonicalSyncJson, syncSelectedFieldBlobs } from '../sync/model.ts'
import { MAX_EDITOR_STATE_BYTES } from './ports.ts'

export type ResumeLocalFields = { githubKey: string; activeSection: string; draggingProjectId: string | null }
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const allowed = new Set<string>(['id', 'title', 'createdAt', 'updatedAt', 'activeSection', 'draggingProjectId', ...SYNC_RESUME_SECTION_FIELDS])
function checkJsonStructure(value: unknown): void {
  const pending = [{ value, depth: 0 }]; let nodes = 0
  while (pending.length) {
    const item = pending.pop()!
    if (++nodes > 200000 || item.depth > 64) throw new AppError('简历分区结构过深或节点过多，原内容保留', 422, 'resume_structure_limit')
    const add = (child: unknown) => {
      if (nodes + pending.length >= 200000 || item.depth >= 64) throw new AppError('简历分区结构过深或节点过多，原内容保留', 422, 'resume_structure_limit')
      pending.push({ value: child, depth: item.depth + 1 })
    }
    if (Array.isArray(item.value)) for (const child of item.value) add(child)
    else if (object(item.value)) for (const field in item.value) if (Object.hasOwn(item.value, field)) add(item.value[field])
  }
}
export function encodeSyncResume(record: Record<string, unknown>, put: (bytes: Uint8Array, mediaType: string) => SyncBlobReference): { content: SyncContent; local: ResumeLocalFields; updatedAt: string } {
  SyncEntityKeySchema.parse({ type: 'resume_document', id: record.id })
  if (Object.keys(record).some(field => !allowed.has(field))) throw new AppError('简历包含未识别字段，原内容保留，请升级后再保存', 422, 'resume_source_upgrade_required')
  if (!object(record.basic) || typeof record.title !== 'string' || typeof record.createdAt !== 'string' || typeof record.updatedAt !== 'string') throw new AppError('简历源结构无效', 422, 'invalid_resume_source')
  const { githubKey, ...basic } = record.basic
  if (githubKey !== undefined && (typeof githubKey !== 'string' || githubKey.length > 4096)) throw new AppError('GitHub 密钥字段无效', 422, 'invalid_resume_source')
  checkJsonStructure(basic)
  if (!SyncResumeBasicSchema.safeParse(basic).success) throw new AppError('简历基本信息含未识别字段或类型无效，原内容保留', 422, 'invalid_resume_source')
  if (record.activeSection !== undefined && (typeof record.activeSection !== 'string' || record.activeSection.length > 200) ||
    record.draggingProjectId !== undefined && record.draggingProjectId !== null && (typeof record.draggingProjectId !== 'string' || record.draggingProjectId.length > 200))
    throw new AppError('简历设备状态无效', 422, 'invalid_resume_source')
  const payload: Record<string, SyncValue> = { title: record.title, createdAt: record.createdAt, updatedAt: record.updatedAt }, blobs: SyncBlobReference[] = []
  for (const field of SYNC_RESUME_SECTION_FIELDS) {
    if (record[field] === undefined) continue
    checkJsonStructure(record[field])
    const value = SyncValueSchema.safeParse(field === 'basic' ? basic : record[field])
    if (!value.success) throw new AppError('简历分区包含非 JSON 数据', 422, 'invalid_resume_source')
    const bytes = new TextEncoder().encode(canonicalSyncJson(value.data))
    if (bytes.byteLength > MAX_EDITOR_STATE_BYTES) throw new AppError('模板简历分区过大（最多 10 MB）', 413, 'resume_editor_state_too_large')
    const reference = put(bytes, 'application/json')
    payload[field] = { $blob: reference.handle }; blobs.push(reference)
  }
  const content: SyncContent = { schema_version: 1, deleted: false, payload: SyncResumePayloadSchema.parse(payload), blobs: [] }
  content.blobs = syncSelectedFieldBlobs(payload, [{ ...content, blobs }])
  return { content, local: { githubKey: typeof githubKey === 'string' ? githubKey : '', activeSection: typeof record.activeSection === 'string' ? record.activeSection : 'basic',
    draggingProjectId: typeof record.draggingProjectId === 'string' ? record.draggingProjectId : null }, updatedAt: record.updatedAt }
}
export function decodeSyncResume(content: SyncContent, read: (reference: SyncBlobReference) => Uint8Array): Record<string, unknown> {
  const payload = SyncResumePayloadSchema.parse(content.payload), record: Record<string, unknown> = { title: payload.title, createdAt: payload.createdAt, updatedAt: payload.updatedAt }
  const selected = syncSelectedFieldBlobs(payload, [content])
  if (selected.length !== content.blobs.length || selected.some(reference => reference.media_type !== 'application/json' || reference.size > MAX_EDITOR_STATE_BYTES))
    throw new AppError('简历附件引用无效', 422, 'invalid_resume_source')
  for (const field of SYNC_RESUME_SECTION_FIELDS) {
    const entry = payload[field]; if (!entry) continue
    const reference = selected.find(value => value.handle === entry.$blob)!
    const bytes = read(reference)
    let value: unknown
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
    catch { throw new AppError('简历分区 JSON 无效', 422, 'invalid_resume_source') }
    checkJsonStructure(value)
    const parsed = SyncValueSchema.safeParse(value)
    if (!parsed.success) throw new AppError('简历分区 JSON 内容无效', 422, 'invalid_resume_source')
    record[field] = parsed.data
  }
  if (!object(record.basic) || Object.hasOwn(record.basic, 'githubKey')) throw new AppError('同步简历的基本信息含禁止字段或类型无效', 422, 'invalid_resume_source')
  if (!SyncResumeBasicSchema.safeParse(record.basic).success) throw new AppError('同步简历基本信息字段或类型无效', 422, 'invalid_resume_source')
  return record
}
