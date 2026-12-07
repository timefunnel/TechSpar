import { z } from 'zod';
import { SyncEntityKeySchema } from './sync.ts';
export const PERSONAL_DOCUMENT_EXTENSION_VALUES = ['.pdf', '.docx', '.pptx', '.xlsx', '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.yaml', '.yml', '.xml', '.html', '.htm', '.rtf', '.log', '.py', '.js', '.jsx', '.ts', '.tsx', '.java', '.go', '.rs', '.sql', '.css', '.sh'] as const;
export const MAX_PERSONAL_DOCUMENT_BYTES = 20 * 1024 * 1024;
export const PersonalDocumentExtensionSchema = z.enum(PERSONAL_DOCUMENT_EXTENSION_VALUES);
export const PersonalFilenameSchema = z.string().min(1).max(255).refine(value => value !== '.' && value !== '..' && !/[\/\\\u0000-\u001f\u007f]/.test(value), 'Personal filename must be a single safe name');
const date = z.string().max(100);
export const SyncPersonalDocumentPayloadSchema = z.strictObject({ filename: PersonalFilenameSchema, extension: PersonalDocumentExtensionSchema,
  size_bytes: z.number().int().positive().max(MAX_PERSONAL_DOCUMENT_BYTES), created_at: date, updated_at: date, file: z.strictObject({ $blob: z.string().uuid() }) });
export const SyncPersonalMessageSchema = z.strictObject({ message_id: z.string().uuid(), parent_message_id: z.string().uuid().nullable(),
  role: z.enum(['user', 'assistant']), content: z.string(), created_at: date,
  sources: z.array(z.strictObject({ document_id: SyncEntityKeySchema.shape.id, filename: PersonalFilenameSchema, document_hash: z.string().regex(/^[0-9a-f]{64}$/).optional(), excerpt: z.string().max(20000).optional() })).optional() });
export const SyncPersonalConversationPayloadSchema = z.strictObject({ title: z.string().min(1).max(200), created_at: date, updated_at: date, checkpoint: z.strictObject({ $blob: z.string().uuid() }) });
export const SyncPersonalConversationCheckpointSchema = z.strictObject({ messages: z.array(SyncPersonalMessageSchema) }).superRefine((value, context) => {
  const ids = new Set<string>();
  value.messages.forEach((message, index) => {
    if (ids.has(message.message_id) || message.parent_message_id !== (value.messages[index - 1]?.message_id ?? null))
      context.addIssue({ code: 'custom', message: 'Personal message identity or parent is inconsistent' });
    ids.add(message.message_id);
  });
});
export type SyncPersonalDocumentPayload = z.infer<typeof SyncPersonalDocumentPayloadSchema>;
export type SyncPersonalMessage = z.infer<typeof SyncPersonalMessageSchema>;
export type SyncPersonalConversationPayload = z.infer<typeof SyncPersonalConversationPayloadSchema>;
export type SyncPersonalConversationCheckpoint = z.infer<typeof SyncPersonalConversationCheckpointSchema>;
