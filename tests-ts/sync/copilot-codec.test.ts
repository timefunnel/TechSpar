import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { AppError, decodeCopilotPrepSource, decodeCopilotSessionSource, encodeCopilotPrepSource, encodeCopilotSessionSource } from '@techspar/core'
import { BunSyncBlobRepository } from '@techspar/db'
import type { SyncCopilotOutput } from '@techspar/contracts'

const databases: Database[] = []
afterEach(() => { for (const database of databases.splice(0).reverse()) database.close() })
const at = '2026-12-07T00:00:00.000Z', actor = 'f221d7b6-735b-4331-a03e-d1a8c98bb65f', writer = { instance_id: actor, generation: '1' }, hash = 'a'.repeat(64)
function storage() {
  const database = new Database(':memory:'); databases.push(database)
  const blobs = new BunSyncBlobRepository(database, { accountByteLimit: 100 * 1024 * 1024, serverEpoch: () => actor, authorizeSource: () => true, authorizeDevice: () => true })
  let writes = 0
  return { database, blobs, put: (bytes: Uint8Array, media: string) => { writes++; return blobs.put('owner', bytes, media) }, read: (reference: Parameters<BunSyncBlobRepository['read']>[1]) => blobs.read('owner', reference), writes: () => writes }
}
const prepHeader = { company: '合成公司', position: '合成岗位', created_at: at, status: 'done' as const, writer }
const result = () => ({ jd_text: '合成原 JD', resume_context: '合成原简历输入', profile: { weak_points: [{ point: '并发证据', extension: { original: true } }] },
  company_report: JSON.stringify({ company_name: '合成公司', main_business: '', interviewer_mindset: '', how_to_reference: '', interview_style: '', culture_notes: '', tech_stack: [], common_focus_areas: [], sources: [] }),
  jd_analysis: { role_title: '合成岗位', seniority: 'mid', required_skills: [{ skill: '并发', weight: 'core', jd_evidence: '原 JD' }], likely_question_dimensions: [{ dimension: '项目', skills: ['并发'], estimated_proportion: 1 }], key_phrases: [] },
  fit_report: { overall_fit: 0, coach_brief: '', highlights: [], gaps: [], talking_points: [] },
  question_strategy_tree: { root_nodes: ['root'], nodes: { root: { id: 'root', topic: '项目', sample_questions: ['原题目'], intent: 'technical', depth: 0, risk_level: 'safe', children: [], recommended_points: [] } }, phase_order: ['technical'] },
  risk_map: [], risk_summary: '', prep_hints: [] })
const turnId = '9f553e14-dbd5-4936-8004-f46e0b21fc6c'
const conversation = () => [{ message_id: turnId, parent_message_id: null, role: 'hr' as const, text: '合成原问题', at }]
const sessionHeader = { prep_id: 'prep-session', prep_hash: hash, created_at: at, updated_at: at, status: 'active' as const, writer }

test('Copilot preparation preserves original accepted input and output without local execution fields', () => {
  const f = storage(), checkpoint = { jd_text: '合成原 JD', result: result() }, source = encodeCopilotPrepSource(prepHeader, checkpoint, f.put)
  expect(decodeCopilotPrepSource(source, f.read)).toEqual({ payload: { ...prepHeader, checkpoint: { $blob: source.blobs[0]!.handle } }, checkpoint })
  expect(source.blobs).toHaveLength(1)
  expect(JSON.stringify(source)).not.toContain('progress')
  expect(decodeCopilotPrepSource(source, f.read).checkpoint.result!.fit_report.overall_fit).toBe(0)
  const draft = encodeCopilotPrepSource({ ...prepHeader, status: 'prepared' }, { jd_text: '尚未生成的原输入', result: null }, f.put)
  expect(decodeCopilotPrepSource(draft, f.read).payload.status).toBe('prepared')
})

test('Copilot checkpoints reject private state and invalid accepted output before publishing an attachment', () => {
  const f = storage()
  for (const field of ['api_key', 'API.KEY', 'githubKey', 'Refresh-Token', 'view_marker', '_pending_memory', 'audio_path']) {
    const invalid = result(); Object.assign(invalid.profile, { [field]: 'synthetic-private-material' })
    expect(() => encodeCopilotPrepSource(prepHeader, { jd_text: '合成原 JD', result: invalid }, f.put)).toThrow('原材料含凭据')
  }
  expect(() => encodeCopilotPrepSource(prepHeader, { jd_text: '不同的原输入', result: result() }, f.put)).toThrow('不一致')
  expect(() => encodeCopilotPrepSource({ ...prepHeader, status: 'prepared' }, { jd_text: '合成原 JD', result: result() }, f.put)).toThrow('不一致')
  const invalid = result(); invalid.question_strategy_tree.root_nodes = ['missing']
  expect(() => encodeCopilotPrepSource(prepHeader, { jd_text: '合成原 JD', result: invalid }, f.put)).toThrow('unknown node')
  expect(() => encodeCopilotPrepSource(prepHeader, { jd_text: '合成原 JD', result: { ...result(), status: 'running' } }, f.put)).toThrow()
  expect(f.writes()).toBe(0)
})

test('Copilot conversation keeps stable turn ancestry and accepted answer, HR and monitor materials', () => {
  const f = storage(), outputs: SyncCopilotOutput[] = [
    { output_id: crypto.randomUUID(), input_message_id: turnId, input_manifest_hash: hash, accepted_at: at, kind: 'answer' as const, text: '已接受原答案' },
    { output_id: crypto.randomUUID(), input_message_id: turnId, input_manifest_hash: hash, accepted_at: at, kind: 'hr_profile' as const, data: { style: '原风格', focus: '', satisfaction_signals: '', advice: '', extension: { kept: true } } },
    { output_id: crypto.randomUUID(), input_message_id: turnId, input_manifest_hash: hash, accepted_at: at, kind: 'monitor' as const, data: { phase: 'technical', last_answer_feedback: '', covered_topics: [], uncovered_topics: [], strategy_tip: '' } },
  ], checkpoint = { conversation: conversation(), outputs, last_node_id: 'root', turn_count: 1 }, source = encodeCopilotSessionSource(sessionHeader, checkpoint, f.put)
  expect(decodeCopilotSessionSource(source, f.read).checkpoint).toEqual(checkpoint)
  expect(source.blobs[0]!.media_type).toBe('application/json')
})

test('Copilot turn/output identity, references, counts and model data are validated before publication', () => {
  const f = storage(), base = { conversation: conversation(), outputs: [], last_node_id: null, turn_count: 1 }
  const output = { output_id: crypto.randomUUID(), input_message_id: turnId, input_manifest_hash: hash, accepted_at: at, kind: 'answer', text: '原答案' }
  for (const checkpoint of [
    { ...base, conversation: [...conversation(), ...conversation()], turn_count: 2 },
    { ...base, conversation: [{ ...conversation()[0]!, parent_message_id: turnId }] },
    { ...base, turn_count: 0 },
    { ...base, outputs: [{ ...output, input_message_id: crypto.randomUUID() }] },
    { ...base, outputs: [output, output] },
    { ...base, outputs: [{ ...output, kind: 'monitor', data: { phase: 'technical', last_answer_feedback: '', covered_topics: [3], uncovered_topics: [], strategy_tip: '' } }] },
  ]) expect(() => encodeCopilotSessionSource(sessionHeader, checkpoint, f.put)).toThrow()
  expect(f.writes()).toBe(0)
})

test('Copilot decoding exposes missing, corrupt UTF-8 and mismatched attachment failures', () => {
  const f = storage(), source = encodeCopilotPrepSource(prepHeader, { jd_text: '合成原 JD', result: result() }, f.put)
  const missing = new AppError('合成原件损坏', 409, 'blob_hash_mismatch')
  expect(() => decodeCopilotPrepSource(source, () => { throw missing })).toThrow('原件损坏')
  expect(() => decodeCopilotPrepSource({ ...source, blobs: [] }, f.read)).toThrow('附件引用无效')
  expect(() => decodeCopilotPrepSource(source, () => new Uint8Array(1))).toThrow('字节数不一致')
  const ref = f.put(new Uint8Array([0xff]), 'application/json'), corrupt = { ...source, payload: { ...prepHeader, checkpoint: { $blob: ref.handle } }, blobs: [ref] }
  expect(() => decodeCopilotPrepSource(corrupt, f.read)).toThrow('UTF-8 或 JSON 无效')
})

test('deep or oversized Copilot material fails its explicit budget without publishing a partial checkpoint', () => {
  const f = storage(), original = result()
  let nested: unknown = 'end'
  for (let index = 0; index < 65; index++) nested = { nested }
  Object.assign(original.profile, { nested })
  expect(() => encodeCopilotPrepSource(prepHeader, { jd_text: '合成原 JD', result: original }, f.put)).toThrow('结构过深')
  const oversized = result(); oversized.resume_context = 'x'.repeat(50 * 1024 * 1024)
  expect(() => encodeCopilotPrepSource(prepHeader, { jd_text: '合成原 JD', result: oversized }, f.put)).toThrow('超过 50 MiB')
  expect(f.writes()).toBe(0)
})
