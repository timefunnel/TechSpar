import type { ResumeAssessment, ResumePriorIssue } from '@techspar/contracts';
import { Button } from '../ui/button';
import { TextList } from './AdviceReport';
import { draftError, type Decision, type Draft, type Plan } from './issuePlan';
import type { PreviousReport } from './ReviewContext';

const statuses = { resolved: '已解决', unresolved: '仍需调整', uncertain: '待核实' };

export function IssueComparison({ previous, report }: { previous: PreviousReport; report: ResumeAssessment }) {
  const review = report.issue_review;
  if (!review?.length) return null;
  return <section className="space-y-2" aria-label="上次问题复查">
    <h3 className="font-medium">上次 {previous.score} 分 · 本次 {report.overall_score} 分 · 已解决 {review.filter(item => item.status === 'resolved').length} / {review.length} 项</h3>
    {previous.issues.map(issue => {
      const item = review.find(row => row.issue_id === issue.issue_id)!;
      return <div key={issue.issue_id} className="space-y-1 border-l-2 pl-3 text-sm">
        <p><strong>{statuses[item.status]}</strong> · {issue.location} · {issue.suggestion}</p>
        <p>{item.reason}</p>
        {item.quote && <p className="text-muted-foreground">本次原文「{item.quote}」</p>}
      </div>;
    })}
  </section>;
}

type ReviewProps = {
  plan: Plan;
  issues: ResumePriorIssue[];
  answers: Record<string, string>;
  disabled: boolean;
  onChange: (drafts: Draft[]) => void;
  onWithdraw: (draft: Draft) => void;
  onReturn: () => void;
};

export function IssueReview({ plan, issues, answers, disabled, onChange, onWithdraw, onReturn }: ReviewProps) {
  const { drafts, pending } = plan;
  const update = (draft: Draft, patch: Partial<Draft>) => onChange(drafts.map(item => item === draft ? { ...draft, ...patch } : item));
  const decide = (draft: Draft, decision: Decision) => update(draft, { decision: draft.decision === decision ? undefined : decision });
  return <section className="space-y-4 text-sm" aria-label="审阅修改方案">
    {plan.summary && <p>本次生成 · {plan.summary}</p>}
    <TextList title="本次需要补充或核实" items={plan.missing} />
    {pending.length > 0 && <div className="space-y-2 border-l-2 border-primary pl-3">
      <h3 className="font-medium">暂未处理</h3>
      {pending.map(item => <div key={item.issue_id}>
        <p>{issues.find(issue => issue.issue_id === item.issue_id)?.suggestion}</p>
        <p className="text-muted-foreground">{item.reason}</p>
      </div>)}
      <Button size="sm" variant="outline" onClick={onReturn}>返回诊断补充信息</Button>
    </div>}
    {drafts.length > 0 && <label className="flex items-center gap-2">
      <input type="checkbox" disabled={disabled || drafts.some(draftError)} checked={drafts.every(item => item.decision === 'accepted')}
        onChange={event => onChange(drafts.map(item => ({ ...item, decision: event.target.checked ? 'accepted' : undefined })))} />
      选择全部修改（请逐项核实）
    </label>}
    {drafts.map(draft => {
      const accepted = draft.decision === 'accepted';
      const rejected = draft.decision === 'rejected';
      const error = draftError(draft);
      return <article key={draft.field_id} data-draft={draft.field_id} className="space-y-3 rounded-lg border p-3 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex min-w-0 items-start gap-2 font-medium"><input type="checkbox" className="mt-1" disabled={disabled || Boolean(error)}
            checked={accepted} onChange={() => decide(draft, 'accepted')} />{draft.label}</label>
          <span className="rounded bg-muted px-2 py-0.5 text-xs">{accepted ? '已采纳' : rejected ? '已拒绝' : '待审阅'}</span>
        </div>
        {issues.filter(issue => draft.issue_ids?.includes(issue.issue_id)).map(issue => <div key={issue.issue_id} className="border-l-2 border-primary pl-3">
          <p className="text-muted-foreground">{issue.location} · {issue.evidence}</p>
          <p>原建议 · {issue.suggestion}</p>
          {answers[issue.issue_id]?.trim() && <p className="whitespace-pre-wrap">本人补充依据 · {answers[issue.issue_id]}</p>}
        </div>)}
        <p>修改理由 · {draft.reason}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="min-w-0 rounded bg-muted/40 p-3"><p className="mb-2 text-xs text-muted-foreground">修改前</p>
            <p className="whitespace-pre-wrap leading-relaxed">{draft.before}</p></div>
          <div className="min-w-0 rounded border border-primary/25 bg-primary/5 p-3"><p className="mb-2 text-xs font-medium">修改后</p>
            {draft.edit === undefined ? <p className="whitespace-pre-wrap leading-relaxed">{draft.after}</p>
              : <textarea aria-label={`调整${draft.label}`} className="min-h-32 w-full rounded border bg-background p-2" disabled={disabled}
                value={draft.edit} onChange={event => update(draft, { edit: event.target.value, decision: undefined })} />}
            {error && <p role="alert" className="text-destructive">{error}</p>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" className={accepted ? '' : 'text-zinc-900'} variant={accepted ? 'secondary' : 'default'} disabled={disabled || Boolean(error)} onClick={() => decide(draft, 'accepted')}>{accepted ? '撤销采纳' : '采纳此项'}</Button>
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => decide(draft, 'rejected')}>{rejected ? '撤销拒绝' : '拒绝此项'}</Button>
          <Button size="sm" variant="ghost" disabled={disabled} onClick={() => update(draft, { edit: draft.edit === undefined ? draft.after : undefined, decision: undefined })}>
            {draft.edit === undefined ? '手动调整' : '恢复生成稿'}
          </Button>
          <Button size="sm" variant="ghost" disabled={disabled} onClick={() => onWithdraw(draft)}>撤回本段方案</Button>
        </div>
      </article>;
    })}
  </section>;
}
