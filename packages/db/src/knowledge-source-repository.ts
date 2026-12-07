import { Database } from 'bun:sqlite'
import { SYNC_MAX_OPERATIONS, SyncContentSchema, SyncEntityKeySchema, SyncKnowledgeDocumentIdSchema, SyncKnowledgeTopicPayloadSchema, SyncKnowledgeDocumentPayloadSchema, SyncHighFrequencyPayloadSchema,
  type SyncContent, type SyncEntityKey } from '@techspar/contracts'
import { AppError, MAX_KNOWLEDGE_UPLOAD_BYTES, canonicalSyncJson, type KnowledgeArchiveSnapshot, type KnowledgeFile, type KnowledgeStore, type SourceUnitOfWork, type TopicMap } from '@techspar/core'
import type { BunSyncBlobRepository } from './sync-blob-repository.ts'
import type { SyncSourceAdapter } from './sync-repository.ts'

type Kind = 'knowledge_topic' | 'knowledge_document' | 'high_frequency'
type Table = 'knowledge_topics' | 'knowledge_documents' | 'knowledge_high_frequency'
type Row = { entity_id: string; content: string }
const tables: Record<Kind, Table> = { knowledge_topic: 'knowledge_topics', knowledge_document: 'knowledge_documents', high_frequency: 'knowledge_high_frequency' }
const contentOf = (row: Row): SyncContent => SyncContentSchema.parse(JSON.parse(row.content))
const live = (payload: SyncContent['payload'], blobs: SyncContent['blobs'] = []): SyncContent => ({ schema_version: 1, deleted: false, payload, blobs })
const absent: SyncContent = { schema_version: 1, deleted: true, payload: null, blobs: [] }
function filesystemError(code: 'ENOENT' | 'EEXIST'): Error { return Object.assign(new Error(code === 'ENOENT' ? 'Knowledge document does not exist' : 'Knowledge document already exists'), { code }) }

/** The domain owns topic/document identities; directory IDs group shared documents without referring to a local path. */
export class BunKnowledgeSourceRepository implements KnowledgeStore {
  readonly sources: readonly SyncSourceAdapter[]
  constructor(readonly database: Database, private readonly blobs: BunSyncBlobRepository, private readonly unitOfWork: SourceUnitOfWork,
    private readonly presets: (accountId: string) => ReadonlyArray<{ key: string; directoryId: string; name: string; icon: string; documentId: string; readme: string }>) {
    for (const table of Object.values(tables)) database.exec(`CREATE TABLE IF NOT EXISTS ${table}(user_id TEXT NOT NULL,entity_id TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(user_id,entity_id))`)
    database.exec(`CREATE TABLE IF NOT EXISTS knowledge_initialized(user_id TEXT PRIMARY KEY,schema_version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS knowledge_projection_generations(user_id TEXT NOT NULL,topic_id TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(user_id,topic_id));
      CREATE TABLE IF NOT EXISTS source_migrations(module TEXT PRIMARY KEY,schema_version INTEGER NOT NULL,manifest TEXT NOT NULL,backup_path TEXT NOT NULL,activated_at TEXT NOT NULL);`)
    this.sources = (Object.keys(tables) as Kind[]).map(type => ({ type,
      read: (_db, account, id) => this.active() ? this.row(type, account, id) : null,
      list: (_db, account) => this.active() ? this.rows(type, account).map(row => ({ key: { type, id: row.entity_id }, content: contentOf(row) })) : [],
      validate: (content, id) => this.validate(type, id, content),
      validateContent: (_db, account, id, content) => { this.validate(type, id, content); if (!content.deleted && type !== 'knowledge_topic') this.text(account, content) },
      write: (_db, account, id, content) => { this.requireActive(); this.write(type, account, id, content); this.markInitialized(account) },
      ...(type === 'knowledge_topic' ? { validateReferences: (_db: Database, account: string) => this.validateReferences(account) } : {}),
    }))
  }
  private active() { return Boolean(this.database.query('SELECT 1 FROM source_migrations WHERE module=? AND schema_version=1').get('knowledge')) }
  private requireActive() { if (!this.active()) throw new AppError('知识库源尚未迁移，原资料保留', 503, 'source_migration_required') }
  private row(type: Kind, account: string, id: string): SyncContent | null {
    const row = this.database.query<Row, [string, string]>(`SELECT entity_id,content FROM ${tables[type]} WHERE user_id=? AND entity_id=?`).get(account, id)
    return row ? contentOf(row) : null
  }
  private rows(type: Kind, account: string): Row[] { return this.database.query<Row, [string]>(`SELECT entity_id,content FROM ${tables[type]} WHERE user_id=? ORDER BY entity_id`).all(account) }
  private validate(type: Kind, id: string, content: SyncContent): void {
    SyncEntityKeySchema.parse({ type, id }); SyncContentSchema.parse(content)
    if (type === 'knowledge_document') SyncKnowledgeDocumentIdSchema.parse(id)
    if (content.deleted) return
    if (type === 'knowledge_topic') {
      SyncKnowledgeTopicPayloadSchema.parse(content.payload)
      if (content.blobs.length) throw new AppError('知识主题不能夹带附件', 422, 'invalid_knowledge_source')
    } else {
      const payload = type === 'knowledge_document' ? SyncKnowledgeDocumentPayloadSchema.parse(content.payload) : SyncHighFrequencyPayloadSchema.parse(content.payload)
      if (type === 'high_frequency' && (payload as { topicId: string }).topicId !== id) throw new AppError('高频题主题身份不一致', 422, 'invalid_knowledge_reference')
      if (content.blobs.length !== 1 || content.blobs[0]!.handle !== payload.body.$blob || content.blobs[0]!.media_type !== 'text/markdown' || content.blobs[0]!.size > MAX_KNOWLEDGE_UPLOAD_BYTES)
        throw new AppError('知识正文附件引用无效或超过 20 MB', 422, 'invalid_knowledge_source')
    }
  }
  private text(account: string, content: SyncContent): string {
    const bytes = this.blobs.read(account, content.blobs[0]!)
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    catch { throw new AppError('知识正文不是有效 UTF-8', 422, 'invalid_knowledge_source') }
  }
  private write(type: Kind, account: string, id: string, content: SyncContent): void {
    this.validate(type, id, content)
    const before = this.row(type, account, id)
    if (content.deleted) this.database.query(`DELETE FROM ${tables[type]} WHERE user_id=? AND entity_id=?`).run(account, id)
    else {
      if (type !== 'knowledge_topic') this.text(account, content)
      this.database.query(`INSERT INTO ${tables[type]} VALUES (?,?,?) ON CONFLICT(user_id,entity_id) DO UPDATE SET content=excluded.content`).run(account, id, canonicalSyncJson(content))
    }
    if (canonicalSyncJson(before) !== canonicalSyncJson(content.deleted ? null : content)) this.invalidateProjection(type, account, id, before, content)
  }
  private invalidateProjection(type: Kind, account: string, id: string, before: SyncContent | null, after: SyncContent): void {
    const topics = new Set<string>()
    if (type !== 'knowledge_document') topics.add(id)
    else {
      const directories = new Set([before, after.deleted ? null : after].flatMap(content => content ? [SyncKnowledgeDocumentPayloadSchema.parse(content.payload).directoryId] : []))
      for (const row of this.rows('knowledge_topic', account)) if (directories.has(SyncKnowledgeTopicPayloadSchema.parse(contentOf(row).payload).directoryId)) topics.add(row.entity_id)
    }
    const vectorsExist = Boolean(this.database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_vectors'").get())
    for (const topic of topics) {
      this.database.query('INSERT INTO knowledge_projection_generations VALUES (?,?,1) ON CONFLICT(user_id,topic_id) DO UPDATE SET revision=revision+1').run(account, topic)
      if (vectorsExist) this.database.query("DELETE FROM memory_vectors WHERE user_id=? AND topic=? AND chunk_type='topic_chunk'").run(account, topic)
    }
  }
  async sourceRevision(account: string, topic: string): Promise<string> {
    this.requireActive()
    return String(this.database.query<{ revision: number }, [string, string]>('SELECT revision FROM knowledge_projection_generations WHERE user_id=? AND topic_id=?').get(account, topic)?.revision ?? 0)
  }
  profileTopicName(account: string, topic: string): string | undefined {
    this.requireActive()
    const source = this.row('knowledge_topic', account, topic)
    return source ? SyncKnowledgeTopicPayloadSchema.parse(source.payload).name : undefined
  }
  private validateReferences(account: string): void {
    if (!this.active()) return
    const topics = this.rows('knowledge_topic', account), ids = new Set(topics.map(row => row.entity_id)), directories = new Set(topics.map(row => SyncKnowledgeTopicPayloadSchema.parse(contentOf(row).payload).directoryId))
    for (const row of this.rows('knowledge_document', account)) {
      const payload = SyncKnowledgeDocumentPayloadSchema.parse(contentOf(row).payload)
      if (!directories.has(payload.directoryId)) throw new AppError('知识文档没有有效主题目录', 409, 'invalid_knowledge_reference')
    }
    for (const row of this.rows('high_frequency', account)) if (!ids.has(SyncHighFrequencyPayloadSchema.parse(contentOf(row).payload).topicId)) throw new AppError('高频题没有有效主题', 409, 'invalid_knowledge_reference')
  }
  private markInitialized(account: string) { this.database.query('INSERT INTO knowledge_initialized VALUES (?,1) ON CONFLICT(user_id) DO NOTHING').run(account) }
  private async initialize(account: string): Promise<void> {
    this.requireActive()
    const marker = this.database.query<{ schema_version: number }, [string]>('SELECT schema_version FROM knowledge_initialized WHERE user_id=?').get(account)
    if (marker?.schema_version === 1) return
    if (marker) throw new AppError('知识库初始化版本无法识别', 503, 'source_migration_version')
    const presets = this.presets(account), keys: SyncEntityKey[] = presets.flatMap(preset => [{ type: 'knowledge_topic', id: preset.key }, { type: 'knowledge_document', id: preset.documentId }])
    this.unitOfWork.run(account, keys, () => {
      if (this.database.query('SELECT 1 FROM knowledge_initialized WHERE user_id=?').get(account)) return
      if (Object.keys(tables).some(type => this.rows(type as Kind, account).length)) { this.markInitialized(account); return }
      for (const preset of presets) {
        this.write('knowledge_topic', account, preset.key, live({ name: preset.name, icon: preset.icon, directoryId: preset.directoryId }))
        this.writeDocument(account, preset.documentId, preset.directoryId, 'README.md', preset.readme)
      }
      this.markInitialized(account)
    })
  }
  private writeDocument(account: string, id: string, directoryId: string, filename: string, text: string, guard?: () => void) {
    const bytes = new TextEncoder().encode(text)
    if (bytes.byteLength > MAX_KNOWLEDGE_UPLOAD_BYTES) throw new AppError('知识正文不能超过 20 MB', 413, 'knowledge_content_too_large')
    const ref = guard ? this.blobs.putUnpublished(account, bytes, 'text/markdown', guard) : this.blobs.put(account, bytes, 'text/markdown')
    this.write('knowledge_document', account, id, live({ directoryId, filename, body: { $blob: ref.handle } }, [ref]))
  }
  async loadTopics(account: string): Promise<TopicMap> {
    await this.initialize(account)
    return Object.fromEntries(this.rows('knowledge_topic', account).map(row => { const payload = SyncKnowledgeTopicPayloadSchema.parse(contentOf(row).payload); return [row.entity_id, { name: payload.name, icon: payload.icon, dir: payload.directoryId }] }))
  }
  async saveTopics(_account: string, _topics: TopicMap): Promise<void> {
    throw new AppError('已迁移知识源不能整包替换主题，请通过主题独立写入口或归档导入', 409, 'knowledge_aggregate_replace_disabled')
  }
  async updateTopic(account: string, id: string, patch: { name?: string; icon?: string }): Promise<void> {
    this.requireActive()
    this.unitOfWork.run(account, [{ type: 'knowledge_topic', id }], () => {
      const current = this.row('knowledge_topic', account, id)
      if (!current) throw new AppError(`Topic '${id}' not found`, 404)
      if (Object.keys(patch).some(field => field !== 'name' && field !== 'icon')) throw new AppError('主题更新不能改变身份或目录关联', 422, 'invalid_knowledge_source')
      this.write('knowledge_topic', account, id, live({ ...SyncKnowledgeTopicPayloadSchema.parse(current.payload), ...patch }))
    })
  }
  async createTopic(account: string, id: string, topic: { name: string; icon: string }): Promise<void> {
    this.requireActive()
    const directoryId = crypto.randomUUID(), documentId = crypto.randomUUID()
    this.unitOfWork.run(account, [{ type: 'knowledge_topic', id }, { type: 'knowledge_document', id: documentId }], () => {
      if (this.row('knowledge_topic', account, id)) throw new AppError(`Topic '${id}' already exists`, 409)
      this.write('knowledge_topic', account, id, live({ ...topic, directoryId }))
      this.writeDocument(account, documentId, directoryId, 'README.md', `# ${topic.name}\n`)
      this.markInitialized(account)
    })
  }
  async removeTopic(account: string, id: string): Promise<boolean> {
    this.requireActive()
    return this.database.transaction(() => {
      this.unitOfWork.run(account, [], () => {})
      const topic = this.row('knowledge_topic', account, id)
      if (!topic) return false
      const { directoryId } = SyncKnowledgeTopicPayloadSchema.parse(topic.payload)
      const shared = this.rows('knowledge_topic', account).some(row => row.entity_id !== id && SyncKnowledgeTopicPayloadSchema.parse(contentOf(row).payload).directoryId === directoryId)
      const docs = shared ? [] : this.rows('knowledge_document', account).filter(row => SyncKnowledgeDocumentPayloadSchema.parse(contentOf(row).payload).directoryId === directoryId)
      const frequency = this.row('high_frequency', account, id)
      // Commit the complete deletion atomically here; replicated groups remove children before the parent.
      for (let offset = 0; offset < docs.length; offset += SYNC_MAX_OPERATIONS) {
        const group = docs.slice(offset, offset + SYNC_MAX_OPERATIONS)
        this.unitOfWork.run(account, group.map(row => ({ type: 'knowledge_document', id: row.entity_id })), () => {
          for (const row of group) this.write('knowledge_document', account, row.entity_id, absent)
        })
      }
      return this.unitOfWork.run(account, [{ type: 'knowledge_topic', id }, ...(frequency ? [{ type: 'high_frequency' as const, id }] : [])], () => {
        this.write('knowledge_topic', account, id, absent)
        if (frequency) this.write('high_frequency', account, id, absent)
        return true
      })
    }).immediate()
  }
  async ensureTopic(account: string, directory: string, _title: string): Promise<void> { this.requireActive(); this.requireDirectory(account, directory) }
  private requireDirectory(account: string, directory: string) {
    if (!this.rows('knowledge_topic', account).some(row => SyncKnowledgeTopicPayloadSchema.parse(contentOf(row).payload).directoryId === directory)) throw new AppError('知识主题已删除或不存在', 409, 'knowledge_topic_deleted')
  }
  private findDocument(account: string, directory: string, filename: string, id?: string): Row | undefined {
    const matches = this.rows('knowledge_document', account).filter(row => { const payload = SyncKnowledgeDocumentPayloadSchema.parse(contentOf(row).payload); return payload.directoryId === directory && payload.filename === filename && (!id || row.entity_id === id) })
    if (matches.length > 1) throw new AppError('存在同名知识文档，请明确选择要编辑的文档', 409, 'knowledge_filename_conflict')
    return matches[0]
  }
  async listCore(account: string, directory: string): Promise<KnowledgeFile[]> {
    this.requireActive(); this.requireDirectory(account, directory)
    return this.rows('knowledge_document', account).flatMap(row => { const content = contentOf(row), payload = SyncKnowledgeDocumentPayloadSchema.parse(content.payload); return payload.directoryId === directory ? [{ document_id: row.entity_id, filename: payload.filename, content: this.text(account, content) }] : [] }).sort((a, b) => a.filename.localeCompare(b.filename))
  }
  async writeCore(account: string, directory: string, filename: string, text: string, mode: 'create' | 'replace' | 'upsert', documentId?: string): Promise<void> {
    this.requireActive()
    this.unitOfWork.run(account, [], () => {
      this.requireDirectory(account, directory)
      const row = this.findDocument(account, directory, filename, documentId)
      if (mode === 'create' && row) throw filesystemError('EEXIST')
      if (mode === 'replace' && !row) throw filesystemError('ENOENT')
      const id = row?.entity_id ?? crypto.randomUUID()
      this.unitOfWork.run(account, [{ type: 'knowledge_document', id }], () => this.writeDocument(account, id, directory, filename, text))
    })
  }
  async deleteCore(account: string, directory: string, filename: string, documentId?: string): Promise<boolean> {
    this.requireActive()
    return this.unitOfWork.run(account, [], () => {
      this.requireDirectory(account, directory); const row = this.findDocument(account, directory, filename, documentId)
      if (!row) return false
      return this.unitOfWork.run(account, [{ type: 'knowledge_document', id: row.entity_id }], () => { this.write('knowledge_document', account, row.entity_id, absent); return true })
    })
  }
  async readHighFrequency(account: string, topic: string): Promise<string> { this.requireActive(); if (!this.row('knowledge_topic', account, topic)) throw new AppError('知识主题已删除或不存在', 409, 'knowledge_topic_deleted'); const content = this.row('high_frequency', account, topic); return content ? this.text(account, content) : '' }
  async writeHighFrequency(account: string, topic: string, text: string): Promise<void> {
    this.requireActive()
    this.unitOfWork.run(account, [{ type: 'high_frequency', id: topic }], () => {
      if (!this.row('knowledge_topic', account, topic)) throw new AppError('知识主题已删除或不存在', 409, 'knowledge_topic_deleted')
      const bytes = new TextEncoder().encode(text)
      if (bytes.byteLength > MAX_KNOWLEDGE_UPLOAD_BYTES) throw new AppError('高频题正文不能超过 20 MB', 413, 'knowledge_content_too_large')
      const ref = this.blobs.put(account, bytes, 'text/markdown')
      this.write('high_frequency', account, topic, live({ topicId: topic, body: { $blob: ref.handle } }, [ref]))
    })
  }
  stageLegacyTopic(account: string, id: string, topic: { name: string; icon: string; directoryId: string }, guard: () => void): void {
    guard(); if (this.row('knowledge_topic', account, id)) throw new AppError('知识主题 staging 已存在', 409, 'source_migration_incomplete')
    this.write('knowledge_topic', account, id, live(topic)); guard()
  }
  stageLegacyDocument(account: string, document: { id: string; directoryId: string; filename: string; text: string }, guard: () => void): void {
    guard(); if (this.row('knowledge_document', account, document.id)) throw new AppError('知识文档 staging 已存在', 409, 'source_migration_incomplete')
    this.writeDocument(account, document.id, document.directoryId, document.filename, document.text, guard); guard()
  }
  stageLegacyHighFrequency(account: string, topicId: string, text: string, guard: () => void): void {
    guard(); if (this.row('high_frequency', account, topicId)) throw new AppError('高频题 staging 已存在', 409, 'source_migration_incomplete')
    const bytes = new TextEncoder().encode(text)
    if (bytes.byteLength > MAX_KNOWLEDGE_UPLOAD_BYTES) throw new AppError('旧高频题正文超过 20 MB', 413, 'source_migration_capacity')
    const ref = this.blobs.putUnpublished(account, bytes, 'text/markdown', guard)
    this.write('high_frequency', account, topicId, live({ topicId, body: { $blob: ref.handle } }, [ref])); guard()
  }
  markLegacyInitialized(account: string, guard: () => void): void { guard(); this.markInitialized(account); guard() }
  async importArchive(account: string, snapshot: KnowledgeArchiveSnapshot, overwrite: boolean): Promise<{ imported: number; skipped: number }> {
    this.requireActive()
    return this.database.transaction(() => {
      this.unitOfWork.run(account, [], () => {})
      let imported = 0, skipped = 0
      const directories = new Map<string, string>()
      const groups = <T>(values: T[], key: (value: T) => SyncEntityKey, apply: (value: T) => void) => {
        for (let offset = 0; offset < values.length; offset += SYNC_MAX_OPERATIONS) {
          const group = values.slice(offset, offset + SYNC_MAX_OPERATIONS)
          this.unitOfWork.run(account, group.map(key), () => { for (const value of group) apply(value) })
        }
      }
      groups(snapshot.topics, topic => ({ type: 'knowledge_topic', id: topic.id }), topic => {
        const current = this.row('knowledge_topic', account, topic.id)
        const directoryId = current ? SyncKnowledgeTopicPayloadSchema.parse(current.payload).directoryId : topic.directoryId
        if (directories.has(topic.directoryId) && directories.get(topic.directoryId) !== directoryId) throw new AppError('归档共享目录与本地主题关联存在分歧，请先核对映射', 409, 'archive_identity_mapping_required')
        directories.set(topic.directoryId, directoryId)
        if (current && !overwrite) { skipped++; return }
        this.write('knowledge_topic', account, topic.id, live({ name: topic.name, icon: topic.icon, directoryId })); imported++
      })
      groups(snapshot.documents, doc => ({ type: 'knowledge_document', id: doc.id }), doc => {
        if (this.row('knowledge_document', account, doc.id) && !overwrite) { skipped++; return }
        this.writeDocument(account, doc.id, directories.get(doc.directoryId) ?? doc.directoryId, doc.filename, doc.text); imported++
      })
      groups(snapshot.highFrequencies, value => ({ type: 'high_frequency', id: value.topicId }), value => {
        if (this.row('high_frequency', account, value.topicId) && !overwrite) { skipped++; return }
        const ref = this.blobs.put(account, new TextEncoder().encode(value.text), 'text/markdown')
        this.write('high_frequency', account, value.topicId, live({ topicId: value.topicId, body: { $blob: ref.handle } }, [ref])); imported++
      })
      if (snapshot.initialized || imported) this.unitOfWork.run(account, [], () => this.markInitialized(account))
      return { imported, skipped }
    }).immediate()
  }
}
