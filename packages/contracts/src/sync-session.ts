import { z } from 'zod'
import { InterviewModeSchema } from './interview-shared.ts'
import { DrillStateSchema, ResumeDrillPlanSchema } from './drill-learning.ts'
import { SyncCounterSchema } from './sync.ts'

export const SyncSessionStatusSchema = z.enum(['prepared', 'ongoing', 'ended', 'reviewed'])
export const SyncSessionWriterSchema = z.strictObject({ instance_id: z.string().uuid(), generation: SyncCounterSchema.refine(value => value !== '0', 'A writer generation must be positive') })
// Existing history can retain a deleted topic key or an old display label; live producers validate topic membership.
export const SyncSessionPayloadSchema = z.strictObject({ mode: InterviewModeSchema, topic: z.string().min(1).max(200).nullable(),
  created_at: z.string().max(100), updated_at: z.string().max(100), status: SyncSessionStatusSchema, writer: SyncSessionWriterSchema,
  checkpoint: z.strictObject({ $blob: z.string().uuid() }) })
export const SyncSessionMessageSchema = z.strictObject({ message_id: z.string().uuid(), parent_message_id: z.string().uuid().nullable(),
  role: z.enum(['user', 'assistant']), content: z.string(), time: z.string().optional() })
const publicMeta = z.strictObject({
  target_role: z.string().optional(), job_description: z.string().optional(), company: z.string().optional(), position: z.string().optional(),
  jd_text: z.string().optional(), use_resume: z.boolean().optional(), preview: z.record(z.string(), z.json()).optional(),
  recording_mode: z.enum(['dual', 'solo']).optional(), source_transcript: z.string().optional(),
  resume_drill_plan: ResumeDrillPlanSchema.optional(), drill_learning: DrillStateSchema.optional(),
  parent_session_id: z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/).optional(),
})
const question = z.record(z.string(), z.json()).superRefine((value, context) => {
  if ((typeof value.id !== 'string' && typeof value.id !== 'number') || typeof value.question !== 'string') context.addIssue({ code: 'custom', message: 'Session question identity or text is invalid' })
  for (const field of ['difficulty']) if (value[field] !== undefined && typeof value[field] !== 'number') context.addIssue({ code: 'custom', message: 'Session question numeric field is invalid' })
})
export const SyncResumeInterviewCheckpointSchema = z.strictObject({
  messages: z.array(SyncSessionMessageSchema), phase: z.enum(['greeting', 'self_intro', 'technical', 'project_deep_dive', 'behavioral', 'reverse_qa']),
  target_role: z.string(), job_description: z.string(), resume_context: z.string(), questions_asked: z.array(z.string()),
  phase_question_count: z.number().int().nonnegative(), is_finished: z.boolean(), last_eval: z.record(z.string(), z.json()), eval_history: z.array(z.record(z.string(), z.json())),
})
export const SyncSessionCheckpointSchema = z.strictObject({
  meta: publicMeta, questions: z.array(question), transcript: z.array(SyncSessionMessageSchema),
  scores: z.array(z.record(z.string(), z.json())), weak_points: z.array(z.json()), overall: z.record(z.string(), z.json()),
  reference_answers: z.record(z.string(), z.string()), review: z.string().nullable(), resume_state: SyncResumeInterviewCheckpointSchema.nullable(),
}).superRefine((value, context) => {
  for (const messages of [value.transcript, value.resume_state?.messages ?? []]) {
    const seen = new Set<string>()
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index]!
      if (seen.has(message.message_id) || message.parent_message_id !== (messages[index - 1]?.message_id ?? null)) context.addIssue({ code: 'custom', message: 'Session message identity or ancestry is inconsistent' })
      seen.add(message.message_id)
    }
  }
})
export type SyncSessionCheckpoint = z.infer<typeof SyncSessionCheckpointSchema>
export type SyncSessionPayload = z.infer<typeof SyncSessionPayloadSchema>
