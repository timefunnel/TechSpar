import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { CopilotLocalRuntimeSchema, SyncAccountIdSchema, SyncEntityKeySchema, SyncCopilotTurnSchema, type SyncContent } from '@techspar/contracts'
import { AppError, canonicalSyncJson, encodeCopilotPrepSource, encodeCopilotSessionSource, portableCopilotPrepResult } from '@techspar/core'
import { readCopilotOutputs } from './copilot-repository.ts'

export type CopilotSourceKind = 'copilot_prep' | 'copilot_session'
export type LegacyCopilotRecord = { id: string; accountId: string; kind: CopilotSourceKind; hash: string; content: SyncContent; bytes: Uint8Array; runtime?: ReturnType<typeof CopilotLocalRuntimeSchema.parse> }
export type PreparedCopilotAccount = { accountId: string; files: []; preps: Array<{ id: string; hash: string; checkpoint_hash: string }>; sessions: Array<{ id: string; hash: string }> }
export type CopilotLegacyParent = { hash: string; nodeIds: ReadonlySet<string> }
const fields = { copilot_prep: ['prep_id', 'user_id', 'company', 'position', 'jd_text', 'status', 'progress', 'error', 'result', 'created_at'], copilot_session: ['session_id', 'user_id', 'prep_id', 'conversation', 'last_node_id', 'turn_count', 'status', 'created_at', 'updated_at'] } as const
const tables = { copilot_prep: 'copilot_preps', copilot_session: 'copilot_realtime_sessions' } as const
const canonical = (value: unknown) => canonicalSyncJson(value as Parameters<typeof canonicalSyncJson>[0])
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')
function fail(message: string, code = 'source_migration_invalid_file'): never { throw new AppError(message, 503, code) }
function json(value: string): unknown { try { return JSON.parse(value) } catch { return fail('旧 Copilot JSON 无效，原 SQL 保留') } }
function text(value: unknown): string { if (typeof value !== 'string') fail('旧 Copilot 字段类型无效，原 SQL 保留'); return value }
function schema(database: Database, kind: CopilotSourceKind): void {
  const actual = database.query<{ name: string }, []>(`PRAGMA table_info(${tables[kind]})`).all().map(row => row.name)
  if (actual.length !== fields[kind].length || fields[kind].some(field => !actual.includes(field))) fail('旧 Copilot SQL 含未知或缺失字段，请先核对，原记录保留', 'source_migration_unknown_field')
}
function rawRecord(database: Database, kind: CopilotSourceKind, account: string, id: string): Record<string, unknown> {
  const primary = kind === 'copilot_prep' ? 'prep_id' : 'session_id', selected = fields[kind].map(field => field === 'turn_count' ? field : `CAST(${field} AS BLOB) AS ${field}`)
  const row = database.query<Record<string, unknown>, [string, string]>(`SELECT ${selected.join(',')} FROM ${tables[kind]} WHERE user_id=? AND ${primary}=?`).get(account, id)
  if (!row) fail('旧 Copilot 原 SQL 在预检期间消失', 'source_migration_writer_active')
  const decoder = new TextDecoder('utf-8', { fatal: true }), result: Record<string, unknown> = {}
  for (const field of fields[kind]) {
    if (field === 'turn_count' || row[field] === null) { result[field] = row[field]; continue }
    if (!(row[field] instanceof Uint8Array) || row[field].byteLength > 50 * 1024 * 1024) fail('旧 Copilot 字段无法读取或超过 50 MiB，原 SQL 保留')
    try { result[field] = decoder.decode(row[field]) } catch { fail('旧 Copilot 原字段 UTF-8 无效，原 SQL 保留') }
  }
  SyncAccountIdSchema.parse(result.user_id); SyncEntityKeySchema.parse({ type: kind, id: result[primary] })
  return result
}
/** Old turn identities depend on the original session and ordinal, not the mapped account or workspace. */
function legacyMessageId(sessionId: string, index: number): string {
  const value = createHash('sha256').update(`copilot-turn-v1/${sessionId}/${index}`).digest('hex').slice(0, 32)
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-5${value.slice(13, 16)}-${((parseInt(value[16]!, 16) & 3) | 8).toString(16)}${value.slice(17, 20)}-${value.slice(20)}`
}
export function readLegacyCopilotRecord(database: Database, kind: CopilotSourceKind, account: string, id: string, instanceId: string, parents: ReadonlyMap<string, CopilotLegacyParent> = new Map()): LegacyCopilotRecord {
  const raw = rawRecord(database, kind, account, id), writer = { instance_id: instanceId, generation: '1' }, outputs = kind === 'copilot_session' ? readCopilotOutputs(database, account, id, true) : undefined, recordHash = hash(outputs?.length ? { ...raw, outputs } : raw)
  let bytes: Uint8Array | undefined
  const put = (value: Uint8Array, media_type: string) => { bytes = value; return { handle: instanceId, hash: createHash('sha256').update(value).digest('hex'), size: value.byteLength, media_type } }
  if (kind === 'copilot_prep') {
    const status = text(raw.status), progress = text(raw.progress), error = text(raw.error)
    if (!['running', 'done', 'error', 'prepared'].includes(status)) fail('旧 Copilot 准备状态无法识别，原 SQL 保留')
    const result = raw.result === null ? null : portableCopilotPrepResult(json(text(raw.result)), account)
    if (status === 'done' && !result) fail('旧 Copilot 标记完成但缺少原成果，原 SQL 保留')
    const content = encodeCopilotPrepSource({ company: text(raw.company), position: text(raw.position), created_at: text(raw.created_at), status: result ? 'done' : 'prepared', writer }, { jd_text: text(raw.jd_text), result }, put)
    const runtime = status === 'running' ? { status: 'error' as const, progress, error: '旧 Copilot 执行结果未知，请确认后重新发起' } : status === 'error' ? { status: 'error' as const, progress, error } : undefined
    return { id, accountId: account, kind, hash: recordHash, content, bytes: bytes!, ...(runtime ? { runtime: CopilotLocalRuntimeSchema.parse(runtime) } : {}) }
  }
  const prepId = text(raw.prep_id), parent = parents.get(prepId)
  if (!parent) fail('旧 Copilot 会话缺少同账户完整准备成果，原 SQL 保留', 'source_migration_orphan_reference')
  const original = json(text(raw.conversation))
  if (!Array.isArray(original)) fail('旧 Copilot conversation 不是数组，原 SQL 保留')
  let prior: string | null = null
  const conversation = original.map((value, index) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('旧 Copilot 消息不是合法对象，原 SQL 保留')
    const record = value as Record<string, unknown>, messageId = record.message_id ?? legacyMessageId(id, index), parsed = SyncCopilotTurnSchema.parse({ ...record, message_id: messageId, parent_message_id: record.parent_message_id === undefined ? prior : record.parent_message_id })
    if (parsed.parent_message_id !== prior) fail('旧 Copilot 消息祖先不一致，原 SQL 保留')
    prior = parsed.message_id; return parsed
  })
  const nodeId = raw.last_node_id === null ? null : text(raw.last_node_id)
  if (nodeId !== null && !parent.nodeIds.has(nodeId)) fail('旧 Copilot 会话游标不属于原准备策略树，原 SQL 保留', 'source_migration_orphan_reference')
  const status = text(raw.status)
  if (!['active', 'stopped'].includes(status)) fail('旧 Copilot 会话状态无法识别，原 SQL 保留')
  const content = encodeCopilotSessionSource({ prep_id: prepId, prep_hash: parent.hash, status: status as 'active' | 'stopped', created_at: text(raw.created_at), updated_at: text(raw.updated_at), writer }, { conversation, outputs: outputs ?? [], last_node_id: nodeId, turn_count: raw.turn_count }, put)
  return { id, accountId: account, kind, hash: recordHash, content, bytes: bytes! }
}
function *identities(database: Database, kind: CopilotSourceKind) {
  const primary = kind === 'copilot_prep' ? 'prep_id' : 'session_id', statement = database.prepare<{ id: string; user_id: string }, []>(`SELECT ${primary} AS id,user_id FROM ${tables[kind]} ORDER BY user_id,${primary}`)
  try { yield* statement.iterate() } finally { statement.finalize() }
}
/** Preflight each original once; manifests contain identities/hashes, not copies of every model body. */
export function prepareLegacyCopilotSources(database: Database, accounts: readonly string[], instanceId: string): PreparedCopilotAccount[] {
  for (const kind of ['copilot_prep', 'copilot_session'] as const) schema(database, kind)
  if (database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='copilot_session_outputs'").get()) {
    const actual = database.query<{ name: string }, []>('PRAGMA table_info(copilot_session_outputs)').all().map(row => row.name), expected = ['user_id', 'session_id', 'position', 'content']
    if (actual.length !== expected.length || expected.some(field => !actual.includes(field))) fail('旧 Copilot 成果表含未知或缺失字段，原 SQL 保留', 'source_migration_unknown_field')
    if (database.query('SELECT 1 FROM copilot_session_outputs o LEFT JOIN copilot_realtime_sessions s ON s.user_id=o.user_id AND s.session_id=o.session_id WHERE s.session_id IS NULL LIMIT 1').get()) fail('旧 Copilot 成果缺少原会话，原 SQL 保留', 'source_migration_orphan_reference')
  }
  const result = accounts.map(accountId => ({ accountId, files: [] as [], preps: [] as PreparedCopilotAccount['preps'], sessions: [] as PreparedCopilotAccount['sessions'] })), byAccount = new Map(result.map(source => [source.accountId, source])), parents = new Map(accounts.map(account => [account, new Map<string, CopilotLegacyParent>()]))
  for (const row of identities(database, 'copilot_prep')) {
    const source = byAccount.get(row.user_id); if (!source) fail('旧 Copilot 准备没有已确认账户归属，原 SQL 保留', 'source_migration_account_mapping_required')
    const record = readLegacyCopilotRecord(database, 'copilot_prep', row.user_id, row.id, instanceId), checkpoint = JSON.parse(new TextDecoder().decode(record.bytes)) as { result: null | { question_strategy_tree: { nodes: Record<string, unknown> } } }
    source.preps.push({ id: row.id, hash: record.hash, checkpoint_hash: record.content.blobs[0]!.hash })
    if (checkpoint.result) parents.get(row.user_id)!.set(row.id, { hash: record.content.blobs[0]!.hash, nodeIds: new Set(Object.keys(checkpoint.result.question_strategy_tree.nodes)) })
  }
  for (const row of identities(database, 'copilot_session')) {
    const source = byAccount.get(row.user_id); if (!source) fail('旧 Copilot 会话没有已确认账户归属，原 SQL 保留', 'source_migration_account_mapping_required')
    const record = readLegacyCopilotRecord(database, 'copilot_session', row.user_id, row.id, instanceId, parents.get(row.user_id)!)
    source.sessions.push({ id: row.id, hash: record.hash })
  }
  return result
}
