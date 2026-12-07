import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import {
  SYNC_MAX_OPERATIONS, SYNC_MAX_PAGE_BYTES, SYNC_PROTOCOL_VERSION,
  SyncChangeSchema, SyncChangesPageSchema, SyncConflictSchema, SyncContentSchema,
  SyncEntityKeySchema, SyncEntitySchema, SyncPushSchema, SyncReceiptSchema, SyncSnapshotPageSchema,
  type SyncChange, type SyncChangesPage, type SyncConflict, type SyncContent, type SyncEntity,
  type SyncEntityKey, type SyncEntityType, type SyncOperation, type SyncPush, type SyncReceipt, type SyncSnapshotPage, type SyncWorkspaceStatus, type SyncBlobReference,
} from '@techspar/contracts'
import {
  AppError, canonicalSyncJson, deletedSyncContent, mergeSyncContent, sameSyncContent, sameSyncEntityContent, sameSyncEntityMetadata, sameSyncField, syncIndependentFields, syncLocalIntent,
  type PreparedSyncOperation, type SyncBinding, type SyncPrincipal, type SyncReplicaStore,
} from '@techspar/core'

type Scalar = string | number | null
type VersionRow = { revision: string; content: string }
type DraftRow = { entity_type: SyncEntityType; entity_id: string; local_seq: string; group_id: string; content: string; blocked: number; base_revision: string; base_content: string | null; resolves: string; blocked_by: string | null; blocked_seq: string | null; intents: string }
type OutboxRow = { op_id: string; entity_type: SyncEntityType; entity_id: string; local_seq: string; group_id: string; operation: string }
type BindingRow = { local_account: string; cloud_account: string; instance_id: string; origin: string; device_id: string; epoch: string; generation: string; cursor: string }
type BootstrapRow = { snapshot_id: string; binding: string; cursor: string; next_offset: number; complete: number }

/** Each adapter reads/writes its domain's existing authoritative source, not a sync mirror. */
export interface SyncSourceAdapter {
  type: SyncEntityType
  read(database: Database, accountId: string, entityId: string): SyncContent | null
  write(database: Database, accountId: string, entityId: string, content: SyncContent): void
  list(database: Database, accountId: string): Iterable<{ key: SyncEntityKey; content: SyncContent }>
  validate(content: SyncContent, entityId: string): void
  /** Validates attachment-backed business content before any source or conflict is published. */
  validateContent?(database: Database, accountId: string, entityId: string, content: SyncContent): void
  validateReferences?(database: Database, accountId: string): void
  /** Runs only before an accepted native source write; conflict candidates never gain writer ownership. */
  validatePush?(database: Database, principal: SyncPrincipal, operation: SyncOperation, current: SyncEntity | null, accepted: SyncContent): void
}
type SyncRepositoryOptions = ({ mode: 'replica' } | {
  mode: 'server'
  /** Must query authoritative device/account grants using this same database transaction. */
  authorize: (principal: SyncPrincipal) => boolean
}) & { authorizeSource: (accountId: string) => boolean; validateAttachment?: (accountId: string, reference: SyncBlobReference) => void }

function encoded(value: unknown): string { return canonicalSyncJson(value as Parameters<typeof canonicalSyncJson>[0]) }
function digest(value: unknown): string { return createHash('sha256').update(encoded(value)).digest('hex') }
const bytes = (value: unknown): number => new TextEncoder().encode(encoded(value)).byteLength
function fail(message: string, code = 'invalid_sync_content', status = 409): never { throw new AppError(message, status, code) }
const content = (value: string): SyncContent => SyncContentSchema.parse(JSON.parse(value))
const entityKey = (key: SyncEntityKey): string => `${key.type}/${key.id}`

export class BunSyncRepository implements SyncReplicaStore {
  private readonly adapters = new Map<SyncEntityType, SyncSourceAdapter>()
  private sourceContext?: { accountId: string; groupId: string; keys: Map<string, SyncEntityKey>; before: Map<string, SyncContent | null> }

  constructor(readonly database: Database, adapters: readonly SyncSourceAdapter[], private readonly options: SyncRepositoryOptions) {
    for (const adapter of adapters) {
      if (this.adapters.has(adapter.type)) fail(`Duplicate source adapter: ${adapter.type}`)
      this.adapters.set(adapter.type, adapter)
    }
    database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;')
    this.initialize()
  }

  private get<T>(sql: string, ...args: Scalar[]): T | undefined { return this.database.query<T, Scalar[]>(sql).get(...args) ?? undefined }
  private all<T>(sql: string, ...args: Scalar[]): T[] { return this.database.query<T, Scalar[]>(sql).all(...args) }
  private run(sql: string, ...args: Scalar[]): void { this.database.query(sql).run(...args) }
  private adapter(key: SyncEntityKey): SyncSourceAdapter {
    const adapter = this.adapters.get(key.type)
    if (!adapter) fail(`Unsupported source type: ${key.type}`, 'upgrade_required')
    return adapter
  }
  private initialize(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS sync_host_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_device_cursors (
        account_id TEXT NOT NULL, device_id TEXT NOT NULL, epoch TEXT NOT NULL, generation TEXT NOT NULL, cursor TEXT NOT NULL,
        PRIMARY KEY(account_id,device_id,epoch,generation)
      );
      CREATE TABLE IF NOT EXISTS sync_entity_versions (
        account_id TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
        revision TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY(account_id, entity_type, entity_id)
      );
      CREATE TABLE IF NOT EXISTS sync_changes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, group_id TEXT NOT NULL,
        device_id TEXT, op_id TEXT, event TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sync_changes_account ON sync_changes(account_id, seq);
      CREATE TABLE IF NOT EXISTS sync_receipts (
        account_id TEXT NOT NULL, epoch TEXT NOT NULL, device_id TEXT NOT NULL, generation TEXT NOT NULL,
        op_id TEXT NOT NULL, request_hash TEXT NOT NULL, receipt TEXT NOT NULL,
        PRIMARY KEY(account_id, epoch, device_id, generation, op_id)
      );
      CREATE TABLE IF NOT EXISTS sync_group_receipts (
        account_id TEXT NOT NULL, epoch TEXT NOT NULL, device_id TEXT NOT NULL, generation TEXT NOT NULL,
        group_id TEXT NOT NULL, request_hash TEXT NOT NULL, result TEXT NOT NULL,
        PRIMARY KEY(account_id, epoch, device_id, generation, group_id)
      );
      CREATE TABLE IF NOT EXISTS sync_conflicts (
        account_id TEXT NOT NULL, conflict_id TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
        content TEXT NOT NULL, resolved INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(account_id, conflict_id)
      );
      CREATE TABLE IF NOT EXISTS sync_retired_entities (
        account_id TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
        PRIMARY KEY(account_id, entity_type, entity_id)
      );
      CREATE TABLE IF NOT EXISTS sync_local_sequence (seq INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TABLE IF NOT EXISTS sync_drafts (
        account_id TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, local_seq TEXT NOT NULL,
        group_id TEXT NOT NULL, content TEXT NOT NULL, blocked INTEGER NOT NULL DEFAULT 0,
        base_revision TEXT NOT NULL, base_content TEXT,
        resolves TEXT NOT NULL DEFAULT '[]', blocked_by TEXT, blocked_seq TEXT,
        intents TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY(account_id, entity_type, entity_id)
      );
      CREATE TABLE IF NOT EXISTS sync_outbox (
        account_id TEXT NOT NULL, op_id TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
        local_seq TEXT NOT NULL, group_id TEXT NOT NULL, operation TEXT NOT NULL,
        PRIMARY KEY(account_id, op_id), UNIQUE(account_id, entity_type, entity_id)
      );
      CREATE TABLE IF NOT EXISTS sync_shadow (
        account_id TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
        revision TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY(account_id, entity_type, entity_id)
      );
      CREATE TABLE IF NOT EXISTS sync_bindings (
        local_account TEXT PRIMARY KEY, cloud_account TEXT NOT NULL, instance_id TEXT NOT NULL, origin TEXT NOT NULL,
        device_id TEXT NOT NULL, epoch TEXT NOT NULL, generation TEXT NOT NULL, cursor TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_snapshots (
        account_id TEXT NOT NULL, snapshot_id TEXT NOT NULL, epoch TEXT NOT NULL, cursor TEXT NOT NULL,
        expires_at INTEGER NOT NULL, PRIMARY KEY(account_id, snapshot_id)
      );
      CREATE TABLE IF NOT EXISTS sync_snapshot_items (
        account_id TEXT NOT NULL, snapshot_id TEXT NOT NULL, ordinal INTEGER NOT NULL, item TEXT NOT NULL,
        PRIMARY KEY(account_id, snapshot_id, ordinal)
      );
      CREATE TABLE IF NOT EXISTS sync_bootstrap_state (
        account_id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL, binding TEXT NOT NULL, cursor TEXT NOT NULL,
        next_offset INTEGER NOT NULL, complete INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS sync_bootstrap_pages (
        account_id TEXT NOT NULL, ordinal INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY(account_id,ordinal)
      );
      CREATE TABLE IF NOT EXISTS sync_bootstrap_items (
        account_id TEXT NOT NULL, identity TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY(account_id,identity)
      );
      CREATE TABLE IF NOT EXISTS sync_recovery_items (
        account_id TEXT NOT NULL, identity TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY(account_id,identity)
      );
    `)
    for (const key of ['instance_id', 'epoch']) this.run('INSERT OR IGNORE INTO sync_host_state(key,value) VALUES (?,?)', key, crypto.randomUUID())
    this.run('INSERT OR IGNORE INTO sync_host_state(key,value) VALUES (?,?)', 'protocol_version', String(SYNC_PROTOCOL_VERSION))
    if (this.get<{ value: string }>('SELECT value FROM sync_host_state WHERE key = ?', 'protocol_version')?.value !== String(SYNC_PROTOCOL_VERSION))
      fail('Sync database protocol requires an upgrade', 'upgrade_required')
  }

  info(): { instanceId: string; epoch: string; protocolVersion: number } {
    return {
      instanceId: this.get<{ value: string }>('SELECT value FROM sync_host_state WHERE key = ?', 'instance_id')!.value,
      epoch: this.get<{ value: string }>('SELECT value FROM sync_host_state WHERE key = ?', 'epoch')!.value,
      protocolVersion: SYNC_PROTOCOL_VERSION,
    }
  }
  capabilities(principal: SyncPrincipal): ReturnType<BunSyncRepository['info']> {
    this.assertPrincipal(principal, this.info().epoch)
    return this.info()
  }
  acknowledgeCursor(principal: SyncPrincipal, epoch: string, cursor: string): void {
    this.database.transaction(() => {
      this.assertPrincipal(principal, epoch)
      SyncChangesPageSchema.shape.next_cursor.parse(cursor)
      if (BigInt(cursor) > BigInt(this.highWater(principal.accountId))) fail('Cursor is ahead of server history', 'reset_required')
      if (cursor !== '0') {
        const change = this.get<{ group_id: string }>('SELECT group_id FROM sync_changes WHERE account_id=? AND seq=?', principal.accountId, cursor)
        if (!change || this.get('SELECT 1 FROM sync_changes WHERE account_id=? AND group_id=? AND seq>?', principal.accountId, change.group_id, cursor))
          fail('Cursor does not identify a complete transaction group', 'reset_required')
      }
      const previous = this.get<{ cursor: string }>('SELECT cursor FROM sync_device_cursors WHERE account_id=? AND device_id=? AND epoch=? AND generation=?',
        principal.accountId, principal.deviceId, epoch, principal.generation)
      if (!previous || BigInt(cursor) > BigInt(previous.cursor)) this.run(`INSERT INTO sync_device_cursors VALUES (?,?,?,?,?)
        ON CONFLICT(account_id,device_id,epoch,generation) DO UPDATE SET cursor=excluded.cursor`, principal.accountId, principal.deviceId, epoch, principal.generation, cursor)
    }).immediate()
  }
  private assertPrincipal(principal: SyncPrincipal, epoch: string): void {
    if (this.options.mode !== 'server') fail('This host is not a synchronization server', 'sync_wrong_host')
    if (this.info().epoch !== epoch) fail('Server epoch changed; rebaseline required', 'reset_required')
    if (!this.options.authorize(principal)) fail('Device authorization is no longer valid', 'device_revoked', 401)
  }
  private version(accountId: string, key: SyncEntityKey, table = 'sync_entity_versions'): SyncEntity | null {
    // Table names are private constants chosen here, never protocol input.
    if (table !== 'sync_entity_versions' && table !== 'sync_shadow') throw new Error('Invalid version table')
    const row = this.get<VersionRow>(`SELECT revision,content FROM ${table} WHERE account_id=? AND entity_type=? AND entity_id=?`, accountId, key.type, key.id)
    return row ? { key, revision: row.revision, content: content(row.content) } : null
  }
  private setVersion(accountId: string, entity: SyncEntity, table = 'sync_entity_versions'): void {
    if (table !== 'sync_entity_versions' && table !== 'sync_shadow') throw new Error('Invalid version table')
    this.run(`INSERT INTO ${table}(account_id,entity_type,entity_id,revision,content) VALUES (?,?,?,?,?)
      ON CONFLICT(account_id,entity_type,entity_id) DO UPDATE SET revision=excluded.revision,content=excluded.content`,
    accountId, entity.key.type, entity.key.id, entity.revision, encoded(entity.content))
    if (entity.content.deleted) this.run('INSERT OR IGNORE INTO sync_retired_entities VALUES (?,?,?)', accountId, entity.key.type, entity.key.id)
  }
  private validate(key: SyncEntityKey, value: SyncContent): void {
    SyncEntityKeySchema.parse(key)
    SyncContentSchema.parse(value)
    this.adapter(key).validate(value, key.id)
    if (bytes(value) > SYNC_MAX_PAGE_BYTES / 4) fail('Source metadata is too large; use an attachment', 'payload_too_large', 413)
  }
  private validateOwned(accountId: string, key: SyncEntityKey, value: SyncContent): void {
    this.validate(key, value)
    this.validateAttachments(accountId, value)
    this.adapter(key).validateContent?.(this.database, accountId, key.id, value)
  }
  private writeSource(accountId: string, key: SyncEntityKey, value: SyncContent): void {
    const adapter = this.adapter(key)
    adapter.write(this.database, accountId, key.id, value)
    const actual = adapter.read(this.database, accountId, key.id) ?? deletedSyncContent()
    if (!sameSyncContent(actual, value)) fail('Applied source does not match its verified transport checkpoint', 'invalid_sync_content')
  }
  private emit(accountId: string, groupId: string, event: SyncChange['event'], origin?: { deviceId: string; opId: string }): void {
    if (bytes(event) > SYNC_MAX_PAGE_BYTES) fail('Transaction event exceeds the sync page limit', 'payload_too_large', 413)
    this.run('INSERT INTO sync_changes(account_id,group_id,device_id,op_id,event) VALUES (?,?,?,?,?)',
      accountId, groupId, origin?.deviceId ?? null, origin?.opId ?? null, encoded(event))
  }
  private publish(accountId: string, key: SyncEntityKey, value: SyncContent, groupId: string, origin?: { deviceId: string; opId: string }): SyncEntity {
    this.validateOwned(accountId, key, value)
    const before = this.version(accountId, key)
    if (!value.deleted && (before?.content.deleted || this.get('SELECT 1 FROM sync_retired_entities WHERE account_id=? AND entity_type=? AND entity_id=?', accountId, key.type, key.id)))
      fail('Deleted sources must be recovered with a new identity', 'source_deleted')
    if (before && sameSyncContent(before.content, value)) return before
    const entity: SyncEntity = { key, revision: String(BigInt(before?.revision ?? '0') + 1n), content: value }
    this.setVersion(accountId, entity)
    if (value.deleted) this.run('INSERT OR IGNORE INTO sync_retired_entities VALUES (?,?,?)', accountId, key.type, key.id)
    this.emit(accountId, groupId, { kind: 'entity', entity }, origin)
    return entity
  }
  private saveDraft(accountId: string, key: SyncEntityKey, value: SyncContent, groupId: string, before: SyncContent | null = null): void {
    if (!value.deleted && this.get('SELECT 1 FROM sync_retired_entities WHERE account_id=? AND entity_type=? AND entity_id=?', accountId, key.type, key.id))
      fail('Deleted sources must be recovered with a new identity', 'source_deleted')
    if (value.deleted) this.run('INSERT OR IGNORE INTO sync_retired_entities VALUES (?,?,?)', accountId, key.type, key.id)
    this.run('INSERT INTO sync_local_sequence DEFAULT VALUES')
    const sequence = this.get<{ seq: string }>('SELECT CAST(last_insert_rowid() AS TEXT) AS seq')!.seq
    const base = this.version(accountId, key, 'sync_shadow')
    const old = this.get<{ intents: string }>('SELECT intents FROM sync_drafts WHERE account_id=? AND entity_type=? AND entity_id=?', accountId, key.type, key.id)
    const intents = old ? JSON.parse(old.intents) as Record<string, string> : {}
    const fields = syncIndependentFields(key)
    const object = (payload: SyncContent['payload']): payload is Record<string, SyncContent['payload']> => payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    if (!fields || !before || before.deleted || value.deleted || !object(before.payload) || !object(value.payload) ||
      !sameSyncEntityMetadata(key, before, value)) intents.$entity = sequence
    else {
      for (const field of new Set([...Object.keys(before.payload), ...Object.keys(value.payload)])) {
        const changed = !sameSyncField(key, before, value, field)
        if (changed) intents[fields.has(field) ? field : '$entity'] = sequence
      }
    }
    this.run(`INSERT INTO sync_drafts(account_id,entity_type,entity_id,local_seq,group_id,content,base_revision,base_content,intents) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(account_id,entity_type,entity_id) DO UPDATE SET local_seq=excluded.local_seq,group_id=excluded.group_id,content=excluded.content,intents=excluded.intents`,
      accountId, key.type, key.id, sequence, groupId, encoded(value), base?.revision ?? '0', base ? encoded(base.content) : null, JSON.stringify(intents))
  }

  /** The caller mutates domain rows here. A thrown error rolls back source AND replication metadata. */
  sourceTransaction<T>(accountId: string, keys: readonly SyncEntityKey[], action: () => T): T {
    if (!this.options.authorizeSource(accountId)) fail('Source writer authorization is no longer valid', 'source_writer_revoked', 401)
    if (this.options.mode === 'replica' && this.get('SELECT 1 FROM sync_bootstrap_state WHERE account_id=?', accountId))
      fail('Workspace editing is paused during initial alignment', 'sync_bootstrap_in_progress')
    if (action.constructor.name === 'AsyncFunction') throw new Error('Source transactions must not await asynchronous work')
    if (this.sourceContext) {
      if (this.sourceContext.accountId !== accountId) fail('Cross-account source transaction', 'invalid_sync_account')
      for (const key of keys) {
        const identity = entityKey(key)
        if (!this.sourceContext.keys.has(identity)) this.sourceContext.before.set(identity, this.adapter(key).read(this.database, accountId, key.id))
        this.sourceContext.keys.set(identity, key)
      }
      const result = action()
      if (result instanceof Promise) throw new Error('Source transactions must not await asynchronous work')
      return result
    }
    return this.database.transaction(() => {
      const context = { accountId, groupId: crypto.randomUUID(), keys: new Map(keys.map(key => [entityKey(key), key])),
        before: new Map(keys.map(key => [entityKey(key), this.adapter(key).read(this.database, accountId, key.id)])) }
      this.sourceContext = context
      try {
        const result = action()
        if (result instanceof Promise) throw new Error('Source transactions must not await asynchronous work')
        if (context.keys.size > SYNC_MAX_OPERATIONS) fail('Source transaction exceeds operation limit', 'payload_too_large', 413)
        for (const key of context.keys.values()) {
          const after = this.adapter(key).read(this.database, accountId, key.id)
          if (sameSyncContent(context.before.get(entityKey(key)) ?? null, after)) continue
          const value = after ?? deletedSyncContent()
          this.validateOwned(accountId, key, value)
          if (this.options.mode === 'server') this.publish(accountId, key, value, context.groupId)
          else this.saveDraft(accountId, key, value, context.groupId, context.before.get(entityKey(key)) ?? null)
        }
        this.validateReferences(accountId)
        this.validateGroup(accountId, context.groupId)
        if (!this.options.authorizeSource(accountId)) fail('Source writer authorization changed before commit', 'source_writer_revoked', 401)
        return result
      } finally { this.sourceContext = undefined }
    }).immediate()
  }

  seed(accountId: string): void {
    this.database.transaction(() => {
      for (const adapter of this.adapters.values()) for (const item of adapter.list(this.database, accountId)) {
        this.validateOwned(accountId, item.key, item.content)
        if (this.options.mode === 'server') {
          if (!this.version(accountId, item.key)) this.publish(accountId, item.key, item.content, crypto.randomUUID())
        } else if (!this.version(accountId, item.key, 'sync_shadow') &&
          !this.get('SELECT 1 FROM sync_drafts WHERE account_id=? AND entity_type=? AND entity_id=?', accountId, item.key.type, item.key.id))
          this.saveDraft(accountId, item.key, item.content, crypto.randomUUID())
      }
      this.validateReferences(accountId)
    }).immediate()
  }
  private validateReferences(accountId: string): void {
    for (const adapter of this.adapters.values()) adapter.validateReferences?.(this.database, accountId)
    for (const adapter of this.adapters.values()) for (const item of adapter.list(this.database, accountId)) this.validateAttachments(accountId, item.content)
  }
  private validateAttachments(accountId: string, value: SyncContent | null | undefined): void {
    for (const reference of value?.blobs ?? []) {
      if (!this.options.validateAttachment) fail('Attachment storage is not configured; source was not applied', 'blob_unavailable')
      this.options.validateAttachment(accountId, reference)
    }
  }
  private validateGroup(accountId: string, groupId: string): void {
    const rows = this.all<{ seq: string; group_id: string; device_id: string | null; op_id: string | null; event: string }>(
      'SELECT CAST(seq AS TEXT) AS seq,group_id,device_id,op_id,event FROM sync_changes WHERE account_id=? AND group_id=?', accountId, groupId)
    if (rows.length > SYNC_MAX_OPERATIONS || bytes(rows.map(row => ({ ...row, event: JSON.parse(row.event) }))) > SYNC_MAX_PAGE_BYTES)
      fail('Source transaction exceeds the sync page limit', 'payload_too_large', 413)
  }

  push(principal: SyncPrincipal, input: SyncPush): { receipts: SyncReceipt[] } {
    const request = SyncPushSchema.parse(input)
    if (request.replica_generation !== principal.generation) fail('Replica generation changed', 'reset_required')
    if (bytes(request) > 4 * SYNC_MAX_PAGE_BYTES) fail('Sync request is too large', 'payload_too_large', 413)
    const requestHash = digest(request)
    return this.database.transaction(() => {
      this.assertPrincipal(principal, request.epoch)
      const oldGroup = this.get<{ request_hash: string; result: string }>(`SELECT request_hash,result FROM sync_group_receipts
        WHERE account_id=? AND epoch=? AND device_id=? AND generation=? AND group_id=?`,
      principal.accountId, request.epoch, principal.deviceId, principal.generation, request.group_id)
      if (oldGroup) {
        if (oldGroup.request_hash !== requestHash) fail('Transaction group was reused with different content', 'sync_id_reused')
        return { receipts: (JSON.parse(oldGroup.result) as unknown[]).map(item => SyncReceiptSchema.parse(item)) }
      }
      for (const op of request.operations) {
        if (this.get('SELECT 1 FROM sync_receipts WHERE account_id=? AND epoch=? AND device_id=? AND generation=? AND op_id=?',
          principal.accountId, request.epoch, principal.deviceId, principal.generation, op.op_id))
          fail('Operation was reused in a different transaction group', 'sync_id_reused')
      }
      const decisions = request.operations.map(op => {
        this.validateOwned(principal.accountId, op.key, op.content)
        this.validateAttachments(principal.accountId, op.base_content)
        const current = this.version(principal.accountId, op.key)
        for (const id of op.resolves) {
          const conflict = this.findConflict(principal.accountId, id)
          if (!conflict || conflict.resolved) fail('Conflict no longer awaits resolution', 'conflict_already_resolved')
          if (conflict.key.type !== op.key.type || (conflict.key.id !== op.key.id && !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(op.key.id)))
            fail('Conflict resolution must target the original source or an explicit new UUID', 'invalid_sync_content', 422)
        }
        if (!op.content.deleted && this.get('SELECT 1 FROM sync_retired_entities WHERE account_id=? AND entity_type=? AND entity_id=?',
          principal.accountId, op.key.type, op.key.id)) return { op, current, merged: { merged: false as const } }
        // A baseline cannot be invented by a client to make a stale update appear non-conflicting.
        const actualBase = op.base_revision === '0' ? null : this.historical(principal.accountId, op.key, op.base_revision)
        if (!sameSyncContent(actualBase?.content ?? null, op.base_content)) fail('Operation baseline does not match server history', 'reset_required')
        const merged = op.resolves.length && (current?.revision ?? '0') !== op.base_revision
          ? { merged: false as const }
          : (current?.revision ?? '0') === op.base_revision
          ? { merged: true as const, content: op.content }
          : mergeSyncContent(op.key, op.base_content, op.content, current?.content ?? null)
        return { op, current, merged }
      })
      const conflicts = decisions.some(item => !item.merged.merged)
      const receipts: SyncReceipt[] = []
      for (const { op, current, merged } of decisions) {
        if (conflicts) {
          const conflict: SyncConflict = { conflict_id: crypto.randomUUID(), key: op.key, base: op.base_content,
            local: op.content, server: current, device_id: principal.deviceId, op_id: op.op_id, resolved: false, resolution: null }
          this.saveConflict(principal.accountId, conflict)
          this.emit(principal.accountId, request.group_id, { kind: 'conflict', conflict }, { deviceId: principal.deviceId, opId: op.op_id })
          receipts.push({ status: 'conflict', op_id: op.op_id, conflict })
        } else {
          if (!merged.merged) throw new Error('Unexpected merge decision')
          this.validate(op.key, merged.content)
          this.adapter(op.key).validatePush?.(this.database, principal, op, current, merged.content)
          this.writeSource(principal.accountId, op.key, merged.content)
          const entity = this.publish(principal.accountId, op.key, merged.content, request.group_id, { deviceId: principal.deviceId, opId: op.op_id })
          for (const id of op.resolves) {
            const conflict = this.findConflict(principal.accountId, id)!
            const resolved: SyncConflict = { ...conflict, resolved: true, resolution: { key: entity.key, revision: entity.revision } }
            this.saveConflict(principal.accountId, resolved)
            this.emit(principal.accountId, request.group_id, { kind: 'conflict', conflict: resolved }, { deviceId: principal.deviceId, opId: op.op_id })
          }
          receipts.push({ status: 'accepted', op_id: op.op_id, entity })
        }
      }
      this.validateReferences(principal.accountId)
      this.validateGroup(principal.accountId, request.group_id)
      for (const receipt of receipts) {
        const operation = request.operations.find(op => op.op_id === receipt.op_id)!
        this.run('INSERT INTO sync_receipts VALUES (?,?,?,?,?,?,?)', principal.accountId, request.epoch, principal.deviceId,
          principal.generation, receipt.op_id, digest(operation), encoded(receipt))
      }
      this.run('INSERT INTO sync_group_receipts VALUES (?,?,?,?,?,?,?)', principal.accountId, request.epoch, principal.deviceId,
        principal.generation, request.group_id, requestHash, encoded(receipts))
      this.assertPrincipal(principal, request.epoch)
      return { receipts }
    }).immediate()
  }
  private historical(accountId: string, key: SyncEntityKey, revision: string): SyncEntity | null {
    const current = this.version(accountId, key)
    if (current?.revision === revision) return current
    const rows = this.all<{ event: string }>(`SELECT event FROM sync_changes WHERE account_id=? AND
      json_extract(event,'$.kind')='entity' AND json_extract(event,'$.entity.key.type')=? AND
      json_extract(event,'$.entity.key.id')=? AND json_extract(event,'$.entity.revision')=? ORDER BY seq DESC LIMIT 1`,
    accountId, key.type, key.id, revision)
    if (!rows.length) fail('Operation baseline is outside retained history', 'reset_required')
    const event = SyncChangeSchema.shape.event.parse(JSON.parse(rows[0]!.event))
    return event.kind === 'entity' ? event.entity : null
  }
  private saveConflict(accountId: string, conflict: SyncConflict): void {
    this.validateOwned(accountId, conflict.key, conflict.local)
    if (conflict.base) this.validateOwned(accountId, conflict.key, conflict.base)
    if (conflict.server) this.validateOwned(accountId, conflict.key, conflict.server.content)
    for (const value of [conflict.base, conflict.local, conflict.server?.content]) this.validateAttachments(accountId, value)
    this.run(`INSERT INTO sync_conflicts(account_id,conflict_id,entity_type,entity_id,content,resolved) VALUES (?,?,?,?,?,?)
      ON CONFLICT(account_id,conflict_id) DO UPDATE SET
      content=CASE WHEN sync_conflicts.resolved=1 AND excluded.resolved=0 THEN sync_conflicts.content ELSE excluded.content END,
      resolved=MAX(sync_conflicts.resolved,excluded.resolved)`,
    accountId, conflict.conflict_id, conflict.key.type, conflict.key.id, encoded(conflict), conflict.resolved ? 1 : 0)
  }
  conflicts(accountId: string, limit = 100, offset = 0): SyncConflict[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) fail('Invalid conflict page', 'invalid_sync_request', 422)
    return this.all<{ content: string }>('SELECT content FROM sync_conflicts WHERE account_id=? AND resolved=0 ORDER BY conflict_id LIMIT ? OFFSET ?', accountId, limit, offset)
      .map(row => SyncConflictSchema.parse(JSON.parse(row.content)))
  }
  private findConflict(accountId: string, id: string): SyncConflict | undefined {
    const row = this.get<{ content: string }>('SELECT content FROM sync_conflicts WHERE account_id=? AND conflict_id=?', accountId, id)
    return row ? SyncConflictSchema.parse(JSON.parse(row.content)) : undefined
  }
  highWater(accountId: string): string {
    return this.get<{ seq: string }>('SELECT CAST(COALESCE(MAX(seq),0) AS TEXT) AS seq FROM sync_changes WHERE account_id=?', accountId)!.seq
  }
  changes(principal: SyncPrincipal, epoch: string, cursor: string, limit = SYNC_MAX_OPERATIONS, highWater?: string): SyncChangesPage {
    return this.database.transaction(() => {
      this.assertPrincipal(principal, epoch)
      if (!/^(0|[1-9]\d*)$/.test(cursor) || BigInt(cursor) > BigInt(this.highWater(principal.accountId))) fail('Invalid account cursor', 'reset_required')
      const target = highWater ?? this.highWater(principal.accountId)
      if (!/^(0|[1-9]\d*)$/.test(target) || BigInt(target) < BigInt(cursor) || BigInt(target) > BigInt(this.highWater(principal.accountId)))
        fail('Invalid sync high water', 'reset_required')
      if (!Number.isInteger(limit) || limit < 1 || limit > SYNC_MAX_OPERATIONS) fail('Invalid page limit', 'invalid_sync_request', 422)
      if (cursor !== '0') {
        const boundary = this.get<{ group_id: string }>('SELECT group_id FROM sync_changes WHERE account_id=? AND seq=CAST(? AS INTEGER)', principal.accountId, cursor)
        if (!boundary || this.get<{ last: string }>('SELECT CAST(MAX(seq) AS TEXT) AS last FROM sync_changes WHERE account_id=? AND group_id=?', principal.accountId, boundary.group_id)?.last !== cursor)
          fail('Cursor does not identify a complete transaction group', 'reset_required')
      }
      const heads = this.all<{ group_id: string }>(
        'SELECT group_id FROM sync_changes WHERE account_id=? AND seq>CAST(? AS INTEGER) AND seq<=CAST(? AS INTEGER) ORDER BY seq LIMIT ?', principal.accountId, cursor, target, limit + 1)
      const changes: SyncChange[] = []
      let size = 0
      for (const groupId of new Set(heads.map(row => row.group_id))) {
        const rows = this.all<{ seq: string; group_id: string; device_id: string | null; op_id: string | null; event: string }>(
          'SELECT CAST(seq AS TEXT) AS seq,group_id,device_id,op_id,event FROM sync_changes WHERE account_id=? AND group_id=? ORDER BY seq LIMIT ?',
          principal.accountId, groupId, SYNC_MAX_OPERATIONS + 1)
        if (rows.length > SYNC_MAX_OPERATIONS) fail('Stored group exceeds operation limit', 'payload_too_large', 413)
        const group = rows.map(row => SyncChangeSchema.parse({ ...row, event: JSON.parse(row.event) }))
        if (group.some(change => BigInt(change.seq) > BigInt(target))) fail('High water split a transaction group', 'reset_required')
        const groupBytes = bytes(group)
        if (groupBytes > SYNC_MAX_PAGE_BYTES) fail('Stored transaction group is too large', 'payload_too_large', 413)
        if (changes.length && (changes.length + group.length > limit || size + groupBytes > SYNC_MAX_PAGE_BYTES)) break
        changes.push(...group)
        size += groupBytes
      }
      const next = changes.at(-1)?.seq ?? cursor
      return { epoch, from_cursor: cursor, next_cursor: next, high_water: target, has_more: BigInt(next) < BigInt(target), changes }
    })()
  }

  binding(accountId: string): SyncBinding | undefined {
    const row = this.get<BindingRow>('SELECT * FROM sync_bindings WHERE local_account=?', accountId)
    return row ? { localAccountId: row.local_account, cloudAccountId: row.cloud_account, serverInstanceId: row.instance_id,
      origin: row.origin, deviceId: row.device_id, epoch: row.epoch, generation: row.generation, cursor: row.cursor } : undefined
  }
  private requireBinding(accountId: string): SyncBinding {
    if (this.get('SELECT 1 FROM sync_bootstrap_state WHERE account_id=?', accountId)) fail('Workspace is being aligned', 'sync_bootstrap_in_progress')
    const binding = this.binding(accountId)
    if (!binding) fail('Workspace is not bound', 'sync_not_bound')
    return binding
  }
  bind(binding: SyncBinding): void {
    this.assertBindingIdentity(binding)
    this.run(`INSERT INTO sync_bindings VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(local_account) DO UPDATE SET
      epoch=excluded.epoch,generation=excluded.generation,cursor=excluded.cursor`, binding.localAccountId, binding.cloudAccountId,
    binding.serverInstanceId, binding.origin, binding.deviceId, binding.epoch, binding.generation, binding.cursor)
  }
  private assertBindingIdentity(binding: SyncBinding): void {
    const origin = new URL(binding.origin)
    if (origin.protocol !== 'https:' || origin.origin !== binding.origin || origin.username || origin.password)
      fail('Cloud binding requires an exact HTTPS origin', 'invalid_sync_origin', 422)
    const previous = this.binding(binding.localAccountId)
    if (previous && (previous.cloudAccountId !== binding.cloudAccountId || previous.serverInstanceId !== binding.serverInstanceId ||
      previous.origin !== binding.origin || previous.deviceId !== binding.deviceId)) fail('Use a separate workspace when changing accounts or servers', 'sync_binding_changed')
  }

  prepare(accountId: string, limit = SYNC_MAX_OPERATIONS): PreparedSyncOperation[] {
    this.requireBinding(accountId)
    return this.database.transaction(() => {
      const existing = this.all<OutboxRow>('SELECT * FROM sync_outbox WHERE account_id=? ORDER BY CAST(local_seq AS INTEGER)', accountId)
      const first = existing[0]?.group_id ?? this.get<{ group_id: string }>(`SELECT group_id FROM sync_drafts d WHERE account_id=? AND blocked=0
        AND NOT EXISTS (SELECT 1 FROM sync_outbox o WHERE o.account_id=d.account_id AND o.entity_type=d.entity_type AND o.entity_id=d.entity_id)
        ORDER BY CAST(local_seq AS INTEGER) LIMIT 1`, accountId)?.group_id
      if (!first) return []
      const inFlight = existing.filter(row => row.group_id === first)
      if (inFlight.length) return inFlight.map(row => ({ operation: JSON.parse(row.operation) as SyncOperation, localSequence: row.local_seq, groupId: first }))
      const drafts = this.all<DraftRow>('SELECT * FROM sync_drafts WHERE account_id=? AND group_id=? ORDER BY CAST(local_seq AS INTEGER)', accountId, first)
      if (drafts.some(row => row.blocked || existing.some(op => op.entity_type === row.entity_type && op.entity_id === row.entity_id))) return []
      if (drafts.length > limit) fail('Local transaction group exceeds operation limit', 'payload_too_large', 413)
      return drafts.map(row => {
        const key = { type: row.entity_type, id: row.entity_id }
        const base = row.base_content === null ? null : content(row.base_content)
        const operation: SyncOperation = { op_id: crypto.randomUUID(), key, base_revision: row.base_revision,
          base_content: base, content: syncLocalIntent(key, base, content(row.content), JSON.parse(row.intents)), resolves: JSON.parse(row.resolves) }
        this.run('INSERT INTO sync_outbox VALUES (?,?,?,?,?,?,?)', accountId, operation.op_id, key.type, key.id, row.local_seq, first, encoded(operation))
        return { operation, localSequence: row.local_seq, groupId: first }
      })
    }).immediate()
  }
  pending(accountId: string): { edits: number; conflicts: number } {
    return {
      edits: this.get<{ count: number }>('SELECT COUNT(*) AS count FROM sync_drafts WHERE account_id=?', accountId)!.count,
      conflicts: this.get<{ count: number }>('SELECT COUNT(*) AS count FROM sync_conflicts WHERE account_id=? AND resolved=0', accountId)!.count,
    }
  }
  acknowledge(accountId: string, receipts: readonly SyncReceipt[]): void {
    this.database.transaction(() => {
      this.requireBinding(accountId)
      for (const raw of receipts) {
        const receipt = SyncReceiptSchema.parse(raw)
        const row = this.get<OutboxRow>('SELECT * FROM sync_outbox WHERE account_id=? AND op_id=?', accountId, receipt.op_id)
        if (!row) continue // An already persisted acknowledgement is idempotent.
        const key = { type: row.entity_type, id: row.entity_id }
        const receiptKey = receipt.status === 'accepted' ? receipt.entity.key : receipt.conflict.key
        if (entityKey(key) !== entityKey(receiptKey)) fail('Receipt entity does not match operation', 'invalid_sync_response', 502)
        if (receipt.status === 'conflict') {
          this.saveConflict(accountId, receipt.conflict)
          if (!this.get<{ resolved: number }>('SELECT resolved FROM sync_conflicts WHERE account_id=? AND conflict_id=?', accountId, receipt.conflict.conflict_id)!.resolved)
            this.run('UPDATE sync_drafts SET blocked=1,blocked_by=?,blocked_seq=? WHERE account_id=? AND entity_type=? AND entity_id=?', receipt.conflict.conflict_id, row.local_seq, accountId, key.type, key.id)
        } else {
          this.validateOwned(accountId, key, receipt.entity.content)
          const known = this.version(accountId, key, 'sync_shadow')
          if (known?.revision === receipt.entity.revision && !sameSyncContent(known.content, receipt.entity.content))
            fail('Server returned different content for the same revision', 'invalid_sync_response', 502)
          const confirmed = known && BigInt(known.revision) > BigInt(receipt.entity.revision) ? known : receipt.entity
          this.setVersion(accountId, confirmed, 'sync_shadow')
          const later = this.get<DraftRow>('SELECT * FROM sync_drafts WHERE account_id=? AND entity_type=? AND entity_id=?', accountId, key.type, key.id)
          if (!later || later.local_seq === row.local_seq) {
            this.writeSource(accountId, key, confirmed.content)
            this.run('DELETE FROM sync_drafts WHERE account_id=? AND entity_type=? AND entity_id=? AND local_seq=?', accountId, key.type, key.id, row.local_seq)
          } else {
            const sent = JSON.parse(row.operation) as SyncOperation
            const intents = Object.fromEntries(Object.entries(JSON.parse(later.intents) as Record<string, string>).filter(([, seq]) => BigInt(seq) > BigInt(row.local_seq)))
            const local = syncLocalIntent(key, sent.content, content(later.content), intents)
            const merged = mergeSyncContent(key, sent.content, local, confirmed.content)
            this.run('UPDATE sync_drafts SET intents=?,base_revision=?,base_content=? WHERE account_id=? AND entity_type=? AND entity_id=?',
              JSON.stringify(intents), receipt.entity.revision, encoded(receipt.entity.content), accountId, key.type, key.id)
            if (merged.merged) {
              this.writeSource(accountId, key, merged.content)
              this.run('UPDATE sync_drafts SET content=?,base_revision=?,base_content=? WHERE account_id=? AND entity_type=? AND entity_id=?',
                encoded(merged.content), confirmed.revision, encoded(confirmed.content), accountId, key.type, key.id)
              if (!Object.keys(intents).length) this.run('DELETE FROM sync_drafts WHERE account_id=? AND entity_type=? AND entity_id=?', accountId, key.type, key.id)
            }
          }
        }
        this.run('DELETE FROM sync_outbox WHERE account_id=? AND op_id=?', accountId, receipt.op_id)
      }
      this.validateReferences(accountId)
    }).immediate()
  }

  apply(accountId: string, raw: SyncChangesPage): void {
    const page = SyncChangesPageSchema.parse(raw)
    this.database.transaction(() => {
      const binding = this.requireBinding(accountId)
      if (binding.epoch !== page.epoch) fail('Remote epoch changed', 'reset_required')
      if (page.next_cursor === binding.cursor && BigInt(page.from_cursor) <= BigInt(binding.cursor)) return
      if (page.from_cursor !== binding.cursor || BigInt(page.next_cursor) < BigInt(binding.cursor)) fail('Unexpected cursor page', 'reset_required')
      let prior = BigInt(binding.cursor)
      for (const change of page.changes) {
        if (BigInt(change.seq) <= prior || BigInt(change.seq) > BigInt(page.next_cursor)) fail('Out-of-order change page', 'invalid_sync_response', 502)
        prior = BigInt(change.seq)
        if (change.event.kind === 'conflict') {
          this.saveConflict(accountId, change.event.conflict)
          const conflict = change.event.conflict
          if (!conflict.resolved && change.device_id === binding.deviceId && change.op_id &&
            this.get('SELECT 1 FROM sync_outbox WHERE account_id=? AND op_id=?', accountId, change.op_id))
            this.acknowledge(accountId, [{ status: 'conflict', op_id: change.op_id, conflict }])
          if (conflict.resolved) {
            const draft = this.get<DraftRow>('SELECT * FROM sync_drafts WHERE account_id=? AND entity_type=? AND entity_id=? AND blocked_by=?',
              accountId, conflict.key.type, conflict.key.id, conflict.conflict_id)
            if (draft && draft.local_seq === draft.blocked_seq) {
              const resolvedSource = this.version(accountId, conflict.key, 'sync_shadow')
              if (resolvedSource) this.writeSource(accountId, conflict.key, resolvedSource.content)
              this.run('DELETE FROM sync_drafts WHERE account_id=? AND entity_type=? AND entity_id=?', accountId, conflict.key.type, conflict.key.id)
            } else if (draft) this.run('UPDATE sync_drafts SET blocked=0,blocked_by=NULL,blocked_seq=NULL WHERE account_id=? AND entity_type=? AND entity_id=?',
              accountId, conflict.key.type, conflict.key.id)
          }
          continue
        }
        const entity = change.event.entity
        this.validateAttachments(accountId, entity.content)
        const previous = this.version(accountId, entity.key, 'sync_shadow')
        if (previous?.revision === entity.revision && !sameSyncContent(previous.content, entity.content))
          fail('Source revision has inconsistent content', 'invalid_sync_response', 502)
        this.validateOwned(accountId, entity.key, entity.content)
        const own = change.device_id === binding.deviceId && change.op_id
          ? this.get<OutboxRow>('SELECT * FROM sync_outbox WHERE account_id=? AND op_id=?', accountId, change.op_id) : undefined
        if (own) { this.acknowledge(accountId, [{ status: 'accepted', op_id: own.op_id, entity }]); continue }
        if (previous && BigInt(previous.revision) >= BigInt(entity.revision)) continue
        const draft = this.get<DraftRow>('SELECT * FROM sync_drafts WHERE account_id=? AND entity_type=? AND entity_id=?', accountId, entity.key.type, entity.key.id)
        if (!draft) this.writeSource(accountId, entity.key, entity.content)
        else {
          const base = draft.base_content === null ? null : content(draft.base_content)
          const merged = mergeSyncContent(entity.key, base, syncLocalIntent(entity.key, base, content(draft.content), JSON.parse(draft.intents)), entity.content)
          if (merged.merged && !draft.blocked) {
            this.writeSource(accountId, entity.key, merged.content)
            // Outbox content remains immutable. The working draft has its own baseline and field intents.
            this.run('UPDATE sync_drafts SET content=? WHERE account_id=? AND entity_type=? AND entity_id=?', encoded(merged.content), accountId, entity.key.type, entity.key.id)
            this.run('UPDATE sync_drafts SET base_revision=?,base_content=? WHERE account_id=? AND entity_type=? AND entity_id=?', entity.revision, encoded(entity.content), accountId, entity.key.type, entity.key.id)
          }
          // True local conflicts retain the working draft; the server records their immutable candidates on push.
        }
        this.setVersion(accountId, entity, 'sync_shadow')
      }
      if ((page.changes.at(-1)?.seq ?? page.from_cursor) !== page.next_cursor) fail('Page skipped unpersisted changes', 'invalid_sync_response', 502)
      this.validateReferences(accountId)
      this.run('UPDATE sync_bindings SET cursor=? WHERE local_account=?', page.next_cursor, accountId)
    }).immediate()
  }

  queueResolution(accountId: string, input: { conflictIds: string[]; content: SyncContent; expectedRevision: string;
    expectedLocalSequence: string | null; copyKey?: SyncEntityKey }): void {
    this.database.transaction(() => {
      if (!this.options.authorizeSource(accountId)) fail('Conflict source writer authorization is no longer valid', 'source_writer_revoked', 401)
      this.requireBinding(accountId)
      if (!input.conflictIds.length || input.conflictIds.length > SYNC_MAX_OPERATIONS) fail('Select conflicts to resolve', 'invalid_sync_request', 422)
      const conflicts = input.conflictIds.map(id => {
        const conflict = this.findConflict(accountId, id)
        if (!conflict || conflict.resolved) fail('Conflict no longer awaits resolution', 'conflict_already_resolved')
        return conflict
      })
      const originalKey = conflicts[0]!.key
      if (conflicts.some(item => entityKey(item.key) !== entityKey(originalKey))) fail('Resolve each source aggregate separately', 'invalid_sync_request', 422)
      const draft = this.get<DraftRow>('SELECT * FROM sync_drafts WHERE account_id=? AND entity_type=? AND entity_id=?', accountId, originalKey.type, originalKey.id)
      if ((draft?.local_seq ?? null) !== input.expectedLocalSequence) fail('Local draft changed during resolution', 'sync_resolution_changed')
      if (this.get('SELECT 1 FROM sync_outbox WHERE account_id=? AND entity_type=? AND entity_id=?', accountId, originalKey.type, originalKey.id))
        fail('Wait for the in-flight operation receipt before resolving', 'sync_operation_pending')
      const original = this.version(accountId, originalKey, 'sync_shadow')
      if ((original?.revision ?? '0') !== input.expectedRevision) fail('Server source changed during resolution', 'sync_resolution_changed')
      const key = input.copyKey ?? originalKey
      if (key.type !== originalKey.type || (input.copyKey && (key.id === originalKey.id || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(key.id))))
        fail('Recovery copies require a new UUID in the same domain', 'invalid_sync_content', 422)
      this.validateOwned(accountId, key, input.content)
      const base = this.version(accountId, key, 'sync_shadow')
      this.writeSource(accountId, key, input.content)
      this.saveDraft(accountId, key, input.content, crypto.randomUUID())
      this.run('UPDATE sync_drafts SET base_revision=?,base_content=?,blocked=0,blocked_by=NULL,blocked_seq=NULL,resolves=? WHERE account_id=? AND entity_type=? AND entity_id=?',
        base?.revision ?? '0', base ? encoded(base.content) : null, JSON.stringify(input.conflictIds), accountId, key.type, key.id)
      if (input.copyKey) {
        const retained = this.version(accountId, originalKey, 'sync_shadow')
        if (retained) this.writeSource(accountId, originalKey, retained.content)
        this.run('DELETE FROM sync_drafts WHERE account_id=? AND entity_type=? AND entity_id=?', accountId, originalKey.type, originalKey.id)
      }
      this.validateReferences(accountId)
      if (!this.options.authorizeSource(accountId)) fail('Conflict source writer authorization changed before commit', 'source_writer_revoked', 401)
    }).immediate()
  }

  resolutionState(accountId: string, key: SyncEntityKey): { revision: string; localSequence: string | null } {
    return { revision: this.version(accountId, key, 'sync_shadow')?.revision ?? '0',
      localSequence: this.get<{ local_seq: string }>('SELECT local_seq FROM sync_drafts WHERE account_id=? AND entity_type=? AND entity_id=?', accountId, key.type, key.id)?.local_seq ?? null }
  }

  bootstrapState(accountId: string): { binding: SyncBinding; snapshotId: string; nextOffset: number; complete: boolean } | undefined {
    const state = this.get<BootstrapRow>('SELECT * FROM sync_bootstrap_state WHERE account_id=?', accountId)
    return state ? { binding: JSON.parse(state.binding) as SyncBinding, snapshotId: state.snapshot_id, nextOffset: state.next_offset, complete: state.complete === 1 } : undefined
  }
  workspaceStatus(accountId: string): SyncWorkspaceStatus {
    const binding = this.binding(accountId), staged = this.bootstrapState(accountId)
    return { instanceId: this.info().instanceId, accountId, phase: staged ? 'aligning' : binding ? 'bound' : 'unbound', ...this.pending(accountId),
      recovery: this.get<{ count: number }>('SELECT COUNT(*) AS count FROM sync_recovery_items WHERE account_id=?', accountId)!.count,
      localSequence: this.get<{ value: string }>("SELECT CAST(COALESCE(MAX(seq),0) AS TEXT) AS value FROM sync_local_sequence")!.value,
      cursor: binding?.cursor ?? null, alignment: staged ? { snapshotId: staged.snapshotId, nextOffset: staged.nextOffset, complete: staged.complete } : null }
  }

  stageBootstrap(binding: SyncBinding, input: SyncSnapshotPage): void {
    const page = SyncSnapshotPageSchema.parse(input)
    this.assertBindingIdentity(binding)
    if (page.epoch !== binding.epoch || bytes(page) > 2 * SYNC_MAX_PAGE_BYTES) fail('Invalid snapshot page', 'invalid_sync_response', 502)
    this.database.transaction(() => {
      let state = this.get<BootstrapRow>('SELECT * FROM sync_bootstrap_state WHERE account_id=?', binding.localAccountId)
      if (!state) {
        if (page.offset !== 0) fail('Initial snapshot must start at offset zero', 'invalid_sync_response', 502)
        this.run('INSERT INTO sync_bootstrap_state VALUES (?,?,?,?,?,?)', binding.localAccountId, page.snapshot_id, encoded(binding), page.cursor, 0, 0)
        state = this.get<BootstrapRow>('SELECT * FROM sync_bootstrap_state WHERE account_id=?', binding.localAccountId)!
      }
      if (state.snapshot_id !== page.snapshot_id || state.binding !== encoded(binding) || state.cursor !== page.cursor)
        fail('Snapshot identity or baseline changed during paging', 'reset_required')
      const old = this.get<{ content: string }>('SELECT content FROM sync_bootstrap_pages WHERE account_id=? AND ordinal=?', binding.localAccountId, page.offset)
      if (old) {
        if (old.content !== encoded(page)) fail('Snapshot replay contains different content', 'invalid_sync_response', 502)
        return
      }
      if (state.complete || state.next_offset !== page.offset) fail('Snapshot pages arrived out of order', 'invalid_sync_response', 502)
      const next = page.offset + page.entities.length + page.conflicts.length
      if (page.next_offset !== null && (page.next_offset !== next || next <= page.offset)) fail('Snapshot page does not advance', 'invalid_sync_response', 502)
      if (next > 20_000) fail('Snapshot exceeds the current workspace capacity', 'quota_exceeded', 413)
      for (const entity of page.entities) {
        this.validateOwned(binding.localAccountId, entity.key, entity.content)
        const identity = `entity:${entityKey(entity.key)}`
        if (this.get('SELECT 1 FROM sync_bootstrap_items WHERE account_id=? AND identity=?', binding.localAccountId, identity)) fail('Duplicate snapshot source', 'invalid_sync_response', 502)
        this.run('INSERT INTO sync_bootstrap_items VALUES (?,?,?)', binding.localAccountId, identity, encoded({ kind: 'entity', entity }))
      }
      for (const conflict of page.conflicts) {
        for (const value of [conflict.base, conflict.local, conflict.server?.content]) this.validateAttachments(binding.localAccountId, value)
        const identity = `conflict:${conflict.conflict_id}`
        if (this.get('SELECT 1 FROM sync_bootstrap_items WHERE account_id=? AND identity=?', binding.localAccountId, identity)) fail('Duplicate snapshot conflict', 'invalid_sync_response', 502)
        this.run('INSERT INTO sync_bootstrap_items VALUES (?,?,?)', binding.localAccountId, identity, encoded({ kind: 'conflict', conflict }))
      }
      this.run('INSERT INTO sync_bootstrap_pages VALUES (?,?,?)', binding.localAccountId, page.offset, encoded(page))
      this.run('UPDATE sync_bootstrap_state SET next_offset=?,complete=? WHERE account_id=?', next, page.next_offset === null ? 1 : 0, binding.localAccountId)
    }).immediate()
  }

  cancelBootstrap(accountId: string): void {
    this.database.transaction(() => {
      for (const table of ['sync_bootstrap_state', 'sync_bootstrap_pages', 'sync_bootstrap_items']) this.run(`DELETE FROM ${table} WHERE account_id=?`, accountId)
    }).immediate()
  }
  recoveryItems(accountId: string, limit = 100, offset = 0): Array<{ identity: string; content: unknown }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) fail('Invalid recovery page', 'invalid_sync_request', 422)
    return this.all<{ identity: string; content: string }>('SELECT identity,content FROM sync_recovery_items WHERE account_id=? ORDER BY identity LIMIT ? OFFSET ?', accountId, limit, offset)
      .map(row => ({ identity: row.identity, content: JSON.parse(row.content) }))
  }

  activateBootstrap(accountId: string): void {
    this.database.transaction(() => {
      const state = this.get<BootstrapRow>('SELECT * FROM sync_bootstrap_state WHERE account_id=?', accountId)
      if (!state?.complete) fail('Snapshot is not completely staged', 'sync_bootstrap_incomplete')
      const binding = JSON.parse(state.binding) as SyncBinding
      const previous = this.binding(accountId)
      const reset = previous && (previous.epoch !== binding.epoch || previous.generation !== binding.generation)
      if (!previous) this.seed(accountId)
      if (reset) {
        for (const row of this.all<OutboxRow>('SELECT * FROM sync_outbox WHERE account_id=?', accountId))
          this.run('INSERT OR IGNORE INTO sync_recovery_items VALUES (?,?,?)', accountId, `op:${previous.epoch}:${previous.generation}:${row.op_id}`, encoded(row))
        this.run('DELETE FROM sync_outbox WHERE account_id=?', accountId)
        for (const row of this.all<DraftRow>('SELECT * FROM sync_drafts WHERE account_id=?', accountId))
          this.run('INSERT OR IGNORE INTO sync_recovery_items VALUES (?,?,?)', accountId, `draft:${previous.epoch}:${previous.generation}:${row.local_seq}`, encoded(row))
        this.run('UPDATE sync_drafts SET blocked=1 WHERE account_id=?', accountId)
      } else if (previous && this.get('SELECT 1 FROM sync_outbox WHERE account_id=?', accountId))
        fail('Settle in-flight operations before replacing an active baseline', 'sync_operation_pending')
      const incoming = this.database.query<{ content: string }, [string]>('SELECT content FROM sync_bootstrap_items WHERE account_id=? ORDER BY identity').iterate(accountId)
      for (const row of incoming) {
        const item = SyncChangeSchema.shape.event.parse(JSON.parse(row.content))
        if (item.kind === 'conflict') { this.saveConflict(accountId, item.conflict); continue }
        const remote = item.entity
        const local = this.adapter(remote.key).read(this.database, accountId, remote.key.id)
        const draft = this.get<DraftRow>('SELECT * FROM sync_drafts WHERE account_id=? AND entity_type=? AND entity_id=?', accountId, remote.key.type, remote.key.id)
        if (!local || sameSyncEntityContent(remote.key, local, remote.content) || (previous && !draft)) {
          this.writeSource(accountId, remote.key, remote.content)
          this.run('DELETE FROM sync_drafts WHERE account_id=? AND entity_type=? AND entity_id=?', accountId, remote.key.type, remote.key.id)
        } else if (previous && !reset && draft) {
          const prior = this.version(accountId, remote.key, 'sync_shadow')
          const merged = mergeSyncContent(remote.key, prior?.content ?? null, local, remote.content)
          if (merged.merged) {
            this.writeSource(accountId, remote.key, merged.content)
            this.run('UPDATE sync_drafts SET content=?,base_revision=?,base_content=? WHERE account_id=? AND entity_type=? AND entity_id=?',
              encoded(merged.content), remote.revision, encoded(remote.content), accountId, remote.key.type, remote.key.id)
          }
        }
        this.setVersion(accountId, remote, 'sync_shadow')
      }
      this.run(`DELETE FROM sync_shadow WHERE account_id=? AND NOT EXISTS
        (SELECT 1 FROM sync_bootstrap_items i WHERE i.account_id=sync_shadow.account_id
        AND i.identity='entity:' || sync_shadow.entity_type || '/' || sync_shadow.entity_id)`, accountId)
      this.validateReferences(accountId)
      this.bind({ ...binding, cursor: state.cursor })
      this.cancelBootstrap(accountId)
    }).immediate()
  }

  snapshot(principal: SyncPrincipal, epoch: string, snapshotId?: string, offset = 0, now = Date.now()): SyncSnapshotPage {
    if (!Number.isSafeInteger(offset) || offset < 0) fail('Invalid snapshot offset', 'invalid_sync_request', 422)
    return this.database.transaction(() => {
      this.assertPrincipal(principal, epoch)
      const id = snapshotId ?? crypto.randomUUID()
      if (!snapshotId) {
        const cursor = this.highWater(principal.accountId)
        this.run('INSERT INTO sync_snapshots VALUES (?,?,?,?,?)', principal.accountId, id, epoch, cursor, now + 15 * 60_000)
        let ordinal = 0
        const versions = this.database.query<{ entity_type: SyncEntityType; entity_id: string; revision: string; content: string }, [string]>(
          'SELECT * FROM sync_entity_versions WHERE account_id=? ORDER BY entity_type,entity_id').iterate(principal.accountId)
        for (const row of versions) this.run('INSERT INTO sync_snapshot_items VALUES (?,?,?,?)', principal.accountId, id, ordinal++, encoded({
          kind: 'entity', entity: { key: { type: row.entity_type, id: row.entity_id }, revision: row.revision, content: content(row.content) },
        }))
        for (const row of this.database.query<{ content: string }, [string]>('SELECT content FROM sync_conflicts WHERE account_id=? AND resolved=0 ORDER BY conflict_id').iterate(principal.accountId))
          this.run('INSERT INTO sync_snapshot_items VALUES (?,?,?,?)', principal.accountId, id, ordinal++, encoded({ kind: 'conflict', conflict: SyncConflictSchema.parse(JSON.parse(row.content)) }))
      }
      const meta = this.get<{ epoch: string; cursor: string; expires_at: number }>('SELECT * FROM sync_snapshots WHERE account_id=? AND snapshot_id=?', principal.accountId, id)
      if (!meta || meta.epoch !== epoch || meta.expires_at <= now) fail('Snapshot expired or unavailable; restart alignment explicitly', 'snapshot_expired')
      const rows = this.all<{ ordinal: number; item: string }>('SELECT ordinal,item FROM sync_snapshot_items WHERE account_id=? AND snapshot_id=? AND ordinal>=? ORDER BY ordinal LIMIT ?', principal.accountId, id, offset, SYNC_MAX_OPERATIONS + 1)
      const entities: SyncEntity[] = [], conflicts: SyncConflict[] = []
      let size = 0, count = 0
      for (const row of rows) {
        const itemBytes = new TextEncoder().encode(row.item).byteLength
        if (count === SYNC_MAX_OPERATIONS || (count && size + itemBytes > SYNC_MAX_PAGE_BYTES)) break
        const item = SyncChangeSchema.shape.event.parse(JSON.parse(row.item))
        if (item.kind === 'entity') entities.push(item.entity); else conflicts.push(item.conflict)
        size += itemBytes
        count++
      }
      const next = rows.length > count ? offset + count : null
      return { snapshot_id: id, epoch, cursor: meta.cursor, offset, next_offset: next, entities, conflicts }
    }).immediate()
  }
}
