import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MessageCircleQuestion } from 'lucide-react';
import type { DrillLearningBasis, DrillTeaching, DrillQuickAnchor } from '@techspar/contracts';
import { Button } from '@/components/ui/button';
import { TeachingDiagramView } from './TeachingDiagramView';

export function TeachingContent({ content, basis, source, onAsk, onRedraw, pending, diagramMarks }: {
  content: { short_answer: string; detailed_answer: string; teaching?: DrillTeaching };
  basis?: DrillLearningBasis;
  source: DrillQuickAnchor['source'];
  onAsk: (selection: string, anchor?: DrillQuickAnchor) => void;
  onRedraw?: () => void;
  pending: boolean;
  diagramMarks?: Record<string, 'correct' | 'incorrect' | 'unclear' | 'added'>;
}) {
  return <div className="min-w-0 space-y-3">
    <p className="font-medium">30 秒核心答法</p>
    <div className="md-content"><ReactMarkdown remarkPlugins={[remarkGfm]}>{content.short_answer}</ReactMarkdown></div>
    {content.teaching?.mode === 'diagram' && <TeachingDiagramView marks={diagramMarks} diagram={content.teaching.diagram} pending={pending} onRedraw={onRedraw} onAsk={(selection, element_id, step) => onAsk(selection, { source, element_id, step })} />}
    {!!content.teaching?.terms.length && <dl className="grid gap-x-5 gap-y-3 border-t border-border pt-3 sm:grid-cols-2">
      {content.teaching.terms.map((term, index) => <div key={index}><dt className="font-medium">{term.name}</dt><dd className="mt-1 text-dim">{term.meaning}</dd></div>)}
    </dl>}
    {!!content.teaching?.assumptions.length && <div className="space-y-1"><p className="font-medium">适用前提与边界</p>{content.teaching.assumptions.map((text, index) => <p key={index}>{text}</p>)}</div>}
    <details><summary className="min-h-11 cursor-pointer py-3 text-primary underline-offset-4">展开原理、边界与例子</summary><div className="md-content pb-3"><ReactMarkdown remarkPlugins={[remarkGfm]}>{content.detailed_answer}</ReactMarkdown></div></details>
    <Button type="button" variant="ghost" size="sm" className="min-h-11" disabled={pending} onClick={() => onAsk(content.short_answer.slice(0, 500), { source })}><MessageCircleQuestion size={14} />追问这段讲解</Button>
    {basis && <details className="text-xs text-dim"><summary className="min-h-11 cursor-pointer py-3">查看本次讲解依据</summary><p className="mb-2">记录时间：{new Date(basis.captured_at).toLocaleString('zh-CN')}</p><pre className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words font-sans leading-6">{basis.knowledge}</pre></details>}
  </div>;
}
