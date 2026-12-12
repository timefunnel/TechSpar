import { describe, expect, test } from 'bun:test'
import { elapsedMs, newCheckpoint, type InterviewMinutes, type InterviewTiming } from '@techspar/contracts/events'
import type { ResumeInterviewState } from '@techspar/core'
import { timedPhase, recordAnswerTime, pacingPrompt } from '../packages/core/src/interview/pacing.ts'
import { realServiceHarness } from './contracts/real-service-harness.ts'

const minute = 60000
function scenario(minutes: InterviewMinutes, phase: ResumeInterviewState['phase'], elapsed: number) {
  const timing: InterviewTiming = { minutes, turns: [], current: newCheckpoint(0) }
  const state: ResumeInterviewState = {
    messages: [], phase, target_role: '后端', job_description: '', resume_context: '', questions_asked: [],
    phase_question_count: 2, is_finished: false, last_eval: {}, eval_history: [], timing,
  }
  const answer = (duration: number) => recordAnswerTime(state, { ...timing.current, elapsed_ms: duration * minute })
  answer(elapsed)
  return { state, timing, answer, next: (text = '项目的延迟降了一半') => timedPhase(state, timing, text) }
}

describe('flexible interview schedule', () => {
  test('early evidence releases time for projects and candidate questions', () => {
    const tech = scenario(45, 'technical', 9)
    expect(tech.next()).toBe('technical')
    tech.state.last_eval = { score: 8, should_advance: true }
    expect(tech.next()).toBe('project_deep_dive')
    const project = scenario(45, 'project_deep_dive', 24)
    project.state.last_eval = { score: 9, should_advance: true }
    expect(project.next()).toBe('behavioral')
    const collaboration = scenario(45, 'behavioral', 36)
    collaboration.state.last_eval = { score: 8, should_advance: true }
    expect(collaboration.next()).toBe('reverse_qa')
  })

  test('allows a useful follow-up beyond a soft boundary, then protects reverse QA', () => {
    const project = scenario(45, 'project_deep_dive', 33)
    project.state.last_eval = { should_advance: false }
    expect(project.next()).toBe('project_deep_dive')
    project.answer(3)
    expect(project.next()).toBe('behavioral')
    const behavior = scenario(45, 'behavioral', 39)
    behavior.state.last_eval = { should_advance: false }
    behavior.answer(2)
    expect(behavior.next()).toBe('behavioral')
    behavior.answer(1)
    expect(behavior.next()).toBe('reverse_qa')
  })

  test('protects a long answer and answers the final candidate question even after the target', () => {
    const late = scenario(45, 'technical', 49)
    expect(late.next()).toBe('reverse_qa')
    const reverse = scenario(45, 'reverse_qa', 46)
    reverse.state.phase_question_count = 1
    expect(reverse.next('团队如何分工？')).toBe('reverse_qa')
    reverse.answer(3)
    expect(reverse.next('最后一个问题，如何评估交付质量？')).toBe('answer_and_end')
    reverse.state.is_finished = true
    expect(pacingPrompt(reverse.state)).toContain('回答候选人的最后一个问题')
    expect(reverse.next('暂时没有其他问题了，谢谢。')).toBe('end')
  })

  test('a late handoff still allows a follow-up and an explicit last question can finish early', () => {
    const late = scenario(45, 'reverse_qa', 52)
    late.state.phase_question_count = 1
    expect(late.next('团队的交付周期是多久？')).toBe('reverse_qa')
    expect(pacingPrompt(late.state)).toContain('最后一个疑问')
    late.state.phase_question_count++
    late.answer(4)
    expect(late.next('新人负责哪些工作？')).toBe('answer_and_end')
    const early = scenario(45, 'reverse_qa', 36)
    expect(pacingPrompt(early.state)).not.toContain('最后一个疑问')
    expect(early.next('最后一个问题，团队怎么做代码评审？')).toBe('answer_and_end')
    expect(early.next('没什么想问的了。')).toBe('end')
    expect(early.next('没有了，谢谢！')).toBe('end')
    expect(early.next('没有其他问题了，不过能说说后续流程吗？')).toBe('reverse_qa')
  })

  test('scales the agenda and handles brief and long replies', () => {
    expect(scenario(15, 'project_deep_dive', 12).next()).toBe('project_deep_dive')
    expect(scenario(15, 'technical', 13).next()).toBe('reverse_qa')
    expect(scenario(30, 'technical', 11).next()).toBe('project_deep_dive')
    expect(scenario(60, 'technical', 15).next()).toBe('technical')
    expect(pacingPrompt(scenario(60, 'technical', 0.3).state)).toContain('回答很短')
    expect(pacingPrompt(scenario(45, 'technical', 4).state)).toContain('礼貌接过话题')
    expect(scenario(0, 'reverse_qa', 100).next('团队如何分工？')).toBe('reverse_qa')
  })
})

test('checkpoints are scoped to the user and turn, restored across requests, and included in review', async () => {
  const h = await realServiceHarness(['请介绍自己。', '怎么优化的？'])
  try {
    const post = (path: string, body: unknown) => h.request('/api/interview/' + path, 'POST', body)
    const start = await post('start', { mode: 'resume', target_role: '后端', duration_minutes: 45 })
    expect(start.status).toBe(200)
    const { session_id: id, duration_minutes } = await start.json() as { session_id: string; duration_minutes: number }
    expect(duration_minutes).toBe(45)
    const paused = { ...newCheckpoint(0), elapsed_ms: 80000, candidate_ms: 57000, interviewer_ms: 8000, revision: 3, paused: true }
    expect(await h.states.checkpoint(id, 'foreign', paused)).toBeFalse()
    expect((await post('draft/' + id, { timing: paused })).status).toBe(200)
    expect((await post('draft/' + id, { timing: { ...paused, revision: 1, paused: false } })).status).toBe(409)
    const resume = await h.interview.resume({ userId: 'user-a', requestId: 'resume', signal: new AbortController().signal }, id)
    expect(resume.meta.timing).toMatchObject({ minutes: 45, current: paused, turns: [] })
    expect((await post('chat', { session_id: id, message: '暂停中', timing: paused })).status).toBe(409)
    const timing = { ...paused, paused: false, revision: 4, elapsed_ms: 100000 }
    expect((await post('chat', { session_id: id, message: '我做了压测。', timing })).status).toBe(200)
    expect((await post('draft/' + id, { timing })).status).toBe(409)
    expect((await post('chat', { session_id: id, message: '重复提交', timing })).status).toBe(409)
    const state = await h.states.load(id, 'user-a')
    expect(state?.phase).toBe('technical')
    expect(state?.timing?.turns).toHaveLength(1)
    expect(elapsedMs(state!.timing!)).toBe(100000)
    const final = { ...newCheckpoint(1), revision: 1, elapsed_ms: 4000, interviewer_ms: 4000 }
    expect((await post('end/' + id, { timing: final })).status).toBe(200)
    expect(await h.states.checkpoint(id, 'user-a', { ...final, elapsed_ms: 6000 })).toBeFalse()
    await h.sessions.saveReview({ sessionId: id, userId: 'user-a', review: '复盘内容' })
    const review = await h.request('/api/interview/review/' + id)
    expect(await review.json()).toMatchObject({ meta: { timing: { current: final, minutes: 45, phase: 'technical' } } })
  } finally { await h.dispose() }
})

test('a late interview invites questions and streams the full last answer before completion', async () => {
  const h = await realServiceHarness(['请做一下自我介绍。'])
  try {
    const prompts: string[] = []
    const replies = ['你还有什么想了解的？', '一般按周迭代。还有最后一个问题吗？', '我们会安排导师。谢谢你的时间，再见。']
    h.ai.stream = async function* (_context, messages) {
      prompts.push(messages[0]!.content)
      yield replies[prompts.length - 1]!
    }
    const context = { userId: 'user-a', requestId: 'late-interview', signal: new AbortController().signal }
    const { session_id: id } = await h.interview.start(context, { mode: 'resume', duration_minutes: 45, target_role: '后端' })
    const send = async (turn: number, text: string, minutes: number) => {
      const events = []
      const timing = { ...newCheckpoint(turn), elapsed_ms: minutes * minute, revision: 1 }
      for await (const event of h.interview.chatStream(context, id, text, true, timing)) events.push(event)
      return events
    }
    expect((await send(0, '我想补充一下项目的细节。', 50)).at(-1)).toEqual({ done: true, is_finished: false })
    expect(prompts[0]).toContain('邀请候选人反向提问')
    expect((await send(1, '项目的迭代周期是多久？', 2)).at(-1)).toEqual({ done: true, is_finished: false })
    expect(prompts[1]).toContain('最后一个疑问')
    const last = await send(2, '新人入职后有谁带吗？', 1)
    expect(prompts[2]).toContain('回答候选人的最后一个问题')
    expect(last.at(-1)).toEqual({ done: true, is_finished: true })
    expect(last.map(event => 'token' in event ? event.token : '').join('')).toBe(replies[2]!)
    const saved = await h.interview.resume(context, id)
    expect(saved.transcript.at(-1)?.content).toBe(replies[2]!)
    expect(saved.meta.timing).toMatchObject({ phase: 'closing', current: newCheckpoint(3) })
  } finally { await h.dispose() }
})

test('rejects unsupported durations and impossible speech measurements', async () => {
  const h = await realServiceHarness()
  try {
    expect((await h.request('/api/interview/start', 'POST', { mode: 'resume', duration_minutes: 22 })).status).toBe(422)
    const timing = { ...newCheckpoint(0), elapsed_ms: 2000, candidate_ms: 1200, interviewer_ms: 1200 }
    expect((await h.request('/api/interview/draft/id', 'POST', { timing })).status).toBe(422)
  } finally { await h.dispose() }
})
