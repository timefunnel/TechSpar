import { elapsedMs, longAnswerMs, newCheckpoint, type InterviewCheckpoint, type InterviewMinutes, type InterviewTiming, type InterviewPhase } from '@techspar/contracts/events'
import { AppError } from '../kernel/errors.ts'
import type { ResumeInterviewState } from './model.ts'

const minute = 60000
// Cumulative soft boundaries. Opening includes the introduction. The last
// window protects candidate questions and the sign-off from extra follow-ups.
const plans = {
  15: { intro: 2, technical: 7, project: 13, reverse: 13, focus: '紧扣核心技术和一个关键项目' },
  30: { intro: 3, technical: 10, project: 21, reverse: 25, focus: '考察基础和项目落地能力' },
  45: { intro: 4, technical: 14, project: 32, reverse: 40, focus: '完整考察技术、项目和协作经验' },
  60: { intro: 4, technical: 19, project: 44, reverse: 55, focus: '深入系统设计、复杂场景和决策权衡' },
} satisfies Record<Exclude<InterviewMinutes, 0>, { intro: number; technical: number; project: number; reverse: number; focus: string }>

export function timingMetadata(state?: ResumeInterviewState) {
  return state?.timing ? { timing: { ...state.timing, phase: state.is_finished ? 'closing' : state.phase } } : {}
}

export function recordAnswerTime(state: ResumeInterviewState, sample?: InterviewCheckpoint) {
  const clock = state.timing
  if (!clock && !sample) return
  if (!clock || !sample) throw new AppError('面试计时信息不匹配，请重新进入本场面试', 409)
  const last = clock.current
  if (sample.turn !== clock.turns.length || sample.revision < last.revision || sample.elapsed_ms < last.elapsed_ms ||
      sample.candidate_ms < last.candidate_ms || sample.interviewer_ms < last.interviewer_ms) {
    throw new AppError('面试进度已更新，请重新进入本场面试', 409)
  }
  if (sample.paused) throw new AppError('请先继续面试再提交回答', 409)
  const { elapsed_ms, interviewer_ms, candidate_ms } = sample
  clock.turns.push({ phase: state.phase, elapsed_ms, interviewer_ms, candidate_ms })
  clock.current = newCheckpoint(clock.turns.length)
}

function declinedQuestions(message: string) {
  return /^(?:嗯|好的?|谢谢|暂时|目前|我|这边|已经|那|就|先)*(?:没(?:有)?(?:什么|其他|更多|别的|别的要问的)?(?:问题|疑问|想问的|要问的)?了?|不用了|不问了|到这里吧|再见)(?:谢谢|您|你|了|再见|面试官)*$/.test(message.replace(/[\p{P}\s]/gu, ''))
}

export type NextPhase = InterviewPhase | 'end' | 'answer_and_end'

// Decide only after a submitted answer. Neither the timer nor the speech
// detector can terminate a live utterance.
export function timedPhase(state: ResumeInterviewState, timing: InterviewTiming, message: string): NextPhase {
  const { minutes } = timing
  const elapsed = elapsedMs(timing)
  const used = elapsed / minute
  const beforeAnswer = elapsed - (timing.turns.at(-1)?.elapsed_ms ?? 0)
  if (state.phase === 'reverse_qa') {
    if (declinedQuestions(message)) return 'end'
    // Let the candidate ask a follow-up, even after a very late handoff.
    // Close after answering a question explicitly introduced as the last one,
    // or after the interviewer has already invited a final question.
    const finalQuestion = /^(?:那|好[的啊]?|我|还有|再问|想问|请问|就|的)*(?:最后一个问题|最后再问一个|最后想问一下)/.test(message.replace(/[\p{P}\s]/gu, ''))
    const invitedFinal = minutes && state.phase_question_count > 1 && beforeAnswer >= minutes * minute
    if (finalQuestion || invitedFinal) return 'answer_and_end'
    return 'reverse_qa'
  }
  if (!minutes) throw new Error('Unlimited interviews use competency-based routing')
  const plan = plans[minutes]
  const assessed = state.phase_question_count >= 2 && state.last_eval.should_advance && (state.last_eval.score ?? 5) >= 5
  const relevant = state.phase === 'behavioral' || state.phase === 'project_deep_dive'
  // Each timestamp represents a completed answer. Grant one extra probe
  // near the wrap-up window if the interviewer still needs evidence.
  const firstCrossing = beforeAnswer < plan.reverse * minute
  if (used >= plan.reverse) {
    if (relevant && firstCrossing && used < plan.reverse + 3 && used < minutes - 1 &&
        state.last_eval.should_advance === false) return state.phase
    return 'reverse_qa'
  }
  if (assessed && (state.phase === 'behavioral' || (plan.project === plan.reverse && relevant))) return 'reverse_qa'
  if (state.phase === 'behavioral') return 'behavioral'
  if (state.phase === 'self_intro' || state.phase === 'greeting') {
    if (used < plan.technical) return 'technical'
  } else if (state.phase === 'technical') {
    // Allow a short clarification of a weak answer. When there is enough
    // evidence, pass unused time to the project rather than filling a quota.
    const probing = state.last_eval.should_advance === false || (state.last_eval.score ?? 5) < 5
    const extension = probing ? Math.min(2, minutes / 15) : 0
    if (used < plan.technical + extension && !assessed) return 'technical'
  }
  if (plan.project === plan.reverse) return 'project_deep_dive'
  const exploring = state.phase === 'project_deep_dive' && state.last_eval.should_advance === false
  const projectEnd = plan.project + (exploring ? Math.min(3, (plan.reverse - plan.project) / 2) : 0)
  if (used >= projectEnd || (state.phase === 'project_deep_dive' && assessed)) return 'behavioral'
  return 'project_deep_dive'
}

export function pacingPrompt(state: ResumeInterviewState) {
  const timing = state.timing
  if (!timing) return ''
  const { minutes, turns } = timing
  const used = elapsedMs(timing) / minute
  const lines = ['面试时间安排仅供内部使用，不要念出计时、阶段或评分。']
  let closingTopic = false
  if (minutes) {
    const plan = plans[minutes]
    lines.push(`本轮预计 ${minutes} 分钟，已用约 ${used.toFixed(1)} 分钟。时间是参考，证据充分可提前转场，重要细节可以追问。${plan.focus}。遵循当前阶段，每次只问一个问题。`)
    if (used >= minutes - 3) lines.push('已接近预计时长，优先收束当前话题，充分回应候选人的问题。')
    if (!turns.length) lines.push(`只做一次简短开场，请对方用约 ${plan.intro - 1} 分钟介绍自己。`)
    if (state.phase === 'technical' || state.phase === 'project_deep_dive' || state.phase === 'behavioral') {
      const boundary = state.phase === 'technical' ? plan.technical : state.phase === 'project_deep_dive' ? plan.project : plan.reverse
      closingTopic = used >= boundary - 1
      if (closingTopic) lines.push('本环节接近结束，只确认一个最关键的细节，不展开新话题。')
    }
  }
  const last = turns.at(-1)
  if (state.phase === 'reverse_qa') {
    if (state.is_finished) lines.push('回答候选人的最后一个问题，然后简短致谢告别，不再提问。')
    else if (last?.phase !== 'reverse_qa') lines.push('自然结束考察，邀请候选人反向提问，不再出考题。')
    else if (minutes && used >= minutes) lines.push('先回答候选人的问题，再询问是否还有最后一个疑问。')
    else lines.push('具体回应候选人的问题，给对方继续交流的机会，不再出考题。')
    lines.push('不虚构公司内部事实。')
  } else if (last) {
    if (last.elapsed_ms - last.interviewer_ms >= longAnswerMs(minutes)) lines.push('回答较长，礼貌接过话题，简短确认已了解背景，聚焦一个关键决策。')
    else if (last.phase === state.phase && last.elapsed_ms - last.interviewer_ms < 30000) lines.push('回答很短，从刚才的具体细节追问做法、原因或验证结果。')
    if (!closingTopic && state.phase_question_count >= 4) lines.push('当前方向已多次追问，请换一个尚未考察的场景，避免重复。')
  }
  return '\n\n' + lines.join('\n')
}
