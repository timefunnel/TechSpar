import { z } from 'zod'
import { SyncEntityKeySchema } from './sync.ts'
import { SyncSessionWriterSchema } from './sync-session.ts'
import { SyncProfileBasisSchema } from './sync-profile.ts'

const id = SyncEntityKeySchema.shape.id, date = z.string().max(100), blob = z.strictObject({ $blob: z.string().uuid() }), digest = z.string().regex(/^[a-f0-9]{64}$/)
const jsonObject = z.record(z.string(), z.json())
const generationStep = z.strictObject({ messages: z.array(z.strictObject({ role: z.enum(['system', 'user', 'assistant']), content: z.string() })), raw: z.string(),
  options: z.strictObject({ jsonMode: z.boolean(), reasoningEffort: z.enum(['none', 'low', 'high', 'max']).optional(), maxTokens: z.number().int().positive().optional(), temperature: z.number().optional() }) })
/** This is an immutable copy of the accepted model input/output, never another writable profile. */
export const SyncCopilotPrepResultSchema = z.strictObject({ jd_text: z.string(), resume_context: z.string(), profile: jsonObject,
  company_report: z.string(), jd_analysis: jsonObject, fit_report: jsonObject, question_strategy_tree: jsonObject,
  risk_map: z.array(jsonObject), risk_summary: z.string(), prep_hints: z.array(jsonObject), profile_basis: SyncProfileBasisSchema.optional(), generation_materials: z.partialRecord(z.enum(['company', 'jd', 'fit', 'strategy', 'risk']), generationStep).optional() })
export const SyncCopilotPrepCheckpointSchema = z.strictObject({ jd_text: z.string(), result: SyncCopilotPrepResultSchema.nullable() })
export const SyncCopilotPrepPayloadSchema = z.strictObject({ company: z.string().max(1000), position: z.string().max(1000), created_at: date,
  status: z.enum(['prepared', 'done']), writer: SyncSessionWriterSchema, checkpoint: blob })
export const SyncCopilotTurnSchema = z.strictObject({ message_id: z.string().uuid(), parent_message_id: z.string().uuid().nullable(), role: z.enum(['hr', 'candidate']), text: z.string().min(1), at: date })
const outputIdentity = { output_id: z.string().uuid(), input_message_id: z.string().uuid(), input_manifest_hash: digest, accepted_at: date, input_manifest: jsonObject.optional(), raw_model_output: z.string().optional() }
export const SyncCopilotOutputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...outputIdentity, kind: z.literal('answer'), text: z.string().min(1) }),
  z.strictObject({ ...outputIdentity, kind: z.literal('hr_profile'), data: jsonObject }),
  z.strictObject({ ...outputIdentity, kind: z.literal('monitor'), data: jsonObject }),
])
export const SyncCopilotSessionCheckpointSchema = z.strictObject({ conversation: z.array(SyncCopilotTurnSchema), outputs: z.array(SyncCopilotOutputSchema), last_node_id: z.string().nullable(), turn_count: z.number().int().nonnegative() }).superRefine((value, context) => {
  const messages = new Set<string>(), outputs = new Set<string>()
  value.conversation.forEach((turn, index) => {
    if (messages.has(turn.message_id) || turn.parent_message_id !== (value.conversation[index - 1]?.message_id ?? null)) context.addIssue({ code: 'custom', message: 'Copilot turn identity or parent is inconsistent' })
    messages.add(turn.message_id)
  })
  if (value.turn_count !== value.conversation.filter(turn => turn.role === 'hr').length) context.addIssue({ code: 'custom', message: 'Copilot turn count does not match saved input' })
  for (const output of value.outputs) {
    if (outputs.has(output.output_id) || !messages.has(output.input_message_id)) context.addIssue({ code: 'custom', message: 'Copilot output identity or input is inconsistent' })
    outputs.add(output.output_id)
  }
})
export const SyncCopilotSessionPayloadSchema = z.strictObject({ prep_id: id, prep_hash: digest, created_at: date, updated_at: date, status: z.enum(['active', 'stopped']), writer: SyncSessionWriterSchema, checkpoint: blob })
export type SyncCopilotPrepPayload = z.infer<typeof SyncCopilotPrepPayloadSchema>
export type SyncCopilotPrepCheckpoint = z.infer<typeof SyncCopilotPrepCheckpointSchema>
export type SyncCopilotSessionPayload = z.infer<typeof SyncCopilotSessionPayloadSchema>
export type SyncCopilotSessionCheckpoint = z.infer<typeof SyncCopilotSessionCheckpointSchema>
export type SyncCopilotOutput = z.infer<typeof SyncCopilotOutputSchema>
export const CopilotSessionSummarySchema = z.strictObject({ session_id: z.string().min(1), prep_id: z.string().min(1), status: z.enum(['active', 'stopped']),
  created_at: date, updated_at: date, turn_count: z.number().int().nonnegative(), read_only: z.boolean() })
// HTTP objects retain the source's strict outer shape. Source codecs validate
// nested JSON; the OpenAPI mapper cannot expand Zod's recursive z.json schema.
const httpObject = z.record(z.string(), z.unknown()), httpManifest = { input_manifest: httpObject.optional() }
const CopilotOutputViewSchema = z.discriminatedUnion('kind', [SyncCopilotOutputSchema.options[0].extend(httpManifest),
  SyncCopilotOutputSchema.options[1].extend({ ...httpManifest, data: httpObject }), SyncCopilotOutputSchema.options[2].extend({ ...httpManifest, data: httpObject })])
export const CopilotSessionViewSchema = CopilotSessionSummarySchema.extend({ conversation: z.array(SyncCopilotTurnSchema), outputs: z.array(CopilotOutputViewSchema),
  last_node_id: z.string().nullable(), source_revision: z.string().regex(/^[1-9][0-9]*$/).optional() })
export type CopilotSessionSummary = z.infer<typeof CopilotSessionSummarySchema>
export type CopilotSessionView = z.infer<typeof CopilotSessionViewSchema>
// Private SQL runtime only; this schema is never a replicated entity payload.
export const CopilotLocalRuntimeSchema = z.strictObject({ status: z.enum(['running', 'error']), progress: z.string(), error: z.string() })

// Private execution receipts; never replicated as Copilot source content.
export const CopilotAnswerExecutionSchema = z.strictObject({ user_id: z.string(), session_id: z.string(), request_id: z.uuid(), input_message_id: z.uuid(), expected_revision: z.string().min(1),
  input_hash: z.string().regex(/^[a-f0-9]{64}$/), owner: z.uuid(), status: z.enum(['running', 'unknown', 'error', 'done']), created_at: z.string(), updated_at: z.string() })
export const CopilotAnswerStatusSchema = z.strictObject({ request_id: z.uuid(), input_message_id: z.uuid().optional(), status: z.enum(['not_registered', 'running', 'unknown', 'error', 'done']) })
export type CopilotAnswerStatus = z.infer<typeof CopilotAnswerStatusSchema>
