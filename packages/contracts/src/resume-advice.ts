import { z } from 'zod'

// Limits are explicit: never silently truncate a resume or a job description.
export const RESUME_ADVICE_MAX_CHARS = 40_000
const TargetSchema = {
  target_role: z.string().trim().max(200).default(''),
  jd_text: z.string().trim().max(12_000).default(''),
}
export const ResumeAdviceFieldSchema = z.strictObject({
  id: z.string().min(1).max(200),
  label: z.string().min(1).max(300),
  text: z.string().trim().min(1, '可优化字段不能为空').max(12_000, '单个可优化字段超过 12000 字符，请精简后再试'),
})
export const ResumeDiagnosticFieldSchema = z.strictObject({
  id: z.string().min(1).max(200),
  label: z.string().min(1).max(300),
  text: z.string().trim().max(12_000),
  can_optimize: z.boolean(),
})
const NonEmptyText = z.string().trim().min(1).max(4000)
const IssueId = z.string().regex(/^issue-(?:[1-9]|[12][0-9]|30)$/)
export const resumeIssueId = (index: number) => `issue-${index + 1}`
const ResumeIssueSchema = z.strictObject({
  severity: z.enum(['high', 'medium', 'low']),
  location: NonEmptyText,
  evidence: NonEmptyText,
  suggestion: NonEmptyText,
  field_id: z.string().min(1).max(200).nullable().optional(),
  evidence_kind: z.enum(['quote', 'missing']).optional(),
})
const PriorIssueSchema = ResumeIssueSchema.extend({
  issue_id: IssueId,
  field_id: z.string().min(1).max(200).nullable(),
  evidence_kind: z.enum(['quote', 'missing']),
})
const SelectedIssueSchema = PriorIssueSchema.extend({ field_id: z.string().min(1).max(200) })
export const ResumeClarificationSchema = z.strictObject({
  issue_id: IssueId,
  field_id: z.string().min(1).max(200),
  question: z.string().trim().min(1).max(1000),
  answer: z.string().trim().min(1).max(4000),
})
export const ResumeEditorAdviceSchema = z.strictObject({
  source: z.literal('editor'),
  resume_text: z.string().trim().min(1, '简历文本不能为空').max(RESUME_ADVICE_MAX_CHARS, '简历文本超过 40000 字符，请精简后再试；内容未被截断'),
  ...TargetSchema,
  // Optional for existing clients; new editor requests include the field map.
  diagnostic_fields: z.array(ResumeDiagnosticFieldSchema).max(200).superRefine((fields, ctx) => {
    if (new Set(fields.map((field) => field.id)).size !== fields.length) {
      ctx.addIssue({ code: 'custom', message: '诊断字段 ID 不得重复' })
    }
    if (fields.reduce((sum, field) => sum + field.text.length, 0) > RESUME_ADVICE_MAX_CHARS) {
      ctx.addIssue({ code: 'custom', message: '诊断字段总长度超过 40000 字符' })
    }
  }).optional(),
})
export const ResumeEvaluateRequestSchema = z.discriminatedUnion('source', [
  ResumeEditorAdviceSchema.extend({
    previous_issues: z.array(PriorIssueSchema).min(1).max(30).optional(),
  }).superRefine((input, ctx) => {
    if (!input.previous_issues) return
    const ids = new Set(input.diagnostic_fields?.map(field => field.id))
    if (!input.diagnostic_fields || input.previous_issues.some(issue => issue.field_id !== null && !ids.has(issue.field_id)) ||
        new Set(input.previous_issues.map(issue => issue.issue_id)).size !== input.previous_issues.length) {
      ctx.addIssue({ code: 'custom', message: '复查问题重复或不属于当前简历' })
    }
  }),
  z.strictObject({ source: z.literal('uploaded_pdf'), ...TargetSchema }),
])
export const ResumeOptimizeRequestSchema = ResumeEditorAdviceSchema.extend({
  fields: z.array(ResumeAdviceFieldSchema).min(1, '没有可优化的正文，请先填写经历、项目、技能或摘要').max(100),
  issues: z.array(SelectedIssueSchema).min(1).max(30).optional(),
  clarifications: z.array(ResumeClarificationSchema).max(12).optional(),
}).superRefine((input, ctx) => {
  if (new Set(input.fields.map((field) => field.id)).size !== input.fields.length) {
    ctx.addIssue({ code: 'custom', path: ['fields'], message: '可优化字段 ID 不得重复' })
  }
  if (input.fields.reduce((sum, field) => sum + field.text.length, 0) > RESUME_ADVICE_MAX_CHARS) {
    ctx.addIssue({ code: 'custom', path: ['fields'], message: '可优化内容总长度超过 40000 字符' })
  }
  const ids = new Set(input.fields.map((field) => field.id))
  if (input.fields.some(field => !/^(?:skills|selfEvaluation|(?:projects|experience|education):[^:]+|custom:[^:]+:[^:]+|selection)$/.test(field.id))) {
    ctx.addIssue({ code: 'custom', message: '只允许修改可编辑正文，不得改动个人资料、名称或日期' })
  }
  const answers = input.clarifications ?? []
  const issues = input.issues ?? []
  const targets = new Map(issues.map(issue => [issue.issue_id, issue]))
  if (!issues.length && (input.fields.length !== 1 || /[\r\n]/.test(input.fields[0]?.text ?? '') || answers.length)) {
    ctx.addIssue({ code: 'custom', message: '润色只允许一段文字，批量修改或补充信息请先选择诊断问题' })
  }
  if (issues.length) {
    const fields = new Map(input.fields.map(field => [field.id, field.text]))
    const editable = new Map(input.diagnostic_fields?.filter(field => field.can_optimize).map(field => [field.id, field.text]))
    if (targets.size !== issues.length || input.fields.some(field =>
      field.id === 'selection' || editable.get(field.id) !== field.text || !issues.some(issue => issue.field_id === field.id))) {
      ctx.addIssue({ code: 'custom', message: '诊断问题重复，或修改范围与可编辑正文不一致' })
    }
    for (const issue of issues) {
      const text = fields.get(issue.field_id)
      if (!text || (issue.evidence_kind === 'quote' ? !text.includes(issue.evidence) : issue.evidence !== '原文未提供')) {
        ctx.addIssue({ code: 'custom', message: '诊断依据与原文不一致，请重新诊断' })
      }
      if (issue.evidence_kind === 'missing' && !answers.some(answer => answer.issue_id === issue.issue_id)) {
        ctx.addIssue({ code: 'custom', message: '缺失信息请先补充本人经历' })
      }
    }
  }
  if (answers.some(answer => targets.get(answer.issue_id)?.field_id !== answer.field_id)) {
    ctx.addIssue({ code: 'custom', message: '补充回答与所选问题不一致' })
  }
  if (answers.some((answer) => !ids.has(answer.field_id))) {
    ctx.addIssue({ code: 'custom', path: ['clarifications'], message: '补充回答必须属于当前可优化字段' })
  }
  if (new Set(answers.map((answer) => JSON.stringify([answer.issue_id, answer.field_id, answer.question]))).size !== answers.length) {
    ctx.addIssue({ code: 'custom', path: ['clarifications'], message: '同一追问不能重复回答' })
  }
  if (answers.reduce((sum, answer) => sum + answer.answer.length, 0) > 12_000) {
    ctx.addIssue({ code: 'custom', path: ['clarifications'], message: '补充回答总长度超过 12000 字符，请精简后再试' })
  }
})

export const RESUME_SCORE_DIMENSIONS = ['clarity', 'impact', 'technical_depth', 'completeness', 'credibility'] as const
const DimensionSchema = z.strictObject({ score: z.number().int().min(0).max(100), rationale: NonEmptyText })
const EvidenceSchema = z.strictObject({ field_id: z.string().min(1).max(200).nullable(), quote: NonEmptyText })
export const ResumeFollowUpQuestionSchema = z.strictObject({
  issue_id: IssueId.optional(),
  field_id: z.string().min(1).max(200),
  question: z.string().trim().min(1).max(1000),
  purpose: NonEmptyText,
})
export const ResumeRoleRequirementSchema = z.strictObject({
  requirement: NonEmptyText,
  status: z.enum(['matched', 'needs_detail', 'gap']),
  evidence: z.array(EvidenceSchema).max(10),
  suggestion: NonEmptyText,
})
export const ResumeAssessmentContentSchema = z.strictObject({
  summary: NonEmptyText,
  dimensions: z.strictObject({
    clarity: DimensionSchema,
    impact: DimensionSchema,
    technical_depth: DimensionSchema,
    completeness: DimensionSchema,
    credibility: DimensionSchema,
  }),
  strengths: z.array(NonEmptyText).max(20),
  issues: z.array(ResumeIssueSchema).max(30),
  issue_review: z.array(z.strictObject({
    issue_id: IssueId,
    status: z.enum(['resolved', 'unresolved', 'uncertain']),
    reason: NonEmptyText,
    quote: NonEmptyText.nullable(),
  })).max(30).optional(),
  missing_information: z.array(NonEmptyText).max(20),
  follow_up_questions: z.array(ResumeFollowUpQuestionSchema).max(12).optional(),
  role_match: z.strictObject({
    score: z.number().int().min(0).max(100),
    rationale: NonEmptyText,
    matched: z.array(NonEmptyText).max(20),
    gaps: z.array(NonEmptyText).max(20),
    requirements: z.array(ResumeRoleRequirementSchema).max(20).optional(),
  }).nullable(),
})
export const ResumeAssessmentSchema = ResumeAssessmentContentSchema.extend({
  overall_score: z.number().int().min(0).max(100),
})
export const ResumeEvaluateResponseSchema = z.strictObject({ ok: z.literal(true), assessment: ResumeAssessmentSchema })

const IssueIds = z.array(IssueId).min(1).max(30).optional()
export const ResumeOptimizationContentSchema = z.strictObject({
  unresolved_issues: z.array(z.strictObject({ issue_id: IssueId, reason: NonEmptyText })).max(30).optional(),
  summary: NonEmptyText,
  missing_information: z.array(NonEmptyText).max(20),
  changes: z.array(z.strictObject({
    issue_ids: IssueIds,
    field_id: z.string().min(1).max(200),
    after: z.string().trim().min(1).max(12_000),
    reason: NonEmptyText,
  })).max(100),
})
export const ResumeOptimizationSchema = ResumeOptimizationContentSchema.extend({
  changes: z.array(z.strictObject({
    issue_ids: IssueIds,
    field_id: z.string().min(1).max(200),
    label: z.string().min(1).max(300),
    before: z.string().min(1).max(12_000),
    after: z.string().min(1).max(12_000),
    reason: NonEmptyText,
  })).max(100),
})
export const ResumeOptimizeResponseSchema = z.strictObject({ ok: z.literal(true), optimization: ResumeOptimizationSchema })

export type ResumeEvaluateInput = z.infer<typeof ResumeEvaluateRequestSchema>
export type ResumeOptimizeInput = z.infer<typeof ResumeOptimizeRequestSchema>
export type ResumeAssessment = z.infer<typeof ResumeAssessmentSchema>
export type ResumeOptimization = z.infer<typeof ResumeOptimizationSchema>
export type ResumeDiagnosticField = z.infer<typeof ResumeDiagnosticFieldSchema>
export type ResumeClarification = z.infer<typeof ResumeClarificationSchema>
export type ResumeFollowUpQuestion = z.infer<typeof ResumeFollowUpQuestionSchema>
export type ResumePriorIssue = z.infer<typeof PriorIssueSchema>
export type ResumeSelectedIssue = z.infer<typeof SelectedIssueSchema>

// Check cross-record links at both ends of the API, including for older servers.
export function modificationIssueError(input: ResumeOptimizeInput, result: z.infer<typeof ResumeOptimizationContentSchema>): string | null {
  const pending = new Map(input.issues?.map(issue => [issue.issue_id, issue.field_id]))
  for (const change of result.changes) {
    if (input.issues && !change.issue_ids) return '修改未关联诊断问题'
    for (const id of change.issue_ids ?? []) {
      if (pending.get(id) !== change.field_id) return '修改关联了未知、重复或其他字段的诊断问题'
      pending.delete(id)
    }
  }
  for (const item of result.unresolved_issues ?? []) {
    if (!pending.delete(item.issue_id)) return '未处理原因关联了未知或重复的诊断问题'
  }
  return pending.size ? '部分诊断问题缺少修改方案或未处理原因' : null
}

export function reviewIssueError(input: ResumeEvaluateInput, assessment: Omit<ResumeAssessment, 'overall_score'>): string | null {
  const previous = input.source === 'editor' ? input.previous_issues : undefined
  const pending = new Map(previous?.map(issue => [issue.issue_id, issue]))
  for (const item of assessment.issue_review ?? []) {
    const issue = pending.get(item.issue_id)
    if (!issue || input.source !== 'editor') return '复查结果包含未知或重复的问题'
    const text = issue.field_id === null ? input.resume_text : input.diagnostic_fields?.find(field => field.id === issue.field_id)?.text
    if ((item.status === 'resolved' && !item.quote) || (item.quote && !text?.includes(item.quote))) {
      return '复查结论缺少当前简历的有效原文依据'
    }
    pending.delete(item.issue_id)
  }
  return pending.size ? '复查结果未覆盖上次诊断的所有问题' : null
}
