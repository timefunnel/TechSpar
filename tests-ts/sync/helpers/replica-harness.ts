import { Database } from 'bun:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SYNC_PROTOCOL_VERSION, TrainingSettingsSchema, type SyncContent, type SyncEntityKey, type SyncPush } from '@techspar/contracts'
import { canonicalSyncJson, type SyncBinding, type SyncPrincipal, type SyncTransport } from '@techspar/core'
import { BunSyncRepository, type SyncSourceAdapter } from '@techspar/db'

export const CLOUD_ACCOUNT = 'cloud-user'
export const preferencesKey: SyncEntityKey = { type: 'training_preferences', id: 'preferences' }
export const value = (payload: SyncContent['payload']): SyncContent => ({ schema_version: 1, deleted: false, payload, blobs: [] })

export function fixtureAdapter(type: SyncEntityKey['type']): SyncSourceAdapter {
  return {
    type,
    read(db, account, id) {
      const row = db.query<{ content: string }, [string, string, string]>(
        'SELECT content FROM fixture_source WHERE account=? AND type=? AND id=?').get(account, type, id)
      return row ? JSON.parse(row.content) : null
    },
    write(db, account, id, content) {
      if (content.deleted) db.query('DELETE FROM fixture_source WHERE account=? AND type=? AND id=?').run(account, type, id)
      else db.query('INSERT INTO fixture_source VALUES (?,?,?,?) ON CONFLICT(account,type,id) DO UPDATE SET content=excluded.content')
        .run(account, type, id, canonicalSyncJson(content))
    },
    list(db, account) {
      return db.query<{ id: string; content: string }, [string, string]>('SELECT id,content FROM fixture_source WHERE account=? AND type=? ORDER BY id')
        .all(account, type).map(row => ({ key: { type, id: row.id }, content: JSON.parse(row.content) }))
    },
    validate(content) {
      if (content.deleted) return
      if (type === 'training_preferences') TrainingSettingsSchema.strict().parse(content.payload)
      else if (!content.payload || Array.isArray(content.payload) || typeof content.payload !== 'object' ||
        Object.keys(content.payload).length !== 1 || typeof content.payload.text !== 'string') throw new Error('Invalid fixture document')
    },
  }
}

export class ReplicaHarness {
  private readonly databases: Database[] = []
  private readonly stores = new Map<string, BunSyncRepository>()
  authorized = true
  readonly adapters = [fixtureAdapter('training_preferences'), fixtureAdapter('knowledge_document')]
  readonly deviceId = crypto.randomUUID()
  readonly principal: SyncPrincipal = { accountId: CLOUD_ACCOUNT, deviceId: this.deviceId, generation: '1', authVersion: 1 }
  private constructor(readonly directory: string) {}
  static async create(): Promise<ReplicaHarness> { return new ReplicaHarness(await mkdtemp(join(tmpdir(), 'techspar-sync-'))) }
  open(name: string): BunSyncRepository {
    const db = new Database(join(this.directory, `${name}.sqlite`), { create: true })
    db.exec('CREATE TABLE IF NOT EXISTS fixture_source(account TEXT,type TEXT,id TEXT,content TEXT,PRIMARY KEY(account,type,id));')
    this.databases.push(db)
    const store = new BunSyncRepository(db, this.adapters, name === 'server'
      ? { mode: 'server', authorize: p => this.authorized && p.accountId === CLOUD_ACCOUNT && p.generation === '1' && p.authVersion === 1, authorizeSource: () => true }
      : { mode: 'replica', authorizeSource: () => true })
    this.stores.set(name, store)
    return store
  }
  closeDatabase(store: BunSyncRepository): void {
    const index = this.databases.indexOf(store.database)
    if (index >= 0) this.databases.splice(index, 1)
    store.database.close()
  }
  set(store: BunSyncRepository, account: string, key: SyncEntityKey, content: SyncContent): void {
    store.sourceTransaction(account, [key], () => this.adapters.find(a => a.type === key.type)!.write(store.database, account, key.id, content))
  }
  read(store: BunSyncRepository, account: string, key: SyncEntityKey): SyncContent | null {
    return this.adapters.find(a => a.type === key.type)!.read(store.database, account, key.id)
  }
  bind(device: BunSyncRepository, account = 'local-user', deviceId = this.deviceId): SyncBinding {
    const info = this.stores.get('server')!.info()
    const binding: SyncBinding = { localAccountId: account, cloudAccountId: CLOUD_ACCOUNT, origin: 'https://sync.example.test',
      serverInstanceId: info.instanceId, deviceId, epoch: info.epoch, generation: '1', cursor: '0' }
    device.bind(binding)
    return binding
  }
  pull(device: BunSyncRepository, account = 'local-user'): void {
    const binding = device.binding(account)!
    device.apply(account, this.stores.get('server')!.changes({ ...this.principal, deviceId: binding.deviceId }, binding.epoch, binding.cursor))
  }
  request(device: BunSyncRepository, account = 'local-user'): SyncPush {
    const operations = device.prepare(account, 100)
    if (!operations.length) throw new Error('No prepared operations')
    const binding = device.binding(account)!
    return { protocol_version: SYNC_PROTOCOL_VERSION, epoch: binding.epoch, replica_generation: binding.generation,
      group_id: operations[0]!.groupId, operations: operations.map(item => item.operation) }
  }
  transport(deviceId: string = this.deviceId): SyncTransport {
    const server = this.stores.get('server')!
    return {
      async capabilities() { return server.info() },
      changes: async (binding, highWater) => server.changes({ ...this.principal, deviceId: binding.deviceId }, binding.epoch, binding.cursor, 100, highWater),
      push: async request => server.push({ ...this.principal, deviceId }, request),
      async ack() {}, async ensureAttachments() {},
    }
  }
  async dispose(): Promise<void> {
    for (const db of this.databases.splice(0)) db.close()
    await rm(this.directory, { recursive: true, force: true })
  }
}
