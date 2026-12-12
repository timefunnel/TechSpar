import { z } from 'zod'
const text = (max: number) => z.string().trim().min(1).max(max)

const teachingFields = {
  version: z.literal(1),
  terms: z.array(z.strictObject({ name: text(60), meaning: text(240) })).max(8),
  assumptions: z.array(text(400)).max(6),
}
export const DrillTeachingSchema = z.strictObject({ ...teachingFields, mode: z.literal('text') })

export const DrillRecallReviewSchema = z.strictObject({
  version: z.literal(1),
  statements: z.array(z.strictObject({
    quote: text(1000), verdict: z.enum(['correct', 'incorrect', 'unclear']),
    explanation: text(600),
  })).max(10),
  clarification: text(600).nullable(),
})

export const DrillLearningBasisSchema = z.strictObject({ knowledge: text(16000), captured_at: z.iso.datetime() })
export const DrillQuickAnchorSchema = z.strictObject({
  source: z.enum(['explanation', 'attempt', 'recall']),
})
export const DrillQuickTurnSchema = z.strictObject({
  id: z.string().min(1).max(200), request_id: z.string().min(1).max(200), at: z.iso.datetime(),
  intent: z.enum(['explain', 'compare', 'current', 'interview', 'custom']), question: text(1000), answer: text(12000),
})
export const DrillQuickThreadSchema = z.strictObject({
  id: z.string().min(1).max(200), selection: text(500), anchor: DrillQuickAnchorSchema.optional(),
  turns: z.array(DrillQuickTurnSchema).min(1).max(20),
})

export type DrillTeaching = z.infer<typeof DrillTeachingSchema>
export type DrillRecallReview = z.infer<typeof DrillRecallReviewSchema>
export type DrillLearningBasis = z.infer<typeof DrillLearningBasisSchema>
export type DrillQuickAnchor = z.infer<typeof DrillQuickAnchorSchema>
export type DrillQuickThread = z.infer<typeof DrillQuickThreadSchema>
