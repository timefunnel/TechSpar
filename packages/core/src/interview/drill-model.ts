import type { CandidateProfile } from '../profile/model.ts'
import type { RequestContext } from '../kernel/context.ts'
import type { DrillTeaching, DrillRecallReview, DrillLearningBasis, DrillQuickAnchor, DrillQuickThread } from '@techspar/contracts'

export const DRILL_KINDS = ['judgment', 'choice', 'code', 'scenario'] as const
export type DrillKind = typeof DRILL_KINDS[number]
export type ResumeDrillSource = { id: string; title: string; text: string }
export type ResumeDrillPoint = { id: string; topic: string; point: string; project: string; evidence: string; pending_facts: string[] }
export type ResumeDrillPlan = { version: 1; revision: number; plan_id: string; source: ResumeDrillSource; points: ResumeDrillPoint[]; selected: string[]; confirmed: boolean; warnings: string[] }
export type ResumeDrillPlanView = ResumeDrillPlan & { read_only?: boolean }
export type ResumeDrillStage = 'foundation' | 'application' | 'expression'
export type ResumeDrillContext = { plan_id: string; source_id: string; source_title: string; point_id: string; project: string; evidence: string; pending_facts: string[]; stage: ResumeDrillStage }
export type DrillQuestion = {
  id: string
  question: string
  focus_area: string
  difficulty: number
  kind: DrillKind
  options: string[]
  review_point: string
  primed: boolean
  resume_context?: ResumeDrillContext
}
export type DrillFeedback = {
  score: number
  correct_points: string[]
  missing_points: string[]
  misconceptions: string[]
  short_answer: string
  detailed_answer: string
  teaching?: DrillTeaching
  recall_review?: DrillRecallReview
}
export type DrillAttempt = {
  id: string
  answer: string
  reason: 'forgot' | 'unclear' | 'expression' | null
  at: string
  assistance: 'independent' | 'hinted' | 'explained' | 'after_feedback'
  outcome: 'independent_correct' | 'assisted_correct' | 'needs_review'
  feedback: DrillFeedback
}
export type DrillProgress = {
  hints: string[]
  exposure_at?: string
  basis?: DrillLearningBasis
  quick_threads?: DrillQuickThread[]
  explanation?: { short_answer: string; detailed_answer: string; teaching?: DrillTeaching }
  attempt?: DrillAttempt
  recall?: DrillAttempt
  recall_history?: DrillAttempt[]
}
export type DrillState = {
  version: 1
  revision: number
  source: 'new' | 'due' | 'mistakes'
  questions: DrillQuestion[]
  progress: Record<string, DrillProgress>
}
export type DrillQuickAnswerIntent = 'explain' | 'compare' | 'current' | 'interview' | 'custom'
export type DrillQuickAnswerInput = { revision: number; question_id: string; selection: string; intent: DrillQuickAnswerIntent; question?: string; thread_id?: string; request_id?: string; anchor?: DrillQuickAnchor }
export type DrillQuickAnswerResult = { selection: string; intent: DrillQuickAnswerIntent; answer: string; thread_id: string; session: DrillSessionView }
export type DrillActionInput = { revision: number; question_id: string; action: 'hint' | 'explain' | 'diagram' | 'redraw' | 'expose' | 'answer' | 'recall' | 'variant'; answer?: string; reason?: DrillAttempt['reason'] }
export type DrillSessionView = { session_id: string; topic: string; status: 'ongoing' | 'reviewed'; today: string; state: DrillState; read_only?: boolean }
export type DrillReviewItem = {
  axis?: 'performance'
  point: string
  topic: string
  question: string | null
  answer: string | null
  assessment: string | null
  session_id: string | null
  question_id: string | null
  next_review: string | null
  due: boolean
  improved: boolean
  evidence: 'historical_unknown' | 'independent_correct' | 'assisted_correct' | 'needs_review' | 'weak_point'
  resume_context?: ResumeDrillContext
}
export type DrillQueue = {
  today: string
  items: DrillReviewItem[]
  active_sessions: Array<{ session_id: string; topic: string; answered: number; total: number }>
}
export type DrillProfileObservation = { session_id: string; topic: string; question: DrillQuestion; attempt: DrillAttempt }
export interface DrillProfilePort {
  get(context: RequestContext): Promise<CandidateProfile>
  recordDrillAttempt(context: RequestContext, observation: DrillProfileObservation): Promise<void>
}
export interface DrillUseCases {
  resumePlans(context: RequestContext): Promise<ResumeDrillPlanView[]>
  resumePlan(context: RequestContext, planId: string): Promise<ResumeDrillPlanView>
  previewResume(context: RequestContext, source: ResumeDrillSource): Promise<ResumeDrillPlan>
  confirmResume(context: RequestContext, planId: string, input: { revision: number; source: ResumeDrillSource; selected: string[] }): Promise<ResumeDrillPlan>
  startResume(context: RequestContext, input: { plan_id: string; point_id: string; stage: ResumeDrillStage }): Promise<DrillSessionView>
  queue(context: RequestContext, topic?: string): Promise<DrillQueue>
  start(context: RequestContext, input: { topic: string; source: DrillState['source']; points?: string[] }): Promise<DrillSessionView>
  session(context: RequestContext, sessionId: string): Promise<DrillSessionView>
  quickAnswer(context: RequestContext, sessionId: string, input: DrillQuickAnswerInput): Promise<DrillQuickAnswerResult>
  act(context: RequestContext, sessionId: string, input: DrillActionInput): Promise<DrillSessionView>
  finish(context: RequestContext, sessionId: string, revision: number): Promise<DrillSessionView>
}
