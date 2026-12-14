import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import * as Tabs from '@radix-ui/react-tabs';
import { Loader2, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import type { ResumeAssessment, ResumeDiagnosticField, ResumePriorIssue } from '@techspar/contracts';
import { evaluateResume, optimizeResume } from '../../api/resumeAdvice';
import { HandledApiError } from '../../api/client';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '../ui/dialog';
import { useResumeStore } from '../store/useResumeStore';
import { getResumeAccount, subscribeResumeAccount } from '../store/resumeAccount';
import { adviceFingerprint, buildEditorAdviceInput, saveOptimizedCopy } from './editorAdvice';
import { AssessmentReport } from './AdviceReport';
import { IssueActions } from './IssueActions';
import { IssueComparison, IssueReview } from './IssueReview';
import { ReviewContext } from './ReviewContext';
import { buildIssueRequest, canGenerate, draftError, emptyPlan, issueQuestions, mergePlan, numberedIssues } from './issuePlan';

type Diagnosis = {
  account: string;
  fingerprint: string;
  report: ResumeAssessment;
  fields: ResumeDiagnosticField[];
  issues: ResumePriorIssue[];
};
type Props = { resumeId?: string; onParse?: () => void; onEditSection?: () => void };
const tabClass = 'rounded-md px-3 py-2 text-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm';
const toggle = (list: string[], id: string) => list.includes(id) ? list.filter(item => item !== id) : [...list, id];

export default function ResumeAdviceDialog({ resumeId, onParse, onEditSection }: Props) {
  const navigate = useNavigate();
  const review = useContext(ReviewContext);
  const prior = review?.previous;
  const previous = prior && prior.account === getResumeAccount() && prior.copyId === resumeId ? prior : null;
  const resume = useResumeStore(state => resumeId ? state.resumes[resumeId] : null);
  // Saving a copy can mount its editor before the previous report reaches the route.
  const [open, setOpen] = useState<boolean | null>(null);
  const [settings, setSettings] = useState({ targetRole: '', jdText: '' });
  const { targetRole, jdText } = previous ?? settings;
  const [parametersOpen, setParametersOpen] = useState(!previous);
  const [tab, setTab] = useState('assessment');
  const [busy, setBusy] = useState<'evaluate' | 'optimize' | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [diagnosis, setDiagnosis] = useState<Diagnosis | null>(null);
  const [plan, setPlan] = useState(emptyPlan);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [checked, setChecked] = useState<string[]>([]);
  const [ignored, setIgnored] = useState<string[]>([]);
  const controller = useRef<AbortController | null>(null);
  const saveInFlight = useRef(false);
  const scroll = useRef<HTMLDivElement>(null);

  const changeTab = (value: string) => {
    setTab(value);
    if (scroll.current) scroll.current.scrollTop = 0;
  };
  const showDraft = (fieldId: string | null) => {
    changeTab('review');
    requestAnimationFrame(() => {
      const articles = scroll.current?.querySelectorAll<HTMLElement>('[data-draft]');
      const target = Array.from(articles ?? []).find(item => item.dataset.draft === fieldId);
      target?.scrollIntoView({ block: 'nearest' });
    });
  };
  const clearResults = () => {
    setError(''); setDiagnosis(null); setPlan(emptyPlan); setChecked([]); setIgnored([]); setAnswers({}); setTab('assessment');
  };
  const cancel = () => {
    controller.current?.abort(); controller.current = null; setBusy(null);
  };
  const changeSettings = (role: string, jd: string) => {
    setOpen(true); setSettings({ targetRole: role, jdText: jd }); clearResults();
    if (previous) review?.setPrevious(null);
  };
  const close = () => {
    cancel(); clearResults(); setParametersOpen(true); setOpen(false);
    if (previous) review?.setPrevious(null);
  };
  useEffect(() => {
    let account = getResumeAccount();
    const unsubscribe = subscribeResumeAccount(next => {
      if (next === account) return;
      account = next;
      cancel(); clearResults(); setOpen(false); setSettings({ targetRole: '', jdText: '' }); setParametersOpen(true);
    });
    return () => { unsubscribe(); controller.current?.abort(); };
  }, []);

  const currentFingerprint = useMemo(() => resume && diagnosis ? adviceFingerprint(resume) : '', [resume, diagnosis]);
  const stale = Boolean(resumeId && diagnosis && currentFingerprint !== diagnosis.fingerprint);
  const disabled = Boolean(busy) || saving;
  const locked = disabled || stale;
  const hasPlan = plan.drafts.length > 0 || plan.pending.length > 0;
  const selected = plan.drafts.filter(draft => draft.decision === 'accepted');
  const eligible = diagnosis?.issues.filter(issue => !ignored.includes(issue.issue_id)
    && !plan.drafts.some(draft => draft.field_id === issue.field_id)
    && canGenerate(issue, diagnosis.fields, answers)) ?? [];
  const batch = eligible.filter(issue => checked.includes(issue.issue_id));

  const generate = async (requested?: ResumePriorIssue[]) => {
    if (controller.current || saveInFlight.current) return;
    const account = getResumeAccount();
    if (!account) { setError('请先登录'); return; }
    const abort = new AbortController(); controller.current = abort;
    setBusy(requested ? 'optimize' : 'evaluate'); setError('');
    try {
      const source = resumeId ? useResumeStore.getState().resumes[resumeId] : null;
      if (resumeId && !source) throw new Error('简历已删除，请返回简历管理');
      const fingerprint = source ? adviceFingerprint(source) : '';
      const valid = () => {
        if (abort.signal.aborted || getResumeAccount() !== account) return false;
        const current = resumeId ? useResumeStore.getState().resumes[resumeId] : null;
        if (resumeId && (!current || adviceFingerprint(current) !== fingerprint)) throw new Error('生成期间简历内容已变化，请重新诊断');
        return true;
      };
      if (requested) {
        if (!source || !diagnosis || diagnosis.account !== account || diagnosis.fingerprint !== fingerprint ||
          requested.some(issue => !eligible.includes(issue))) throw new Error('诊断已失效或所选问题无法修改，请重新检查');
        const input = buildIssueRequest(diagnosis.report, requested, diagnosis.fields, answers, targetRole, jdText);
        const { optimization } = await optimizeResume(input, abort.signal);
        if (!valid()) return;
        setPlan(mergePlan(plan, requested, optimization));
        setChecked(checked.filter(id => !requested.some(issue => issue.issue_id === id)));
        changeTab('review');
      } else {
        const input = source ? buildEditorAdviceInput(source, targetRole, jdText) : null;
        const { assessment } = await evaluateResume(input ? {
          ...input, previous_issues: previous?.issues,
        } : { source: 'uploaded_pdf', target_role: targetRole.trim(), jd_text: jdText.trim() }, abort.signal);
        if (!valid()) return;
        const issues = source ? numberedIssues(assessment) : [];
        clearResults();
        setDiagnosis({ account, fingerprint, report: assessment, fields: input?.diagnostic_fields ?? [], issues });
        setParametersOpen(false); changeTab('assessment');
      }
    } catch (err) {
      if (!abort.signal.aborted && !(err instanceof HandledApiError)) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (controller.current === abort) { controller.current = null; setBusy(null); }
    }
  };

  const apply = async () => {
    if (!resumeId || !diagnosis || saveInFlight.current || locked || !selected.length) return;
    saveInFlight.current = true; setSaving(true); setError('');
    try {
      const changes = selected.map(draft => {
        const invalid = draftError(draft);
        if (invalid) throw new Error(invalid);
        return { ...draft, after: (draft.edit ?? draft.after).trim() };
      });
      const copyId = await saveOptimizedCopy(diagnosis.account, resumeId, diagnosis.fingerprint,
        { summary: plan.summary, missing_information: plan.missing, changes }, selected.map(item => item.field_id));
      if (getResumeAccount() !== diagnosis.account) return;
      close();
      review?.setPrevious({ account: diagnosis.account, copyId, issues: diagnosis.issues, score: diagnosis.report.overall_score, targetRole, jdText });
      navigate(`/resume-manager/${copyId}`);
      toast.success('已保存为优化版，原稿完整保留');
    } catch (err) {
      if (getResumeAccount() === diagnosis.account) setError(err instanceof Error ? err.message : String(err));
    } finally { saveInFlight.current = false; setSaving(false); }
  };

  const issueActions = (index: number) => {
    if (!diagnosis) return null;
    const issue = diagnosis.issues[index];
    const id = issue.issue_id;
    return <IssueActions issue={issue} field={diagnosis.fields.find(field => field.id === issue.field_id)}
      questions={issueQuestions(diagnosis.report, issue)}
      draft={plan.drafts.find(draft => draft.field_id === issue.field_id)}
      reason={plan.pending.find(item => item.issue_id === id)?.reason} disabled={locked}
      ignored={ignored.includes(id)} checked={batch.includes(issue)} answer={answers[id] ?? ''}
      onAnswer={value => { setAnswers({ ...answers, [id]: value }); setError(''); }}
      onIgnore={() => { setIgnored(toggle(ignored, id)); setChecked(checked.filter(item => item !== id)); }}
      onCheck={() => setChecked(toggle(checked, id))} onGenerate={() => void generate([issue])}
      onReview={() => showDraft(issue.field_id)} onEdit={section => {
        useResumeStore.getState().setActiveSection(section); onEditSection?.(); setOpen(false);
      }} />;
  };

  return <Dialog open={open ?? Boolean(previous)} onOpenChange={value => { if (!saveInFlight.current) { if (value) setOpen(true); else close(); } }}>
    <DialogTrigger asChild><Button variant="outline" size="sm"><Sparkles className="mr-1.5 h-4 w-4" />{resumeId ? '简历诊断' : '评估简历'}</Button></DialogTrigger>
    <DialogContent className="flex max-h-[90dvh] w-[calc(100%-1rem)] max-w-5xl flex-col gap-3 overflow-hidden rounded-lg p-4 sm:p-6">
      <DialogHeader className="shrink-0 pr-6 text-left"><DialogTitle>{resumeId ? '简历诊断' : 'PDF 简历评估'}</DialogTitle><DialogDescription>
        {resumeId ? (diagnosis ? '关闭窗口或重新诊断会清空未保存的修改。' : `分析「${resume?.title || '当前简历'}」的可见内容，按问题生成修改方案。`)
          : '当前账号上传的 PDF 仅供评估。解析为模板简历后，可在编辑器中重新诊断并修改。'}
      </DialogDescription></DialogHeader>
      {error && <p role="alert" className="max-h-24 shrink-0 overflow-auto break-words text-sm text-destructive">{error}</p>}
      {stale && <p role="alert" className="shrink-0 text-sm text-destructive">简历已修改，下面是旧版本的结果。请重新诊断后再应用。</p>}
      {busy && <div role="status" className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />正在{busy === 'evaluate' ? '诊断简历' : '生成修改方案'}，取消等待不会撤销已发生的用量。
        <Button size="sm" variant="outline" onClick={cancel}>取消等待</Button>
      </div>}
      <div ref={scroll} className="min-h-0 space-y-4 overflow-y-auto break-words pr-1">
        {(tab === 'assessment' || stale) && <div className="flex flex-wrap items-start gap-2">
          <details open={parametersOpen} onToggle={event => setParametersOpen(event.currentTarget.open)} className={parametersOpen ? "w-full rounded-lg border bg-muted/20" : "min-w-0 flex-1 rounded-lg border bg-muted/20"}>
            <summary className="cursor-pointer truncate px-3 py-2 text-sm font-medium">岗位设置 · {targetRole.trim() || (jdText.trim() ? '已填写 JD' : '通用')}</summary>
            <div className="space-y-3 border-t p-3">
              {(diagnosis || previous) && <p className="text-xs text-muted-foreground">更改岗位设置会清空当前诊断、修改方案和上次对比。</p>}
              <label className="block space-y-1 text-sm"><span>目标岗位（可选）</span><Input value={targetRole} maxLength={200} disabled={disabled} placeholder="例如 Java 后端" onChange={event => changeSettings(event.target.value, jdText)} /></label>
              <label className="block space-y-1 text-sm"><span>岗位描述 JD（可选）</span>
                <textarea className="min-h-24 w-full rounded-md border bg-background p-3 text-sm" value={jdText} maxLength={12000} disabled={disabled} placeholder="粘贴岗位职责和任职要求，留空则只诊断简历本身" onChange={event => changeSettings(targetRole, event.target.value)} /></label>
              <p className="text-xs leading-relaxed text-muted-foreground">诊断使用「设置」中的模型服务，发送简历可见文本和岗位描述，不发送照片或证书图片。生成方案仅发送所选正文、问题、本人补充和岗位设置。</p>
            </div>
          </details>
          {previous && !diagnosis && <p className="basis-full text-sm">原稿已保留。上次诊断 {previous.score} 分，共 {previous.issues.length} 个问题。复查会再次调用模型，关闭后不保留对比记录。</p>}
          <Button className={diagnosis && !stale ? 'border-border' : 'text-zinc-900'} variant={diagnosis && !stale ? 'outline' : 'default'} disabled={disabled} onClick={() => void generate()}>
            {previous ? '重新诊断并对比' : diagnosis ? '重新诊断' : '开始诊断'}
          </Button>
        </div>}
        {diagnosis && <Tabs.Root value={tab} onValueChange={changeTab} className="space-y-3">
          {hasPlan && <Tabs.List aria-label="简历诊断步骤" className="flex flex-wrap gap-1 rounded-lg bg-muted p-1">
            <Tabs.Trigger value="assessment" className={tabClass}>诊断报告</Tabs.Trigger>
            <Tabs.Trigger value="review" className={tabClass}>审阅修改（{selected.length}/{plan.drafts.length}）</Tabs.Trigger>
          </Tabs.List>}
          <Tabs.Content value="assessment" className="focus-visible:outline-none">
            <AssessmentReport assessment={diagnosis.report} fields={diagnosis.fields} issueActions={resumeId ? issueActions : undefined}
              comparison={previous && <IssueComparison previous={previous} report={diagnosis.report} />} />
          </Tabs.Content>
          {hasPlan && <Tabs.Content value="review" className="focus-visible:outline-none">
            <IssueReview plan={plan} issues={diagnosis.issues} answers={answers} disabled={locked}
              onChange={drafts => setPlan({ ...plan, drafts })} onReturn={() => changeTab('assessment')}
              onWithdraw={draft => {
                setPlan({ ...plan, drafts: plan.drafts.filter(item => item !== draft), summary: '', missing: [] });
                setChecked([...new Set([...checked, ...(draft.issue_ids ?? [])])]); changeTab('assessment');
              }} />
          </Tabs.Content>}
        </Tabs.Root>}
      </div>
      {resumeId && tab === 'assessment' && eligible.length > 0 && <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t pt-3">
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={locked} checked={batch.length === eligible.length}
          onChange={event => setChecked(event.target.checked ? eligible.map(issue => issue.issue_id) : [])} />全选可修改项</label>
        <Button className="text-zinc-900" disabled={locked || !batch.length} onClick={() => void generate(batch)}>批量生成（{batch.length} 项）</Button>
      </div>}
      {tab === 'review' && plan.drafts.length > 0 && <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t pt-3">
        <p className="text-xs text-muted-foreground">仅保存已采纳的修改，原稿完整保留。请核实经历和数字。</p>
        <Button className="text-zinc-900" disabled={!selected.length || locked} onClick={() => void apply()}>{saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}确认并另存优化版（{selected.length} 项）</Button>
      </div>}
      {!resumeId && onParse && <div className="shrink-0 border-t pt-3"><Button variant="outline" disabled={disabled} onClick={() => { close(); onParse(); }}>解析为模板简历，重新诊断</Button></div>}
    </DialogContent>
  </Dialog>;
}
