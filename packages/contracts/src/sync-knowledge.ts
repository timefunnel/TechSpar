import { z } from 'zod'
const blob = z.strictObject({ $blob: z.string().uuid() })
export const SyncKnowledgeDocumentIdSchema = z.string().uuid()
export const SyncKnowledgeTopicPayloadSchema = z.strictObject({ name: z.string().trim().min(1).max(500), icon: z.string().max(200), directoryId: z.string().uuid() })
export const SyncKnowledgeDocumentPayloadSchema = z.strictObject({ directoryId: z.string().uuid(), filename: z.string().min(1).max(255)
  .refine(value => value.endsWith('.md') && !/[\u0000-\u001f/\\]/.test(value), 'A plain Markdown filename is required'), body: blob })
export const SyncHighFrequencyPayloadSchema = z.strictObject({ topicId: z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/), body: blob })
