import { z } from 'zod'

export const SYNC_PROTOCOL_VERSION = 1
export const SYNC_MAX_OPERATIONS = 100
export const SYNC_MAX_PAGE_BYTES = 1024 * 1024
export const SYNC_BLOB_CHUNK_BYTES = 512 * 1024

export const SyncEntityTypeSchema = z.enum([
  'resume_document', 'resume_pdf', 'knowledge_topic', 'knowledge_document', 'high_frequency',
  'training_preferences', 'interview_session', 'personal_document', 'personal_conversation',
  'profile_baseline', 'profile_event', 'profile_artifact', 'copilot_prep', 'copilot_session',
])
export const SyncCounterSchema = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine(value => BigInt(value) <= 9223372036854775807n, 'Counter exceeds SQLite integer range')
export const SyncValueSchema = z.json()
export const SyncEntityKeySchema = z.strictObject({
  type: SyncEntityTypeSchema,
  id: z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/),
})
export const SyncBlobReferenceSchema = z.strictObject({
  handle: z.string().uuid(), hash: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().nonnegative().max(50 * 1024 * 1024), media_type: z.string().min(1).max(200),
})
export const SyncBlobStatusSchema = z.strictObject({ reference: SyncBlobReferenceSchema, complete: z.boolean(), received_bytes: z.number().int().nonnegative().max(50 * 1024 * 1024) })
  .refine(value => value.received_bytes <= value.reference.size && (!value.complete || value.received_bytes === value.reference.size), 'Invalid persisted blob progress')
export const SyncBlobChunkSchema = z.strictObject({ handle: z.string().uuid(), offset: z.number().int().nonnegative(),
  data: z.string().max(4 * Math.ceil(SYNC_BLOB_CHUNK_BYTES / 3)).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/) })
export const SyncContentSchema = z.strictObject({
  schema_version: z.literal(1), deleted: z.boolean(), payload: SyncValueSchema,
  // A retrospective owns its body plus up to 50 original session checkpoints.
  blobs: z.array(SyncBlobReferenceSchema).max(100),
}).refine(value => !value.deleted || (value.payload === null && value.blobs.length === 0),
  'Deleted content must not contain a payload or attachments')
export const SyncEntitySchema = z.strictObject({
  key: SyncEntityKeySchema, revision: SyncCounterSchema, content: SyncContentSchema,
})
export const SyncOperationSchema = z.strictObject({
  op_id: z.string().uuid(), key: SyncEntityKeySchema, base_revision: SyncCounterSchema,
  base_content: SyncContentSchema.nullable(), content: SyncContentSchema,
  resolves: z.array(z.string().uuid()).max(100).default([]),
})
export const SyncPushSchema = z.strictObject({
  protocol_version: z.literal(SYNC_PROTOCOL_VERSION), epoch: z.string().uuid(),
  group_id: z.string().uuid(),
  replica_generation: SyncCounterSchema,
  operations: z.array(SyncOperationSchema).min(1).max(SYNC_MAX_OPERATIONS),
}).refine(value => new Set(value.operations.map(op => `${op.key.type}/${op.key.id}`)).size === value.operations.length,
  'A transaction group may contain each entity only once')
export const SyncConflictSchema = z.strictObject({
  conflict_id: z.string().uuid(), key: SyncEntityKeySchema,
  base: SyncContentSchema.nullable(), local: SyncContentSchema, server: SyncEntitySchema.nullable(),
  device_id: z.string().uuid(), op_id: z.string().uuid(), resolved: z.boolean(),
  resolution: z.strictObject({ key: SyncEntityKeySchema, revision: SyncCounterSchema }).nullable().default(null),
})
export const SyncReceiptSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('accepted'), op_id: z.string().uuid(), entity: SyncEntitySchema }),
  z.strictObject({ status: z.literal('conflict'), op_id: z.string().uuid(), conflict: SyncConflictSchema }),
])
export const SyncPushResultSchema = z.strictObject({ receipts: z.array(SyncReceiptSchema).max(SYNC_MAX_OPERATIONS) })
export const SyncChangeSchema = z.strictObject({
  seq: SyncCounterSchema, group_id: z.string().uuid(), device_id: z.string().uuid().nullable(),
  op_id: z.string().uuid().nullable(),
  event: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('entity'), entity: SyncEntitySchema }),
    z.strictObject({ kind: z.literal('conflict'), conflict: SyncConflictSchema }),
  ]),
})
export const SyncChangesPageSchema = z.strictObject({
  epoch: z.string().uuid(), from_cursor: SyncCounterSchema, next_cursor: SyncCounterSchema,
  high_water: SyncCounterSchema, has_more: z.boolean(), changes: z.array(SyncChangeSchema),
})
export const SyncSnapshotPageSchema = z.strictObject({
  snapshot_id: z.string().uuid(), epoch: z.string().uuid(), cursor: SyncCounterSchema,
  offset: z.number().int().nonnegative(), next_offset: z.number().int().nonnegative().nullable(),
  entities: z.array(SyncEntitySchema), conflicts: z.array(SyncConflictSchema),
}).refine(value => value.entities.length + value.conflicts.length <= SYNC_MAX_OPERATIONS, 'Snapshot page exceeds item limit')
export const SyncCapabilitiesSchema = z.strictObject({ instanceId: z.string().uuid(), epoch: z.string().uuid(), protocolVersion: z.literal(SYNC_PROTOCOL_VERSION) })
export const SyncAckSchema = z.strictObject({ epoch: z.string().uuid(), cursor: SyncCounterSchema })
/** Private sidecar-to-main transport commands carry sync DTOs only, never a URL, headers, or credentials. */
export const SyncHttpCommandSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('capabilities') }),
  z.strictObject({ kind: z.literal('changes'), epoch: z.string().uuid(), cursor: SyncCounterSchema, high_water: SyncCounterSchema.optional() }),
  z.strictObject({ kind: z.literal('push'), request: SyncPushSchema }),
  z.strictObject({ kind: z.literal('snapshot'), epoch: z.string().uuid(), snapshot_id: z.string().uuid().optional(), offset: z.number().int().nonnegative().optional() }),
  z.strictObject({ kind: z.literal('ack'), epoch: z.string().uuid(), cursor: SyncCounterSchema }),
  z.strictObject({ kind: z.literal('blob_begin'), epoch: z.string().uuid(), reference: SyncBlobReferenceSchema }),
  z.strictObject({ kind: z.literal('blob_write'), epoch: z.string().uuid(), chunk: SyncBlobChunkSchema }),
  z.strictObject({ kind: z.literal('blob_finish'), epoch: z.string().uuid(), handle: z.string().uuid() }),
  z.strictObject({ kind: z.literal('blob_status'), epoch: z.string().uuid(), handle: z.string().uuid() }),
  z.strictObject({ kind: z.literal('blob_read'), epoch: z.string().uuid(), handle: z.string().uuid(), offset: z.number().int().nonnegative().max(50 * 1024 * 1024) }),
])
export const SyncAccountIdSchema = z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/)
export const SyncBindingIdentitySchema = z.strictObject({
  localAccountId: SyncAccountIdSchema, cloudAccountId: SyncAccountIdSchema,
  origin: z.string().max(2048).refine(value => { try { const url = new URL(value); return url.protocol === 'https:' && url.origin === value && !url.username && !url.password } catch { return false } }, 'An exact HTTPS origin is required'),
  serverInstanceId: z.string().uuid(), deviceId: z.string().uuid(), epoch: z.string().uuid(), generation: SyncCounterSchema,
})
export const SyncBridgeRequestSchema = z.strictObject({ identity: SyncBindingIdentitySchema, command: SyncHttpCommandSchema })
export const SyncWorkspaceCommandSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('synchronize'), identity: SyncBindingIdentitySchema }),
  z.strictObject({ kind: z.literal('status'), account_id: SyncAccountIdSchema }),
  z.strictObject({ kind: z.literal('cancel_alignment'), account_id: SyncAccountIdSchema }),
])
export const SyncWorkspaceStatusSchema = z.strictObject({
  instanceId: z.string().uuid(),
  phase: z.enum(['unbound', 'aligning', 'bound']), accountId: SyncAccountIdSchema,
  edits: z.number().int().nonnegative(), conflicts: z.number().int().nonnegative(), recovery: z.number().int().nonnegative(),
  localSequence: SyncCounterSchema, cursor: SyncCounterSchema.nullable(),
  alignment: z.strictObject({ snapshotId: z.string().uuid(), nextOffset: z.number().int().nonnegative(), complete: z.boolean() }).nullable(),
})
export const SyncDesktopStatusSchema = z.strictObject({
  phase: z.enum(['disconnected', 'authorizing', 'aligning', 'synchronizing', 'synced', 'offline', 'paused', 'conflict']),
  identity: SyncBindingIdentitySchema.optional(), edits: z.number().int().nonnegative(), conflicts: z.number().int().nonnegative(), recovery: z.number().int().nonnegative(),
  lastConfirmedAt: z.number().int().nonnegative().optional(), cursor: SyncCounterSchema.nullable().optional(),
  error: z.strictObject({ code: z.string().max(200), message: z.string().max(2000) }).optional(),
})
export type SyncValue = z.infer<typeof SyncValueSchema>
export type SyncEntityType = z.infer<typeof SyncEntityTypeSchema>
export type SyncEntityKey = z.infer<typeof SyncEntityKeySchema>
export type SyncContent = z.infer<typeof SyncContentSchema>
export type SyncEntity = z.infer<typeof SyncEntitySchema>
export type SyncOperation = z.infer<typeof SyncOperationSchema>
export type SyncPush = z.infer<typeof SyncPushSchema>
export type SyncConflict = z.infer<typeof SyncConflictSchema>
export type SyncReceipt = z.infer<typeof SyncReceiptSchema>
export type SyncChange = z.infer<typeof SyncChangeSchema>
export type SyncChangesPage = z.infer<typeof SyncChangesPageSchema>
export type SyncSnapshotPage = z.infer<typeof SyncSnapshotPageSchema>
export type SyncHttpCommand = z.infer<typeof SyncHttpCommandSchema>
export type SyncBindingIdentity = z.infer<typeof SyncBindingIdentitySchema>
export type SyncWorkspaceCommand = z.infer<typeof SyncWorkspaceCommandSchema>
export type SyncWorkspaceStatus = z.infer<typeof SyncWorkspaceStatusSchema>
export type SyncDesktopStatus = z.infer<typeof SyncDesktopStatusSchema>
export type SyncBlobReference = z.infer<typeof SyncBlobReferenceSchema>
export type SyncBlobStatus = z.infer<typeof SyncBlobStatusSchema>
export type SyncBlobChunk = z.infer<typeof SyncBlobChunkSchema>
