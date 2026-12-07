import { z } from 'zod'

export const SYNC_RESUME_SECTION_FIELDS = ['basic', 'globalSettings', 'menuSections', 'education', 'experience', 'projects', 'certificates',
  'customData', 'skillContent', 'selfEvaluationContent', 'templateId', 'skills', 'languages', 'interests', 'customSections'] as const
const blob = z.strictObject({ $blob: z.string().uuid() })
export const SyncResumeBasicSchema = z.strictObject({
  birthDate: z.string().optional(), name: z.string().optional(), title: z.string().optional(), email: z.string().optional(), phone: z.string().optional(),
  location: z.string().optional(), icons: z.record(z.string(), z.string()).optional(), employementStatus: z.string().optional(), photo: z.string().optional(),
  photoConfig: z.json().optional(), fieldOrder: z.array(z.strictObject({
    id: z.string(), key: z.string(), label: z.string(), type: z.enum(['date', 'textarea', 'text', 'editor']).optional(), visible: z.boolean(), custom: z.boolean().optional(),
  })).optional(), customFields: z.array(z.json()).optional(),
  githubUseName: z.string().optional(), githubContributionsVisible: z.boolean().optional(), layout: z.enum(['left', 'center', 'right']).optional(),
})
export const SyncResumePayloadSchema = z.strictObject({
  title: z.string().max(500), createdAt: z.string().max(100), updatedAt: z.string().max(100),
  basic: blob, globalSettings: blob, menuSections: blob, education: blob, experience: blob, projects: blob,
  certificates: blob.optional(), customData: blob.optional(), skillContent: blob.optional(), selfEvaluationContent: blob.optional(),
  templateId: blob.optional(), skills: blob.optional(), languages: blob.optional(), interests: blob.optional(), customSections: blob.optional(),
})
export const SyncResumePdfPayloadSchema = z.strictObject({
  filename: z.string().min(1).max(255).refine(value => !/[\u0000-\u001f/\\]/.test(value) && value.toLowerCase().endsWith('.pdf'), 'A plain PDF filename is required'), file: blob,
})
