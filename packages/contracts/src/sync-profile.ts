import { z } from 'zod'
import { DrillAttemptSchema, DrillQuestionSchema } from './drill-learning.ts'
import { BehaviorSignalSchema, ProfileHistoryEventSchema, ProfileScoreHistoryEntrySchema, ProfileStatsSchema, ProfileStrongPointSchema, ProfileWeakPointSchema, SpacedRepetitionSchema, TopicMasterySchema } from './profile-responses.ts'
import { SyncContentSchema, SyncCounterSchema, SyncEntityKeySchema } from './sync.ts'

export const ProfileFactIdSchema = z.string().uuid()
export const ProfileBaselineIdSchema = z.string().regex(/^[0-9a-f]{64}$/)
const text = z.string().max(20000), date = z.string().max(100), id = SyncEntityKeySchema.shape.id
const dictionaryKey=z.string().refine(value=>!['__proto__','prototype','constructor'].includes(value),'Unsafe profile dictionary key')
const digest = z.string().regex(/^[0-9a-f]{64}$/), blob = z.strictObject({ $blob: z.string().uuid() })
const history = ProfileHistoryEventSchema.extend({ reason: text.optional(), assistance: z.string().optional(), outcome: z.string().optional(), qualifies: z.boolean().optional(), affects_schedule: z.boolean().optional(), session_id: id.optional(), question_id: z.string().optional(), effective_score: z.number().min(0).max(10).optional() }).strict()
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const sr = SpacedRepetitionSchema.extend({ interval_days: count.optional(), ease_factor: z.number().min(1.3).optional(), repetitions: count.optional(), last_score: z.number().min(0).max(10).optional() }).strict()
const factExtra = { fact_id: ProfileFactIdSchema, point:z.string().min(1).refine(value=>value.trim().length>0), confidence:z.number().min(0).max(1).optional(), times_seen:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(), score: z.number().min(0).max(10).optional(), history: z.array(history).optional(), drill_source: z.strictObject({ session_id: id, question_id: z.string() }).optional() }
export const SyncProfileWeakPointSchema = ProfileWeakPointSchema.extend({ ...factExtra, sr }).partial({ sr: true }).strict()
export const SyncProfileStrongPointSchema = ProfileStrongPointSchema.extend(factExtra).strict()
const rawWeakPoint = SyncProfileWeakPointSchema.omit({ fact_id: true })
const rawStrongPoint = SyncProfileStrongPointSchema.omit({ fact_id: true })
const behavior = BehaviorSignalSchema.extend({ history: z.array(history).optional(), examples: z.array(z.strictObject({ session_id: id.optional(), date: date.optional(), snippet: text.optional() })).optional() }).strict()
const stats = ProfileStatsSchema.extend({ total_sessions: count, resume_sessions: count, drill_sessions: count, job_prep_sessions: count, total_answers: count.optional(), recording_sessions: count.optional(), copilot_sessions: count.optional(), avg_score: z.number().min(0).max(10), score_history: z.array(ProfileScoreHistoryEntrySchema.extend({ avg_score: z.number().min(0).max(10).optional() }).strict()) }).strict()
export const SyncHistoricalProfileSchema = z.strictObject({
  updated_at: date, last_consolidation_at: date, topic_mastery: z.record(dictionaryKey, TopicMasterySchema.strict()), weak_points: z.array(SyncProfileWeakPointSchema), strong_points: z.array(SyncProfileStrongPointSchema),
  behavior_signals: z.record(dictionaryKey, behavior), communication: z.strictObject({ style: text, habits: z.array(text), suggestions: z.array(text) }), thinking_patterns: z.strictObject({ strengths: z.array(text), gaps: z.array(text) }), stats,
})
const behaviorOp = z.strictObject({ action: z.enum(['ADD', 'UPDATE', 'IMPROVE', 'NOOP']), id: z.string().regex(/^(reasoning|narrative|communication|metacognition)\.[a-z][a-z0-9_]*$/), namespace: z.string().optional(), polarity: z.enum(['negative', 'positive']).optional(), description: text.optional(), snippet: text.optional(), evidence_snippet: text.optional() })
export const SyncProfileExtractionSchema = z.strictObject({ session_summary: z.string().min(1), weak_points: z.array(rawWeakPoint), strong_points: z.array(rawStrongPoint), behavior_signals: z.array(behaviorOp), topic_mastery: z.union([z.strictObject({notes:text}),z.record(dictionaryKey,z.strictObject({score:z.number().min(0).max(100).optional(),coverage:z.number().min(0).max(1).optional(),notes:text.optional()}))]).optional(), avg_score: z.number().min(0).max(10).optional(), dimension_scores: z.record(z.string(), z.number().min(0).max(10)).optional() })
const memory = z.strictObject({ chunkType: z.enum(['session_summary', 'insight', 'weak_point']), content: z.string(), topic: z.string().optional(), metadata: z.strictObject({ mode: z.string().optional(), source: z.string().optional() }).optional() })
export const SyncProfileLegacyMemoryTextSchema = z.strictObject({ id: z.string().uuid(), chunk_type: z.enum(['session_summary', 'insight', 'weak_point']), content: z.string(), topic: z.string().nullable(), session_id: id.nullable(), metadata: z.strictObject({ mode: z.string().optional(), source: z.string().optional() }).nullable(), created_at: date.nullable() })
export const SyncProfileHistoryCapsuleSchema = z.strictObject({
  profile: SyncHistoricalProfileSchema,
  covered_sessions: z.array(id).max(20000), unproven_sessions: z.array(id).max(20000), covered_drill_attempts: z.array(z.string().max(1000)).max(20000),
  accepted_extractions: z.record(id, SyncProfileExtractionSchema), accepted_memory_text: z.record(id, z.strictObject({ createdAt: date, entries: z.array(memory) })),
  legacy_memory_text: z.array(SyncProfileLegacyMemoryTextSchema).max(20000).optional(),
}).superRefine((value, context) => {
  const covered = new Set(value.covered_sessions)
  if (covered.size !== value.covered_sessions.length || new Set(value.unproven_sessions).size !== value.unproven_sessions.length || value.unproven_sessions.some(id => covered.has(id))) context.addIssue({ code: 'custom', message: 'Profile historical boundaries are inconsistent' })
  if (Object.keys(value.accepted_extractions).some(id => !covered.has(id)) || Object.keys(value.accepted_memory_text).some(id => !Object.hasOwn(value.accepted_extractions, id))) context.addIssue({ code: 'custom', message: 'Accepted profile material lacks its historical boundary or extraction' })
  if (new Set(value.covered_drill_attempts).size !== value.covered_drill_attempts.length || value.covered_drill_attempts.some(id => ['__proto__', 'prototype', 'constructor'].includes(id))) context.addIssue({ code: 'custom', message: 'Invalid historical drill boundary' })
  if (value.legacy_memory_text && new Set(value.legacy_memory_text.map(item => item.id)).size !== value.legacy_memory_text.length) context.addIssue({ code: 'custom', message: 'Duplicate legacy memory identity' })
  const facts = [...value.profile.weak_points, ...value.profile.strong_points].map(point => point.fact_id)
  if (new Set(facts).size !== facts.length) context.addIssue({ code: 'custom', message: 'Duplicate historical fact identity' })
})
export const SyncProfileBaselinePayloadSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('history'), body: blob }),
  z.strictObject({ kind: z.literal('selection'), baseline_id: ProfileBaselineIdSchema, acknowledged_baselines: z.array(ProfileBaselineIdSchema).max(20000).refine(value => new Set(value).size === value.length, 'Duplicate acknowledged baseline') }).refine(value => value.acknowledged_baselines.includes(value.baseline_id), 'Selected baseline must be acknowledged'),
  z.strictObject({ kind: z.literal('identity'), name: z.string().max(200), target_role: z.string().max(200) }),
])
const observe = z.strictObject({ target_id: ProfileFactIdSchema.nullable(), create: SyncProfileWeakPointSchema.nullable(), score: z.number().min(0).max(10).nullable(), evidence: text }).refine(value=>Boolean(value.target_id)!==Boolean(value.create),'An observation must select or create exactly one fact')
export const SyncProfileEventBodySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('feedback'), fact_id: ProfileFactIdSchema, verdict: z.enum(['accurate', 'inaccurate', 'acknowledged']) }),
  z.strictObject({ kind: z.literal('drill'), fact_id: ProfileFactIdSchema, session_id: id, source_hash: digest, topic: z.string(), question: DrillQuestionSchema.pick({id:true,kind:true,question:true,review_point:true,difficulty:true}).extend({resume_context:z.strictObject({stage:z.enum(['foundation','application','expression'])}).optional()}), attempt: DrillAttemptSchema.pick({id:true,at:true,assistance:true,outcome:true}).extend({at:z.iso.datetime({offset:true}),feedback:z.strictObject({score:z.number().min(0).max(10)})}) }),
  z.strictObject({ kind: z.literal('review'), artifact_id: z.string().uuid(), session_id: id, source_hash: digest, weak_actions: z.array(observe), strong_actions: z.array(z.strictObject({ target_id: ProfileFactIdSchema.nullable(), create: SyncProfileStrongPointSchema.nullable(), improve_id: ProfileFactIdSchema.nullable(), evidence:text }).refine(value=>Boolean(value.target_id)!==Boolean(value.create),'A strong observation must select or create one fact')), reviewed_actions: z.array(z.strictObject({ fact_id: ProfileFactIdSchema, score: z.number().min(0).max(10), evidence: text })) }),
  z.strictObject({ kind: z.literal('consolidation'), artifact_id: z.string().uuid(), patterns: z.array(z.strictObject({ point: SyncProfileWeakPointSchema, supporting_ids: z.array(ProfileFactIdSchema).min(2).max(100).refine(value => new Set(value).size === value.length, 'Duplicate supporting fact') })) }),
  z.strictObject({ kind: z.literal('retrospective'), artifact_id: z.string().uuid(), topic: z.string() }),
  z.strictObject({ kind: z.literal('predicted'), artifact_id: z.string().uuid(), points: z.array(z.strictObject({ target_id: ProfileFactIdSchema.nullable(), create: SyncProfileWeakPointSchema.nullable() }).refine(value=>Boolean(value.target_id)!==Boolean(value.create),'A prediction must select or create one fact')) }),
])
const eventKinds = ['feedback', 'drill', 'review', 'consolidation', 'retrospective', 'predicted'] as const
export const SyncProfileEventPayloadSchema = z.strictObject({ kind: z.literal('event'), baseline_id: ProfileBaselineIdSchema, actor: z.string().uuid(), counter: SyncCounterSchema.refine(value => BigInt(value) > 0n), parents: z.array(z.string().uuid()).max(100).refine(value=>new Set(value).size===value.length,'Duplicate profile event parent'), occurred_at: z.iso.datetime({offset:true}), event_type: z.enum(eventKinds), artifact_id:z.string().uuid().optional(), body: blob }).refine(value=>(value.event_type==='feedback'||value.event_type==='drill')?value.artifact_id===undefined:value.artifact_id!==undefined,'Profile event artifact reference is inconsistent')
const reviewedSession = z.strictObject({ session_id: id, source_hash:digest, mode: z.enum(['resume', 'topic_drill', 'jd_prep', 'recording']), topic: z.string().nullable(), answer_count: z.number().int().nonnegative(), average: z.number().min(0).max(10).nullable(), dimensions: z.record(z.string(), z.number().min(0).max(10)), mastery: z.strictObject({ score: z.number().min(0).max(100).nullable(), coverage: z.number().min(0).max(1), notes: text }) })
export const SyncProfileArtifactBodySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('review'), session: reviewedSession, extraction: SyncProfileExtractionSchema, memory: z.array(memory) }),
  z.strictObject({ kind: z.literal('consolidation'), supporting_facts: z.array(SyncProfileWeakPointSchema), patterns: z.array(z.strictObject({ statement: text, supporting_wp_indices: z.array(z.number().int().nonnegative()), topic: z.string().optional(), confidence: z.number().min(0).max(1).optional() })) }),
  z.strictObject({ kind: z.literal('retrospective'), topic: z.string(), topic_name: z.string(), text: z.string().min(1), session_ids: z.array(id), session_count: z.number().int().nonnegative() }).refine(value => new Set(value.session_ids).size === value.session_ids.length && value.session_count === value.session_ids.length, 'Retrospective session evidence is inconsistent'),
  z.strictObject({ kind: z.literal('predicted'), prep_id: id, source_hash: digest, topic: z.string(), points: z.array(text) }),
])
export const SyncProfileBasisSchema=z.strictObject({baseline_id:ProfileBaselineIdSchema,heads:z.array(z.string().uuid()).max(100).refine(value => new Set(value).size === value.length, 'Duplicate profile head'),profile_digest:digest,identity:z.strictObject({name:z.string().max(200),target_role:z.string().max(200)})})
export const SyncProfileReviewInputSchema = z.strictObject({ session_id: id, revision: SyncCounterSchema, source: SyncContentSchema })
export const SyncProfileHistoryInputSchema = z.strictObject({ topic_name: z.string().nullable(), sessions: z.array(SyncProfileReviewInputSchema).max(50) })
export const SyncProfileArtifactPayloadSchema = z.strictObject({ kind: z.literal('artifact'), baseline_id: ProfileBaselineIdSchema, artifact_type: z.enum(['review', 'consolidation', 'retrospective', 'predicted']), input_manifest_hash: digest, profile_basis:SyncProfileBasisSchema, accepted_at: z.iso.datetime({offset:true}), model_identity: z.strictObject({ configured_model: z.string().max(200), configuration_hash: digest }).optional(), review_input: SyncProfileReviewInputSchema.optional(), history_input: SyncProfileHistoryInputSchema.optional(), body: blob }).refine(value=>value.baseline_id===value.profile_basis.baseline_id,'Artifact baseline differs from captured input basis').refine(value=>value.review_input===undefined||value.artifact_type==='review','Review input can only belong to a review artifact').refine(value=>value.history_input===undefined||value.artifact_type==='retrospective','History input can only belong to a retrospective artifact')
export type SyncProfileHistoryCapsule = z.infer<typeof SyncProfileHistoryCapsuleSchema>
export type SyncProfileBaselinePayload = z.infer<typeof SyncProfileBaselinePayloadSchema>
export type SyncProfileEventPayload = z.infer<typeof SyncProfileEventPayloadSchema>
export type SyncProfileEventBody = z.infer<typeof SyncProfileEventBodySchema>
export type SyncProfileArtifactPayload = z.infer<typeof SyncProfileArtifactPayloadSchema>
export type SyncProfileArtifactBody = z.infer<typeof SyncProfileArtifactBodySchema>
export type SyncProfileBasis = z.infer<typeof SyncProfileBasisSchema>
export type SyncProfileLegacyMemoryText = z.infer<typeof SyncProfileLegacyMemoryTextSchema>
