import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { encodeSessionSource, decodeSessionSource, assertJsonStructure } from '@techspar/core'
import type { SyncSessionCheckpoint, SyncSessionPayload } from '@techspar/contracts'

const header = (mode: SyncSessionPayload['mode']): Omit<SyncSessionPayload, 'checkpoint'> => ({ mode, topic: mode === 'topic_drill' ? 'java' : null,
  created_at: '', updated_at: '', status: 'reviewed', writer: { instance_id: '6fc83438-64c0-4f6a-a2a3-cd7a743fd785', generation: '1' } })
const checkpoint = (): SyncSessionCheckpoint => ({ meta: {}, questions: [{ id: 1, question: '合成问题', legacy_extension: '保留既有扩展' }],
  transcript: [{ message_id: '0a503e86-3ae8-4c9a-a497-99e7a5d2e5b6', parent_message_id: null, role: 'assistant', content: '合成提问' },
    { message_id: '0662a8b6-a641-4c98-8ea5-6a21926fb170', parent_message_id: '0a503e86-3ae8-4c9a-a497-99e7a5d2e5b6', role: 'user', content: '合成回答' }],
  scores: [{ question_id: 1, score: 7 }], weak_points: ['合成弱点'], overall: { avg_score: 7 }, reference_answers: { '1': '合成参考答案' }, review: '# 合成复盘', resume_state: null })
function codec() {
  const values = new Map<string, Uint8Array>()
  const put = (bytes: Uint8Array, media: string) => { const handle = crypto.randomUUID(); values.set(handle, bytes); return { handle, hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.byteLength, media_type: media } }
  return { values, put, read: (reference: { handle: string }) => values.get(reference.handle)! }
}
test('stored history, message identity, review fields and legacy provider extensions survive the checkpoint codec', () => {
  for (const mode of ['resume', 'topic_drill', 'jd_prep', 'recording'] as const) {
    const c = codec(), value = checkpoint()
    const content = encodeSessionSource(header(mode), value, c.put)
    expect(decodeSessionSource(content, c.read).checkpoint).toEqual(value)
    expect(content.payload).not.toHaveProperty('user_id')
  }
})
test('worker flags, credentials, unknown metadata and broken message ancestry fail before attachment staging', () => {
  const c = codec(), value = checkpoint()
  expect(() => encodeSessionSource({ ...header('resume'), status: 'reviewing' } as never, value, c.put)).toThrow()
  expect(() => encodeSessionSource(header('resume'), { ...value, meta: { ...value.meta, profile_extract_failed: true } }, c.put)).toThrow('字段')
  expect(() => encodeSessionSource(header('jd_prep'), { ...value, meta: { preview: { githubKey: 'synthetic-canary' } } }, c.put)).toThrow('凭据')
  expect(() => encodeSessionSource(header('jd_prep'), { ...value, meta: { preview: { AccessToken: 'synthetic-canary' } } }, c.put)).toThrow('凭据')
  expect(() => encodeSessionSource(header('resume'), { ...value, transcript: value.transcript.map(message => ({ ...message, parent_message_id: null })) }, c.put)).toThrow('消息引用')
  expect(c.values.size).toBe(0)
})
test('resume context and saved evaluation state retain their exact checkpoint with valid causal messages', () => {
  const c = codec(), value = checkpoint()
  value.resume_state = { messages: value.transcript, phase: 'technical', target_role: '合成岗位', job_description: '合成 JD', resume_context: '合成简历上下文',
    questions_asked: ['合成问题'], phase_question_count: 1, is_finished: true, last_eval: { score: 7, evidence: '合成证据' }, eval_history: [{ score: 7 }] }
  const content = encodeSessionSource(header('resume'), value, c.put)
  expect(decodeSessionSource(content, c.read).checkpoint).toEqual(value)
  const before = c.values.size
  expect(() => encodeSessionSource(header('recording'), value, c.put)).toThrow('恢复状态')
  expect(c.values.size).toBe(before)
})
test('JSON node/depth budgets reject wide and deep structures before recursive schema checks', () => {
  expect(() => assertJsonStructure(Array.from({ length: 200001 }, () => 0))).toThrow('节点过多')
  let deep: unknown = 'synthetic'; for (let index = 0; index < 65; index++) deep = [deep]
  expect(() => assertJsonStructure(deep)).toThrow('结构过深')
})
