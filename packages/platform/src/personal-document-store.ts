import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { AppError, type PersonalDocumentExtractor, type PersonalDocumentStore } from '@techspar/core'
import { PortableDocumentTextExtractor } from './knowledge-store.ts'
import { extractOfficeXmlEntries } from './office-archive.ts'

function segment(value: string): string {
  if (!value || value === '.' || value === '..' || value.includes('/') || value.includes('\\')) throw new Error('Invalid path segment')
  return value
}
function within(root: string, ...parts: string[]): string {
  const base = resolve(root); const path = resolve(base, ...parts)
  if (path !== base && !path.startsWith(`${base}${sep}`)) throw new Error('path escapes its allowed directory')
  return path
}
function decode(bytes:Uint8Array):string {
  const encoding=bytes[0]===0xff&&bytes[1]===0xfe?'utf-16le':bytes[0]===0xfe&&bytes[1]===0xff?'utf-16be':'utf-8'
  try{return new TextDecoder(encoding,{fatal:true}).decode(bytes)}catch{throw new AppError('文档文本编码无效；请使用 UTF-8 或带 BOM 的 UTF-16，原件已保留',422,'personal_document_encoding_invalid')}
}
function xmlText(value: string): string {
  return value.replace(/<[^>]+>/g, ' ').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&').replace(/\s+/g, ' ').trim()
}

export class FilePersonalDocumentStore implements PersonalDocumentStore {
  constructor(private readonly dataDir: string) {}
  private directory(userId: string): string { return within(join(this.dataDir, 'users'), segment(userId), 'library') }
  async save(userId: string, storedName: string, bytes: Uint8Array): Promise<void> {
    const directory = this.directory(userId); await mkdir(directory, { recursive: true })
    const target = within(directory, segment(storedName)); const temporary = within(directory, `.${crypto.randomUUID()}.tmp`)
    const handle = await open(temporary, 'wx')
    try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
    try { await rename(temporary, target) } finally { await rm(temporary, { force: true }).catch(() => undefined) }
  }
  read(userId: string, storedName: string): Promise<Uint8Array> { return readFile(within(this.directory(userId), segment(storedName))) }
  async delete(userId: string, storedName: string): Promise<void> { await rm(within(this.directory(userId), segment(storedName)), { force: true }) }
}

export class PortablePersonalDocumentExtractor implements PersonalDocumentExtractor {
  private readonly base = new PortableDocumentTextExtractor()
  async extract(filename: string, bytes: Uint8Array): Promise<string> {
    const suffix = filename.slice(filename.lastIndexOf('.')).toLowerCase()
    if (suffix === '.pdf') return this.base.extract(filename, bytes)
    if (suffix === '.docx' || suffix === '.pptx' || suffix === '.xlsx') {
      const files = extractOfficeXmlEntries(bytes, suffix === '.docx' ? 'docx' : suffix === '.pptx' ? 'pptx' : 'xlsx')
      const names = Object.keys(files).filter((name) => suffix === '.docx' ? name === 'word/document.xml' : suffix === '.pptx' ? /^ppt\/slides\/slide\d+\.xml$/.test(name) : name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(name)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      return names.map((name) => xmlText(decode(files[name]!))).filter(Boolean).join('\n\n')
    }
    const raw = decode(bytes)
    if (suffix === '.html' || suffix === '.htm') return xmlText(raw)
    if(suffix==='.rtf'&&/\\(?:'[0-9a-fA-F]{2}|u-?\d+)/.test(raw))throw new AppError('RTF 包含当前提取器无法验证的编码转义，原件已保留；请转换为 UTF-8 文本后重建索引',422,'personal_document_encoding_invalid')
    if (suffix === '.rtf') return raw.replace(/\\'[0-9a-fA-F]{2}|\\[a-zA-Z]+-?\d* ?|[{}]/g, ' ').replace(/\s+/g, ' ').trim()
    return raw
  }
}
