import { resumeIssueId } from '@techspar/contracts';
import type {
  ResumeAssessment, ResumeDiagnosticField, ResumeOptimization, ResumeOptimizeInput, ResumePriorIssue, ResumeSelectedIssue,
} from '@techspar/contracts';

export type Decision = 'accepted' | 'rejected';
export type Change = ResumeOptimization['changes'][number];
export type Draft = Change & { decision?: Decision; edit?: string };
export type Plan = {
  drafts: Draft[];
  pending: NonNullable<ResumeOptimization['unresolved_issues']>;
  summary: string;
  missing: string[];
};

export const emptyPlan: Plan = { drafts: [], pending: [], summary: '', missing: [] };

export function numberedIssues(report: ResumeAssessment): ResumePriorIssue[] {
  return report.issues.map((issue, i) => {
    if (issue.field_id === undefined || !issue.evidence_kind) throw new Error('诊断结果缺少原文定位，请重新诊断');
    return { ...issue, field_id: issue.field_id, evidence_kind: issue.evidence_kind, issue_id: resumeIssueId(i) };
  });
}

export function issueQuestions(report: ResumeAssessment, issue: ResumePriorIssue) {
  const unique = report.issues.filter(item => item.field_id === issue.field_id).length === 1;
  return report.follow_up_questions?.filter(q => q.field_id === issue.field_id &&
    (q.issue_id ? q.issue_id === issue.issue_id : unique)) ?? [];
}

export function canGenerate(issue: ResumePriorIssue, fields: ResumeDiagnosticField[], answers: Record<string, string>): issue is ResumeSelectedIssue {
  return fields.some(field => field.id === issue.field_id && field.can_optimize)
    && (issue.evidence_kind === 'quote' || Boolean(answers[issue.issue_id]?.trim()));
}

export function buildIssueRequest(
  report: ResumeAssessment, issues: ResumePriorIssue[], fields: ResumeDiagnosticField[], answers: Record<string, string>,
  targetRole: string, jdText: string,
): ResumeOptimizeInput {
  const selected = issues.filter(issue => canGenerate(issue, fields, answers));
  if (!selected.length || selected.length !== issues.length) throw new Error('请选择可修改的问题，缺失信息请先补充');
  const targets = fields.filter(field => selected.some(issue => issue.field_id === field.id));
  const clarifications = selected.flatMap(issue => {
    const { issue_id, field_id } = issue;
    const answer = answers[issue_id]?.trim();
    if (!answer) return [];
    const questions = issueQuestions(report, issue);
    const question = questions.length === 1 ? questions[0].question : '请针对本条建议补充可核实的经历';
    return [{ field_id, issue_id, question, answer }];
  });
  return {
    source: 'editor', target_role: targetRole.trim(), jd_text: jdText.trim(),
    resume_text: targets.map(field => field.text).join('\n'), diagnostic_fields: targets,
    fields: targets.map(({ id, label, text }) => ({ id, label, text })),
    issues: selected, clarifications,
  };
}

export function mergePlan(plan: Plan, requested: ResumePriorIssue[], result: ResumeOptimization): Plan {
  if (result.changes.some(change => plan.drafts.some(draft => draft.field_id === change.field_id))) {
    throw new Error('同一段已有修改方案，请先撤回原方案');
  }
  return {
    drafts: [...result.changes, ...plan.drafts],
    pending: [...(result.unresolved_issues ?? []), ...plan.pending.filter(item => !requested.some(issue => issue.issue_id === item.issue_id))],
    summary: result.summary, missing: result.missing_information,
  };
}

export function draftError(draft: Draft) {
  const text = (draft.edit ?? draft.after).trim();
  if (!text || text === draft.before) return '请填写与原文不同的修改内容';
  if (text.length > 12000) return '单个字段不能超过 12000 字符';
  if (/<\/?[a-z][^>]*>/i.test(text)) return '请使用纯文本';
  return '';
}
