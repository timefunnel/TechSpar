import { lstat, open, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { ResumeEditorStateSchema, SyncAccountIdSchema, SyncEntityKeySchema, SyncResumePdfPayloadSchema, type ResumeEditorState } from '@techspar/contracts'
import { AppError, MAX_EDITOR_STATE_BYTES, MAX_RESUME_BYTES, encodeSyncResume, type ResumeArchiveSnapshot } from '@techspar/core'

export type PreparedResumeFile = { relativePath: string; hash: string; size: number; kind: 'editor' | 'pdf' | 'incomplete_write' | 'os_metadata'; filename: string; id?: string }
export type PreparedResumeAccount = { accountId: string; files: PreparedResumeFile[]; idMap: Record<string, string> }
export function sourceLegacyUuid(namespace: string, accountId: string, identity: string): string {
  const hex = createHash('sha256').update(JSON.stringify([namespace, accountId, identity])).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}
async function fileHash(path: string): Promise<string> { const hash = createHash('sha256'); for await (const bytes of createReadStream(path)) hash.update(bytes); return hash.digest('hex') }
export async function readLegacyResumeState(path: string | undefined, accountId: string, expectedMap?: Record<string, string>): Promise<{ state: ResumeEditorState; idMap: Record<string, string> }> {
  const empty: ResumeEditorState = { schema_version: 1, revision: 0, resumes: {}, active_resume_id: null, updated_at: '' }
  if (!path) return { state: empty, idMap: {} }
  return decodeLegacyResumeState(await readFile(path), accountId, expectedMap)
}
function decodeLegacyResumeState(bytes: Uint8Array, accountId: string, expectedMap?: Record<string, string>): { state: ResumeEditorState; idMap: Record<string, string> } {
  let value: unknown
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { throw new AppError('旧模板简历 UTF-8 或 JSON 无效，原文件保留', 409, 'source_migration_invalid_file') }
  const parsed = ResumeEditorStateSchema.safeParse(value)
  if (!parsed.success) throw new AppError('旧模板简历结构或引用无效，原文件保留', 409, 'source_migration_invalid_file')
  if (new TextEncoder().encode(JSON.stringify(parsed.data.resumes)).byteLength > MAX_EDITOR_STATE_BYTES) throw new AppError('旧模板简历超过现有 10 MB 上限，原文件保留', 413, 'source_migration_capacity')
  const idMap: Record<string, string> = Object.create(null), resumes: Record<string, unknown> = Object.create(null)
  for (const [oldId, source] of Object.entries(parsed.data.resumes)) {
    const id = expectedMap?.[oldId] ?? (SyncEntityKeySchema.safeParse({ type: 'resume_document', id: oldId }).success ? oldId : sourceLegacyUuid('resume-document', accountId, oldId))
    SyncEntityKeySchema.parse({ type: 'resume_document', id })
    idMap[oldId] = id
    const record = { ...source as Record<string, unknown>, id }
    encodeSyncResume(record, (bytes, mediaType) => { const hash = createHash('sha256').update(bytes).digest('hex'); return {
      handle: sourceLegacyUuid('resume-preflight-blob', accountId, hash), hash, size: bytes.byteLength, media_type: mediaType,
    } })
    resumes[id] = record
  }
  if (new Set(Object.values(idMap)).size !== Object.keys(idMap).length) throw new AppError('模板简历身份映射冲突，原文件保留', 409, 'source_migration_identity_conflict')
  return { state: { ...parsed.data, resumes, active_resume_id: parsed.data.active_resume_id ? idMap[parsed.data.active_resume_id]! : null }, idMap }
}
/** Old archive files are preflighted as a complete module before any target source/database writes. */
export async function prepareLegacyResumeArchive(owner: string, files: ReadonlyMap<string, Uint8Array>): Promise<ResumeArchiveSnapshot> {
  const result: ResumeArchiveSnapshot = { pdfs: [] }
  for (const [path, bytes] of [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (!path.startsWith('resume/')) continue
    const filename = path.slice(7)
    if (filename === 'editor-state.json') {
      result.editor = decodeLegacyResumeState(bytes, owner).state
      // Portable archives never import a device credential, even when an old archive carried one.
      for (const value of Object.values(result.editor.resumes)) { const record = value as Record<string, unknown>; record.basic = { ...record.basic as Record<string, unknown>, githubKey: '' } }
    } else if (filename.toLowerCase().endsWith('.pdf') && !filename.includes('/')) {
      SyncResumePdfPayloadSchema.parse({ filename, file: { $blob: crypto.randomUUID() } })
      if (bytes.byteLength > MAX_RESUME_BYTES || !Buffer.from(bytes.subarray(0, 1024)).toString('latin1').includes('%PDF-'))
        throw new AppError('归档 PDF 简历无效或超过 50 MB，未导入', 400, 'invalid_archive_resume')
      result.pdfs.push({ id: result.pdfs.length ? sourceLegacyUuid('resume-archive-pdf', owner, path) : 'pdf', filename, bytes })
    } else throw new AppError('归档简历含未识别或未完成写入资料，请先恢复原材料，未导入', 400, 'archive_resume_recovery_required')
  }
  return result
}
/** Preflight reads one account at a time; PDF bytes are loaded only during their individual staged transaction. */
export async function prepareLegacyResumeSources(dataDir: string, accounts: readonly string[], previous: readonly PreparedResumeAccount[] = []): Promise<PreparedResumeAccount[]> {
  const users = join(dataDir, 'users'), known = new Set(accounts), result: PreparedResumeAccount[] = []
  try { if (!(await lstat(users)).isDirectory()) throw new AppError('用户资料根目录不是独立目录', 409, 'source_migration_invalid_path') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  for (const account of await readdir(users, { withFileTypes: true })) {
    if (account.isSymbolicLink()) throw new AppError('用户资料含目录链接，简历迁移停止', 409, 'source_migration_invalid_path')
    if (!account.isDirectory()) continue
    const directory = join(users, account.name, 'resume'); let entries
    try { if (!(await lstat(directory)).isDirectory()) throw new AppError('旧简历目录不是独立目录', 409, 'source_migration_invalid_path'); entries = await readdir(directory, { withFileTypes: true }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    if (!known.has(account.name) && entries.length) throw new AppError('旧简历缺少账户归属，原文件保留', 409, 'source_migration_account_mapping_required')
    if (!entries.length) continue
    SyncAccountIdSchema.parse(account.name)
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    const prior = previous.find(value => value.accountId === account.name), files: PreparedResumeFile[] = []
    let primaryPdfSeen = false
    for (const entry of entries) {
      const path = join(directory, entry.name), info = await lstat(path)
      if (!info.isFile()) throw new AppError('旧简历目录含链接、子目录或特殊文件，原资料保留', 409, 'source_migration_invalid_path')
      const kind = entry.name === 'editor-state.json' ? 'editor' : entry.name.toLowerCase().endsWith('.pdf') ? 'pdf'
        : /^\.[0-9a-f-]+\.(upload|editor-state)$/.test(entry.name) ? 'incomplete_write' : entry.name === '.DS_Store' ? 'os_metadata' : undefined
      if (!kind) throw new AppError('旧简历目录有未识别资料，请先确认其用途；原文件保留', 409, 'source_migration_unknown_file')
      if (info.size > (kind === 'pdf' ? MAX_RESUME_BYTES : 128 * 1024 * 1024)) throw new AppError('旧简历文件超过迁移大小上限，原文件保留', 413, 'source_migration_capacity')
      const relativePath = `users/${account.name}/resume/${entry.name}`, hash = await fileHash(path)
      const file: PreparedResumeFile = { relativePath, filename: entry.name, hash, size: info.size, kind }
      if (kind === 'pdf') {
        file.id = prior?.files.find(value => value.relativePath === relativePath)?.id ?? (primaryPdfSeen ? sourceLegacyUuid('resume-pdf', account.name, relativePath) : 'pdf')
        primaryPdfSeen = true
        SyncResumePdfPayloadSchema.parse({ filename: entry.name, file: { $blob: crypto.randomUUID() } })
        const handle = await open(path, 'r'), buffer = Buffer.alloc(Math.min(1024, info.size))
        try { const { bytesRead } = await handle.read(buffer); if (!buffer.subarray(0, bytesRead).toString('latin1').includes('%PDF-')) throw new AppError('旧简历 PDF 文件头无效，原文件保留', 409, 'source_migration_invalid_file') }
        finally { await handle.close() }
      }
      files.push(file)
    }
    const pdfIds = files.filter(file => file.kind === 'pdf').map(file => file.id!)
    if (new Set(pdfIds).size !== pdfIds.length || pdfIds.some(id => !SyncEntityKeySchema.safeParse({ type: 'resume_pdf', id }).success))
      throw new AppError('PDF 简历身份映射冲突，原文件保留', 409, 'source_migration_identity_conflict')
    files.sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0)
    const editor = files.find(file => file.kind === 'editor')
    const prepared = await readLegacyResumeState(editor ? join(dataDir, editor.relativePath) : undefined, account.name, prior?.idMap)
    result.push({ accountId: account.name, files, idMap: prepared.idMap })
  }
  return result.sort((a, b) => a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0)
}
