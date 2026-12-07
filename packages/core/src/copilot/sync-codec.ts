import { SyncContentSchema, SyncCopilotPrepCheckpointSchema, SyncCopilotPrepPayloadSchema, SyncCopilotSessionCheckpointSchema, SyncCopilotSessionPayloadSchema,
  type SyncBlobReference, type SyncContent, type SyncValue, type SyncCopilotPrepCheckpoint, type SyncCopilotPrepPayload, type SyncCopilotSessionCheckpoint, type SyncCopilotSessionPayload } from '@techspar/contracts'
import { AppError } from '../kernel/errors.ts'
import { assertJsonStructure } from '../kernel/json-structure.ts'
import { canonicalSyncJson } from '../sync/model.ts'
import { validateCopilotPrepResult } from './prep-output.ts'
import { validateHrProfile, validateMonitor } from './realtime-output.ts'

export const MAX_COPILOT_CHECKPOINT_BYTES = 50 * 1024 * 1024
const forbidden = new Set(['apikey', 'githubkey', 'accesstoken', 'refreshtoken', 'privatekey', 'password', 'clientsecret', 'jwtsecret', 'authorization', 'cookie', 'token', 'proxy', 'audiopath', 'recordingpath', 'filepath', 'viewmarker', 'duereviews', 'pendingmemory', 'drillappliedattempts'])
function safeJson(value: unknown): void {
  assertJsonStructure(value)
  const pending: unknown[] = [value]
  while (pending.length) {
    const item = pending.pop()
    if (Array.isArray(item)) for (const child of item) pending.push(child)
    else if (item && typeof item === 'object') for (const [key, child] of Object.entries(item)) {
      if (forbidden.has(key.replace(/[^a-z0-9]/gi, '').toLowerCase()) || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new AppError('Copilot 原材料含凭据、本机状态或设备路径，原件保留', 422, 'copilot_source_private_field')
      pending.push(child)
    }
  }
}
function prepCheckpoint(value: unknown): SyncCopilotPrepCheckpoint {
  safeJson(value)
  const parsed = SyncCopilotPrepCheckpointSchema.parse(value)
  if (parsed.result) {
    if (parsed.result.jd_text !== parsed.jd_text) throw new AppError('Copilot 原岗位输入与准备成果不一致', 422, 'invalid_copilot_source')
    validateCopilotPrepResult(parsed.result)
  }
  return parsed
}
function sessionCheckpoint(value: unknown): SyncCopilotSessionCheckpoint {
  safeJson(value)
  const parsed = SyncCopilotSessionCheckpointSchema.parse(value)
  for (const output of parsed.outputs) {
    if (output.kind === 'hr_profile') validateHrProfile(output.data)
    if (output.kind === 'monitor') validateMonitor(output.data)
  }
  return parsed
}
function encode(payload: Record<string, SyncValue>, checkpoint: SyncCopilotPrepCheckpoint | SyncCopilotSessionCheckpoint, put: (bytes: Uint8Array, media: string) => SyncBlobReference): SyncContent {
  const bytes = new TextEncoder().encode(canonicalSyncJson(checkpoint))
  if (bytes.byteLength > MAX_COPILOT_CHECKPOINT_BYTES) throw new AppError('Copilot checkpoint 超过 50 MiB，原内容保留', 413, 'copilot_source_too_large')
  const ref = put(bytes, 'application/json')
  if (ref.size !== bytes.byteLength || ref.media_type !== 'application/json') throw new AppError('Copilot checkpoint 附件发布无效', 422, 'invalid_copilot_source')
  return { schema_version: 1, deleted: false, payload: { ...payload, checkpoint: { $blob: ref.handle } }, blobs: [ref] }
}
function readCheckpoint(content: SyncContent, handle: string, read: (reference: SyncBlobReference) => Uint8Array): unknown {
  SyncContentSchema.parse(content)
  const ref = content.blobs[0]
  if (content.deleted || content.blobs.length !== 1 || !ref || ref.handle !== handle || ref.media_type !== 'application/json' || ref.size > MAX_COPILOT_CHECKPOINT_BYTES) throw new AppError('Copilot checkpoint 附件引用无效', 422, 'invalid_copilot_source')
  const bytes = read(ref)
  if (bytes.byteLength !== ref.size) throw new AppError('Copilot checkpoint 字节数不一致', 422, 'invalid_copilot_source')
  let parsed: unknown
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { throw new AppError('Copilot checkpoint UTF-8 或 JSON 无效，原件保留', 422, 'invalid_copilot_source') }
  return parsed
}
export function encodeCopilotPrepSource(input: Omit<SyncCopilotPrepPayload, 'checkpoint'>, value: unknown, put: (bytes: Uint8Array, media: string) => SyncBlobReference): SyncContent {
  const payload = SyncCopilotPrepPayloadSchema.omit({ checkpoint: true }).parse(input), checkpoint = prepCheckpoint(value)
  if ((payload.status === 'done') !== (checkpoint.result !== null)) throw new AppError('Copilot 准备状态与已接受成果不一致', 422, 'invalid_copilot_source')
  return encode(payload, checkpoint, put)
}
export function decodeCopilotPrepSource(content: SyncContent, read: (reference: SyncBlobReference) => Uint8Array): { payload: SyncCopilotPrepPayload; checkpoint: SyncCopilotPrepCheckpoint } {
  const payload = SyncCopilotPrepPayloadSchema.parse(content.payload), checkpoint = prepCheckpoint(readCheckpoint(content, payload.checkpoint.$blob, read))
  if ((payload.status === 'done') !== (checkpoint.result !== null)) throw new AppError('Copilot 准备状态与已接受成果不一致', 422, 'invalid_copilot_source')
  return { payload, checkpoint }
}
export function encodeCopilotSessionSource(input: Omit<SyncCopilotSessionPayload, 'checkpoint'>, value: unknown, put: (bytes: Uint8Array, media: string) => SyncBlobReference): SyncContent {
  const payload = SyncCopilotSessionPayloadSchema.omit({ checkpoint: true }).parse(input), checkpoint = sessionCheckpoint(value)
  return encode(payload, checkpoint, put)
}
export function decodeCopilotSessionSource(content: SyncContent, read: (reference: SyncBlobReference) => Uint8Array): { payload: SyncCopilotSessionPayload; checkpoint: SyncCopilotSessionCheckpoint } {
  const payload = SyncCopilotSessionPayloadSchema.parse(content.payload), checkpoint = sessionCheckpoint(readCheckpoint(content, payload.checkpoint.$blob, read))
  return { payload, checkpoint }
}
