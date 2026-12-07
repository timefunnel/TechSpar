import type { RequestContext } from '../kernel/context.ts'
import type { TextGenerationUseCases } from '../provider/ports.ts'
import type { ResumeAssessment, ResumeEditorSaveRequest, ResumeEditorState, ResumeEvaluateInput, ResumeOptimizeInput, ResumeOptimization } from '@techspar/contracts'

export type { ResumeAssessment, ResumeEditorSaveRequest, ResumeEditorState, ResumeEvaluateInput, ResumeOptimizeInput, ResumeOptimization } from '@techspar/contracts'

export type ResumeStatus = { has_resume: false } | { has_resume: true; filename: string; size: number }
export type ResumeFile = { filename: string; bytes: Uint8Array }
export type ResumeArchiveSnapshot = { editor?: ResumeEditorState; pdfs: Array<ResumeFile & { id: string }> }
export interface ResumeArchiveStore {
  prepareLegacy(owner: string, files: ReadonlyMap<string, Uint8Array>): Promise<ResumeArchiveSnapshot>
  import(userId: string, snapshot: ResumeArchiveSnapshot, overwrite: boolean): Promise<{ imported: number; skipped: number }>
}
export const MAX_RESUME_BYTES = 50 * 1024 * 1024
export const MAX_EDITOR_STATE_BYTES = 10 * 1024 * 1024

export interface ResumeStore {
  status(userId: string): Promise<ResumeStatus>
  read(userId: string): Promise<ResumeFile | undefined>
  replace(userId: string, filename: string, bytes: Uint8Array): Promise<void>
  delete(userId: string): Promise<boolean>
  editorState(userId: string): Promise<ResumeEditorState>
  replaceEditorState(userId: string, input: ResumeEditorSaveRequest): Promise<
    { saved: true; state: ResumeEditorState } | { saved: false; current: ResumeEditorState }
  >
}

export interface ResumeTextExtractor {
  extract(filename: string, bytes: Uint8Array): Promise<string>
}

export interface ResumeIndexControl {
  invalidate(userId: string): Promise<void>
}

export interface ShortTranscriptionUseCases {
  transcribe(context: RequestContext, bytes: Uint8Array, suffix: string): Promise<string>
}

export interface ResumeUseCases {
  status(context: RequestContext): Promise<ResumeStatus>
  file(context: RequestContext): Promise<ResumeFile>
  upload(context: RequestContext, filename: string, bytes: Uint8Array): Promise<{ ok: true; filename: string; size: number }>
  delete(context: RequestContext): Promise<{ ok: true }>
  editorState(context: RequestContext): Promise<ResumeEditorState>
  saveEditorState(context: RequestContext, input: ResumeEditorSaveRequest): Promise<ResumeEditorState>
  text(context: RequestContext): Promise<string>
  parse(context: RequestContext): Promise<{ ok: true; parsed: Record<string, unknown> }>
  evaluate(context: RequestContext, input: ResumeEvaluateInput): Promise<{ ok: true; assessment: ResumeAssessment }>
  optimize(context: RequestContext, input: ResumeOptimizeInput): Promise<{ ok: true; optimization: ResumeOptimization }>
  transcribe(context: RequestContext, filename: string, bytes: Uint8Array): Promise<{ text: string }>
}

export type ResumeDependencies = {
  store: ResumeStore
  extractor: ResumeTextExtractor
  index: ResumeIndexControl
  ai: TextGenerationUseCases
  transcription: ShortTranscriptionUseCases
}
