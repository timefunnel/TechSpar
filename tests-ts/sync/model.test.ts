import { expect, test } from 'bun:test'
import { SyncReplicaService, type SyncTransport } from '@techspar/core'
import { CLOUD_ACCOUNT, preferencesKey as key, ReplicaHarness, value } from './helpers/replica-harness.ts'

class InjectedNetworkFailure extends Error {}
function random(seed: number): () => number {
  let state = seed >>> 0
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296 }
}

// The oracle owns the two independent fields directly. It does not call the implementation's merge function.
test.each(Array.from({ length: 20 }, (_, seed) => seed + 1))('three-replica convergence under duplicates, lost responses and restarts (seed %i)', async seed => {
  const h = await ReplicaHarness.create()
  const schedule: string[] = []
  const settlement: unknown[] = []
  try {
    const s = h.open('server')
    h.set(s, CLOUD_ACCOUNT, key, value({ num_questions: 10, divergence: 3 }))
    let d1 = h.open('desktop1'), d2 = h.open('desktop2')
    const id2 = crypto.randomUUID()
    h.bind(d1, 'local-one'); h.pull(d1, 'local-one')
    h.bind(d2, 'local-two', id2); h.pull(d2, 'local-two')
    const rng = random(seed)
    const desired = { num_questions: 10, divergence: 3 }
    let fault = 0
    function transport(id: string): SyncTransport {
      const base = h.transport(id)
      return { ...base, async push(request) {
        const injected = fault
        fault = 0
        if (injected === 1) throw new InjectedNetworkFailure('request dropped before server commit')
        const response = await base.push(request)
        if (injected === 2) throw new InjectedNetworkFailure('response dropped after server commit')
        if (injected === 3) expect(await base.push(request)).toEqual(response)
        return response
      } }
    }
    for (let step = 0; step < 200; step++) {
      const action = Math.floor(rng() * 8)
      schedule.push(`${step}:${action}`)
      if (action === 0) {
        desired.num_questions = 5 + Math.floor(rng() * 16)
        const current = h.read(d1, 'local-one', key)!.payload as typeof desired
        h.set(d1, 'local-one', key, value({ ...current, num_questions: desired.num_questions }))
      } else if (action === 1) {
        desired.divergence = 1 + Math.floor(rng() * 5)
        const current = h.read(d2, 'local-two', key)!.payload as typeof desired
        h.set(d2, 'local-two', key, value({ ...current, divergence: desired.divergence }))
      } else if (action === 2 || action === 3) {
        const first = action === 2
        try { await new SyncReplicaService(first ? 'local-one' : 'local-two', first ? d1 : d2, transport(first ? h.deviceId : id2)).synchronize() }
        catch (error) { if (!(error instanceof InjectedNetworkFailure)) throw error }
      } else if (action === 4) {
        h.set(s, CLOUD_ACCOUNT, { type: 'knowledge_document', id: `server_${step}` }, value({ text: `seed=${seed},step=${step}` }))
      } else if (action === 5 || action === 6) {
        if (action === 5) { h.closeDatabase(d1); d1 = h.open('desktop1') }
        else { h.closeDatabase(d2); d2 = h.open('desktop2') }
      } else fault = 1 + Math.floor(rng() * 3)
      const one = h.read(d1, 'local-one', key)!.payload as typeof desired
      const two = h.read(d2, 'local-two', key)!.payload as typeof desired
      if (one.num_questions !== desired.num_questions || two.divergence !== desired.divergence) {
        const debug = { step, desired, one, two, server: h.read(s, CLOUD_ACCOUNT, key)?.payload,
          drafts1: d1.database.query('SELECT * FROM sync_drafts').all(), outbox1: d1.database.query('SELECT * FROM sync_outbox').all(),
          drafts2: d2.database.query('SELECT * FROM sync_drafts').all(), outbox2: d2.database.query('SELECT * FROM sync_outbox').all() }
        throw new Error(`An owned field was lost: ${JSON.stringify(debug)}`)
      }
    }
    fault = 0
    const state = (phase: string) => ({ phase, server: h.read(s, CLOUD_ACCOUNT, key)?.payload,
      one: h.read(d1, 'local-one', key)?.payload, two: h.read(d2, 'local-two', key)?.payload,
      drafts1: d1.database.query('SELECT * FROM sync_drafts').all(), outbox1: d1.database.query('SELECT * FROM sync_outbox').all(),
      shadow1: d1.database.query('SELECT * FROM sync_shadow WHERE entity_type=?').all(key.type),
      drafts2: d2.database.query('SELECT * FROM sync_drafts').all(), outbox2: d2.database.query('SELECT * FROM sync_outbox').all(),
      shadow2: d2.database.query('SELECT * FROM sync_shadow WHERE entity_type=?').all(key.type) })
    settlement.push(state('before'))
    for (let settle = 0; settle < 4; settle++) {
      await new SyncReplicaService('local-one', d1, h.transport()).synchronize()
      settlement.push(state(`one:${settle}`))
      await new SyncReplicaService('local-two', d2, h.transport(id2)).synchronize()
      settlement.push(state(`two:${settle}`))
    }
    expect(h.read(s, CLOUD_ACCOUNT, key)?.payload).toEqual(desired)
    expect(h.read(d1, 'local-one', key)?.payload).toEqual(desired)
    expect(h.read(d2, 'local-two', key)?.payload).toEqual(desired)
    expect(d1.pending('local-one')).toEqual({ edits: 0, conflicts: 0 })
    expect(d2.pending('local-two')).toEqual({ edits: 0, conflicts: 0 })
    for (const item of h.adapters[1]!.list(s.database, CLOUD_ACCOUNT)) {
      expect(h.read(d1, 'local-one', item.key)).toEqual(item.content)
      expect(h.read(d2, 'local-two', item.key)).toEqual(item.content)
    }
  } catch (error) {
    throw new Error(`Replication model failed for seed=${seed}; schedule=${schedule.join(',')}; settlement=${JSON.stringify(settlement)}`, { cause: error })
  } finally { await h.dispose() }
})
