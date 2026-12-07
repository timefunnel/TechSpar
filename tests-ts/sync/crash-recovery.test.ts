import { afterEach, beforeEach, expect, test } from 'bun:test'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { CLOUD_ACCOUNT, preferencesKey as key, ReplicaHarness, value } from './helpers/replica-harness.ts'

let h: ReplicaHarness
const children = new Set<ChildProcessWithoutNullStreams>()
beforeEach(async () => { h = await ReplicaHarness.create() })
afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
      child.kill('SIGKILL'); await exited
    }
  }
  children.clear()
  await h.dispose()
})

async function crash(name: string, phase: string, input: unknown = {}): Promise<void> {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./helpers/crash-worker.ts', import.meta.url)),
    join(h.directory, `${name}.sqlite`), phase], { stdio: ['pipe', 'pipe', 'pipe'] })
  children.add(child)
  child.stdin.end(JSON.stringify(input))
  await new Promise<void>((resolve, reject) => {
    let output = '', error = ''
    const timer = setTimeout(() => reject(new Error(`Crash worker did not reach checkpoint: ${error}`)), 3_000)
    child.stderr.on('data', chunk => { error += String(chunk) })
    child.stdout.on('data', chunk => {
      output += String(chunk)
      if (output.includes('CHECKPOINT\n')) { clearTimeout(timer); resolve() }
    })
    child.once('error', failure => { clearTimeout(timer); reject(failure) })
    child.once('exit', () => { clearTimeout(timer); if (!output.includes('CHECKPOINT\n')) reject(new Error(`Worker exited before checkpoint: ${error}`)) })
  })
  const exited = new Promise<string | null>(resolve => child.once('exit', (_code, signal) => resolve(signal)))
  child.kill('SIGKILL')
  expect(await exited).toBe('SIGKILL')
}

test.each(['local-before-commit', 'local-after-commit'])('%s survives a real subprocess SIGKILL without a partial source/journal pair', async phase => {
  h.open('server')
  const original = h.open('desktop')
  h.bind(original)
  h.closeDatabase(original)
  await crash('desktop', phase)
  const reopened = h.open('desktop')
  const committed = phase === 'local-after-commit'
  expect(h.read(reopened, 'local-user', key)).toEqual(committed ? value({ num_questions: 12, divergence: 3 }) : null)
  expect(reopened.pending('local-user').edits).toBe(committed ? 1 : 0)
})

test('a server killed after commit returns its persisted receipts on retry', async () => {
  const original = h.open('server'), d = h.open('desktop')
  h.bind(d); h.set(d, 'local-user', key, value({ num_questions: 12, divergence: 3 }))
  const request = h.request(d)
  h.closeDatabase(original)
  await crash('server', 'server-after-commit', request)
  const reopened = h.open('server')
  const principal = { ...h.principal, deviceId: 'a30b68ba-a1d4-439e-9045-1ec54d52a153' }
  const cursor = reopened.highWater(CLOUD_ACCOUNT)
  const result = reopened.push(principal, request)
  expect(result.receipts[0]?.status).toBe('accepted')
  expect(reopened.highWater(CLOUD_ACCOUNT)).toBe(cursor)
  expect(h.read(reopened, CLOUD_ACCOUNT, key)?.payload).toEqual({ num_questions: 12, divergence: 3 })
})

test.each(['apply-before-commit', 'apply-after-commit'])('%s retains an atomic source and pull cursor across SIGKILL', async phase => {
  const s = h.open('server'), original = h.open('desktop')
  h.set(s, CLOUD_ACCOUNT, key, value({ num_questions: 12, divergence: 3 }))
  h.bind(original)
  const page = s.changes(h.principal, s.info().epoch, '0')
  h.closeDatabase(original)
  await crash('desktop', phase, page)
  const reopened = h.open('desktop')
  const committed = phase === 'apply-after-commit'
  expect(reopened.binding('local-user')?.cursor).toBe(committed ? page.next_cursor : '0')
  expect(h.read(reopened, 'local-user', key)).toEqual(committed ? value({ num_questions: 12, divergence: 3 }) : null)
  reopened.apply('local-user', page)
  expect(reopened.binding('local-user')?.cursor).toBe(page.next_cursor)
  expect(reopened.pending('local-user').edits).toBe(0)
})
