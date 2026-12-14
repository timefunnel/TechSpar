import type { ResumeDiagnosticField, ResumeFollowUpQuestion, ResumePriorIssue } from '@techspar/contracts';
import { Button } from '../ui/button';
import type { Draft } from './issuePlan';

type Props = {
  issue: ResumePriorIssue;
  field?: ResumeDiagnosticField;
  questions: ResumeFollowUpQuestion[];
  disabled: boolean;
  ignored: boolean;
  checked: boolean;
  draft?: Draft;
  reason?: string;
  answer: string;
  onAnswer: (value: string) => void;
  onIgnore: () => void;
  onCheck: () => void;
  onGenerate: () => void;
  onReview: () => void;
  onEdit: (section: string) => void;
};

export function IssueActions({ issue, field, questions, disabled, ignored, checked, draft, reason, answer,
  onAnswer, onIgnore, onCheck, onGenerate, onReview, onEdit }: Props) {
  if (ignored) return <div className="flex items-center gap-2 text-muted-foreground">
    已忽略<Button size="sm" variant="outline" disabled={disabled} onClick={onIgnore}>恢复建议</Button>
  </div>;
  const ignore = <Button size="sm" variant="ghost" disabled={disabled} onClick={onIgnore}>忽略此建议</Button>;
  if (!field?.can_optimize) return <div className="flex flex-wrap items-center gap-2">
    <p className="text-muted-foreground">{field ? '此项涉及个人资料、名称或时间，需本人核实并手动修改。' : '无法定位到单一正文，请对照建议手动修改。'}</p>
    {field && <Button size="sm" variant="outline" disabled={disabled} onClick={() => onEdit(field.id.split(':')[0])}>前往编辑</Button>}
    {ignore}
  </div>;
  if (draft) {
    const included = draft.issue_ids?.includes(issue.issue_id);
    return <div className="flex flex-wrap items-center gap-2">
      <p className="text-muted-foreground">{included ? '已生成修改方案' : `${reason || '同一段已有方案'}。请先撤回本段方案，再勾选需要一起处理的问题。`}</p>
      <Button size="sm" variant="outline" onClick={onReview}>审阅本段方案</Button>
      {!included && ignore}
    </div>;
  }
  const missing = issue.evidence_kind === 'missing';
  const needsAnswer = missing && !answer.trim();
  return <>
    {reason && <p className="text-muted-foreground">暂未处理 · {reason}</p>}
    <details open={missing || Boolean(answer) || Boolean(reason)}>
      <summary className="w-fit cursor-pointer py-1 font-medium underline-offset-4 hover:underline">补充信息{missing ? '（需本人提供）' : '（可选）'}</summary>
      <div className="space-y-2 py-2">
        {questions.map(question => <div key={question.question}>
          <p>{question.question}</p><p className="text-xs text-muted-foreground">{question.purpose}</p>
        </div>)}
        <textarea aria-label={`补充回答 · ${issue.suggestion}`} className="min-h-20 w-full rounded-md border bg-background p-2 text-sm"
          value={answer} disabled={disabled} maxLength={4000} placeholder="只补充与本条建议有关的真实经历。没有统计的数据请如实说明。"
          onChange={event => onAnswer(event.target.value)} />
      </div>
    </details>
    <div className="flex flex-wrap items-center gap-2">
      <label className="mr-auto flex items-center gap-2">
        <input type="checkbox" aria-label={`选择建议 · ${issue.suggestion}`} disabled={disabled || needsAnswer} checked={checked} onChange={onCheck} />
        {needsAnswer ? '请先补充信息' : '批量选择'}
      </label>
      <Button className="text-zinc-900" size="sm" disabled={disabled || needsAnswer} onClick={onGenerate}>生成修改方案</Button>
      {ignore}
    </div>
  </>;
}
