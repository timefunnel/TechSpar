import { useEffect, useRef, useState, type MouseEvent } from "react";
import ReactMarkdown from "react-markdown";
import { Lightbulb, BookOpen, ArrowRight, RotateCcw, MessageCircleQuestion, Network } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import type { DrillAction, DrillQuickAnswer, DrillQuickAnswerInput, DrillSession } from "../../api/drill";
import type { DrillQuickAnchor } from '@techspar/contracts';
import { TeachingContent } from './TeachingContent';
import { RecallFeedback } from './RecallFeedback';
import { QuickAnswerPanel } from "./QuickAnswerPanel";

const kinds = {
  judgment: "判断纠错",
  choice: "选择解释",
  code: "代码找错",
  scenario: "场景问答",
};
const outcomes = {
  independent_correct: "独立答对",
  assisted_correct: "辅助后答对",
  needs_review: "仍需复习",
};
const assistance = {
  independent: "未使用辅助",
  hinted: "使用过提示",
  explained: "看过讲解",
  after_feedback: "反馈后／同日练习",
};
const reasonOptions = [
  { value: "forgot", label: "忘了" },
  { value: "unclear", label: "概念没懂" },
  { value: "expression", label: "懂但说不清" },
] as const;

export function DrillWorkbench({
  session,
  pending,
  onAction,
  onQuickAnswer,
  onFinish,
}: {
  session: DrillSession;
  pending: boolean;
  onAction: (input: DrillAction) => Promise<boolean>;
  onQuickAnswer: (
    input: DrillQuickAnswerInput,
    signal: AbortSignal,
  ) => Promise<DrillQuickAnswer>;
  onFinish: () => void;
}) {
  const [index, setIndex] = useState(0);
  const [answer, setAnswer] = useState("");
  const [selection, setSelection] = useState("");
  const [reason, setReason] = useState<DrillAction["reason"]>(null);
  const [recalling, setRecalling] = useState(false);
  const [quickMenu, setQuickMenu] = useState<{
    text: string;
    x: number;
    y: number;
  } | null>(null);
  const [quickSelection, setQuickSelection] = useState("");
  const [quickResult, setQuickResult] = useState<DrillQuickAnswer | null>(null);
  const [quickRequest, setQuickRequest] = useState<{
    intent: DrillQuickAnswerInput["intent"];
    question?: string;
  }>({ intent: "explain" });
  const [quickPending, setQuickPending] = useState(false);
  const [quickError, setQuickError] = useState("");
  const [quickThreadId, setQuickThreadId] = useState<string | undefined>();
  const [quickAnchor, setQuickAnchor] = useState<DrillQuickAnchor | undefined>();
  const quickLast = useRef<DrillQuickAnswerInput | null>(null);
  const quickTrigger = useRef<HTMLElement | null>(null);
  const answerField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (recalling) answerField.current?.focus(); }, [recalling]);
  const exposureRequest = useRef<string | null>(null);
  const quickController = useRef<AbortController | null>(null);
  useEffect(() => () => quickController.current?.abort(), []);
  useEffect(() => {
    if (!quickMenu) return;
    const dismiss = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.closest("[data-quick-menu]"))
        return;
      setQuickMenu(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setQuickMenu(null);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("scroll", dismiss, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("scroll", dismiss, true);
      document.removeEventListener("keydown", escape);
    };
  }, [quickMenu]);
  const question = session.state.questions[index];
  const progress = question ? session.state.progress[question.id] : undefined;
  const hasTeaching = !!(progress?.explanation || progress?.attempt || progress?.recall || progress?.hints.length || progress?.quick_threads?.length);
  const today = session.today;
  const exposureFresh = [progress?.exposure_at, progress?.attempt?.at].some(value => value?.slice(0, 10) === today);
  const hideTeaching = hasTeaching && !exposureFresh;
  useEffect(() => {
    if (!question || !hideTeaching || recalling || pending) return;
    const key = question.id + ':' + session.state.revision;
    if (exposureRequest.current === key) return;
    exposureRequest.current = key;
    void onAction({ action: 'expose', question_id: question.id, revision: session.state.revision }).then(accepted => { if (!accepted) exposureRequest.current = null; });
  }, [question, hideTeaching, recalling, pending, session.state.revision, onAction]);
  if (!question || !progress) return null;
  const answered = Object.values(session.state.progress).filter(
    (item) => item.attempt,
  ).length;
  const finished = session.status === "reviewed";
  const act = (action: DrillAction["action"]) =>
    onAction({
      action,
      revision: session.state.revision,
      question_id: question.id,
    });
  const move = (next: number) => {
    quickController.current?.abort();
    setQuickMenu(null);
    setQuickSelection("");
    setQuickResult(null);
    setQuickThreadId(undefined);
    setQuickAnchor(undefined);
    setQuickRequest({ intent: "explain" });
    setQuickError("");
    setQuickPending(false);
    setIndex(next);
    setAnswer("");
    setSelection("");
    setReason(null);
    setRecalling(false);
  };
  const showQuickMenu = (event: MouseEvent<HTMLElement>) => {
    const selected = window.getSelection();
    const anchor = selected?.anchorNode;
    const focus = selected?.focusNode;
    const text = selected?.toString().trim() ?? "";
    if (
      !selected ||
      selected.isCollapsed ||
      !anchor ||
      !focus ||
      !event.currentTarget.contains(anchor) ||
      !event.currentTarget.contains(focus) ||
      text.length < 2
    )
      return;
    if (event.type === 'contextmenu') event.preventDefault();
    const width = window.innerWidth || event.clientX + 180;
    const height = window.innerHeight || event.clientY + 52;
    setQuickMenu({
      text: text.slice(0, 500),
      x: Math.max(8, Math.min(event.clientX, width - 164)),
      y: Math.max(8, Math.min(event.clientY, height - 48)),
    });
  };
  const askQuick = async (request: Omit<DrillQuickAnswerInput, 'revision' | 'question_id'>, retry = false) => {
    quickController.current?.abort();
    const controller = new AbortController();
    quickController.current = controller;
    const input: DrillQuickAnswerInput = {
      ...(retry && quickLast.current ? quickLast.current : { ...request, request_id: crypto.randomUUID() }),
      revision: session.state.revision,
      question_id: question.id,
    };
    quickLast.current = input;
    setQuickRequest({ intent: input.intent, ...(input.question ? { question: input.question } : {}) });
    setQuickPending(true);
    setQuickError('');
    try {
      const result = await onQuickAnswer(input, controller.signal);
      if (!controller.signal.aborted) { setQuickResult(result); setQuickThreadId(result.thread_id); }
    } catch (error) {
      if (!controller.signal.aborted) setQuickError(error instanceof Error ? error.message : String(error));
    } finally {
      if (!controller.signal.aborted) setQuickPending(false);
    }
  };
  const openQuick = (selection: string, anchor?: DrillQuickAnchor) => {
    quickTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuickMenu(null);
    setQuickSelection(selection);
    setQuickResult(null);
    setQuickThreadId(undefined);
    setQuickAnchor(anchor);
    setQuickError('');
    void askQuick({ selection, intent: 'explain', ...(anchor ? { anchor } : {}) });
  };
  const closeQuick = () => {
    quickController.current?.abort();
    setQuickMenu(null);
    setQuickSelection('');
    setQuickResult(null);
    setQuickThreadId(undefined);
    setQuickAnchor(undefined);
    setQuickRequest({ intent: 'explain' });
    setQuickError('');
    setQuickPending(false);
    if (quickTrigger.current?.isConnected) quickTrigger.current.focus();
  };
  const threads = quickResult && quickResult.session.state.revision > session.state.revision
    ? quickResult.session.state.progress[question.id]?.quick_threads ?? [] : progress.quick_threads ?? [];
  const activeThread = threads.find(thread => thread.id === quickThreadId);
  const submit = async () => {
    const text = [recalling ? "" : selection, answer.trim()]
      .filter(Boolean)
      .join("\n理由／分析：");
    const accepted = await onAction({
      action: recalling ? "recall" : "answer",
      revision: session.state.revision,
      question_id: question.id,
      ...(text ? { answer: text } : {}),
      reason,
    });
    if (!accepted) return;
    setRecalling(false);
    setAnswer("");
    setSelection("");
    setReason(null);
  };
  const feedback =
    progress.recall && !recalling ? progress.recall : progress.attempt;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="text-dim">
          {answered} / {session.state.questions.length} 题已尝试 ·{" "}
          {finished ? "训练已结束" : "先尝试，再提示、讲解与复述"}
        </span>
        <Button
          variant="outline"
          disabled={pending || answered === 0 || finished}
          onClick={onFinish}
        >
          结束并保存回顾
        </Button>
      </div>
      {pending && <p role="status" className="text-sm text-dim">正在更新训练内容…</p>}
      <div className="flex min-h-0 flex-1 flex-col gap-3 md:flex-row">
        <nav
          aria-label="本轮题目"
          className="flex shrink-0 gap-2 overflow-x-auto md:w-36 md:flex-col md:overflow-y-auto"
        >
          {session.state.questions.map((item, i) => (
            <button
              key={item.id}
              type="button"
              disabled={pending}
              aria-current={index === i ? "step" : undefined}
              onClick={() => move(i)}
              className={cn(
                "shrink-0 rounded-xl border p-3 text-left text-sm focus-visible:ring-2 focus-visible:ring-primary",
                index === i
                  ? "border-primary/50 bg-primary/10 text-primary"
                  : "border-border bg-card text-dim",
              )}
            >
              <span className="font-medium">
                {i + 1}. {kinds[item.kind]}
              </span>
              <span className="mt-1 block text-xs">
                {session.state.progress[item.id]?.attempt
                  ? outcomes[session.state.progress[item.id]!.attempt!.outcome]
                  : "待尝试"}
              </span>
            </button>
          ))}
        </nav>
        <Card className="flex min-h-0 min-w-0 flex-1 flex-col md:overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border px-5 py-3">
            <span className="font-semibold">{question.focus_area}</span>
            <span className="text-xs text-dim">
              {kinds[question.kind]} · {index + 1}/
              {session.state.questions.length}
            </span>
          </div>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
            {question.resume_context && <section aria-label="简历出题依据" className="rounded-lg border border-border bg-secondary/30 p-3 text-sm">
              <p className="font-medium">{question.resume_context.source_title} · {question.resume_context.project}</p>
              <p className="mt-1 text-xs text-dim">{question.resume_context.stage === 'expression' ? '项目表达单独评分，不影响技术掌握度。' : '技术练习；项目应用题的新增约束是假设，不代表简历中的实际实现。'}</p>
              <details className="mt-2"><summary className="cursor-pointer text-primary">原文依据与待确认信息</summary>
                <blockquote className="mt-2 whitespace-pre-wrap break-words text-dim">{question.resume_context.evidence}</blockquote>
                {question.resume_context.pending_facts.map((text, i) => <p className="mt-1 text-dim" key={i}>待确认：{text}</p>)}
              </details>
            </section>}
            <div className="md-content text-sm">
              <ReactMarkdown>{question.question}</ReactMarkdown>
            </div>
            {!progress.attempt && !recalling && !finished && (
              <>
                {question.primed && (
                  <p className="text-xs text-dim">
                    同日已经接触过这个知识点，本次记为巩固练习，不计入独立掌握证据。
                  </p>
                )}
                {question.kind === "choice" && (
                  <fieldset disabled={pending} className="space-y-2">
                    <legend className="mb-2 text-sm">
                      选择方案，然后解释理由
                    </legend>
                    {question.options.map((option, i) => (
                      <label
                        key={i}
                        className="flex cursor-pointer items-start gap-3 rounded-lg border border-border bg-secondary/30 p-3 text-sm"
                      >
                        <input
                          type="radio"
                          name={"option-" + question.id}
                          checked={selection === option}
                          onChange={() => setSelection(option)}
                          className="mt-1 accent-primary"
                        />
                        {option}
                      </label>
                    ))}
                  </fieldset>
                )}
                {question.kind === "judgment" && (
                  <div className="flex gap-2">
                    {["成立", "不成立"].map((label) => (
                      <Button
                        key={label}
                        variant={selection === label ? "default" : "outline"}
                        disabled={pending}
                        aria-pressed={selection === label}
                        onClick={() => setSelection(label)}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                )}
                {progress.hints.length > 0 && !hideTeaching && (
                  <section
                    aria-label="已使用提示"
                    className="rounded-lg border border-primary/20 bg-primary/5 p-3 text-sm"
                  >
                    {progress.hints.map((hint, i) => (
                      <p key={i} className="mb-2">
                        提示 {i + 1}：{hint}
                      </p>
                    ))}
                  </section>
                )}
                {progress.explanation && !hideTeaching && (
                  <section aria-label="学习讲解" onContextMenu={showQuickMenu} onMouseUp={showQuickMenu} className="cursor-text space-y-2 text-sm">
                    <TeachingContent content={progress.explanation} basis={progress.basis} source="explanation" onAsk={openQuick} onRedraw={() => void act('redraw')} pending={pending || quickPending} />
                  </section>
                )}
              </>
            )}
            {progress.attempt && !recalling && !hideTeaching && (
              <section aria-label="即时反馈" onContextMenu={showQuickMenu} onMouseUp={showQuickMenu} className="cursor-text space-y-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <strong>
                    {question.resume_context?.stage === 'expression' ? '项目表达 · ' : '技术练习 · '}
                    {outcomes[progress.attempt.outcome]} ·{" "}
                    {progress.attempt.feedback.score}/10
                  </strong>
                  <span className="text-xs text-dim">
                    {assistance[progress.attempt.assistance]}
                  </span>
                </div>
                <p className="text-dim">原回答：{progress.attempt.answer}</p>
                {(
                  [
                    "correct_points",
                    "missing_points",
                    "misconceptions",
                  ] as const
                ).map((key) => (
                  <div key={key}>
                    <p className="font-medium">
                      {
                        {
                          correct_points: "说对的部分",
                          missing_points: "遗漏点",
                          misconceptions: "需要纠正",
                        }[key]
                      }
                    </p>
                    <ul className="ml-5 mt-2 list-disc space-y-1">
                      {progress.attempt!.feedback[key].map((text, i) => (
                        <li key={i}>{text}</li>
                      ))}
                    </ul>
                    {!progress.attempt!.feedback[key].length && (
                      <p className="mt-1 text-dim">本次未指出</p>
                    )}
                  </div>
                ))}
                {progress.recall ? <>
                  <RecallFeedback key={progress.recall.id} recall={progress.recall} history={progress.recall_history} basis={progress.basis} onAsk={openQuick} onRedraw={() => void act('redraw')} pending={pending || quickPending} />
                  {!progress.recall.feedback.recall_review?.learner_diagram && <TeachingContent content={progress.recall.feedback} basis={progress.basis} source="recall" onAsk={openQuick} onRedraw={() => void act('redraw')} pending={pending || quickPending} />}
                </> : <TeachingContent content={progress.attempt.feedback} basis={progress.basis} source="attempt" onAsk={openQuick} onRedraw={() => void act('redraw')} pending={pending || quickPending} />}
                <p className="text-xs text-dim">
                  练习分不是掌握度。项目表达不影响技术掌握度；看过提示、讲解、反馈或同日变式后答对，都不作为延迟独立掌握证据。
                </p>
                <p className="text-xs text-dim">选中讲解中的概念，右键可打开快捷答疑。</p>
              </section>
            )}
            {!recalling && hideTeaching && <p role="status" className="text-sm text-dim">正在同步学习记录…</p>}
            {!recalling && !hideTeaching && !!threads.length && <section aria-label="本题已有追问" className="space-y-2 border-t border-border pt-4"><p className="text-sm font-medium">本题已有追问</p>{threads.map(thread => <button key={thread.id} type="button" disabled={pending || quickPending} className="block min-h-11 w-full break-words py-2 text-left text-sm text-primary underline underline-offset-4" onClick={() => { quickTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; setQuickSelection(thread.selection); setQuickThreadId(thread.id); setQuickAnchor(thread.anchor); setQuickError(''); }}>{thread.selection} · {thread.turns.length} 次</button>)}</section>}
            {recalling && (
              <p className="rounded-lg border border-border bg-secondary/30 p-3 text-sm">
                参考答案已隐藏。用自己的话解释核心结论、原理与边界；复述用于巩固，不算独立答对。
              </p>
            )}
            {(!progress.attempt || recalling) && !finished && (
              <div className="space-y-3">
                <label
                  className="block text-sm font-medium"
                  htmlFor="drill-answer"
                >
                  {recalling ? "我的复述" : "我的回答／解释"}
                </label>
                <textarea
                  ref={answerField}
                  id="drill-answer"
                  disabled={pending}
                  value={answer}
                  maxLength={12000}
                  onChange={(event) => setAnswer(event.target.value)}
                  placeholder="先说你知道的；选择或判断后，也需要解释理由。"
                  rows={4}
                  className="w-full resize-y rounded-xl border border-border bg-input px-3 py-2 text-base md:text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                />
                <div className="flex flex-wrap gap-2">
                  {reasonOptions.map((option) => (
                    <Button
                      key={option.value}
                      size="sm"
                      disabled={pending}
                      variant={reason === option.value ? "default" : "outline"}
                      aria-pressed={reason === option.value}
                      onClick={() =>
                        setReason(reason === option.value ? null : option.value)
                      }
                    >
                      {option.label}
                    </Button>
                  ))}
                </div>
              </div>
            )}
          </div>
          <div className="sticky bottom-0 z-10 flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-card px-4 py-3 md:static">
            {!progress.attempt && !finished && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={
                    pending || quickPending ||
                    progress.hints.length >= 2 ||
                    !!progress.explanation
                  }
                  onClick={() => void act("hint")}
                >
                  <Lightbulb size={14} />
                  {progress.hints.length ? "下一层提示" : "给我提示"}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending || quickPending || !!progress.explanation}
                  onClick={() => void act("explain")}
                >
                  <BookOpen size={14} />
                  查看讲解（计为辅助）
                </Button>
              </>
            )}
            {!recalling && !hideTeaching && <Button type="button" size="sm" variant="outline" disabled={pending || quickPending} onClick={() => { closeQuick(); void act('diagram'); }}><Network size={14} />用图讲讲</Button>}
            {(!progress.attempt || recalling) && !finished && (
              <Button
                className="ml-auto"
                disabled={pending || quickPending || (!answer.trim() && !selection && !reason)}
                onClick={() => void submit()}
              >
                {pending
                  ? "处理中…"
                  : recalling
                    ? "评估复述"
                    : "提交并立即反馈"}
              </Button>
            )}
            {progress.attempt && !recalling && !finished && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending || !!progress.recall && !progress.recall.feedback.recall_review?.clarification}
                  onClick={() => {
                    closeQuick();
                    setRecalling(true);
                    setAnswer("");
                    setSelection("");
                    setReason(null);
                  }}
                >
                  <RotateCcw size={14} />
                  {progress.recall?.feedback.recall_review?.clarification ? '补充说明' : '隐藏答案并复述'}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending || quickPending || session.state.questions.length >= 8}
                  onClick={() => void act("variant")}
                >
                  练一道变式
                </Button>
              </>
            )}
            {recalling && (
              <Button
                size="sm"
                variant="ghost"
                disabled={pending}
                onClick={() => setRecalling(false)}
              >
                取消复述
              </Button>
            )}
            {progress.attempt &&
              !recalling &&
              index < session.state.questions.length - 1 && (
                <Button
                  className="ml-auto"
                  disabled={pending}
                  onClick={() => move(index + 1)}
                >
                  下一题
                  <ArrowRight size={14} />
                </Button>
              )}
          </div>
        </Card>
        <span className="sr-only" aria-live="polite">
          {feedback && !recalling
            ? feedback.feedback.recall_review?.clarification ? '复述待澄清' : outcomes[feedback.outcome]
            : pending
              ? "正在处理"
              : ""}
        </span>
      </div>
      {quickMenu && !recalling && (
        <div
          data-quick-menu
          role="menu"
          className="fixed z-[60] rounded-lg border border-border bg-card p-1 shadow-lg"
          style={{ left: quickMenu.x, top: quickMenu.y }}
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            onClick={() => openQuick(quickMenu.text)}
          >
            <MessageCircleQuestion size={16} className="text-primary" />
            快捷答疑
          </button>
        </div>
      )}
      {quickSelection && !recalling && (
        <QuickAnswerPanel
          key={quickSelection}
          selection={quickSelection}
          thread={activeThread}
          request={quickRequest}
          pending={quickPending}
          error={quickError}
          onAsk={(intent, customQuestion) => void askQuick({ selection: quickSelection, intent, ...(customQuestion ? { question: customQuestion } : {}), ...(quickThreadId ? { thread_id: quickThreadId } : {}), ...(quickAnchor ? { anchor: quickAnchor } : {}) })}
          onRetry={() => { if (quickLast.current) void askQuick(quickLast.current, true); }}
          onClose={closeQuick}
        />
      )}
    </div>
  );
}
