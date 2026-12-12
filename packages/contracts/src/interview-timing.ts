import { z } from 'zod'

export const interviewMinutes = [15, 30, 45, 60, 0] as const
export const defaultInterviewMinutes = 45
export const InterviewMinutesSchema = z.union(interviewMinutes.map(n => z.literal(n)))
export type InterviewMinutes = typeof interviewMinutes[number]
export const INTERVIEW_PHASES = ['greeting', 'self_intro', 'technical', 'project_deep_dive', 'behavioral', 'reverse_qa'] as const
export type InterviewPhase = typeof INTERVIEW_PHASES[number]

const milliseconds = z.number().int().nonnegative()
const segment = z.strictObject({ elapsed_ms: milliseconds, candidate_ms: milliseconds, interviewer_ms: milliseconds })
export const InterviewCheckpointSchema = segment.extend({
  turn: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  paused: z.boolean(),
}).refine(v => v.candidate_ms + v.interviewer_ms <= v.elapsed_ms, '发言时间超过有效面试时间')
export type InterviewCheckpoint = z.infer<typeof InterviewCheckpointSchema>

export const InterviewTimingSchema = z.strictObject({
  minutes: InterviewMinutesSchema,
  turns: z.array(segment.extend({ phase: z.enum(INTERVIEW_PHASES) })),
  current: InterviewCheckpointSchema,
})
export type InterviewTiming = z.infer<typeof InterviewTimingSchema>
export const InterviewTimingViewSchema = InterviewTimingSchema.extend({
  phase: z.enum([...INTERVIEW_PHASES, 'closing']),
})
export type InterviewTimingView = z.infer<typeof InterviewTimingViewSchema>

export function newCheckpoint(turn: number): InterviewCheckpoint {
  return { turn, elapsed_ms: 0, candidate_ms: 0, interviewer_ms: 0, revision: 0, paused: false }
}

export function elapsedMs(timing: InterviewTiming) {
  return timing.turns.reduce((total, t) => total + t.elapsed_ms, timing.current.elapsed_ms)
}

// A lengthy answer gets a focused follow-up at a natural sentence boundary.
export function longAnswerMs(minutes: InterviewMinutes) {
  return minutes === 15 ? 90000 : minutes === 30 ? 120000 : 180000
}
