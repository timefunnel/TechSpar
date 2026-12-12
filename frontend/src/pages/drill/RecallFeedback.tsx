import type { DrillSessionResponse } from '@techspar/contracts';

type Feedback = DrillSessionResponse['state']['progress'][string]['recall'];
const labels = { correct: '说对了', incorrect: '需要纠正', unclear: '尚待澄清' };

export function RecallFeedback({ recall, history }: { recall: NonNullable<Feedback>; history?: NonNullable<Feedback>[] }) {
  const review = recall.feedback.recall_review;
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
    </> : <p>{[...recall.feedback.missing_points, ...recall.feedback.misconceptions].join('；') || '本次未指出遗漏或错误。'}</p>}
  </section>;
}
