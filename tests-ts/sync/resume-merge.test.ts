import { expect, test } from 'bun:test'
import type { SyncBlobReference, SyncContent, SyncEntityKey } from '@techspar/contracts'
import { mergeSyncContent, sameSyncEntityContent, syncLocalIntent } from '@techspar/core'

const key: SyncEntityKey = { type: 'resume_document', id: 'synthetic-resume' }
const blob = (hash: string): SyncBlobReference => ({ handle: crypto.randomUUID(), hash: hash.repeat(64), size: 7, media_type: 'application/json' })
function content(education: SyncBlobReference, projects: SyncBlobReference): SyncContent {
  return { schema_version: 1, deleted: false, payload: { title: '合成简历', education: { $blob: education.handle }, projects: { $blob: projects.handle } },
    blobs: [education, projects].sort((a, b) => a.handle < b.handle ? -1 : 1) }
}
test('independent large resume sections merge their matching references and retain the original local field intent', () => {
  const a = blob('a'), b = blob('b'), c = blob('c'), d = blob('d')
  const base = content(a, b), local = content(c, b), remote = content(a, d), result = mergeSyncContent(key, base, local, remote)
  expect(result.merged).toBe(true)
  if (!result.merged) throw new Error('Independent sections failed to merge')
  expect(result.content.payload).toEqual({ title: '合成简历', education: { $blob: c.handle }, projects: { $blob: d.handle } })
  expect(new Set(result.content.blobs.map(reference => reference.handle))).toEqual(new Set([c.handle, d.handle]))
  const intent = syncLocalIntent(key, base, result.content, { education: '1' })
  expect(intent.payload).toEqual(local.payload)
  expect(new Set(intent.blobs.map(reference => reference.handle))).toEqual(new Set([c.handle, b.handle]))
})
test('the same section bytes under different opaque handles can adopt a shared baseline without creating a conflict', () => {
  const a = blob('a'), b = blob('b'), local = content(a, b), remote = content({ ...a, handle: crypto.randomUUID() }, { ...b, handle: crypto.randomUUID() })
  expect(sameSyncEntityContent(key, local, remote)).toBe(true)
  const result = mergeSyncContent(key, null, local, remote)
  expect(result).toEqual({ merged: true, content: remote })
})
test('concurrent replacement or array reordering within one section remains a visible conflict', () => {
  const a = blob('a'), b = blob('b'), c = blob('c'), d = blob('d')
  expect(mergeSyncContent(key, content(a, b), content(c, b), content(d, b))).toEqual({ merged: false })
})
test('orphaned references and one handle with inconsistent bytes are rejected rather than hidden during a merge', () => {
  const a = blob('a'), b = blob('b'), base = content(a, b)
  expect(() => mergeSyncContent(key, base, { ...base, blobs: [...base.blobs, blob('c')] }, base)).toThrow('未关联')
  const changed = { ...a, hash: 'c'.repeat(64) }
  expect(() => mergeSyncContent(key, base, content(changed, b), content(a, blob('d')))).toThrow('不同内容')
})
test('different origin timestamps do not turn independent edits into a conflict or decide which field wins', () => {
  const a = blob('a'), b = blob('b'), c = blob('c'), d = blob('d'), stamp = (value: SyncContent, updatedAt: string): SyncContent => ({ ...value, payload: { ...value.payload as Record<string, string>, updatedAt } })
  const base = stamp(content(a, b), '2026-12-07T00:00:00Z'), local = stamp(content(c, b), '2026-12-07T01:00:00Z'), remote = stamp(content(a, d), '2026-12-07T02:00:00Z')
  const result = mergeSyncContent(key, base, local, remote)
  expect(result.merged).toBe(true)
  if (!result.merged) throw new Error('Timestamp incorrectly caused a conflict')
  expect(result.content.payload).toMatchObject({ education: { $blob: c.handle }, projects: { $blob: d.handle }, updatedAt: '2026-12-07T01:00:00Z' })
})
