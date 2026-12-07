import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { SyncAccountIdSchema, SyncEntityKeySchema, SyncKnowledgeDocumentPayloadSchema, SyncKnowledgeTopicPayloadSchema } from '@techspar/contracts'
import { AppError, MAX_KNOWLEDGE_UPLOAD_BYTES, type KnowledgeArchiveSnapshot, type TopicMap } from '@techspar/core'
import { sourceLegacyUuid } from './resume-source-migration.ts'
import presetData from '../assets/preset-topics.json' with { type: 'json' }

type File = { relativePath: string; hash: string; size: number; kind: 'topics' | 'preset_state' | 'document' | 'high_frequency' | 'recovery' | 'os_metadata'; id?: string; directoryId?: string; filename?: string; topicId?: string }
export type PreparedKnowledgeAccount = { accountId: string; files: File[]; topics: Array<{ id: string; name: string; icon: string; directoryId: string }>; defaults: Array<{ id: string; directoryId: string; filename: string; text: string }>; idMap: Record<string, string>; directoryMap: Record<string, string> }
const presets = presetData as Array<{ key: string; name: string; icon: string; dir: string; readme: string }>
const plain = (value: string) => value.length > 0 && value !== '.' && value !== '..' && !/[\u0000-\u001f/\\]/.test(value)
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
function failure(message: string, code = 'source_migration_invalid_file'): never { throw new AppError(message, 409, code) }
export const knowledgePresetSources = (_account: string) => presets.map(preset => ({ key: preset.key, name: preset.name, icon: preset.icon,
  directoryId: sourceLegacyUuid('knowledge-preset-directory-v1', '', preset.dir), documentId: sourceLegacyUuid('knowledge-preset-document-v1', '', `${preset.dir}/README.md`), readme: preset.readme }))
export function decodeKnowledgeUtf8(bytes: Uint8Array): string { try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return failure('旧知识资料不是有效 UTF-8，原文件保留') } }
async function entries(path: string) {
  try { if (!(await lstat(path)).isDirectory()) failure('旧知识资料目录含链接或特殊文件', 'source_migration_invalid_path'); return await readdir(path, { withFileTypes: true }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
}
async function read(path: string, relativePath: string, kind: File['kind']): Promise<{ file: File; bytes: Uint8Array }> {
  const info = await lstat(path)
  if (!info.isFile()) failure('旧知识资料含链接、目录或特殊文件，原材料保留', 'source_migration_invalid_path')
  if (info.size > MAX_KNOWLEDGE_UPLOAD_BYTES) failure('旧知识资料超过 20 MB，原文件保留', 'source_migration_capacity')
  const bytes = await readFile(path)
  return { file: { relativePath, kind, size: bytes.byteLength, hash: createHash('sha256').update(bytes).digest('hex') }, bytes }
}
/** Preflight every file; large document bytes are discarded after validation and staged one file at a time. */
export async function prepareLegacyKnowledgeSources(dataDir: string, accounts: readonly string[]): Promise<PreparedKnowledgeAccount[]> {
  const known = new Set(accounts), userEntries = await entries(join(dataDir, 'users')), result: PreparedKnowledgeAccount[] = []
  for (const entry of userEntries) {
    if (entry.isFile()) continue
    if (!entry.isDirectory() || !plain(entry.name)) failure('旧用户资料含目录链接或无效账户', 'source_migration_invalid_path')
    const account = entry.name, userDir = join(dataDir, 'users', account), files: File[] = []
    let topicValue: unknown = {}, stateValue: unknown = { seeded_keys: [] }
    for (const [filename, kind] of [['topics.json', 'topics'], ['.preset_topics_state.json', 'preset_state']] as const) {
      let file
      try { file = await read(join(userDir, filename), `users/${account}/${filename}`, kind) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
      if (!known.has(account)) failure('旧知识资料缺少账户归属', 'source_migration_account_mapping_required')
      let value: unknown
      try { value = JSON.parse(decodeKnowledgeUtf8(file.bytes)) } catch (error) { if (error instanceof AppError) throw error; failure('旧知识 JSON 无效，原材料保留') }
      if (kind === 'topics') topicValue = value; else stateValue = value
      files.push(file.file)
    }
    if (!object(topicValue) || !object(stateValue) || Object.keys(stateValue).some(key => key !== 'seeded_keys') || !Array.isArray(stateValue.seeded_keys) || stateValue.seeded_keys.some(key => typeof key !== 'string')) failure('旧知识主题或初始化记录结构无法识别')
    const topics: TopicMap = Object.create(null)
    for (const [id, value] of Object.entries(topicValue)) {
      if (!plain(id) || !object(value) || Object.keys(value).length !== 3 || typeof value.name !== 'string' || typeof value.icon !== 'string' || typeof value.dir !== 'string' || !plain(value.dir)) failure('旧知识主题含未知字段或路径，原材料保留')
      topics[id] = { name: value.name, icon: value.icon, dir: value.dir }
    }
    const seeded = new Set(stateValue.seeded_keys as string[]), defaults: PreparedKnowledgeAccount['defaults'] = []
    // A prior seeded/deleted key is deletion evidence and must never be initialized again.
    for (const preset of presets) if (!seeded.has(preset.key) && !topics[preset.key]) topics[preset.key] = { name: preset.name, icon: preset.icon, dir: preset.dir }
    const idMap: Record<string, string> = Object.create(null), directoryMap: Record<string, string> = Object.create(null)
    for (const [id, topic] of Object.entries(topics)) {
      idMap[id] = SyncEntityKeySchema.safeParse({ type: 'knowledge_topic', id }).success ? id : sourceLegacyUuid('knowledge-topic', account, id)
      directoryMap[topic.dir] = presets.some(preset => preset.dir === topic.dir) ? sourceLegacyUuid('knowledge-preset-directory-v1', '', topic.dir) : sourceLegacyUuid('knowledge-directory', account, topic.dir)
      SyncKnowledgeTopicPayloadSchema.parse({ name: topic.name, icon: topic.icon, directoryId: directoryMap[topic.dir] })
    }
    if (new Set(Object.values(idMap)).size !== Object.keys(idMap).length) failure('旧知识主题身份映射冲突')
    for (const directory of await entries(join(userDir, 'knowledge'))) {
      if (directory.name === '.DS_Store' && directory.isFile()) { files.push((await read(join(userDir, 'knowledge', directory.name), `users/${account}/knowledge/${directory.name}`, 'os_metadata')).file); continue }
      if (!directory.isDirectory() || !plain(directory.name)) failure('旧知识目录含链接或未识别资料', 'source_migration_invalid_path')
      for (const item of await entries(join(userDir, 'knowledge', directory.name))) {
        const relativePath = `users/${account}/knowledge/${directory.name}/${item.name}`
        const kind = item.name === '.DS_Store' ? 'os_metadata' : item.name.endsWith('.md') ? directoryMap[directory.name] ? 'document' : 'recovery'
          : /^\..+\.tmp$/.test(item.name) ? 'recovery' : undefined
        if (!kind) failure('旧知识目录含未识别文件，原材料保留', 'source_migration_unknown_file')
        if (!known.has(account)) failure('旧知识资料缺少账户归属', 'source_migration_account_mapping_required')
        const { file, bytes } = await read(join(userDir, 'knowledge', directory.name, item.name), relativePath, kind)
        if (kind === 'document') {
          decodeKnowledgeUtf8(bytes)
          file.directoryId = directoryMap[directory.name]!
          file.filename = item.name
          file.id = item.name === 'README.md' && presets.some(preset => preset.dir === directory.name)
            ? sourceLegacyUuid('knowledge-preset-document-v1', '', `${directory.name}/README.md`) : sourceLegacyUuid('knowledge-document', account, relativePath)
          SyncKnowledgeDocumentPayloadSchema.parse({ directoryId: file.directoryId, filename: file.filename, body: { $blob: crypto.randomUUID() } })
        }
        files.push(file)
      }
    }
    for (const item of await entries(join(userDir, 'high_freq'))) {
      const relativePath = `users/${account}/high_freq/${item.name}`, oldTopic = item.name.endsWith('.md') ? item.name.slice(0, -3) : ''
      const kind = item.name === '.DS_Store' ? 'os_metadata' : oldTopic ? idMap[oldTopic] ? 'high_frequency' : 'recovery' : /^\..+\.tmp$/.test(item.name) ? 'recovery' : undefined
      if (!kind) failure('旧高频题含未识别文件，原材料保留', 'source_migration_unknown_file')
      if (!known.has(account)) failure('旧高频题缺少账户归属', 'source_migration_account_mapping_required')
      const { file, bytes } = await read(join(userDir, 'high_freq', item.name), relativePath, kind)
      if (kind === 'high_frequency') { decodeKnowledgeUtf8(bytes); file.topicId = idMap[oldTopic]! }
      files.push(file)
    }
    for (const preset of presets) if (!seeded.has(preset.key) && topics[preset.key]) {
      const topic = topics[preset.key]!, directoryId = directoryMap[topic.dir]!
      if (!files.some(file => file.kind === 'document' && file.directoryId === directoryId && file.filename === 'README.md') && !defaults.some(value => value.directoryId === directoryId))
        defaults.push({ id: topic.dir === preset.dir ? sourceLegacyUuid('knowledge-preset-document-v1', '', `${preset.dir}/README.md`) : sourceLegacyUuid('knowledge-legacy-default', account, topic.dir), directoryId, filename: 'README.md', text: preset.readme })
    }
    if (known.has(account)) result.push({ accountId: account, files: files.sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0), topics: Object.entries(topics).map(([id, topic]) => ({ id: idMap[id]!, name: topic.name, icon: topic.icon, directoryId: directoryMap[topic.dir]! })), defaults, idMap, directoryMap })
  }
  for (const account of accounts) if (!result.some(value => value.accountId === account)) {
    const sources = knowledgePresetSources(account)
    result.push({ accountId: account, files: [], topics: sources.map(value => ({ id: value.key, name: value.name, icon: value.icon, directoryId: value.directoryId })), defaults: sources.map(value => ({ id: value.documentId, directoryId: value.directoryId, filename: 'README.md', text: value.readme })), idMap: Object.fromEntries(sources.map(value => [value.key, value.key])), directoryMap: Object.fromEntries(presets.map(value => [value.dir, sourceLegacyUuid('knowledge-preset-directory-v1', '', value.dir)])) })
  }
  return result.sort((a, b) => a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0)
}

/** Archives use the same legacy preflight rules in a private temporary tree, then discard it. */
export async function prepareLegacyKnowledgeArchive(owner: string, files: ReadonlyMap<string, Uint8Array>): Promise<KnowledgeArchiveSnapshot | undefined> {
  const selected = [...files].filter(([path]) => /^(?:topics\.json$|\.preset_topics_state\.json$|knowledge\/|high_freq\/)/.test(path))
  if (!selected.length) return undefined
  SyncAccountIdSchema.parse(owner)
  if (!files.has('topics.json')) throw new AppError('归档知识资料缺少主题映射，未导入', 400, 'invalid_archive_knowledge')
  const temporary = await mkdtemp(join(tmpdir(), 'techspar-legacy-knowledge-archive-'))
  try {
    for (const [relative, bytes] of selected) {
      if (relative.split('/').some(part => !plain(part))) throw new AppError('归档知识资料路径无效，未导入', 400, 'invalid_archive_knowledge')
      const path = join(temporary, 'users', owner, relative)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await writeFile(path, bytes, { mode: 0o600 })
    }
    const prepared = (await prepareLegacyKnowledgeSources(temporary, [owner]))[0]!
    if (prepared.files.some(file => file.kind === 'recovery')) throw new AppError('旧归档含已删除主题或未完成写入材料，请先恢复原材料，未导入', 400, 'archive_knowledge_recovery_required')
    const documents = [...prepared.defaults], highFrequencies: KnowledgeArchiveSnapshot['highFrequencies'] = []
    for (const file of prepared.files) {
      if (file.kind === 'document') documents.push({ id: file.id!, directoryId: file.directoryId!, filename: file.filename!, text: decodeKnowledgeUtf8(await readFile(join(temporary, file.relativePath))) })
      if (file.kind === 'high_frequency') highFrequencies.push({ topicId: file.topicId!, text: decodeKnowledgeUtf8(await readFile(join(temporary, file.relativePath))) })
    }
    return { initialized: true, topics: prepared.topics, documents, highFrequencies }
  } finally { await rm(temporary, { recursive: true }) }
}
