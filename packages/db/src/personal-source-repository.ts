import { createHash } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { SYNC_MAX_OPERATIONS, SyncBlobReferenceSchema, SyncContentSchema, SyncEntityKeySchema, SyncAccountIdSchema, SyncPersonalDocumentPayloadSchema, SyncPersonalConversationPayloadSchema, type SyncBlobReference, type SyncContent } from '@techspar/contracts';
import { AppError, canonicalSyncJson, decodePersonalConversation, encodePersonalConversation, encodePersonalDocument, personalDocumentHeader, sameSyncContent, type PersonalArchiveSnapshot, type PersonalDocument, type PersonalDocumentStore, type SourceUnitOfWork } from '@techspar/core';
import { initializePersonalSchema } from './personal-agent-repository.ts';
import { legacyPersonalId, personalDigest, personalMessages, readPersonalMessages } from './personal-source-model.ts';
import type { BunSyncBlobRepository } from './sync-blob-repository.ts';
import type { SyncSourceAdapter } from './sync-repository.ts';
export type PersonalSourceKind = 'personal_document' | 'personal_conversation';
type Kind = PersonalSourceKind;
type State = {
  reference: string;
  revision: number;
};
export type PersonalDocumentRow = PersonalDocument & {
  user_id: string;
  stored_name: string;
};
export type PersonalConversationRow = {
  conversation_id: string;
  user_id: string;
  title: string;
  messages: string;
  created_at: string;
  updated_at: string;
};
type DocRow = PersonalDocumentRow;
type ConversationRow = PersonalConversationRow;
const tables = { personal_document: ['personal_documents', 'document_id'], personal_conversation: ['personal_conversations', 'conversation_id'] } as const;
export type PreparedPersonalSqlAccount = {
  accountId: string;
  documents: Array<{
    id: string;
    sourceId: string;
    storedName: string;
    size: number;
    hash: string;
  }>;
  conversations: Array<{
    id: string;
    sourceId: string;
    hash: string;
  }>;
};
export interface PersonalSourceHooks {
  readonly storageByteLimit: number;
  mutate<T>(type: Kind, user: string, id: string, action: () => T, storedName?: string): T;
  local<T>(user: string, action: () => T): T;
  projection<T>(input: {
    documentId: string;
    userId: string;
    expectedSourceHash?: string;
    indexGeneration?: number;
    signature?: string;
  }, action: () => T): T;
  document(row: DocRow): PersonalDocument;
  indexState(user: string, id: string): {
    sourceHash: string;
    generation: number;
  } | undefined;
  conversationHash(user: string, id: string): string;
}
function fail(message: string, code = 'invalid_personal_source', status = 409): never { throw new AppError(message, status, code); }
const rawHash = (value: SyncContent) => personalDigest(value);
/** Portable exports and ordinary reads verify the same authoritative SQL against its committed transport bytes. */
export function readCommittedPersonalSource(database: Database, type: Kind, user: string, id: string, read: (ref: SyncBlobReference) => Uint8Array): SyncContent | null {
  const [table, key] = tables[type], row = database.query<DocRow | ConversationRow, [
    string,
    string
  ]>(`SELECT * FROM ${table} WHERE user_id=? AND ${key}=?`).get(user, id);
  if (!row)
    return null;
  const state = database.query<State, [
    string,
    string,
    string
  ]>('SELECT reference,revision FROM personal_source_state WHERE user_id=? AND entity_type=? AND entity_id=?').get(user, type, id);
  if (!state)
    fail('个人资料缺少已提交附件版本，旧 writer 已停止');
  const ref = SyncBlobReferenceSchema.parse(JSON.parse(state.reference));
  if (type === 'personal_document') {
    const p = row as DocRow;
    if (p.stored_name !== ref.handle)
      fail('文档原件引用与已提交版本不一致');
    return encodePersonalDocument({ filename: p.filename, extension: p.extension as Parameters<typeof encodePersonalDocument>[0]['extension'], size_bytes: p.size_bytes, created_at: p.created_at, updated_at: p.updated_at }, read(ref), () => ref);
  }
  const p = row as ConversationRow;
  return encodePersonalConversation({ title: p.title, created_at: p.created_at, updated_at: p.updated_at }, { messages: readPersonalMessages(id, p.messages, false) }, (data, media) => {
    const stored = read(ref);
    if (data.byteLength !== ref.size || media !== ref.media_type || !Buffer.from(data).equals(Buffer.from(stored)))
      fail('个人对话 SQL 与 checkpoint 不一致，写入已停止');
    return ref;
  });
}
/** Business SQL is the only mutable source. Blob references describe its immutable transport versions. */
export class BunPersonalSourceRepository implements PersonalSourceHooks, PersonalDocumentStore {
  get storageByteLimit(): number { return this.blobs.storageByteLimit; }
  readonly sources: readonly SyncSourceAdapter[];
  constructor(readonly database: Database, private readonly blobs: BunSyncBlobRepository, private readonly unitOfWork: SourceUnitOfWork, private readonly authorize: (user: string) => boolean, private readonly paused: (user: string) => boolean) {
    initializePersonalSchema(database);
    database.exec(`CREATE TABLE IF NOT EXISTS personal_source_state(user_id TEXT NOT NULL,entity_type TEXT NOT NULL,entity_id TEXT NOT NULL,reference TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(user_id,entity_type,entity_id));
   CREATE TABLE IF NOT EXISTS personal_upload_staging(user_id TEXT NOT NULL,stored_name TEXT NOT NULL,reference TEXT NOT NULL,PRIMARY KEY(user_id,stored_name));
   CREATE TABLE IF NOT EXISTS personal_index_generations(user_id TEXT NOT NULL,document_id TEXT NOT NULL,generation INTEGER NOT NULL,PRIMARY KEY(user_id,document_id));
   CREATE TABLE IF NOT EXISTS personal_index_state(user_id TEXT NOT NULL,document_id TEXT NOT NULL,signature TEXT NOT NULL,PRIMARY KEY(user_id,document_id));
   CREATE TABLE IF NOT EXISTS personal_source_staging(user_id TEXT NOT NULL,entity_type TEXT NOT NULL,entity_id TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(user_id,entity_type,entity_id));
   CREATE TABLE IF NOT EXISTS source_migrations(module TEXT PRIMARY KEY,schema_version INTEGER NOT NULL,manifest TEXT NOT NULL,backup_path TEXT NOT NULL,activated_at TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS personal_source_write_gate(id INTEGER PRIMARY KEY CHECK(id=1),depth INTEGER NOT NULL CHECK(depth>=0));INSERT OR IGNORE INTO personal_source_write_gate VALUES (1,0);`);
    this.installGate();
    this.sources = (Object.keys(tables) as Kind[]).map(type => ({ type,
      read: (_db, user, id) => this.active() ? this.readSource(type, user, id) : null,
      list: (_db, user) => this.active() ? this.listSources(type, user) : [],
      validate: (content, id) => { SyncEntityKeySchema.parse({ type, id }); SyncContentSchema.parse(content); if (!content.deleted) {
        if (type === 'personal_document')
          personalDocumentHeader(content);
        else
          SyncPersonalConversationPayloadSchema.parse(content.payload);
      } },
      validateContent: (_db, user, _id, content) => { if (!content.deleted) {
        if (type === 'personal_document') {
          personalDocumentHeader(content);
          this.blobs.read(user, content.blobs[0]!);
        }
        else
          decodePersonalConversation(content, ref => this.blobs.read(user, ref));
      } },
      write: (_db, user, id, content) => { this.requireActive(); this.rowsWrite(() => this.apply(type, user, id, content)); },
    }));
  }
  installGate(): void {
    for (const table of ['personal_documents', 'personal_conversations'])
      for (const operation of ['INSERT', 'UPDATE', 'DELETE'])
        this.database.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_source_${operation.toLowerCase()} BEFORE ${operation} ON ${table}
   WHEN EXISTS(SELECT 1 FROM source_migrations WHERE module='personal_agent') AND NOT EXISTS(SELECT 1 FROM personal_source_write_gate WHERE id=1 AND depth>0)
   BEGIN SELECT RAISE(ABORT,'personal_source_write_required');END;`);
  }
  prepareLegacy(accounts: readonly string[], database = this.database): PreparedPersonalSqlAccount[] {
    const output = accounts.map(accountId => ({ accountId, documents: [], conversations: [] } as PreparedPersonalSqlAccount)), byUser = new Map(output.map(account => [account.accountId, account]));
    for (const type of Object.keys(tables) as Kind[]) {
      const [table, key] = tables[type], statement = database.prepare<DocRow | ConversationRow, [
      ]>(`SELECT * FROM ${table} ORDER BY user_id,${key}`), ids = new Set<string>();
      try {
        for (const row of statement.iterate()) {
          const account = byUser.get(row.user_id);
          if (!account)
            fail('旧个人资料缺少已确认账户归属', 'source_migration_account_mapping_required');
          SyncAccountIdSchema.parse(row.user_id);
          const expected = type === 'personal_document' ? ['document_id', 'user_id', 'filename', 'stored_name', 'extension', 'size_bytes', 'status', 'chunk_count', 'error', 'created_at', 'updated_at'] : ['conversation_id', 'user_id', 'title', 'messages', 'created_at', 'updated_at'];
          if (Object.keys(row).some(field => !expected.includes(field)))
            fail('个人资料 SQL 含未识别字段，原记录保留', 'source_migration_unknown_field');
          const id = type === 'personal_document' ? (row as DocRow).document_id : (row as ConversationRow).conversation_id, sourceId = legacyPersonalId(type === 'personal_document' ? 'document' : 'conversation', id);
          if (ids.has(`${row.user_id}/${sourceId}`))
            fail('旧个人资料规范化身份重复，原记录保留', 'source_migration_identity_conflict');
          ids.add(`${row.user_id}/${sourceId}`);
          if (type === 'personal_document') {
            const p = row as DocRow;
            const metadata = SyncPersonalDocumentPayloadSchema.omit({ file: true }).parse({ filename: p.filename, extension: p.extension, size_bytes: p.size_bytes, created_at: p.created_at ?? '', updated_at: p.updated_at ?? '' });
            if (!p.stored_name || /[\/\\\u0000-\u001f\u007f]/.test(p.stored_name) || p.stored_name === '.' || p.stored_name === '..' || metadata.filename.slice(metadata.filename.lastIndexOf('.')).toLowerCase() !== p.extension)
              fail('旧个人文档原件路径或扩展名无效', 'source_migration_invalid_path');
            if (!['indexing', 'needs_reindex', 'ready', 'error'].includes(p.status) || !Number.isSafeInteger(p.chunk_count) || p.chunk_count < 0 || p.error !== null && typeof p.error !== 'string')
              fail('旧个人文档索引状态无效', 'source_migration_unknown_field');
            account.documents.push({ id, sourceId, storedName: p.stored_name, size: p.size_bytes, hash: personalDigest(row as unknown as Parameters<typeof personalDigest>[0]) });
          }
          else {
            const p = row as ConversationRow;
            SyncPersonalConversationPayloadSchema.omit({ checkpoint: true }).parse({ title: p.title, created_at: p.created_at ?? '', updated_at: p.updated_at ?? '' });
            let parsed: unknown;
            try {
              parsed = JSON.parse(p.messages);
            }
            catch {
              fail('旧个人对话 JSON 损坏，原记录保留', 'invalid_personal_messages');
            }
            personalMessages(id, parsed, true, id => legacyPersonalId('document', id));
            account.conversations.push({ id, sourceId, hash: personalDigest(row as unknown as Parameters<typeof personalDigest>[0]) });
          }
        }
      }
      finally {
        statement.finalize();
      }
    }
    return output;
  }
  stageLegacyDocument(account: string, source: PreparedPersonalSqlAccount['documents'][number], bytes: Uint8Array, snapshot: Database, guard: () => void): void {
    guard();
    const row = snapshot.query<DocRow, [
      string,
      string
    ]>('SELECT * FROM personal_documents WHERE user_id=? AND document_id=?').get(account, source.id);
    if (!row || personalDigest(row as unknown as Parameters<typeof personalDigest>[0]) !== source.hash)
      fail('个人文档数据库备份与清单不一致', 'source_backup_invalid');
    const content = encodePersonalDocument({ filename: row.filename, extension: row.extension as Parameters<typeof encodePersonalDocument>[0]['extension'], size_bytes: row.size_bytes, created_at: row.created_at ?? '', updated_at: row.updated_at ?? '' }, bytes, (data, media) => this.blobs.putUnpublished(account, data, media, guard));
    this.database.query('INSERT INTO personal_source_staging VALUES (?,?,?,?)').run(account, 'personal_document', source.sourceId, canonicalSyncJson(content));
    guard();
  }
  stageLegacyConversation(account: string, source: PreparedPersonalSqlAccount['conversations'][number], snapshot: Database, guard: () => void): void {
    guard();
    const row = snapshot.query<ConversationRow, [
      string,
      string
    ]>('SELECT * FROM personal_conversations WHERE user_id=? AND conversation_id=?').get(account, source.id);
    if (!row || personalDigest(row as unknown as Parameters<typeof personalDigest>[0]) !== source.hash)
      fail('个人对话数据库备份与清单不一致', 'source_backup_invalid');
    const messages = personalMessages(source.id, JSON.parse(row.messages), true, id => legacyPersonalId('document', id)), content = encodePersonalConversation({ title: row.title, created_at: row.created_at ?? '', updated_at: row.updated_at ?? '' }, { messages }, (data, media) => this.blobs.putUnpublished(account, data, media, guard));
    this.database.query('INSERT INTO personal_source_staging VALUES (?,?,?,?)').run(account, 'personal_conversation', source.sourceId, canonicalSyncJson(content));
    guard();
  }
  activateLegacy(sources: readonly PreparedPersonalSqlAccount[], guard: () => void, originalHashes: ReadonlyMap<string, string>): void {
    guard();
    if (canonicalSyncJson(this.prepareLegacy(sources.map(source => source.accountId))) !== canonicalSyncJson(sources.map(({ accountId, documents, conversations }) => ({ accountId, documents, conversations }))))
      fail('旧个人资料 writer 修改了记录，staging 保留', 'source_migration_writer_active');
    const staged = this.database.query<{
      user_id: string;
      entity_type: Kind;
      entity_id: string;
      content: string;
    }, [
    ]>('SELECT * FROM personal_source_staging ORDER BY user_id,entity_type,entity_id').all();
    const keys = new Set(sources.flatMap(source => [...source.documents.map(doc => `${source.accountId}/personal_document/${doc.sourceId}`), ...source.conversations.map(conversation => `${source.accountId}/personal_conversation/${conversation.sourceId}`)]));
    if (staged.length !== keys.size || staged.some(row => !keys.has(`${row.user_id}/${row.entity_type}/${row.entity_id}`)))
      fail('个人资料 staging 缺项或含未知实体', 'source_migration_incomplete');
    for (const row of staged) {
      const account = sources.find(source => source.accountId === row.user_id)!, content = SyncContentSchema.parse(JSON.parse(row.content));
      if (content.deleted)
        fail('迁移 staging 不能删除旧个人资料');
      let expected: SyncContent;
      if (row.entity_type === 'personal_document') {
        const source = account.documents.find(document => document.sourceId === row.entity_id)!, raw = this.row('personal_document', row.user_id, source.id) as DocRow, reference = content.blobs[0];
        if (!reference || reference.hash !== originalHashes.get(`${row.user_id}/${row.entity_id}`))
          fail('个人文档 staging 原件 hash 与迁移清单不一致', 'source_backup_invalid');
        expected = encodePersonalDocument({ filename: raw.filename, extension: raw.extension as Parameters<typeof encodePersonalDocument>[0]['extension'], size_bytes: raw.size_bytes, created_at: raw.created_at ?? '', updated_at: raw.updated_at ?? '' }, this.blobs.read(row.user_id, reference), () => reference);
      }
      else {
        const source = account.conversations.find(conversation => conversation.sourceId === row.entity_id)!, raw = this.row('personal_conversation', row.user_id, source.id) as ConversationRow;
        const messages = personalMessages(source.id, JSON.parse(raw.messages), true, id => legacyPersonalId('document', id));
        expected = encodePersonalConversation({ title: raw.title, created_at: raw.created_at ?? '', updated_at: raw.updated_at ?? '' }, { messages }, (data, media) => {
          const reference = content.blobs[0];
          if (!reference || reference.hash !== createHash('sha256').update(data).digest('hex') || reference.media_type !== media || reference.size !== data.byteLength || !Buffer.from(this.blobs.read(row.user_id, reference)).equals(Buffer.from(data)))
            fail('个人对话 staging 与旧消息不一致', 'source_backup_invalid');
          return reference;
        });
      }
      if (!sameSyncContent(content, expected))
        fail('个人资料 staging 与旧 SQL 内容不一致', 'source_backup_invalid');
    }
    if (this.database.query('SELECT 1 FROM personal_chat_executions LIMIT 1').get())
      fail('迁移前存在未处理的个人对话执行记录，原材料保留', 'source_migration_execution_unconfirmed');
    // Rebuild old global primary keys inside the final activation transaction, then discard only the replaced rows.
    for (const table of ['personal_documents', 'personal_conversations'])
      this.database.exec(`ALTER TABLE ${table} RENAME TO ${table}_legacy_activating`);
    initializePersonalSchema(this.database);
    for (const row of staged)
      this.rowsWrite(() => this.apply(row.entity_type, row.user_id, row.entity_id, SyncContentSchema.parse(JSON.parse(row.content))));
    for (const table of ['personal_documents', 'personal_conversations'])
      this.database.exec(`DROP TABLE ${table}_legacy_activating`);
    initializePersonalSchema(this.database);
    this.installGate();
    this.database.query('DELETE FROM personal_source_staging').run();
    guard();
  }
  private active(): boolean { return Boolean(this.database.query("SELECT 1 FROM source_migrations WHERE module='personal_agent' AND schema_version=1").get()); }
  private requireActive(): void { if (!this.active())
    fail('个人资料源尚未迁移，原材料保留', 'source_migration_required', 503); }
  private rowsWrite<T>(action: () => T): T { return this.database.transaction(() => { this.database.query('UPDATE personal_source_write_gate SET depth=depth+1 WHERE id=1').run(); try {
    return action();
  }
  finally {
    this.database.query('UPDATE personal_source_write_gate SET depth=depth-1 WHERE id=1').run();
  } }).immediate(); }
  private state(type: Kind, user: string, id: string): State | null { return this.database.query<State, [
    string,
    string,
    string
  ]>('SELECT reference,revision FROM personal_source_state WHERE user_id=? AND entity_type=? AND entity_id=?').get(user, type, id); }
  private row(type: Kind, user: string, id: string): DocRow | ConversationRow | null { const [table, key] = tables[type]; return this.database.query<DocRow | ConversationRow, [
    string,
    string
  ]>(`SELECT * FROM ${table} WHERE user_id=? AND ${key}=?`).get(user, id); }
  private reference(type: Kind, user: string, id: string): SyncBlobReference {
    const state = this.state(type, user, id);
    if (!state)
      fail('个人资料缺少已提交附件版本，旧 writer 已停止');
    const ref = SyncBlobReferenceSchema.parse(JSON.parse(state.reference));
    this.blobs.requireReference(user, ref);
    return ref;
  }
  private header(type: Kind, row: DocRow | ConversationRow, reference: SyncBlobReference): SyncContent {
    const payload: SyncContent['payload'] = type === 'personal_document' ? { filename: (row as DocRow).filename, extension: (row as DocRow).extension, size_bytes: (row as DocRow).size_bytes, created_at: row.created_at, updated_at: row.updated_at, file: { $blob: reference.handle } } :
      { title: (row as ConversationRow).title, created_at: row.created_at, updated_at: row.updated_at, checkpoint: { $blob: reference.handle } };
    const content: SyncContent = { schema_version: 1, deleted: false, payload, blobs: [reference] };
    if (type === 'personal_document')
      personalDocumentHeader(content);
    else
      SyncPersonalConversationPayloadSchema.parse(payload);
    return content;
  }
  readSource(type: Kind, user: string, id: string): SyncContent | null { return readCommittedPersonalSource(this.database, type, user, id, ref => this.blobs.read(user, ref)); }
  private *listSources(type: Kind, user: string): Iterable<{
    key: {
      type: Kind;
      id: string;
    };
    content: SyncContent;
  }> {
    const [table, key] = tables[type], statement = this.database.prepare<DocRow | ConversationRow, [
      string
    ]>(type === 'personal_document' ? `SELECT * FROM ${table} WHERE user_id=? ORDER BY ${key}` : `SELECT conversation_id,user_id,title,created_at,updated_at,'' AS messages FROM ${table} WHERE user_id=? ORDER BY ${key}`);
    try {
      for (const row of statement.iterate(user)) {
        const id = type === 'personal_document' ? (row as DocRow).document_id : (row as ConversationRow).conversation_id;
        yield { key: { type, id }, content: this.header(type, row, this.reference(type, user, id)) };
      }
    }
    finally {
      statement.finalize();
    }
  }
  private record(type: Kind, user: string, id: string, reference: SyncBlobReference, revision: number): void {
    if (!Number.isSafeInteger(revision) || revision < 1)
      fail('个人资料修订计数无效');
    this.database.query('INSERT INTO personal_source_state VALUES (?,?,?,?,?) ON CONFLICT(user_id,entity_type,entity_id) DO UPDATE SET reference=excluded.reference,revision=excluded.revision').run(user, type, id, JSON.stringify(reference), revision);
  }
  private invalidate(user: string, id: string): void {
    this.database.query('INSERT INTO personal_index_generations VALUES (?,?,1) ON CONFLICT(user_id,document_id) DO UPDATE SET generation=generation+1').run(user, id);
    this.database.query("DELETE FROM memory_vectors WHERE user_id=? AND session_id=? AND chunk_type='personal_document_chunk'").run(user, id);
    this.database.query('DELETE FROM personal_index_state WHERE user_id=? AND document_id=?').run(user, id);
    this.database.query("UPDATE personal_documents SET status='needs_reindex',chunk_count=0,error=NULL WHERE user_id=? AND document_id=?").run(user, id);
  }
  private apply(type: Kind, user: string, id: string, content: SyncContent): void {
    if (sameSyncContent(this.readSource(type, user, id), content))
      return;
    const revision = (this.state(type, user, id)?.revision ?? 0) + 1;
    if (content.deleted) {
      const [table, key] = tables[type];
      this.database.query(`DELETE FROM ${table} WHERE user_id=? AND ${key}=?`).run(user, id);
      this.database.query('DELETE FROM personal_source_state WHERE user_id=? AND entity_type=? AND entity_id=?').run(user, type, id);
      if (type === 'personal_document')
        this.invalidate(user, id);
      return;
    }
    if (type === 'personal_document') {
      const p = personalDocumentHeader(content);
      this.blobs.read(user, content.blobs[0]!);
      this.database.query(`INSERT INTO personal_documents(document_id,user_id,filename,stored_name,extension,size_bytes,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(user_id,document_id) DO UPDATE SET filename=excluded.filename,stored_name=excluded.stored_name,extension=excluded.extension,size_bytes=excluded.size_bytes,created_at=excluded.created_at,updated_at=excluded.updated_at`).run(id, user, p.filename, content.blobs[0]!.handle, p.extension, p.size_bytes, p.created_at, p.updated_at);
      this.invalidate(user, id);
    }
    else {
      const { payload: p, checkpoint: c } = decodePersonalConversation(content, ref => this.blobs.read(user, ref));
      this.database.query(`INSERT INTO personal_conversations(conversation_id,user_id,title,messages,created_at,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(user_id,conversation_id) DO UPDATE SET title=excluded.title,messages=excluded.messages,created_at=excluded.created_at,updated_at=excluded.updated_at`).run(id, user, p.title, JSON.stringify(c.messages), p.created_at, p.updated_at);
    }
    this.record(type, user, id, content.blobs[0]!, revision);
  }
  mutate<T>(type: Kind, user: string, id: string, action: () => T, storedName?: string): T {
    this.requireActive();
    return this.unitOfWork.run(user, [{ type, id }], () => this.rowsWrite(() => {
      const before = this.readSource(type, user, id), old = this.state(type, user, id), result = action(), row = this.row(type, user, id);
      if (!row) {
        this.database.query('DELETE FROM personal_source_state WHERE user_id=? AND entity_type=? AND entity_id=?').run(user, type, id);
        if (type === 'personal_document')
          this.invalidate(user, id);
        return result;
      }
      let content: SyncContent;
      if (type === 'personal_document') {
        const staged = storedName ? this.database.query<{
          reference: string;
        }, [
          string,
          string
        ]>('SELECT reference FROM personal_upload_staging WHERE user_id=? AND stored_name=?').get(user, storedName) : null;
        const ref = staged ? SyncBlobReferenceSchema.parse(JSON.parse(staged.reference)) : this.reference(type, user, id), p = row as DocRow;
        content = encodePersonalDocument({ filename: p.filename, extension: p.extension as Parameters<typeof encodePersonalDocument>[0]['extension'], size_bytes: p.size_bytes, created_at: p.created_at, updated_at: p.updated_at }, this.blobs.read(user, ref), () => ref);
        this.database.query('UPDATE personal_documents SET stored_name=? WHERE user_id=? AND document_id=?').run(ref.handle, user, id);
        if (storedName)
          this.database.query('DELETE FROM personal_upload_staging WHERE user_id=? AND stored_name=?').run(user, storedName);
      }
      else {
        const p = row as ConversationRow, messages = readPersonalMessages(id, p.messages, false);
        if (before && before.blobs[0]!.hash === createHash('sha256').update(canonicalSyncJson({ messages })).digest('hex'))
          p.updated_at = (before.payload as {
            updated_at: string;
          }).updated_at;
        content = encodePersonalConversation({ title: p.title, created_at: p.created_at, updated_at: p.updated_at }, { messages }, (data, media) => this.blobs.put(user, data, media));
        this.database.query('UPDATE personal_conversations SET updated_at=? WHERE user_id=? AND conversation_id=?').run(p.updated_at, user, id);
      }
      const changed = !sameSyncContent(before, content);
      this.record(type, user, id, content.blobs[0]!, changed ? (old?.revision ?? 0) + 1 : old!.revision);
      if (type === 'personal_document' && changed)
        this.invalidate(user, id);
      return result;
    }));
  }
  local<T>(user: string, action: () => T): T {
    this.requireActive();
    return this.database.transaction(() => { if (!this.authorize(user))
      fail('个人资料操作授权已失效', 'source_writer_revoked', 401); if (this.paused(user))
      fail('首次对齐期间暂停个人资料操作', 'sync_bootstrap_in_progress'); const result = action(); if (result instanceof Promise)
      throw new Error('Personal local transactions must not await'); if (!this.authorize(user))
      fail('个人资料操作提交前授权已失效', 'source_writer_revoked', 401); return result; }).immediate();
  }
  indexState(user: string, id: string): {
    sourceHash: string;
    generation: number;
  } | undefined { const state = this.state('personal_document', user, id); if (!state || !this.row('personal_document', user, id))
    return; const generation = this.database.query<{
    generation: number;
  }, [
    string,
    string
  ]>('SELECT generation FROM personal_index_generations WHERE user_id=? AND document_id=?').get(user, id)?.generation; if (!generation || !Number.isSafeInteger(generation))
    fail('个人文档索引代际缺失或无效'); return { sourceHash: this.reference('personal_document', user, id).hash, generation }; }
  document(row: DocRow): PersonalDocument { this.requireActive(); const state = this.indexState(row.user_id, row.document_id); if (!state)
    fail('个人文档缺少源版本'); const signature = this.database.query<{
    signature: string;
  }, [
    string,
    string
  ]>('SELECT signature FROM personal_index_state WHERE user_id=? AND document_id=?').get(row.user_id, row.document_id); return { ...row, source_hash: state.sourceHash, index_generation: state.generation, index_signature: signature?.signature ?? null }; }
  projection<T>(input: {
    documentId: string;
    userId: string;
    expectedSourceHash?: string;
    indexGeneration?: number;
    signature?: string;
  }, action: () => T): T {
    return this.local(input.userId, () => this.rowsWrite(() => {
      const state = this.indexState(input.userId, input.documentId);
      if (!state || input.expectedSourceHash !== state.sourceHash || input.indexGeneration !== state.generation)
        fail('文档源版本或索引代际已变化，旧索引结果未应用', 'personal_index_fenced');
      const result = action();
      if (input.signature)
        this.database.query('INSERT INTO personal_index_state VALUES (?,?,?) ON CONFLICT(user_id,document_id) DO UPDATE SET signature=excluded.signature').run(input.userId, input.documentId, input.signature);
      return result;
    }));
  }
  conversationHash(user: string, id: string): string { this.requireActive(); const content = this.readSource('personal_conversation', user, id); if (!content)
    fail('对话不存在', 'not_found', 404); return personalDigest([rawHash(content), this.state('personal_conversation', user, id)!.revision]); }
  async importArchive(user: string, snapshot: PersonalArchiveSnapshot, overwrite: boolean): Promise<{
    imported: number;
    skipped: number;
  }> {
    this.requireActive();
    return this.database.transaction(() => {
      let imported = 0, skipped = 0;
      const entries = [...snapshot.documents.map(document => ({ type: 'personal_document' as const, id: document.id, encode: () => encodePersonalDocument(document.header, document.bytes, (data, media) => this.blobs.put(user, data, media)) })), ...snapshot.conversations.map(conversation => ({ type: 'personal_conversation' as const, id: conversation.id, encode: () => encodePersonalConversation(conversation.header, { messages: conversation.messages }, (data, media) => this.blobs.put(user, data, media)) }))];
      if (new Set(entries.map(entry => `${entry.type}/${entry.id}`)).size !== entries.length)
        fail('个人归档含重复实体', 'invalid_archive_personal', 400);
      for (let offset = 0; offset < entries.length; offset += SYNC_MAX_OPERATIONS) {
        const group = entries.slice(offset, offset + SYNC_MAX_OPERATIONS);
        this.unitOfWork.run(user, group.map(entry => ({ type: entry.type, id: entry.id })), () => this.rowsWrite(() => {
          for (const entry of group) {
            const current = this.readSource(entry.type, user, entry.id);
            if (current && !overwrite) {
              skipped++;
              continue;
            }
            const content = entry.encode();
            if (sameSyncContent(current, content)) {
              skipped++;
              continue;
            }
            this.apply(entry.type, user, entry.id, content);
            imported++;
          }
        }));
      }
      return { imported, skipped };
    }).immediate();
  }
  async invalidateIndexes(user: string): Promise<void> { this.local(user, () => this.rowsWrite(() => { for (const row of this.database.query<{
    document_id: string;
  }, [
    string
  ]>('SELECT document_id FROM personal_documents WHERE user_id=?').all(user))
    this.invalidate(user, row.document_id); })); }
  async save(user: string, storedName: string, data: Uint8Array): Promise<void> { this.local(user, () => { if (this.database.query('SELECT 1 FROM personal_upload_staging WHERE user_id=? AND stored_name=?').get(user, storedName))
    fail('此上传身份已存在'); const ref = this.blobs.put(user, data, 'application/octet-stream'); this.database.query('INSERT INTO personal_upload_staging VALUES (?,?,?)').run(user, storedName, JSON.stringify(ref)); }); }
  async read(user: string, storedName: string): Promise<Uint8Array> { this.requireActive(); const row = this.database.query<{
    document_id: string;
  }, [
    string,
    string
  ]>('SELECT document_id FROM personal_documents WHERE user_id=? AND stored_name=?').get(user, storedName); if (!row)
    fail('文档原件不存在', 'not_found', 404); return this.blobs.read(user, this.reference('personal_document', user, row.document_id)); }
  async delete(user: string, storedName: string): Promise<void> { this.database.query('DELETE FROM personal_upload_staging WHERE user_id=? AND stored_name=?').run(user, storedName); }
}
