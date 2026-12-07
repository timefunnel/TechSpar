import { z } from 'zod'
import { SyncCounterSchema, SyncEntityTypeSchema } from './sync.ts'

export const NativeAuthorizeParametersSchema = z.strictObject({
  client_id: z.literal('techspar-desktop'), response_type: z.literal('code'),
  device_id: z.string().uuid(), device_name: z.string().trim().min(1).max(120).refine(value => !/[\u0000-\u001f\u007f]/.test(value)),
  replica_instance_id: z.string().uuid().optional(),
  redirect_uri: z.string().url().max(300), state: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/), code_challenge_method: z.literal('S256'),
  dpop_jkt: z.string().regex(/^[A-Za-z0-9_-]{43}$/), scope: z.literal('sync:read sync:write'),
})
export const NativeTokenEnvelopeSchema = z.strictObject({
  token_type: z.literal('DPoP'), access_token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), refresh_token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  expires_in: z.number().int().positive().max(600), scope: z.literal('sync:read sync:write'),
  device_id: z.string().uuid(), cloud_account_id: z.string().min(1).max(200), server_instance_id: z.string().uuid(), epoch: z.string().uuid(), replica_generation: SyncCounterSchema,
  replica_instance_id: z.string().uuid().optional(),
})
export const SyncDeviceSchema = z.strictObject({
  id: z.string().uuid(), name: z.string(), entity_types: z.array(SyncEntityTypeSchema),
  created_at: z.number(), expires_at: z.number(), revoked_at: z.number().nullable(), last_seen: z.number(),
})
export type NativeAuthorizeParameters = z.infer<typeof NativeAuthorizeParametersSchema>
