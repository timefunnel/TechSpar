import { createHash } from 'node:crypto';
import { SyncBlobReferenceSchema, SyncPersonalMessageSchema } from '@techspar/contracts';
import { AppError, assertJsonStructure, canonicalSyncJson, type AgentMessage } from '@techspar/core';
const legacyMessageSchema = SyncPersonalMessageSchema.partial({ message_id: true, parent_message_id: true });
export function personalDigest(value: Parameters<typeof canonicalSyncJson>[0]): string { return createHash('sha256').update(canonicalSyncJson(value)).digest('hex'); }
function uuid(value: string): string { return `${value.slice(0, 8)}-${value.slice(8, 12)}-8${value.slice(13, 16)}-a${value.slice(17, 20)}-${value.slice(20, 32)}`; }
export function legacyPersonalId(kind: 'document' | 'conversation', id: string): string {
  const compact = id.replaceAll('-', '').toLowerCase();
  if (/^[0-9a-f]{32}$/.test(compact)) {
    const candidate = `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
    if (SyncBlobReferenceSchema.shape.handle.safeParse(candidate).success)
      return candidate;
  }
  return uuid(personalDigest(['personal-identity-v1', kind, id]));
}
export function personalMessageIdentity(message: AgentMessage): string { return personalDigest([message.role, message.content, message.parent_message_id ?? null]); }
/** Migration and legacy reads share one deterministic, content/parent-based message identity rule. */
export function personalMessages(conversationId: string, value: unknown, legacy: boolean, documentId: (id: string) => string = id => id): AgentMessage[] {
  assertJsonStructure(value);
  const parsed = legacyMessageSchema.array().safeParse(value);
  if (!parsed.success)
    throw new AppError('个人对话消息结构无效，原记录保留', 409, 'invalid_personal_messages');
  const seen = new Set<string>(), result: AgentMessage[] = [];
  for (const [index, raw] of parsed.data.entries()) {
    const parent = result.at(-1)?.message_id ?? null;
    if (!legacy && (!raw.message_id || raw.parent_message_id === undefined))
      throw new AppError('已激活消息缺少稳定身份，旧 writer 已停止', 409, 'personal_message_identity_required');
    if (raw.parent_message_id !== undefined && raw.parent_message_id !== parent)
      throw new AppError('个人消息父节点不一致，原记录保留', 409, 'invalid_personal_messages');
    const messageId = raw.message_id ?? uuid(personalDigest(['personal-message-v1', legacyPersonalId('conversation', conversationId), index, raw.role, raw.content, parent]));
    if (seen.has(messageId))
      throw new AppError('个人消息身份重复，原记录保留', 409, 'invalid_personal_messages');
    seen.add(messageId);
    result.push({ ...raw, message_id: messageId, parent_message_id: parent, ...(raw.sources ? { sources: raw.sources.map(source => ({ ...source, document_id: documentId(source.document_id) })) } : {}) });
  }
  return result;
}
export function readPersonalMessages(id: string, content: string, legacy: boolean): AgentMessage[] {
  let value: unknown;
  try {
    value = JSON.parse(content);
  }
  catch {
    throw new AppError('个人对话 JSON 损坏，原记录保留', 409, 'invalid_personal_messages');
  }
  return personalMessages(id, value, legacy);
}
