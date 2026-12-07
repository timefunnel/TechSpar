import { expect, test } from 'bun:test'
import type { SyncBindingIdentity, SyncWorkspaceCommand, SyncWorkspaceStatus } from '@techspar/contracts'
import { SyncScheduler, type SyncClock } from './scheduler.ts'
import { NativeHttpError } from './native-oauth-client.ts'

class Clock implements SyncClock {
  time = 0; sequence = 0; jobs = new Map<number, { at: number; action: () => void }>()
  now = () => this.time
  random = () => 0.5
  schedule(action: () => void, delay: number) { const id = ++this.sequence; this.jobs.set(id, { at: this.time + delay, action }); return id }
  cancel(handle: unknown) { this.jobs.delete(handle as number) }
  async advance(delay: number) {
    const target = this.time + delay
    for (;;) {
      const next = [...this.jobs.entries()].filter(([, job]) => job.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
      if (!next) break
      this.time = next[1].at; this.jobs.delete(next[0]); next[1].action()
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    this.time = target
  }
}
function fixture() {
  const clock = new Clock(), identity: SyncBindingIdentity = { localAccountId: 'local', cloudAccountId: 'cloud', deviceId: crypto.randomUUID(),
    serverInstanceId: crypto.randomUUID(), origin: 'https://sync.example.test', epoch: crypto.randomUUID(), generation: '1' }
  let local: SyncWorkspaceStatus = { instanceId: crypto.randomUUID(), phase: 'bound', accountId: 'local', edits: 0, conflicts: 0, recovery: 0, localSequence: '0', cursor: '0', alignment: null }
  let calls = 0, fail: NativeHttpError | undefined
  const client = { async execute(command: SyncWorkspaceCommand) {
    if (command.kind === 'synchronize') { calls++; if (fail) throw fail; local = { ...local, edits: 0 }; }
    return structuredClone(local)
  } }
  const scheduler = new SyncScheduler(() => identity, client, () => {}, clock)
  return { clock, scheduler, identity, client, instanceId: local.instanceId, calls: () => calls, setLocal: (value: Partial<SyncWorkspaceStatus>) => { local = { ...local, ...value } },
    fail: (value?: NativeHttpError) => { fail = value } }
}
test('startup, local saves and a bounded cloud poll synchronize automatically without waiting for shutdown', async () => {
  const f = fixture(); f.scheduler.start(); await f.clock.advance(0)
  expect(f.calls()).toBe(1); expect(f.scheduler.status().phase).toBe('synced')
  await f.clock.advance(10_000); expect(f.calls()).toBe(1)
  f.setLocal({ edits: 1, localSequence: '1' }); await f.clock.advance(1000)
  expect(f.calls()).toBe(2); expect(f.scheduler.status().edits).toBe(0)
  await f.clock.advance(30_000); expect(f.calls()).toBe(3)
  f.scheduler.stop(); await f.clock.advance(60_000); expect(f.calls()).toBe(3)
})
test('offline retries back off while local edits remain visible; recovery resumes automatic synchronization', async () => {
  const f = fixture(); f.setLocal({ edits: 2, localSequence: '2' }); f.fail(new NativeHttpError(503, 'sync_network_unavailable', '离线'))
  f.scheduler.start(); await f.clock.advance(0)
  expect(f.scheduler.status()).toMatchObject({ phase: 'offline', edits: 2 })
  await f.clock.advance(1000); expect(f.calls()).toBe(2)
  f.setLocal({ edits: 3, localSequence: '3' }); await f.clock.advance(1000); expect(f.calls()).toBe(2)
  expect(f.scheduler.status().edits).toBe(3)
  f.fail(); await f.clock.advance(1000)
  expect(f.calls()).toBe(3); expect(f.scheduler.status().phase).toBe('synced')
  f.scheduler.stop()
})
test('revocation, reset, invalid responses and quotas pause cloud writes until an explicit retry', async () => {
  for (const failure of [new NativeHttpError(401, 'device_revoked', '已撤销'), new NativeHttpError(409, 'reset_required', '需对齐'),
    new NativeHttpError(502, 'invalid_sync_response', '响应无效'), new NativeHttpError(413, 'quota_exceeded', '超限')]) {
    const f = fixture(); f.fail(failure); f.scheduler.start(); await f.clock.advance(0)
    expect(f.scheduler.status()).toMatchObject({ phase: 'paused', error: { code: failure.code } })
    await f.clock.advance(120_000); expect(f.calls()).toBe(1)
    f.fail(); f.scheduler.wake(); await f.clock.advance(0)
    expect(f.calls()).toBe(2); expect(f.scheduler.status().phase).toBe('synced'); f.scheduler.stop()
  }
})

test('credentials copied to a different workspace pause before sending any cloud operation and keep local pending counts visible', async () => {
  const f = fixture(); f.setLocal({ edits: 3 })
  let expected: string | undefined = crypto.randomUUID()
  const scheduler = new SyncScheduler(() => f.identity, f.client, () => {}, f.clock, () => expected)
  scheduler.start(); await f.clock.advance(0)
  expect(scheduler.status()).toMatchObject({ phase: 'paused', edits: 3, error: { code: 'sync_workspace_mismatch' } }); expect(f.calls()).toBe(0)
  await f.clock.advance(120000); expect(f.calls()).toBe(0)
  expected = undefined; scheduler.wake(); await f.clock.advance(0)
  expect(scheduler.status().error?.code).toBe('source_owner_unbound')
  expected = f.instanceId; scheduler.wake(); await f.clock.advance(0)
  expect(f.calls()).toBe(1); expect(scheduler.status().phase).toBe('synced'); scheduler.stop()
})
test('wakeups coalesce during an active run and stopping discards late status updates', async () => {
  const f = fixture(); let finish!: () => void, active = 0, peak = 0
  const client = { execute: async (command: SyncWorkspaceCommand) => {
    if (command.kind === 'synchronize') { active++; peak = Math.max(peak, active); await new Promise<void>(resolve => { finish = resolve }); active-- }
    return f.client.execute(command)
  } }
  const scheduler = new SyncScheduler(() => f.identity, client, () => {}, f.clock)
  scheduler.start(); await f.clock.advance(0)
  expect(scheduler.status().phase).toBe('synchronizing')
  for (let i = 0; i < 10; i++) scheduler.wake()
  await f.clock.advance(30_000); expect(peak).toBe(1)
  scheduler.stop(); finish(); await new Promise<void>(resolve => setImmediate(resolve))
  expect(scheduler.status().lastConfirmedAt).toBeUndefined(); expect(f.clock.jobs.size).toBe(0)
})
