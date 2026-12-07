import { z } from 'zod'
import { SyncContentSchema, SyncCounterSchema, SyncEntityKeySchema } from './sync.ts'
import { SyncProfileHistoryInputSchema } from './sync-profile.ts'

// Local execution authority only. This record is never a replicated source or an API response.
export const TaskSourceAuthoritySchema = z.strictObject({
  version: z.literal(1), operation_id: z.string().uuid(), task_hash: z.string().regex(/^[a-f0-9]{64}$/),
  auth_version: z.number().int().nonnegative(), expires_at: z.number().int().positive(), web_session_id: z.string().min(1).optional(),
  fences: z.array(z.strictObject({ key: SyncEntityKeySchema, revision: SyncCounterSchema, writerInstanceId: z.string().uuid(), writerGeneration: SyncCounterSchema })).max(100),
  profile_history: z.strictObject({ topic: z.string().min(1).max(200), input: SyncProfileHistoryInputSchema }).optional(),
  copilot_input: z.strictObject({ prep_id: SyncEntityKeySchema.shape.id, pdf: z.strictObject({ key: z.strictObject({ type: z.literal('resume_pdf'), id: SyncEntityKeySchema.shape.id }), content: SyncContentSchema }).nullable() }).optional(),
})
