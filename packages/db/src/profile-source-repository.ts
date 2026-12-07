import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import {
  ProfileBaselineIdSchema, ProfileFactIdSchema, ProfileStoredViewMarkerSchema, ProfileViewedResponseSchema, SyncContentSchema,
  SyncEntityKeySchema, SyncProfileArtifactPayloadSchema, SyncProfileBaselinePayloadSchema,
  SyncProfileBasisSchema, SyncProfileEventPayloadSchema, SyncProfileHistoryCapsuleSchema,
  type SyncContent, type SyncEntityKey, type SyncProfileArtifactBody, type SyncProfileArtifactPayload,
  type SyncProfileBasis, type SyncProfileEventBody, type SyncProfileHistoryCapsule,
} from '@techspar/contracts'
import {
  AppError, canonicalSyncJson, decodeProfileArtifact, decodeProfileEvent, decodeProfileHistory,
  defaultProfile, encodeProfileArtifact, encodeProfileEvent, encodeProfileHistory, orderProfileEvents, profileArtifactReferences, profileMemorySourceEntries, projectProfileSources,
  sameSyncEntityContent, type CandidateProfile, type ProfileSourceArtifact, type ProfileSourceEvent,
  type ProfileSourceRepository, type ProfileSourceSnapshot, type ProfileViewMarker,
  type SourceUnitOfWork, type SourceWriterFence, type ProfileMemorySourceSnapshot, type ProfileReviewState, validateProfileArchive, type ProfileArchiveSnapshot,
} from '@techspar/core'
import type { BunSyncBlobRepository } from './sync-blob-repository.ts'
import type { SyncSourceAdapter } from './sync-repository.ts'

type Kind = 'profile_baseline' | 'profile_event' | 'profile_artifact'
type Row = { entity_id: string; content: string }
export const profileSourceTables = { profile_baseline: 'profile_baselines', profile_event: 'profile_events', profile_artifact: 'profile_artifacts' } as const
const tables = profileSourceTables
const canonical = (value: unknown) => canonicalSyncJson(value as Parameters<typeof canonicalSyncJson>[0])
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')
const contentOf = (row: Row) => SyncContentSchema.parse(JSON.parse(row.content))
const live = (payload: SyncContent['payload']): SyncContent => ({ schema_version: 1, deleted: false, payload, blobs: [] })
function fail(message: string, code = 'invalid_profile_source', status = 409): never { throw new AppError(message, status, code) }

/** Immutable history/events/artifacts are authoritative; the profile is rebuilt from them, without AI. */
export class BunProfileSourceRepository implements ProfileSourceRepository {
  readonly sources: readonly SyncSourceAdapter[]
  constructor(readonly database: Database, private readonly blobs: BunSyncBlobRepository, private readonly unitOfWork: SourceUnitOfWork,
    private readonly instanceId: () => string, private readonly taskToken: () => string | null = () => null) {
    for (const table of Object.values(tables)) database.exec(`CREATE TABLE IF NOT EXISTS ${table}(user_id TEXT NOT NULL,entity_id TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(user_id,entity_id));`)
    database.exec(`CREATE TABLE IF NOT EXISTS profile_local_state(user_id TEXT PRIMARY KEY,generation INTEGER NOT NULL,task_token TEXT,view_marker TEXT);
      CREATE TABLE IF NOT EXISTS source_migrations(module TEXT PRIMARY KEY,schema_version INTEGER NOT NULL,manifest TEXT NOT NULL,backup_path TEXT NOT NULL,activated_at TEXT NOT NULL);`)
    this.sources = (Object.keys(tables) as Kind[]).map(type => ({ type,
      read: (_db, account, id) => this.active() ? this.row(type, account, id) : null,
      list: (_db, account) => this.active() ? this.rows(type, account).map(row => ({ key: { type, id: row.entity_id }, content: contentOf(row) })) : [],
      validate: (content, id) => this.validate(type, id, content),
      validateContent: (_db, account, id, content) => this.decode(type, account, id, content),
      write: (_db, account, id, content) => { this.requireActive(); this.write(type, account, id, content, null) },
      ...(type === 'profile_baseline' ? { validateReferences: (_db: Database, account: string) => this.validateReferences(account) } : {}),
    }))
  }
  private active(): boolean { return Boolean(this.database.query("SELECT 1 FROM source_migrations WHERE module='profile' AND schema_version=1").get()) }
  private requireActive(): void { if (!this.active()) fail('画像源尚未迁移，原材料保留', 'source_migration_required', 503) }
  private rows(type: Kind, account: string): Row[] { return this.database.query<Row, [string]>(`SELECT entity_id,content FROM ${tables[type]} WHERE user_id=? ORDER BY entity_id`).all(account) }
  private row(type: Kind, account: string, id: string): SyncContent | null {
    const row = this.database.query<Row, [string, string]>(`SELECT entity_id,content FROM ${tables[type]} WHERE user_id=? AND entity_id=?`).get(account, id)
    return row ? contentOf(row) : null
  }
  private validate(type: Kind, id: string, content: SyncContent): void {
    SyncEntityKeySchema.parse({ type, id }); SyncContentSchema.parse(content)
    if (content.deleted) fail('画像事实与成果不可删除；请通过新的事实事件或历史分支处理', 'profile_immutable_source', 422)
    if (type === 'profile_baseline') {
      const body = SyncProfileBaselinePayloadSchema.parse(content.payload)
      if (body.kind === 'history') { ProfileBaselineIdSchema.parse(id); this.blob(content, body.body.$blob) }
      else if (id !== body.kind || content.blobs.length) fail('画像身份或基线选择键无效', 'invalid_profile_source', 422)
    } else {
      ProfileFactIdSchema.parse(id)
      if (type === 'profile_artifact') profileArtifactReferences(content)
      else this.blob(content, SyncProfileEventPayloadSchema.parse(content.payload).body.$blob)
    }
  }
  private blob(content: SyncContent, handle: string): void {
    if (content.blobs.length !== 1 || content.blobs[0]!.handle !== handle || content.blobs[0]!.media_type !== 'application/json' || content.blobs[0]!.size > 50 * 1024 * 1024) fail('画像原材料附件无效', 'invalid_profile_source', 422)
  }
  private decode(type: Kind, account: string, id: string, content: SyncContent): void {
    this.validate(type, id, content)
    const read = (ref: SyncContent['blobs'][number]) => this.blobs.read(account, ref)
    if (type === 'profile_event') decodeProfileEvent(content, read)
    else if (type === 'profile_artifact') decodeProfileArtifact(content, read)
    else if (SyncProfileBaselinePayloadSchema.parse(content.payload).kind === 'history') {
      const capsule = decodeProfileHistory(content, read)
      if (hash(capsule) !== id) fail('画像历史身份与原材料 hash 不一致', 'profile_history_hash_mismatch', 422)
    }
  }
  private write(type: Kind, account: string, id: string, content: SyncContent, token: string | null): void {
    this.decode(type, account, id, content)
    const before = this.row(type, account, id), key: SyncEntityKey = { type, id }
    if (before && sameSyncEntityContent(key, before, content)) {
      // Equal bytes may arrive under the server's verified attachment handle.
      // Store that exact checkpoint without inventing a new logical fact generation.
      if (canonical(before) !== canonical(content)) this.database.query(`UPDATE ${tables[type]} SET content=? WHERE user_id=? AND entity_id=?`).run(canonical(content), account, id)
      return
    }
    if (before && !(type === 'profile_baseline' && ['identity', 'selection'].includes(id))) fail('已存在的画像原材料不可覆盖', 'profile_immutable_source')
    this.database.query(`INSERT INTO ${tables[type]} VALUES (?,?,?) ON CONFLICT(user_id,entity_id) DO UPDATE SET content=excluded.content`).run(account, id, canonical(content))
    this.database.query('INSERT INTO profile_local_state(user_id,generation,task_token) VALUES (?,1,?) ON CONFLICT(user_id) DO UPDATE SET generation=generation+1,task_token=excluded.task_token').run(account, token)
  }
  private put(account: string) { return (bytes: Uint8Array, media: string) => this.blobs.put(account, bytes, media) }
  private validateReferences(account: string): void {
    if (!this.active()) return
    const baselines = this.rows('profile_baseline', account)
    if (!baselines.length) {
      if (this.rows('profile_event', account).length || this.rows('profile_artifact', account).length) fail('画像事件或成果缺少历史基线', 'invalid_profile_reference')
      return
    }
    const histories = new Set(baselines.filter(row => !['identity', 'selection'].includes(row.entity_id)).map(row => row.entity_id))
    const selectionSource = this.row('profile_baseline', account, 'selection'), identitySource = this.row('profile_baseline', account, 'identity')
    if (!selectionSource || !identitySource) fail('画像源缺少完整身份和基线选择', 'invalid_profile_reference')
    const selection = SyncProfileBaselinePayloadSchema.parse(selectionSource.payload)
    if (selection.kind !== 'selection' || !histories.has(selection.baseline_id) || selection.acknowledged_baselines.some(id => !histories.has(id))) fail('画像基线选择引用未到齐的历史材料', 'invalid_profile_reference')
    const events = this.rows('profile_event', account).map(row => ({ id: row.entity_id, meta: SyncProfileEventPayloadSchema.parse(contentOf(row).payload) }))
    const byId = new Map(events.map(event => [event.id, event]))
    const artifacts = new Map(this.rows('profile_artifact', account).map(row => [row.entity_id, SyncProfileArtifactPayloadSchema.parse(contentOf(row).payload)]))
    orderProfileEvents(events)
    for (const event of events) {
      if (!histories.has(event.meta.baseline_id)) fail('画像事件缺少原始历史分支', 'invalid_profile_reference')
      if (event.meta.artifact_id) {
        const artifact = artifacts.get(event.meta.artifact_id)
        if (!artifact || artifact.baseline_id !== event.meta.baseline_id || artifact.artifact_type !== event.meta.event_type) fail('画像事件缺少同一分支的已保存成果', 'invalid_profile_reference')
      }
    }
    for (const artifact of artifacts.values()) if (!histories.has(artifact.baseline_id) || artifact.profile_basis.heads.some(id => byId.get(id)?.meta.baseline_id !== artifact.baseline_id)) fail('画像成果缺少原始历史分支或输入事件', 'invalid_profile_reference')
    this.project(account)
  }
  private emptyHistory(): SyncProfileHistoryCapsule {
    const { name: _, target_role: __, ...profile } = defaultProfile()
    return SyncProfileHistoryCapsuleSchema.parse({ profile, covered_sessions: [], unproven_sessions: [], covered_drill_attempts: [], accepted_extractions: {}, accepted_memory_text: {} })
  }
  private initialize(account: string): void {
    this.requireActive()
    if (this.row('profile_baseline', account, 'selection')) return
    if (this.rows('profile_baseline', account).length || this.rows('profile_event', account).length || this.rows('profile_artifact', account).length) fail('画像源缺少明确的基线选择，材料保留', 'profile_baseline_required')
    const capsule = this.emptyHistory(), id = hash(capsule)
    this.unitOfWork.run(account, [{ type: 'profile_baseline', id }, { type: 'profile_baseline', id: 'selection' }, { type: 'profile_baseline', id: 'identity' }], () => {
      if (this.row('profile_baseline', account, 'selection')) return
      this.write('profile_baseline', account, id, encodeProfileHistory(capsule, this.put(account)), this.taskToken())
      this.write('profile_baseline', account, 'selection', live({ kind: 'selection', baseline_id: id, acknowledged_baselines: [id] }), this.taskToken())
      this.write('profile_baseline', account, 'identity', live({ kind: 'identity', name: '', target_role: '' }), this.taskToken())
    })
  }
  snapshot(account: string): ProfileSourceSnapshot {
    this.initialize(account)
    return this.database.transaction(() => this.project(account)).deferred()
  }
  private project(account: string): ProfileSourceSnapshot {
    const selection = SyncProfileBaselinePayloadSchema.parse(this.row('profile_baseline', account, 'selection')!.payload)
    const identitySource = this.row('profile_baseline', account, 'identity')
    if (selection.kind !== 'selection' || !identitySource) fail('画像源缺少基线或身份字段', 'profile_baseline_required')
    const identity = SyncProfileBaselinePayloadSchema.parse(identitySource.payload)
    if (identity.kind !== 'identity') fail('画像身份字段类型不一致')
    const selectedSource = this.row('profile_baseline', account, selection.baseline_id)
    if (!selectedSource) fail('选中的画像历史尚未到齐，已有材料保留', 'profile_source_incomplete')
    const read = (ref: SyncContent['blobs'][number]) => this.blobs.read(account, ref)
    const histories = this.rows('profile_baseline', account).filter(row => !['selection', 'identity'].includes(row.entity_id)).map(row => {
      const content = contentOf(row); this.decode('profile_baseline', account, row.entity_id, content)
      return { baseline_id: row.entity_id, total_sessions: decodeProfileHistory(content, read).profile.stats.total_sessions, selected: row.entity_id === selection.baseline_id }
    })
    const events: ProfileSourceEvent[] = this.rows('profile_event', account).flatMap(row => {
      const source = decodeProfileEvent(contentOf(row), read)
      return source.meta.baseline_id === selection.baseline_id ? [{ id: row.entity_id, ...source }] : []
    })
    const artifacts: ProfileSourceArtifact[] = this.rows('profile_artifact', account).flatMap(row => {
      const source = decodeProfileArtifact(contentOf(row), read)
      return source.meta.baseline_id === selection.baseline_id ? [{ id: row.entity_id, ...source }] : []
    })
    const parents = new Set(events.flatMap(event => event.meta.parents)), heads = events.filter(event => !parents.has(event.id)).map(event => event.id).sort()
    const projection = projectProfileSources({ baseline_id: selection.baseline_id, history: decodeProfileHistory(selectedSource, read), identity: { name: identity.name, target_role: identity.target_role }, events, artifacts })
    const basis = SyncProfileBasisSchema.parse({ baseline_id: selection.baseline_id, heads, profile_digest: hash(projection.profile), identity: { name: identity.name, target_role: identity.target_role } })
    const marker = this.database.query<{ view_marker: string | null }, [string]>('SELECT view_marker FROM profile_local_state WHERE user_id=?').get(account)?.view_marker
    if (marker) projection.profile.view_marker = ProfileStoredViewMarkerSchema.strict().parse(JSON.parse(marker))
    const used = new Set(events.flatMap(event => event.meta.artifact_id ? [event.meta.artifact_id] : []))
    return { profile: projection.profile, basis, baselines: histories, unacknowledged_baselines: histories.map(value => value.baseline_id).filter(id => !selection.acknowledged_baselines.includes(id)), conflicts: projection.conflicts, pending_artifacts: artifacts.filter(value => !used.has(value.id)) }
  }
  async load(account: string): Promise<CandidateProfile> { return this.snapshot(account).profile }
  artifact(account: string, id: string): ProfileSourceArtifact | undefined {
    this.requireActive(); ProfileFactIdSchema.parse(id)
    const source = this.row('profile_artifact', account, id)
    return source ? { id, ...decodeProfileArtifact(source, ref => this.blobs.read(account, ref)) } : undefined
  }
  event(account: string, id: string): ProfileSourceEvent | undefined {
    this.requireActive(); ProfileFactIdSchema.parse(id)
    const source = this.row('profile_event', account, id)
    return source ? { id, ...decodeProfileEvent(source, ref => this.blobs.read(account, ref)) } : undefined
  }
  reviewState(account: string, sessionId: string): ProfileReviewState {
    this.initialize(account)
    return this.database.transaction(() => {
      const snapshot = this.project(account), baseline = decodeProfileHistory(this.row('profile_baseline', account, snapshot.basis.baseline_id)!, ref => this.blobs.read(account, ref))
      if (baseline.unproven_sessions.includes(sessionId)) return { kind: 'unproven' as const }
      if (baseline.covered_sessions.includes(sessionId)) return { kind: 'historical' as const, ...(baseline.accepted_extractions[sessionId] ? { extraction: structuredClone(baseline.accepted_extractions[sessionId]) } : {}) }
      const applied = new Set(this.rows('profile_event', account).flatMap(row => {
        const value = decodeProfileEvent(contentOf(row), ref => this.blobs.read(account, ref))
        return value.meta.baseline_id === snapshot.basis.baseline_id && value.body.kind === 'review' && value.body.session_id === sessionId ? [value.body.artifact_id] : []
      }))
      const matches = this.rows('profile_artifact', account).flatMap(row => {
        const value = decodeProfileArtifact(contentOf(row), ref => this.blobs.read(account, ref))
        return value.meta.baseline_id === snapshot.basis.baseline_id && value.body.kind === 'review' && value.body.session.session_id === sessionId ? [{ id: row.entity_id, ...value }] : []
      })
      const bound = matches.filter(value => applied.has(value.id)), candidates = bound.length ? bound : matches
      if (candidates.length > 1) fail('该会话有多份已接受画像成果，请先明确选择，原材料均保留', 'profile_material_choice_required')
      const artifact = candidates[0]
      return artifact ? { kind: 'artifact' as const, artifact, applied: applied.has(artifact.id) } : { kind: 'new' as const }
    }).deferred()
  }
  memorySource(account: string): ProfileMemorySourceSnapshot {
    this.initialize(account)
    return this.database.transaction(() => {
      const snapshot = this.project(account), read = (ref: SyncContent['blobs'][number]) => this.blobs.read(account, ref)
      const source = this.row('profile_baseline', account, snapshot.basis.baseline_id)!
      const events = this.rows('profile_event', account).map(row => ({ id: row.entity_id, ...decodeProfileEvent(contentOf(row), read) }))
      const artifacts = this.rows('profile_artifact', account).map(row => ({ id: row.entity_id, ...decodeProfileArtifact(contentOf(row), read) }))
      const entries = profileMemorySourceEntries({ baseline_id: snapshot.basis.baseline_id, history: decodeProfileHistory(source, read), profile: snapshot.profile, events, artifacts })
      return { source_hash: hash(entries), basis: snapshot.basis, entries }
    }).deferred()
  }
  assertBasis(account: string, expected: SyncProfileBasis): void {
    SyncProfileBasisSchema.parse(expected)
    const snapshot = this.snapshot(account)
    if (canonical(snapshot.basis) !== canonical(expected)) fail('画像输入源版本已变化，原成果保留', 'profile_source_stale')
    if (snapshot.unacknowledged_baselines.length) fail('两端历史画像需要先明确选择，所有历史分支保留', 'profile_baseline_choice_required')
    if (snapshot.conflicts.length) fail('画像存在未决事实冲突，原成果保留', 'profile_projection_conflict')
  }
  updateIdentity(account: string, patch: { name?: string; target_role?: string }, expected: SyncProfileBasis): void {
    if (Object.keys(patch).some(key => !['name', 'target_role'].includes(key))) fail('画像身份只能更新姓名和目标岗位', 'invalid_profile_source', 422)
    this.unitOfWork.run(account, [{ type: 'profile_baseline', id: 'identity' }], () => {
      this.assertBasis(account, expected)
      this.write('profile_baseline', account, 'identity', live({ kind: 'identity', ...expected.identity, ...patch }), this.taskToken())
    })
  }
  chooseBaseline(account: string, baselineId: string, expected: SyncProfileBasis): void {
    ProfileBaselineIdSchema.parse(baselineId)
    this.unitOfWork.run(account, [{ type: 'profile_baseline', id: 'selection' }], () => {
      const snapshot = this.snapshot(account)
      if (canonical(snapshot.basis) !== canonical(expected)) fail('选择画像时源版本已变化，请重新查看', 'profile_source_stale')
      if (!snapshot.baselines.some(value => value.baseline_id === baselineId)) fail('选择的画像历史不存在', 'profile_baseline_required')
      this.write('profile_baseline', account, 'selection', live({ kind: 'selection', baseline_id: baselineId, acknowledged_baselines: snapshot.baselines.map(value => value.baseline_id).sort() }), this.taskToken())
    })
  }
  appendHistory(account: string, capsule: SyncProfileHistoryCapsule): string {
    this.initialize(account); const parsed = SyncProfileHistoryCapsuleSchema.parse(capsule), id = hash(parsed)
    this.unitOfWork.run(account, [{ type: 'profile_baseline', id }], () => this.write('profile_baseline', account, id, encodeProfileHistory(parsed, this.put(account)), this.taskToken()))
    return id
  }
  preserveArtifact(account: string, artifactId: string, expected: SyncProfileBasis, body: SyncProfileArtifactBody, meta: Pick<SyncProfileArtifactPayload, 'input_manifest_hash' | 'accepted_at' | 'model_identity' | 'review_input' | 'history_input'>): ProfileSourceArtifact {
    ProfileFactIdSchema.parse(artifactId)
    return this.unitOfWork.run(account, [{ type: 'profile_artifact', id: artifactId }], () => {
      this.assertBasis(account, expected)
      const content = encodeProfileArtifact({ ...meta, baseline_id: expected.baseline_id, profile_basis: expected, artifact_type: body.kind }, body, this.put(account), ref => this.blobs.read(account, ref))
      this.write('profile_artifact', account, artifactId, content, this.taskToken())
      return { id: artifactId, ...decodeProfileArtifact(content, ref => this.blobs.read(account, ref)) }
    })
  }
  appendEvent(account: string, eventId: string, expected: SyncProfileBasis, body: SyncProfileEventBody, occurredAt: string): void {
    ProfileFactIdSchema.parse(eventId)
    this.unitOfWork.run(account, [{ type: 'profile_event', id: eventId }], () => {
      const existing = this.row('profile_event', account, eventId)
      if (existing) {
        const prior = decodeProfileEvent(existing, ref => this.blobs.read(account, ref))
        if (prior.meta.baseline_id !== expected.baseline_id || canonical(prior.body) !== canonical(body) || prior.meta.occurred_at !== occurredAt) fail('画像请求身份已用于不同事实', 'profile_nonce_reused')
        return
      }
      this.assertBasis(account, expected)
      const events = this.rows('profile_event', account).map(row => decodeProfileEvent(contentOf(row), ref => this.blobs.read(account, ref))).filter(value => value.meta.baseline_id === expected.baseline_id)
      const counter = (events.reduce((max, value) => BigInt(value.meta.counter) > max ? BigInt(value.meta.counter) : max, 0n) + 1n).toString()
      const content = encodeProfileEvent({ baseline_id: expected.baseline_id, actor: this.instanceId(), counter, parents: expected.heads, occurred_at: occurredAt, event_type: body.kind, ...('artifact_id' in body ? { artifact_id: body.artifact_id } : {}) }, body, this.put(account))
      if ('artifact_id' in body) {
        const material = this.row('profile_artifact', account, body.artifact_id)
        if (!material) fail('画像事实缺少已保存的模型成果', 'profile_material_missing')
        const artifact = decodeProfileArtifact(material, ref => this.blobs.read(account, ref))
        if (canonical(artifact.meta.profile_basis) !== canonical(expected) || artifact.body.kind !== body.kind) fail('画像事实与已保存成果的输入版本不一致', 'profile_source_stale')
      }
      this.write('profile_event', account, eventId, content, this.taskToken())
      // Reject an invalid local command atomically. Remote conflicts remain explicit projection state.
      if (this.project(account).conflicts.length) fail('本次画像事实不能完整投影，原材料保留', 'profile_projection_conflict')
    })
  }
  viewed(account: string, marker: ProfileViewMarker): void {
    const parsed = ProfileViewedResponseSchema.parse(marker)
    this.unitOfWork.run(account, [], () => {
      this.database.query('INSERT INTO profile_local_state(user_id,generation,view_marker) VALUES (?,0,?) ON CONFLICT(user_id) DO UPDATE SET view_marker=excluded.view_marker').run(account, canonical(parsed))
    })
  }
  async importArchive(account: string, snapshot: ProfileArchiveSnapshot, overwriteIdentity: boolean): Promise<{ imported: number; skipped: number; requires_choice: boolean }> {
    this.requireActive()
    const incoming = structuredClone(snapshot)
    await validateProfileArchive(incoming)
    const originals = new Map(incoming.blobs.map(blob => [blob.reference.handle, blob]))
    return this.database.transaction(() => {
      this.initialize(account)
      const references = new Map<string, SyncContent['blobs'][number]>()
      const remapReference = (ref: SyncContent['blobs'][number]) => {
        const existing = references.get(ref.handle)
        if (existing) return existing
        const blob = originals.get(ref.handle)
        if (!blob || canonical(blob.reference) !== canonical(ref)) fail('画像归档原材料附件不一致', 'invalid_archive_profile', 400)
        const mapped = this.blobs.put(account, blob.bytes, ref.media_type)
        references.set(ref.handle, mapped); return mapped
      }
      const remapValue = (value: SyncContent['payload']): SyncContent['payload'] => {
        if (Array.isArray(value)) return value.map(remapValue)
        if (!value || typeof value !== 'object') return value
        if (Object.keys(value).length === 1 && typeof value.$blob === 'string') {
          const blob = originals.get(value.$blob)
          if (!blob) fail('画像归档正文附件缺失', 'invalid_archive_profile', 400)
          return { $blob: remapReference(blob.reference).handle }
        }
        if (Object.keys(value).length === 4 && ['handle', 'hash', 'size', 'media_type'].every(key => Object.hasOwn(value, key))) return remapReference(value as SyncContent['blobs'][number])
        return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, remapValue(child)]))
      }
      let imported = 0, skipped = 0
      const apply = (record: ProfileArchiveSnapshot['sources'][number]) => this.unitOfWork.run(account, [record.key], () => {
        const content: SyncContent = { ...record.content, blobs: record.content.blobs.map(remapReference), payload: remapValue(record.content.payload) }
        const before = this.row(record.key.type, account, record.key.id), equal = before && sameSyncEntityContent(record.key, before, content)
        this.write(record.key.type, account, record.key.id, content, this.taskToken())
        if (equal) skipped++; else imported++
      })
      for (const record of incoming.sources.filter(record => record.key.type === 'profile_baseline')) {
        if (record.key.id === 'selection' || record.key.id === 'identity' && !overwriteIdentity) { skipped++; continue }
        apply(record)
      }
      const artifacts = new Map(incoming.sources.filter(record => record.key.type === 'profile_artifact').map(record => [record.key.id, record]))
      const processed = new Set<string>()
      const read = (ref: SyncContent['blobs'][number]) => originals.get(ref.handle)!.bytes
      const events = incoming.sources.filter(record => record.key.type === 'profile_event').map(record => ({ record, id: record.key.id, ...decodeProfileEvent(record.content, read) }))
      // Each artifact's captured heads precede its event. Bounded source groups share this enclosing transaction.
      for (const event of orderProfileEvents(events)) {
        if (event.meta.artifact_id && !processed.has(event.meta.artifact_id)) {
          apply(artifacts.get(event.meta.artifact_id)!); processed.add(event.meta.artifact_id)
        }
        apply(event.record)
      }
      for (const [id, artifact] of artifacts) if (!processed.has(id)) apply(artifact)
      const state = this.snapshot(account)
      return { imported, skipped, requires_choice: Boolean(state.unacknowledged_baselines.length || state.conflicts.length || state.pending_artifacts.length) }
    }).immediate()
  }
  captureFence(account: string): SourceWriterFence {
    this.initialize(account)
    const row = this.database.query<{ generation: number }, [string]>('SELECT generation FROM profile_local_state WHERE user_id=?').get(account)
    if (!row) fail('画像本机代际缺失', 'profile_source_incomplete')
    return { key: { type: 'profile_baseline', id: 'selection' }, revision: String(row.generation), writerInstanceId: this.instanceId(), writerGeneration: '1' }
  }
  allowsFence(account: string, fence: SourceWriterFence, token: string): boolean {
    if (fence.key.type !== 'profile_baseline' || fence.key.id !== 'selection' || fence.writerInstanceId !== this.instanceId() || fence.writerGeneration !== '1') return false
    const row = this.database.query<{ generation: number; task_token: string | null }, [string]>('SELECT generation,task_token FROM profile_local_state WHERE user_id=?').get(account)
    return Boolean(row && (String(row.generation) === fence.revision || row.task_token === token))
  }
  /** Called only inside the stopped-source migration staging transaction. */
  stageLegacy(account: string, capsule: SyncProfileHistoryCapsule, identity: { name: string; target_role: string }, marker: CandidateProfile['view_marker'], guard: () => void): string {
    guard(); const parsed = SyncProfileHistoryCapsuleSchema.parse(capsule), id = hash(parsed)
    this.write('profile_baseline', account, id, encodeProfileHistory(parsed, (bytes, media) => this.blobs.putUnpublished(account, bytes, media, guard)), null)
    this.write('profile_baseline', account, 'selection', live({ kind: 'selection', baseline_id: id, acknowledged_baselines: [id] }), null)
    this.write('profile_baseline', account, 'identity', live({ kind: 'identity', ...identity }), null)
    if (marker) this.database.query('UPDATE profile_local_state SET view_marker=? WHERE user_id=?').run(canonical(ProfileStoredViewMarkerSchema.strict().parse(marker)), account)
    guard(); return id
  }
  verifyStaged(account: string, capsule: SyncProfileHistoryCapsule, identity: { name: string; target_role: string }, marker: CandidateProfile['view_marker'], guard: () => void): void {
    guard(); const id = hash(SyncProfileHistoryCapsuleSchema.parse(capsule)), source = this.row('profile_baseline', account, id)
    if (!source || canonical(decodeProfileHistory(source, ref => this.blobs.read(account, ref))) !== canonical(capsule)) fail('画像暂存历史与迁移清单不一致', 'source_migration_incomplete', 503)
    const selection = this.row('profile_baseline', account, 'selection'), storedIdentity = this.row('profile_baseline', account, 'identity')
    if (!selection || canonical(selection.payload) !== canonical({ kind: 'selection', baseline_id: id, acknowledged_baselines: [id] }) || !storedIdentity || canonical(storedIdentity.payload) !== canonical({ kind: 'identity', ...identity })) fail('画像暂存身份或选择与迁移清单不一致', 'source_migration_incomplete', 503)
    const storedMarker = this.database.query<{ view_marker: string | null }, [string]>('SELECT view_marker FROM profile_local_state WHERE user_id=?').get(account)?.view_marker
    if (canonical(storedMarker ? JSON.parse(storedMarker) : null) !== canonical(marker ?? null) || this.rows('profile_baseline', account).length !== 3 || this.rows('profile_event', account).length || this.rows('profile_artifact', account).length) fail('画像暂存状态或源清单与迁移材料不一致', 'source_migration_incomplete', 503)
  }
}
