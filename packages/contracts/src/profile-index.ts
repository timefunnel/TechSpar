import { z } from 'zod'
import { SyncCounterSchema, SyncEntityKeySchema } from './sync.ts'

// Local execution/index metadata only. These records are not replicated sources or Renderer credentials.
export const ProfileIndexDigestSchema = z.string().regex(/^[0-9a-f]{64}$/)
export const ProfileIndexStoredStateSchema = z.strictObject({
  generation: SyncCounterSchema, operation_id: z.string().uuid(), source_hash: ProfileIndexDigestSchema, configuration_hash: ProfileIndexDigestSchema,
  status: z.enum(['missing', 'building', 'ready', 'error']), index_version: z.literal(1), dimension: z.number().int().nonnegative().nullable(), entry_count: z.number().int().nonnegative(), error: z.string().nullable(),
}).refine(value => value.status !== 'ready' || value.dimension !== null && (value.entry_count === 0 ? value.dimension === 0 : value.dimension > 0) && value.error === null, 'Invalid ready index state')
export type ProfileIndexStoredState = z.infer<typeof ProfileIndexStoredStateSchema>
export const ProfileMemorySourceEntrySchema = z.strictObject({
  source_id: z.string().min(1).max(1000), chunkType: z.enum(['session_summary', 'insight', 'weak_point']), content: z.string(),
  topic: z.string().optional(), sessionId: SyncEntityKeySchema.shape.id.optional(), createdAt: z.string().max(100),
  metadata: z.strictObject({ mode: z.string().optional(), source: z.string().optional() }).optional(),
})
