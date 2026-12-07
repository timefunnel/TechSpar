import type { Database } from 'bun:sqlite';
import { SyncAccountIdSchema, SyncContentSchema, SyncPersonalConversationPayloadSchema, SyncPersonalDocumentPayloadSchema, type SyncBlobReference } from '@techspar/contracts';
import { AppError, canonicalSyncJson, decodePersonalConversation, encodePersonalDocument, personalDocumentHeader, type PersonalArchiveSnapshot } from '@techspar/core';
import { legacyPersonalId, personalMessages, readPersonalMessages } from './personal-source-model.ts';
import { readCommittedPersonalSource, type PersonalSourceKind, type PersonalDocumentRow, type PersonalConversationRow } from './personal-source-repository.ts';
export const personalTables = { personal_document: { table: 'personal_documents', key: 'document_id', fields: ['document_id', 'user_id', 'filename', 'stored_name', 'extension', 'size_bytes', 'status', 'chunk_count', 'error', 'created_at', 'updated_at'] },
  personal_conversation: { table: 'personal_conversations', key: 'conversation_id', fields: ['conversation_id', 'user_id', 'title', 'messages', 'created_at', 'updated_at'] } } as const;
const exists = (db: Database, table: string) => Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
function fail(message: string, code = 'invalid_archive_personal'): never { throw new AppError(message, 400, code); }
function fields(db: Database, table: string, expected: readonly string[]): void { const actual = db.query<{
  name: string;
}, [
]>(`PRAGMA table_info(${table})`).all().map(row => row.name); if (actual.length !== expected.length || actual.some(field => !expected.includes(field)))
  fail('归档个人资料字段无法识别，请升级后导入', 'archive_upgrade_required'); }
function* rows<T>(db: Database, sql: string, ...args: string[]): Iterable<T> { const statement = db.prepare<T, string[]>(sql); try {
  yield* statement.iterate(...args);
}
finally {
  statement.finalize();
} }
/** Validates portable/live source snapshots and legacy SQL plus original files before any import writes. */
export function personalArchiveSnapshot(db: Database, readBlob: (owner: string, ref: SyncBlobReference) => Uint8Array, expectedOwner?: string, files: ReadonlyMap<string, Uint8Array> = new Map()): Map<string, PersonalArchiveSnapshot> {
  const result = new Map<string, PersonalArchiveSnapshot>(), portable = exists(db, 'personal_archive_sources'), live = exists(db, 'personal_source_state');
  if (portable && live)
    fail('个人归档混装了不同源格式');
  const owner = (id: string) => { SyncAccountIdSchema.parse(id); if (expectedOwner && id !== expectedOwner)
    fail('个人归档包含其他账户', 'archive_account_mismatch'); if (!result.has(id))
    result.set(id, { documents: [], conversations: [] }); return result.get(id)!; };
  if (portable) {
    fields(db, 'personal_archive_sources', ['user_id', 'entity_type', 'entity_id', 'content']);
    fields(db, 'personal_archive_state', ['user_id', 'schema_version']);
    for (const row of rows<{
      user_id: string;
      schema_version: number;
    }>(db, 'SELECT * FROM personal_archive_state')) {
      if (row.schema_version !== 1)
        fail('个人归档源版本无法识别', 'archive_upgrade_required');
      owner(row.user_id);
    }
  }
  if (live) {
    if (!exists(db, 'source_migrations') || !db.query("SELECT 1 FROM source_migrations WHERE module='personal_agent' AND schema_version=1").get())
      fail('个人资料 staging 尚未激活，不能导入');
    fields(db, 'personal_source_state', ['user_id', 'entity_type', 'entity_id', 'reference', 'revision']);
  }
  const consumed = new Set<string>();
  for (const [type, definition] of Object.entries(personalTables) as Array<[
    PersonalSourceKind,
    typeof personalTables[PersonalSourceKind]
  ]>) {
    if (!exists(db, definition.table)) {
      if (portable || live)
        fail('个人归档源缺少业务表');
      continue;
    }
    fields(db, definition.table, definition.fields);
    for (const row of rows<PersonalDocumentRow | PersonalConversationRow>(db, `SELECT * FROM ${definition.table} ORDER BY user_id,${definition.key}`)) {
      const snapshot = owner(row.user_id), id = type === 'personal_document' ? (row as PersonalDocumentRow).document_id : (row as PersonalConversationRow).conversation_id;
      let content;
      if (live)
        content = readCommittedPersonalSource(db, type, row.user_id, id, ref => readBlob(row.user_id, ref))!;
      if (portable) {
        if (!db.query('SELECT 1 FROM personal_archive_state WHERE user_id=? AND schema_version=1').get(row.user_id))
          fail('个人归档缺少账户源清单');
        const source = db.query<{
          content: string;
        }, [
          string,
          string,
          string
        ]>('SELECT content FROM personal_archive_sources WHERE user_id=? AND entity_type=? AND entity_id=?').get(row.user_id, type, id);
        if (!source)
          fail('个人归档业务记录缺少源版本');
        content = SyncContentSchema.parse(JSON.parse(source.content));
        if (content.deleted)
          fail('个人归档不能将墓碑作为活动源');
      }
      if (type === 'personal_document') {
        const doc = row as PersonalDocumentRow;
        if (content) {
          const { file: _pointer, ...header } = personalDocumentHeader(content), bytes = readBlob(row.user_id, content.blobs[0]!);
          if (doc.filename !== header.filename || doc.extension !== header.extension || doc.size_bytes !== header.size_bytes || doc.created_at !== header.created_at || doc.updated_at !== header.updated_at || doc.stored_name !== content.blobs[0]!.handle)
            fail('归档个人文档 SQL 与源元数据不一致');
          snapshot.documents.push({ id, header, bytes });
        }
        else {
          if (!doc.stored_name || doc.stored_name === '.' || doc.stored_name === '..' || /[\/\\\u0000-\u001f\u007f]/.test(doc.stored_name))
            fail('旧归档个人原件路径无效');
          const file = `library/${doc.stored_name}`, bytes = files.get(file);
          if (!bytes)
            fail('旧归档个人文档缺少原件');
          if (consumed.has(file))
            fail('旧归档个人文档共用原件身份');
          consumed.add(file);
          const header = SyncPersonalDocumentPayloadSchema.omit({ file: true }).parse({ filename: doc.filename, extension: doc.extension, size_bytes: doc.size_bytes, created_at: doc.created_at ?? '', updated_at: doc.updated_at ?? '' });
          encodePersonalDocument(header, bytes, () => ({ handle: crypto.randomUUID(), hash: '0'.repeat(64), size: bytes.length, media_type: 'application/octet-stream' }));
          snapshot.documents.push({ id: legacyPersonalId('document', id), header, bytes });
        }
      }
      else {
        const conversation = row as PersonalConversationRow;
        if (content) {
          const { payload: { checkpoint: _pointer, ...header }, checkpoint } = decodePersonalConversation(content, ref => readBlob(row.user_id, ref));
          if (!Buffer.from(canonicalSyncJson(checkpoint)).equals(Buffer.from(readBlob(row.user_id, content.blobs[0]!))))
            fail('归档个人对话 checkpoint 编码与源不一致');
          if (conversation.title !== header.title || conversation.created_at !== header.created_at || conversation.updated_at !== header.updated_at || canonicalSyncJson(readPersonalMessages(id, conversation.messages, false)) !== canonicalSyncJson(checkpoint.messages))
            fail('归档个人对话 SQL 与 checkpoint 不一致');
          snapshot.conversations.push({ id, header, messages: checkpoint.messages });
        }
        else {
          let parsed: unknown;
          try {
            parsed = JSON.parse(conversation.messages);
          }
          catch {
            fail('旧归档个人对话 JSON 损坏');
          }
          snapshot.conversations.push({ id: legacyPersonalId('conversation', id), header: SyncPersonalConversationPayloadSchema.omit({ checkpoint: true }).parse({ title: conversation.title, created_at: conversation.created_at ?? '', updated_at: conversation.updated_at ?? '' }), messages: personalMessages(id, parsed, true, id => legacyPersonalId('document', id)) });
        }
      }
    }
  }
  if (portable || live) {
    const table = portable ? 'personal_archive_sources' : 'personal_source_state';
    let count = 0;
    for (const row of rows<{
      user_id: string;
      entity_type: string;
    }>(db, `SELECT user_id,entity_type FROM ${table}`)) {
      owner(row.user_id);
      if (!Object.hasOwn(personalTables, row.entity_type))
        fail('个人归档含未知源种类');
      count++;
    }
    if (count !== [...result.values()].reduce((sum, value) => sum + value.documents.length + value.conversations.length, 0))
      fail('个人归档存在没有业务记录的源');
  }
  for (const path of files.keys())
    if (path === 'library' || path.startsWith('library/')) {
      if (portable || live)
        fail('归档同时含个人原件源与旧资料库文件', 'archive_source_mismatch');
      if (!consumed.has(path))
        fail('旧归档有未归属的个人原件，未导入');
    }
  for (const value of result.values())
    if (new Set(value.documents.map(doc => doc.id)).size !== value.documents.length || new Set(value.conversations.map(conversation => conversation.id)).size !== value.conversations.length)
      fail('归档个人实体规范化身份重复');
  return result;
}
