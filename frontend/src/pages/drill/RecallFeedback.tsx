import { useState } from 'react';
import { assertLearnerDiagramEvidence, type DrillSessionResponse, type DrillLearningBasis, type DrillQuickAnchor } from '@techspar/contracts';
import { Button } from '@/components/ui/button';
import { TeachingContent } from './TeachingContent';
import { TeachingDiagramView } from './TeachingDiagramView';

type Feedback = DrillSessionResponse['state']['progress'][string]['recall'];
const labels = { correct: '说对了', incorrect: '需要纠正', unclear: '尚待澄清' };

export function RecallFeedback({ recall, history, basis, onAsk, onRedraw, pending }: { recall: NonNullable<Feedback>; history?: NonNullable<Feedback>[]; basis?: DrillLearningBasis; onAsk: (selection: string, anchor?: DrillQuickAnchor) => void; onRedraw?: () => void; pending: boolean }) {
  const [corrected, setCorrected] = useState(false);
  const review = recall.feedback.recall_review;
  const teaching = recall.feedback.teaching;
  const model = corrected ? teaching?.mode === 'diagram' ? teaching.diagram : null : review?.learner_diagram;
  let evidenceError = '';
  if (review) { try { assertLearnerDiagramEvidence(review); } catch (error) { evidenceError = error instanceof Error ? error.message : String(error); } }
  const marks: Record<string, 'correct' | 'incorrect' | 'unclear' | 'added'> = {};
  if (review?.learner_diagram) {
    const originalIds = new Set([...review.learner_diagram.nodes, ...review.learner_diagram.edges].map(item => item.id));
    if (corrected && model) for (const item of [...model.nodes, ...model.edges]) if (!originalIds.has(item.id)) marks[item.id] = 'added';
    if (!corrected) for (const statement of review.statements) for (const id of statement.model_ids) marks[id] = statement.verdict;
  }
  return <section aria-label="复述对照" className="space-y-4 border-t border-border pt-4">
    <strong>{review?.clarification ? '复述待澄清（辅助后巩固）' : `复述：${recall.feedback.score}/10（辅助后巩固）`}</strong>
    <p className="text-dim">{recall.answer}</p>
    {!!history?.length && <details><summary className="min-h-11 cursor-pointer py-3">此前的复述与补充</summary>{history.map(item => <div key={item.id} className="space-y-1 py-2"><p>{item.answer}</p><p className="text-dim">{item.feedback.recall_review?.clarification}</p></div>)}</details>}
    {review ? <>
      {review.clarification && <p role="status" className="rounded-lg bg-secondary p-3">{review.clarification}</p>}
      {review.statements.map((statement, index) => <div key={index} className="space-y-1">
        <p className={statement.verdict === 'incorrect' ? 'font-medium text-destructive' : 'font-medium'}>{labels[statement.verdict]}</p>
        <blockquote className="break-words">“{statement.quote}”</blockquote>
        <p>{statement.explanation}</p>
      </div>)}
      {!!recall.feedback.missing_points.length && <div><p className="font-medium">还没讲到的关键环节</p><ul className="mt-2 list-inside list-disc space-y-1">{recall.feedback.missing_points.map((text, index) => <li key={index}>{text}</li>)}</ul></div>}
      {review.learner_diagram && teaching?.mode === 'diagram' && <div>
        <div className="flex flex-wrap gap-2" aria-label="模型对照"><Button type="button" variant={corrected ? 'outline' : 'secondary'} className="min-h-11" size="sm" aria-pressed={!corrected} onClick={() => setCorrected(false)}>我的理解</Button><Button type="button" variant={corrected ? 'secondary' : 'outline'} className="min-h-11" size="sm" aria-pressed={corrected} onClick={() => setCorrected(true)}>修正后的模型</Button></div>
        {corrected ? <TeachingContent content={recall.feedback} basis={basis} source="recall" onAsk={onAsk} onRedraw={onRedraw} pending={pending} diagramMarks={marks} /> : evidenceError ? <div role="alert" className="space-y-3 py-4"><p className="text-destructive">理解图无法核对原句：{evidenceError}。</p>{onRedraw && <Button type="button" variant="outline" disabled={pending} onClick={onRedraw}>重新生成图解</Button>}</div> : model && <TeachingDiagramView diagram={model} marks={marks} pending={pending} onRedraw={onRedraw} onAsk={(selection, element_id, step) => onAsk(selection, { source: 'learner', element_id, step })} />}
      </div>}
    </> : <p>{[...recall.feedback.missing_points, ...recall.feedback.misconceptions].join('；') || '本次未指出遗漏或错误。'}</p>}
  </section>;
}
