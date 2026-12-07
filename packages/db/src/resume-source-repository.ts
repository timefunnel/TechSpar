import { Database } from 'bun:sqlite'
import { ResumeEditorSaveRequestSchema, ResumeEditorStateSchema, SyncContentSchema, SyncResumePayloadSchema, SyncResumePdfPayloadSchema,
  type ResumeEditorSaveRequest, type ResumeEditorState, type SyncContent, type SyncEntityKey } from '@techspar/contracts'
import { AppError, MAX_EDITOR_STATE_BYTES, MAX_RESUME_BYTES, canonicalSyncJson, decodeSyncResume, encodeSyncResume,
  sameSyncEntityContent, type ResumeArchiveSnapshot, type ResumeFile, type ResumeLocalFields, type ResumeStatus, type ResumeStore, type SourceUnitOfWork } from '@techspar/core'
import type { SyncSourceAdapter } from './sync-repository.ts'
import type { BunSyncBlobRepository } from './sync-blob-repository.ts'

type DocumentRow = { document_id: string; content: string; updated_at: string }
type Meta = { revision: number; active_resume_id: string | null; active_pdf_id: string | null; has_pdf_history: number; updated_at: string }
const emptyMeta = (): Meta => ({ revision: 0, active_resume_id: null, active_pdf_id: null, has_pdf_history: 0, updated_at: '' })
const decoded = (row: DocumentRow): SyncContent => SyncContentSchema.parse(JSON.parse(row.content))
const localDefault = (): ResumeLocalFields => ({ githubKey: '', activeSection: 'basic', draggingProjectId: null })

/** Each resume is an authoritative domain row with immutable section bytes; selection and GitHub keys stay local. */
export class BunResumeSourceRepository implements ResumeStore {
  readonly sources: readonly SyncSourceAdapter[]
  constructor(readonly database: Database, private readonly blobs: BunSyncBlobRepository, private readonly unitOfWork: SourceUnitOfWork) {
    database.exec(`CREATE TABLE IF NOT EXISTS resume_documents (user_id TEXT NOT NULL,document_id TEXT NOT NULL,content TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(user_id,document_id));
      CREATE TABLE IF NOT EXISTS resume_local_fields (user_id TEXT NOT NULL,document_id TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(user_id,document_id));
      CREATE TABLE IF NOT EXISTS resume_pdfs (user_id TEXT NOT NULL,document_id TEXT NOT NULL,content TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(user_id,document_id));
      CREATE TABLE IF NOT EXISTS resume_workspace_state (user_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,active_resume_id TEXT,active_pdf_id TEXT,has_pdf_history INTEGER NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_migrations (module TEXT PRIMARY KEY,schema_version INTEGER NOT NULL,manifest TEXT NOT NULL,backup_path TEXT NOT NULL,activated_at TEXT NOT NULL);`)
    const source = (type: 'resume_document' | 'resume_pdf', table: 'resume_documents' | 'resume_pdfs'): SyncSourceAdapter => ({
      type,
      read: (db, account, id) => { if (!this.active()) return null; const row = db.query<DocumentRow, [string, string]>(`SELECT document_id,content,updated_at FROM ${table} WHERE user_id=? AND document_id=?`).get(account, id); return row ? decoded(row) : null },
      list: (db, account) => this.active() ? db.query<DocumentRow, [string]>(`SELECT document_id,content,updated_at FROM ${table} WHERE user_id=? ORDER BY document_id`).all(account).map(row => ({ key: { type, id: row.document_id }, content: decoded(row) })) : [],
      validate: content => {
        SyncContentSchema.parse(content)
        if (content.deleted) return
        if (type === 'resume_document') SyncResumePayloadSchema.parse(content.payload)
        else SyncResumePdfPayloadSchema.parse(content.payload)
      },
      validateContent: (_db, account, id, content) => { if (!content.deleted) type === 'resume_document' ? this.validateDocument(account, id, content) : this.validatePdf(account, content) },
      write: (_db, account, id, content) => { this.requireActive(); this.writeSource(account, id, content, type, true) },
      validateReferences: (_db, account) => {
        if (!this.active()) return
        if (this.rows('resume_documents', account).length > 50) throw new AppError('最多保存 50 份模板简历', 413, 'resume_count_limit')
        if (new TextEncoder().encode(JSON.stringify(this.editorStateNow(account).resumes)).byteLength > MAX_EDITOR_STATE_BYTES)
          throw new AppError('模板简历数据过大（最多 10 MB）', 413, 'resume_editor_state_too_large')
        const meta = this.meta(account)
        if (meta.active_resume_id && !this.row('resume_documents', account, meta.active_resume_id) || meta.active_pdf_id && !this.row('resume_pdfs', account, meta.active_pdf_id))
          throw new AppError('简历本地选中引用无效', 409, 'invalid_resume_reference')
      },
    })
    this.sources = [source('resume_document', 'resume_documents'), source('resume_pdf', 'resume_pdfs')]
  }
  private active(): boolean { return Boolean(this.database.query('SELECT 1 FROM source_migrations WHERE module=? AND schema_version=1').get('resume')) }
  private requireActive(): void {
    if (!this.active()) throw new AppError('简历源尚未迁移，原资料保留', 503, 'source_migration_required')
  }
  private row(table: 'resume_documents' | 'resume_pdfs', userId: string, id: string): DocumentRow | undefined {
    return this.database.query<DocumentRow, [string, string]>(`SELECT document_id,content,updated_at FROM ${table} WHERE user_id=? AND document_id=?`).get(userId, id) ?? undefined
  }
  private rows(table: 'resume_documents' | 'resume_pdfs', userId: string): DocumentRow[] {
    return this.database.query<DocumentRow, [string]>(`SELECT document_id,content,updated_at FROM ${table} WHERE user_id=? ORDER BY document_id`).all(userId)
  }
  private meta(userId: string): Meta { return this.database.query<Meta, [string]>('SELECT revision,active_resume_id,active_pdf_id,has_pdf_history,updated_at FROM resume_workspace_state WHERE user_id=?').get(userId) ?? emptyMeta() }
  private writeMeta(userId: string, meta: Meta): void {
    this.database.query(`INSERT INTO resume_workspace_state VALUES (?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET revision=excluded.revision,
      active_resume_id=excluded.active_resume_id,active_pdf_id=excluded.active_pdf_id,has_pdf_history=excluded.has_pdf_history,updated_at=excluded.updated_at`)
      .run(userId, meta.revision, meta.active_resume_id, meta.active_pdf_id, meta.has_pdf_history, meta.updated_at)
  }
  private bump(userId: string, type: 'resume_document' | 'resume_pdf'): void {
    const meta = this.meta(userId), documents = this.rows('resume_documents', userId), pdfs = this.rows('resume_pdfs', userId)
    const revision = meta.revision + Number(type === 'resume_document')
    if (!Number.isSafeInteger(revision)) throw new AppError('简历修订计数超过支持范围', 409, 'resume_revision_limit')
    this.writeMeta(userId, { ...meta, revision, updated_at: type === 'resume_document' ? new Date().toISOString() : meta.updated_at, has_pdf_history: meta.has_pdf_history || Number(pdfs.length > 0),
      active_resume_id: documents.some(row => row.document_id === meta.active_resume_id) ? meta.active_resume_id : documents[0]?.document_id ?? null,
      active_pdf_id: pdfs.some(row => row.document_id === meta.active_pdf_id) ? meta.active_pdf_id : pdfs[0]?.document_id ?? null })
  }
  private validateDocument(userId: string, id: string, content: SyncContent): Record<string, unknown> {
    const record = decodeSyncResume(content, reference => this.blobs.read(userId, reference))
    ResumeEditorStateSchema.parse({ schema_version: 1, revision: 0, active_resume_id: id, updated_at: '', resumes: { [id]: { ...record, id, updatedAt: '' } } })
    return record
  }
  private validatePdf(userId: string, content: SyncContent): void {
    const payload = SyncResumePdfPayloadSchema.parse(content.payload), reference = content.blobs[0]
    if (content.blobs.length !== 1 || !reference || reference.handle !== payload.file.$blob || reference.media_type !== 'application/pdf' || reference.size > MAX_RESUME_BYTES)
      throw new AppError('PDF 简历附件引用无效', 422, 'invalid_resume_source')
    if (!new TextDecoder('latin1').decode(this.blobs.prefix(userId, reference, 1024)).includes('%PDF-')) throw new AppError('简历附件不是有效 PDF', 422, 'invalid_resume_source')
  }
  private writeSource(userId: string, id: string, content: SyncContent, type: 'resume_document' | 'resume_pdf', bump: boolean): void {
    const table = type === 'resume_document' ? 'resume_documents' : 'resume_pdfs'
    SyncContentSchema.parse(content)
    if (content.deleted) {
      this.database.query(`DELETE FROM ${table} WHERE user_id=? AND document_id=?`).run(userId, id)
      if (type === 'resume_document') this.database.query('DELETE FROM resume_local_fields WHERE user_id=? AND document_id=?').run(userId, id)
    } else {
      if (type === 'resume_document') this.validateDocument(userId, id, content); else this.validatePdf(userId, content)
      this.database.query(`INSERT INTO ${table} VALUES (?,?,?,?) ON CONFLICT(user_id,document_id) DO UPDATE SET content=excluded.content,updated_at=excluded.updated_at`)
        .run(userId, id, canonicalSyncJson(content), type === 'resume_document' ? SyncResumePayloadSchema.parse(content.payload).updatedAt : new Date().toISOString())
    }
    if (bump) this.bump(userId, type)
  }
  private editorStateNow(userId: string): ResumeEditorState {
    const meta = this.meta(userId), resumes: Record<string, unknown> = {}
    for (const row of this.rows('resume_documents', userId)) {
      const local = this.database.query<{ content: string }, [string, string]>('SELECT content FROM resume_local_fields WHERE user_id=? AND document_id=?').get(userId, row.document_id)
      const fields: ResumeLocalFields = local ? JSON.parse(local.content) : localDefault(), record = this.validateDocument(userId, row.document_id, decoded(row))
      resumes[row.document_id] = { ...record, id: row.document_id, updatedAt: row.updated_at, basic: { ...record.basic as Record<string, unknown>, githubKey: fields.githubKey },
        activeSection: fields.activeSection, draggingProjectId: fields.draggingProjectId }
    }
    return ResumeEditorStateSchema.parse({ schema_version: 1, revision: meta.revision, resumes, active_resume_id: meta.active_resume_id, updated_at: meta.updated_at })
  }
  async editorState(userId: string) { this.requireActive(); return this.editorStateNow(userId) }
  async replaceEditorState(userId: string, input: ResumeEditorSaveRequest): Promise<{ saved: true; state: ResumeEditorState } | { saved: false; current: ResumeEditorState }> {
    this.requireActive(); ResumeEditorSaveRequestSchema.parse(input)
    if (new TextEncoder().encode(JSON.stringify(input.resumes)).byteLength > MAX_EDITOR_STATE_BYTES) throw new AppError('模板简历数据过大（最多 10 MB）', 413, 'resume_editor_state_too_large')
    const ids = new Set([...this.rows('resume_documents', userId).map(row => row.document_id), ...Object.keys(input.resumes)])
    return this.unitOfWork.run(userId, [...ids].map(id => ({ type: 'resume_document', id })), () => {
      const meta = this.meta(userId)
      if (meta.revision !== input.expected_revision) return { saved: false as const, current: this.editorStateNow(userId) }
      if (!Number.isSafeInteger(meta.revision + 1)) throw new AppError('简历修订计数超过支持范围', 409, 'resume_revision_limit')
      for (const id of ids) {
        const record = input.resumes[id] as Record<string, unknown> | undefined
        if (!record) { this.writeSource(userId, id, { schema_version: 1, deleted: true, payload: null, blobs: [] }, 'resume_document', false); continue }
        const prepared = encodeSyncResume(record, (bytes, media) => this.blobs.put(userId, bytes, media))
        const current = this.row('resume_documents', userId, id)
        if (current && sameSyncEntityContent({ type: 'resume_document', id }, decoded(current), prepared.content))
          prepared.content.payload = { ...SyncResumePayloadSchema.parse(prepared.content.payload), updatedAt: SyncResumePayloadSchema.parse(decoded(current).payload).updatedAt }
        this.writeSource(userId, id, prepared.content, 'resume_document', false)
        this.database.query('UPDATE resume_documents SET updated_at=? WHERE user_id=? AND document_id=?').run(prepared.updatedAt, userId, id)
        this.database.query('INSERT INTO resume_local_fields VALUES (?,?,?) ON CONFLICT(user_id,document_id) DO UPDATE SET content=excluded.content').run(userId, id, JSON.stringify(prepared.local))
      }
      this.writeMeta(userId, { ...meta, revision: meta.revision + 1, active_resume_id: input.active_resume_id, updated_at: new Date().toISOString() })
      return { saved: true as const, state: this.editorStateNow(userId) }
    })
  }
  async status(userId: string): Promise<ResumeStatus> {
    this.requireActive(); const id = this.meta(userId).active_pdf_id, row = id ? this.row('resume_pdfs', userId, id) : undefined
    if (!row) return { has_resume: false }
    const content = decoded(row), payload = SyncResumePdfPayloadSchema.parse(content.payload)
    this.validatePdf(userId, content)
    return { has_resume: true, filename: payload.filename, size: content.blobs[0]!.size }
  }
  async read(userId: string): Promise<ResumeFile | undefined> {
    this.requireActive(); const id = this.meta(userId).active_pdf_id, row = id ? this.row('resume_pdfs', userId, id) : undefined
    if (!row) return undefined
    const content = decoded(row), payload = SyncResumePdfPayloadSchema.parse(content.payload); this.validatePdf(userId, content)
    return { filename: payload.filename, bytes: this.blobs.read(userId, content.blobs[0]!) }
  }
  capturePdfInput(userId: string): { key: { type: 'resume_pdf'; id: string }; content: SyncContent } | null {
    this.requireActive()
    const id = this.meta(userId).active_pdf_id
    if (id === null) return null
    const row = this.row('resume_pdfs', userId, id)
    if (!row) throw new AppError('本机选中的原 PDF 源缺失，不能登记任务输入', 409, 'invalid_resume_reference')
    const content = decoded(row); this.validatePdf(userId, content)
    return { key: { type: 'resume_pdf', id }, content }
  }
  async replace(userId: string, filename: string, bytes: Uint8Array): Promise<void> {
    this.requireActive()
    this.unitOfWork.run(userId, [], () => {
      const meta = this.meta(userId), id = meta.active_pdf_id ?? (meta.has_pdf_history ? crypto.randomUUID() : 'pdf'), key: SyncEntityKey = { type: 'resume_pdf', id }
      this.unitOfWork.run(userId, [key], () => {
        const reference = this.blobs.put(userId, bytes, 'application/pdf'), content: SyncContent = { schema_version: 1, deleted: false,
          payload: { filename, file: { $blob: reference.handle } }, blobs: [reference] }
        this.writeSource(userId, id, content, 'resume_pdf', true)
      })
    })
  }
  async delete(userId: string): Promise<boolean> {
    this.requireActive()
    return this.unitOfWork.run(userId, [], () => {
      const id = this.meta(userId).active_pdf_id
      if (!id) return false
      return this.unitOfWork.run(userId, [{ type: 'resume_pdf', id }], () => {
        if (!this.row('resume_pdfs', userId, id)) return false
        this.writeSource(userId, id, { schema_version: 1, deleted: true, payload: null, blobs: [] }, 'resume_pdf', true); return true
      })
    })
  }
  /** Import adds/updates explicit source identities; an absent archive item never deletes a local source. */
  async importArchive(userId: string, snapshot: ResumeArchiveSnapshot, overwrite: boolean): Promise<{ imported: number; skipped: number }> {
    this.requireActive()
    const documents = Object.entries(snapshot.editor?.resumes ?? {})
    const keys: SyncEntityKey[] = [...documents.map(([id]) => ({ type: 'resume_document' as const, id })), ...snapshot.pdfs.map(pdf => ({ type: 'resume_pdf' as const, id: pdf.id }))]
    return this.unitOfWork.run(userId, keys, () => {
      let imported = 0, skipped = 0
      for (const [id, value] of documents) {
        if (!overwrite && this.row('resume_documents', userId, id)) { skipped++; continue }
        const record = value as Record<string, unknown>, prepared = encodeSyncResume(record, (bytes, media) => this.blobs.put(userId, bytes, media))
        this.writeSource(userId, id, prepared.content, 'resume_document', true)
        // Imported device fields cannot replace this device's GitHub credential or editor controls.
        if (!this.database.query('SELECT 1 FROM resume_local_fields WHERE user_id=? AND document_id=?').get(userId, id))
          this.database.query('INSERT INTO resume_local_fields VALUES (?,?,?)').run(userId, id, JSON.stringify(localDefault()))
        imported++
      }
      for (const pdf of snapshot.pdfs) {
        if (!overwrite && this.row('resume_pdfs', userId, pdf.id)) { skipped++; continue }
        const reference = this.blobs.put(userId, pdf.bytes, 'application/pdf')
        this.writeSource(userId, pdf.id, { schema_version: 1, deleted: false, payload: { filename: pdf.filename, file: { $blob: reference.handle } }, blobs: [reference] }, 'resume_pdf', true)
        imported++
      }
      return { imported, skipped }
    })
  }
  /** Stopped-writer migration only; activation and seed are committed by the caller's outer SQLite transaction. */
  importLegacy(userId: string, state: ResumeEditorState, pdfs: ReadonlyArray<{ id: string; filename: string; bytes: Uint8Array }>, assertMigration?: () => void): void {
    assertMigration?.()
    if (this.database.query('SELECT 1 FROM source_migrations WHERE module=?').get('resume')) throw new AppError('简历源已迁移，旧 writer 禁止覆盖', 409, 'source_already_migrated')
    if (this.rows('resume_documents', userId).length || this.rows('resume_pdfs', userId).length || this.database.query('SELECT 1 FROM resume_workspace_state WHERE user_id=?').get(userId))
      throw new AppError('发现未激活的简历源，原资料保留，请处理恢复状态', 409, 'source_migration_incomplete')
    ResumeEditorStateSchema.parse(state)
    for (const [id, record] of Object.entries(state.resumes)) {
      const prepared = encodeSyncResume(record as Record<string, unknown>, (bytes, media) => assertMigration ? this.blobs.putUnpublished(userId, bytes, media, assertMigration) : this.blobs.put(userId, bytes, media))
      this.writeSource(userId, id, prepared.content, 'resume_document', false)
      this.database.query('UPDATE resume_documents SET updated_at=? WHERE user_id=? AND document_id=?').run(prepared.updatedAt, userId, id)
      this.database.query('INSERT INTO resume_local_fields VALUES (?,?,?)').run(userId, id, JSON.stringify(prepared.local))
    }
    for (const pdf of pdfs) {
      const reference = assertMigration ? this.blobs.putUnpublished(userId, pdf.bytes, 'application/pdf', assertMigration) : this.blobs.put(userId, pdf.bytes, 'application/pdf')
      this.writeSource(userId, pdf.id, { schema_version: 1, deleted: false, payload: { filename: pdf.filename, file: { $blob: reference.handle } }, blobs: [reference] }, 'resume_pdf', false)
    }
    this.writeMeta(userId, { revision: state.revision, active_resume_id: state.active_resume_id, active_pdf_id: pdfs[0]?.id ?? null, has_pdf_history: Number(pdfs.length > 0), updated_at: state.updated_at })
    assertMigration?.()
  }
  stageLegacyPdf(userId: string, pdf: { id: string; filename: string; bytes: Uint8Array }, assertMigration: () => void): void {
    assertMigration()
    if (this.database.query('SELECT 1 FROM source_migrations WHERE module=?').get('resume')) throw new AppError('简历源已激活，禁止继续维护写入', 409, 'source_already_migrated')
    if (this.row('resume_pdfs', userId, pdf.id)) throw new AppError('PDF 源已存在，迁移不能覆盖', 409, 'source_migration_conflict')
    const reference = this.blobs.putUnpublished(userId, pdf.bytes, 'application/pdf', assertMigration)
    this.writeSource(userId, pdf.id, { schema_version: 1, deleted: false, payload: { filename: pdf.filename, file: { $blob: reference.handle } }, blobs: [reference] }, 'resume_pdf', false)
    const meta = this.meta(userId)
    this.writeMeta(userId, { ...meta, active_pdf_id: meta.active_pdf_id ?? pdf.id, has_pdf_history: 1 })
    assertMigration()
  }
}
