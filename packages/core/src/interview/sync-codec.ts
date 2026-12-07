import { SyncSessionCheckpointSchema, SyncSessionPayloadSchema, SyncValueSchema, type SyncBlobReference, type SyncContent, type SyncSessionCheckpoint, type SyncSessionPayload } from '@techspar/contracts'
import { AppError } from '../kernel/errors.ts'
import { assertJsonStructure } from '../kernel/json-structure.ts'
import { canonicalSyncJson } from '../sync/model.ts'

export const MAX_SESSION_CHECKPOINT_BYTES = 50 * 1024 * 1024
export function assertSessionCheckpointIdentity(id: string, checkpoint: SyncSessionCheckpoint): void {
  if (checkpoint.meta.resume_drill_plan && checkpoint.meta.resume_drill_plan.plan_id !== id) throw new AppError('会话与简历训练计划身份不一致', 422, 'invalid_session_source')
}
const forbidden = new Set(['apikey', 'githubkey', 'accesstoken', 'refreshtoken', 'privatekey', 'password', 'recordingpath', 'audiopath', 'filepath', 'proxy', 'clientsecret', 'jwtsecret', 'authorization', 'cookie', 'token'])
function validateCheckpoint(value: unknown): SyncSessionCheckpoint {
  assertJsonStructure(value)
  const json = SyncValueSchema.safeParse(value)
  if (!json.success) throw new AppError('会话 checkpoint 含非 JSON 数据，原材料保留', 422, 'invalid_session_source')
  const pending: unknown[] = [json.data]
  while (pending.length) {
    const item = pending.pop()
    if (Array.isArray(item)) for (const child of item) pending.push(child)
    else if (item && typeof item === 'object') for (const [key, child] of Object.entries(item)) {
      if (forbidden.has(key.replace(/[_-]/g, '').toLowerCase())) throw new AppError('会话 checkpoint 含禁止同步的凭据或设备路径，原材料保留', 422, 'session_source_private_field')
      pending.push(child)
    }
  }
  const checkpoint = SyncSessionCheckpointSchema.safeParse(json.data)
  if (!checkpoint.success) throw new AppError('会话 checkpoint 字段、恢复状态或消息引用无效，原材料保留', 422, 'invalid_session_source')
  return checkpoint.data
}
export function encodeSessionSource(input: Omit<SyncSessionPayload, 'checkpoint'>, value: unknown, put: (bytes: Uint8Array, media: string) => SyncBlobReference): SyncContent {
  const header = SyncSessionPayloadSchema.omit({ checkpoint: true }).parse(input), checkpoint = validateCheckpoint(value)
  if (header.mode !== 'resume' && checkpoint.resume_state) throw new AppError('非简历面试含不适用的恢复状态', 422, 'invalid_session_source')
  const bytes = new TextEncoder().encode(canonicalSyncJson(checkpoint))
  if (bytes.byteLength > MAX_SESSION_CHECKPOINT_BYTES) throw new AppError('会话 checkpoint 超过 50 MB，原材料保留', 413, 'session_source_too_large')
  const reference = put(bytes, 'application/json')
  const payload = SyncSessionPayloadSchema.parse({ ...header, checkpoint: { $blob: reference.handle } })
  return { schema_version: 1, deleted: false, payload, blobs: [reference] }
}
export function decodeSessionSource(content: SyncContent, read: (reference: SyncBlobReference) => Uint8Array): { payload: SyncSessionPayload; checkpoint: SyncSessionCheckpoint } {
  const payload = SyncSessionPayloadSchema.parse(content.payload), ref = content.blobs[0]
  if (content.deleted || content.blobs.length !== 1 || !ref || ref.handle !== payload.checkpoint.$blob || ref.media_type !== 'application/json' || ref.size > MAX_SESSION_CHECKPOINT_BYTES)
    throw new AppError('会话 checkpoint 附件引用无效', 422, 'invalid_session_source')
  const bytes = read(ref)
  let value: unknown
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { throw new AppError('会话 checkpoint UTF-8 或 JSON 无效', 422, 'invalid_session_source') }
  const checkpoint = validateCheckpoint(value)
  if (payload.mode !== 'resume' && checkpoint.resume_state) throw new AppError('非简历面试含不适用的恢复状态', 422, 'invalid_session_source')
  return { payload, checkpoint }
}
