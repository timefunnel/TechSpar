import { SyncContentSchema, SyncPersonalConversationCheckpointSchema, SyncPersonalConversationPayloadSchema, SyncPersonalDocumentPayloadSchema, type SyncBlobReference, type SyncContent, type SyncPersonalConversationCheckpoint, type SyncPersonalConversationPayload, type SyncPersonalDocumentPayload } from '@techspar/contracts';
import { AppError } from '../kernel/errors.ts';
import { assertJsonStructure } from '../kernel/json-structure.ts';
import { canonicalSyncJson } from '../sync/model.ts';
export const MAX_PERSONAL_CONVERSATION_BYTES = 50 * 1024 * 1024;
export function personalDocumentHeader(content: SyncContent): SyncPersonalDocumentPayload {
  const value = SyncContentSchema.parse(content), header = SyncPersonalDocumentPayloadSchema.parse(value.payload), ref = value.blobs[0];
  const suffix = header.filename.slice(header.filename.lastIndexOf('.')).toLowerCase();
  if (value.deleted || value.blobs.length !== 1 || !ref || ref.handle !== header.file.$blob || ref.size !== header.size_bytes || ref.media_type !== 'application/octet-stream' || suffix !== header.extension)
    throw new AppError('个人文档元数据或附件引用不一致，原材料保留', 422, 'invalid_personal_document_source');
  return header;
}
export function encodePersonalDocument(header: Omit<SyncPersonalDocumentPayload, 'file'>, bytes: Uint8Array, put: (bytes: Uint8Array, media: string) => SyncBlobReference): SyncContent {
  if (bytes.byteLength !== header.size_bytes)
    throw new AppError('个人文档字节数与元数据不一致', 422, 'invalid_personal_document_source');
  SyncPersonalDocumentPayloadSchema.omit({ file: true }).parse(header);
  const reference = put(bytes, 'application/octet-stream');
  const value: SyncContent = { schema_version: 1, deleted: false, payload: { ...header, file: { $blob: reference.handle } }, blobs: [reference] };
  personalDocumentHeader(value);
  return value;
}
export function encodePersonalConversation(header: Omit<SyncPersonalConversationPayload, 'checkpoint'>, checkpoint: unknown, put: (bytes: Uint8Array, media: string) => SyncBlobReference): SyncContent {
  assertJsonStructure(checkpoint);
  const parsed = SyncPersonalConversationCheckpointSchema.parse(checkpoint), bytes = new TextEncoder().encode(canonicalSyncJson(parsed));
  if (bytes.byteLength > MAX_PERSONAL_CONVERSATION_BYTES)
    throw new AppError('个人对话 checkpoint 超过 50 MB，原消息保留', 413, 'personal_conversation_too_large');
  const reference = put(bytes, 'application/json'), payload = SyncPersonalConversationPayloadSchema.parse({ ...header, checkpoint: { $blob: reference.handle } });
  if (reference.media_type !== 'application/json' || reference.size !== bytes.byteLength)
    throw new AppError('个人对话 checkpoint 附件无效', 422, 'invalid_personal_conversation_source');
  return { schema_version: 1, deleted: false, payload, blobs: [reference] };
}
export function decodePersonalConversation(content: SyncContent, read: (reference: SyncBlobReference) => Uint8Array): {
  payload: SyncPersonalConversationPayload;
  checkpoint: SyncPersonalConversationCheckpoint;
} {
  const value = SyncContentSchema.parse(content), payload = SyncPersonalConversationPayloadSchema.parse(value.payload), ref = value.blobs[0];
  if (value.deleted || value.blobs.length !== 1 || !ref || ref.handle !== payload.checkpoint.$blob || ref.media_type !== 'application/json' || ref.size > MAX_PERSONAL_CONVERSATION_BYTES)
    throw new AppError('个人对话 checkpoint 附件引用无效', 422, 'invalid_personal_conversation_source');
  const bytes = read(ref);
  if (bytes.byteLength !== ref.size)
    throw new AppError('个人对话 checkpoint 字节数不一致', 422, 'invalid_personal_conversation_source');
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  }
  catch {
    throw new AppError('个人对话 checkpoint UTF-8 或 JSON 无效，原材料保留', 422, 'invalid_personal_conversation_source');
  }
  assertJsonStructure(parsed);
  return { payload, checkpoint: SyncPersonalConversationCheckpointSchema.parse(parsed) };
}
