import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import {
  ProfileFactIdSchema, ProfileStoredViewMarkerSchema, SyncAccountIdSchema, SyncProfileBaselinePayloadSchema,
  SyncProfileHistoryCapsuleSchema, type SyncProfileHistoryCapsule, type SyncProfileLegacyMemoryText,
} from '@techspar/contracts'
import { AppError, assertJsonStructure, canonicalSyncJson, defaultProfile, encodeProfileHistory, validateProfileArchive, type CandidateProfile, type ProfileArchiveSnapshot } from '@techspar/core'
import { sourceLegacyUuid } from './resume-source-migration.ts'

type File = { relativePath: string; hash: string; size: number; kind: 'profile' | 'recovery' | 'os_metadata' }
export type PreparedProfileAccount = {
  accountId: string; files: File[]; capsule: SyncProfileHistoryCapsule
  identity: { name: string; target_role: string }; viewMarker?: CandidateProfile['view_marker']
  historicalSessionIds: string[]
}
const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const canonical = (value: unknown) => canonicalSyncJson(value as Parameters<typeof canonicalSyncJson>[0])
function fail(message: string, code = 'source_migration_invalid_file'): never { throw new AppError(message, 409, code) }

/** Classifies one legacy file. Unsupported fields stop activation; the original bytes remain in the backup. */
export function decodeLegacyProfile(bytes: Uint8Array | undefined, accountId: string, historicalSessionIds: readonly string[], legacyMemoryText: readonly SyncProfileLegacyMemoryText[] = []): Omit<PreparedProfileAccount, 'accountId' | 'files' | 'historicalSessionIds'> {
  let value: unknown = defaultProfile()
  if (bytes) {
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
    catch { fail('旧画像 UTF-8 或 JSON 无效，原文件保留') }
  }
  if (!object(value)) fail('旧画像不是 JSON 对象，原文件保留')
  assertJsonStructure(value)
  const allowed = new Set([...Object.keys(defaultProfile()), 'view_marker', 'due_reviews', 'session_extractions', '_pending_memory', '_drill_applied_attempts'])
  if (Object.keys(value).some(key => !allowed.has(key))) fail('旧画像含未分类的未知字段，原文件保留，请先核对材料')
  const profile = { ...defaultProfile(), ...value }
  const { name, target_role: role, view_marker: viewMarker, due_reviews: dueReviews, session_extractions: extractions = {}, _pending_memory: pending = {}, _drill_applied_attempts: attempts = {}, ...historical } = profile
  if (!Array.isArray(historical.weak_points) || !Array.isArray(historical.strong_points) || !object(extractions) || !object(pending) || !object(attempts)) fail('旧画像事实或历史材料结构无效，原文件保留')
  const identity = SyncProfileBaselinePayloadSchema.parse({ kind: 'identity', name, target_role: role })
  if (identity.kind !== 'identity') fail('画像身份分类错误')
  const mapped = (values: unknown[], kind: string) => values.map((point, index) => {
    if (!object(point)) fail('旧画像事实结构无效，原材料保留')
    if (point.fact_id !== undefined && !ProfileFactIdSchema.safeParse(point.fact_id).success) fail('旧画像事实身份无效，原材料保留')
    return { ...point, fact_id: point.fact_id ?? sourceLegacyUuid(`profile-${kind}-v1`, accountId, canonical([index, point])) }
  })
  const historicalSource = { ...historical, weak_points: mapped(historical.weak_points, 'weak'), strong_points: mapped(historical.strong_points, 'strong') }
  if (!object(historical.stats) || !Array.isArray(historical.stats.score_history)) fail('旧画像统计结构无效，原材料保留')
  const covered = new Set(Object.keys(extractions))
  for (const entry of historical.stats.score_history) {
    if (!object(entry)) fail('旧画像评分历史无效，原材料保留')
    if (entry.session_id !== undefined) {
      if (typeof entry.session_id !== 'string') fail('旧画像会话边界无效，原材料保留')
      covered.add(entry.session_id)
    }
  }
  if (Object.values(attempts).some(applied => applied !== true)) fail('旧画像练习去重边界无法识别，原材料保留')
  if (dueReviews !== undefined && (!Array.isArray(dueReviews) || dueReviews.some(item => !object(item) || Object.keys(item).some(key => !['point', 'topic', 'next_review'].includes(key)) || typeof item.point !== 'string'))) fail('旧画像到期摘要含未识别材料，原文件保留')
  const capsule = SyncProfileHistoryCapsuleSchema.safeParse({
    profile: historicalSource, covered_sessions: [...covered].sort(), unproven_sessions: bytes || legacyMemoryText.length ? [...new Set([...historicalSessionIds, ...legacyMemoryText.flatMap(item => item.session_id ? [item.session_id] : [])])].filter(id => !covered.has(id)).sort() : [],
    covered_drill_attempts: Object.keys(attempts).sort(), accepted_extractions: extractions, accepted_memory_text: pending,
    ...(legacyMemoryText.length ? { legacy_memory_text: legacyMemoryText } : {}),
  })
  if (!capsule.success) fail('旧画像含未支持字段、无效事实或不完整的已接受成果，原文件保留')
  if (new TextEncoder().encode(canonical(capsule.data)).byteLength > 50 * 1024 * 1024) fail('旧画像历史材料超过 50 MiB，原文件保留', 'source_migration_capacity')
  return { capsule: capsule.data, identity: { name: identity.name, target_role: identity.target_role }, ...(viewMarker !== undefined ? { viewMarker: ProfileStoredViewMarkerSchema.strict().parse(viewMarker) } : {}) }
}
/** Converts an explicit legacy personal backup to immutable history; no legacy file writer is recreated. */
export async function prepareLegacyProfileArchive(accountId: string, files: ReadonlyMap<string, Uint8Array>, sessionIds: readonly string[]): Promise<ProfileArchiveSnapshot | undefined> {
  const paths = [...files.keys()].filter(path => path.startsWith('profile/') && path !== 'profile/.DS_Store')
  if (!paths.length) return undefined
  if (paths.some(path => path !== 'profile/profile.json' && path !== 'profile/.DS_Store')) fail('旧画像归档含未分类的恢复材料，请先保全并核对', 'invalid_archive_profile')
  const bytes = files.get('profile/profile.json')
  if (!bytes) fail('旧画像归档缺少原 profile.json', 'invalid_archive_profile')
  const { capsule, identity } = decodeLegacyProfile(bytes, accountId, sessionIds), snapshot: ProfileArchiveSnapshot = { sources: [], blobs: [] }
  const source = encodeProfileHistory(capsule, (bytes, media_type) => {
    const reference = { handle: crypto.randomUUID(), hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, media_type }
    snapshot.blobs.push({ reference, bytes }); return reference
  })
  const baselineId = createHash('sha256').update(canonical(capsule)).digest('hex')
  const content = (payload: import('@techspar/contracts').SyncContent['payload']): import('@techspar/contracts').SyncContent => ({ schema_version: 1, deleted: false, payload, blobs: [] })
  snapshot.sources = [{ key: { type: 'profile_baseline', id: baselineId }, content: source },
    { key: { type: 'profile_baseline', id: 'identity' }, content: content({ kind: 'identity', ...identity }) },
    { key: { type: 'profile_baseline', id: 'selection' }, content: content({ kind: 'selection', baseline_id: baselineId, acknowledged_baselines: [baselineId] }) }]
  await validateProfileArchive(snapshot)
  return snapshot
}
async function entries(path: string) {
  try {
    if (!(await lstat(path)).isDirectory()) fail('旧画像目录含链接或特殊文件，原材料保留', 'source_migration_invalid_path')
    return await readdir(path, { withFileTypes: true })
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
}
/** Full stopped-writer preflight; fact mappings and historical boundaries are stable across resumed runs. */
export async function prepareLegacyProfileSources(dataDir: string, accounts: readonly string[], sessions: ReadonlyMap<string, readonly string[]>, legacyMemory: ReadonlyMap<string, readonly SyncProfileLegacyMemoryText[]> = new Map()): Promise<PreparedProfileAccount[]> {
  const known = new Set(accounts), result = new Map<string, PreparedProfileAccount>()
  if ([...legacyMemory.keys()].some(account => !known.has(account))) fail('旧画像记忆文本缺少账户归属，原数据库保留', 'source_migration_account_mapping_required')
  for (const entry of await entries(join(dataDir, 'users'))) {
    if (entry.isFile()) continue
    if (!entry.isDirectory() || !SyncAccountIdSchema.safeParse(entry.name).success) fail('旧画像账户目录无效，原材料保留', 'source_migration_invalid_path')
    const account = entry.name, files: File[] = []; let profileBytes: Uint8Array | undefined
    for (const file of await entries(join(dataDir, 'users', account, 'profile'))) {
      if (!known.has(account)) fail('旧画像材料没有账户归属，原文件保留', 'source_migration_account_mapping_required')
      const path = join(dataDir, 'users', account, 'profile', file.name), info = await lstat(path)
      if (!info.isFile()) fail('旧画像含链接、目录或特殊文件，原材料保留', 'source_migration_invalid_path')
      const kind = file.name === 'profile.json' ? 'profile' : file.name === '.DS_Store' ? 'os_metadata' : /^\.profile\.json\..+\.tmp$/.test(file.name) ? 'recovery' : undefined
      if (!kind) fail('旧画像目录含未识别材料，原文件保留', 'source_migration_unknown_file')
      if (info.size > 50 * 1024 * 1024) fail('旧画像文件超过 50 MiB，原文件保留', 'source_migration_capacity')
      const bytes = await readFile(path)
      if (kind === 'profile') profileBytes = bytes
      files.push({ relativePath: `users/${account}/profile/${file.name}`, hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.byteLength, kind })
    }
    if (known.has(account)) result.set(account, { accountId: account, files: files.sort((a, b) => a.relativePath < b.relativePath ? -1 : 1), historicalSessionIds: [...sessions.get(account) ?? []].sort(), ...decodeLegacyProfile(profileBytes, account, sessions.get(account) ?? [], legacyMemory.get(account) ?? []) })
  }
  for (const account of accounts) if (!result.has(account)) result.set(account, { accountId: account, files: [], historicalSessionIds: [...sessions.get(account) ?? []].sort(), ...decodeLegacyProfile(undefined, account, sessions.get(account) ?? [], legacyMemory.get(account) ?? []) })
  return [...result.values()].sort((a, b) => a.accountId < b.accountId ? -1 : 1)
}
