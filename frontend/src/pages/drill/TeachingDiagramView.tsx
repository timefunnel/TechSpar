import { createElement, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Layers, MessageCircleQuestion } from 'lucide-react';
import { TeachingDiagramSchema, prepareTeachingSvg, wrapTeachingText, teachingSvgStep, type TeachingDiagram, type TeachingSvgNode } from '@techspar/contracts';
import { Button } from '@/components/ui/button';
import './teaching.css';

type ModelMarks = Record<string, 'correct' | 'incorrect' | 'unclear' | 'added'>;
type Props = { diagram: TeachingDiagram; onAsk?: (selection: string, elementId?: string, step?: number) => void; onRedraw?: () => void; marks?: ModelMarks; pending?: boolean };
const kindLabels = { sequence: '时序', flow: '流程', state: '状态', structure: '结构' };
const markLabels = { correct: '说对了', incorrect: '需要纠正', unclear: '待澄清', added: '补充' };
const reactAttributes: Record<string, string> = { 'stroke-width': 'strokeWidth', 'stroke-dasharray': 'strokeDasharray', 'stroke-dashoffset': 'strokeDashoffset', 'stroke-linecap': 'strokeLinecap', 'stroke-linejoin': 'strokeLinejoin', 'marker-end': 'markerEnd', 'marker-start': 'markerStart', 'font-family': 'fontFamily', 'font-size': 'fontSize', 'font-weight': 'fontWeight', 'text-anchor': 'textAnchor' };

export function TeachingDiagramView(props: Props) {
  const parsed = useMemo(() => {
    const result = TeachingDiagramSchema.safeParse(props.diagram);
    if (!result.success) return { error: result.error.issues.map(issue => issue.message).join('；') };
    try { return { picture: prepareTeachingSvg(props.diagram) }; }
    catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
  }, [props.diagram]);
  if (parsed.error) return <DiagramError message={parsed.error} onRedraw={props.onRedraw} pending={props.pending} />;
  return <TeachingDiagramPlayer key={props.diagram.svg} {...props} picture={parsed.picture!} />;
}

function DiagramError({ message, onRedraw, pending }: { message: string; onRedraw?: () => void; pending?: boolean }) {
  return <div role="alert" className="space-y-3 py-4"><p className="text-destructive">图解无法显示：{message}。</p>{onRedraw && <Button type="button" variant="outline" disabled={pending} onClick={onRedraw}>重新生成图解</Button>}</div>;
}

function TeachingDiagramPlayer({ diagram, onAsk, onRedraw, marks = {}, pending = false, picture }: Props & { picture: TeachingSvgNode }) {
  const [step, setStep] = useState(1);
  const [whole, setWhole] = useState(false);
  const [revealed, setRevealed] = useState<number[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [layoutError, setLayoutError] = useState('');
  const stage = useRef<HTMLDivElement>(null);
  const navigated = useRef(false);
  const prefix = 'teaching-' + useId().replace(/[^a-zA-Z0-9_-]/g, '') + '-';
  const current = diagram.steps[step - 1]!;
  const visibleStep = whole ? diagram.steps.length : step;
  const predictionHidden = !whole && !!current.prediction && !revealed.includes(step);
  const shownStep = predictionHidden ? step - 1 : visibleStep;
  const focus = new Set(whole || predictionHidden ? [] : current.focus);
  const elements = [...diagram.nodes, ...diagram.edges];
  const active = elements.find(item => item.id === selected);
  const move = (next: number) => { navigated.current = true; setWhole(false); setSelected(null); setStep(next); };
  const select = (id: string) => setSelected(value => value === id ? null : id);

  useLayoutEffect(() => {
    const svg = stage.current?.querySelector('svg');
    if (svg) {
      // Browser geometry also covers paths, markers and the actual font metrics.
      // It supplements the shared, deterministic checks used before saving.
      if (typeof svg.getBBox === 'function') {
        try {
          const [, , canvasWidth, canvasHeight] = picture.attributes.viewBox!.split(/[\s,]+/).map(Number);
          const drawn = svg.getBBox();
          if (drawn.x < -1 || drawn.y < -1 || drawn.x+drawn.width > canvasWidth!+1 || drawn.y+drawn.height > canvasHeight!+1) throw new Error('图形超出画布，请重新安排位置');
          const texts = [...svg.querySelectorAll('text')].map(node => ({ text: node.textContent, box: node.getBoundingClientRect() }));
          for (let i = 0; i < texts.length; i++) for (let j = i+1; j < texts.length; j++) {
            const a = texts[i]!; const b = texts[j]!;
            if (Math.min(a.box.right, b.box.right)-Math.max(a.box.left, b.box.left) > 2 && Math.min(a.box.bottom, b.box.bottom)-Math.max(a.box.top, b.box.top) > 2) throw new Error('“'+a.text+'”与“'+b.text+'”重叠');
          }
        } catch (error) { setLayoutError(error instanceof Error ? error.message : String(error)); return; }
      }
      const bounds = svg.getBoundingClientRect();
      const [, , width, height] = picture.attributes.viewBox!.split(/[\s,]+/).map(Number);
      if (bounds.width > 0) {
        const bottom = Math.max(76, ...[...svg.querySelectorAll('[data-element],[data-say]')].map(node => (node.getBoundingClientRect().bottom - bounds.top) * width! / bounds.width + 24));
        svg.setAttribute('viewBox', `0 0 ${width} ${whole ? height : Math.min(height!, Math.ceil(bottom))}`);
      }
    }
    if (!navigated.current) return;
    navigated.current = false;
    const target = whole ? stage.current : stage.current?.querySelector('[data-say="' + step + '"]') ?? stage.current;
    const rect = target?.getBoundingClientRect();
    if (rect && (whole || rect.top < 0 || rect.bottom > window.innerHeight)) target?.scrollIntoView({ block: whole ? 'start' : 'nearest' });
  }, [step, whole, shownStep, picture, revealed.length]);

  if (layoutError) return <DiagramError message={layoutError} onRedraw={onRedraw} pending={pending} />;

  const render = (node: TeachingSvgNode, key: string): React.ReactNode => {
    const attrs = node.attributes;
    const say = attrs['data-say'] ? Number(attrs['data-say']) : undefined;
    const element = elements.find(item => item.id === attrs['data-element']);
    if ((element && element.step > shownStep) || !teachingSvgStep(attrs['data-step'], shownStep) || (say !== undefined && say > shownStep)) return null;
    const label = elements.find(item => item.id === attrs['data-label']);
    const properties: Record<string, unknown> = { key };
    for (const [name, value] of Object.entries(attrs)) {
      if (name === 'xmlns' || name === 'data-width') continue;
      properties[reactAttributes[name] ?? name] = name === 'id' ? prefix + value : name.startsWith('marker-') ? value.replace('url(#', 'url(#' + prefix) : value;
    }
    if (node.tag === 'svg') {
      const width = Number(attrs.viewBox!.split(/[\s,]+/)[2]);
      properties.className = 'teaching-svg';
      properties.style = { width, minWidth: width, maxWidth: 'none' };
      properties.role = 'group'; properties['aria-label'] = diagram.title;
    }
    if (say !== undefined) properties.className = !whole && say < step ? 'teaching-said' : 'teaching-saying';
    if (element) {
      properties.className = ['teaching-svg-object', focus.has(element.id) ? 'is-current' : '', marks[element.id] ? 'teaching-mark-' + marks[element.id] : '', selected === element.id ? 'is-selected' : ''].join(' ');
      properties.role = 'button'; properties.tabIndex = 0;
      properties['aria-label'] = element.label + (marks[element.id] ? '，' + markLabels[marks[element.id]!] : '');
      properties['aria-pressed'] = selected === element.id;
      properties.onClick = () => select(element.id);
      properties.onKeyDown = (event: React.KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); select(element.id); } };
    }
    const text = label?.label ?? (say !== undefined ? diagram.steps[say - 1]!.explanation : undefined);
    const children = text === undefined ? node.children.map((child, index) => render(child, key + '-' + index)) : wrapTeachingText(text, Number(attrs['data-width']), Number(attrs['font-size'])).map((line, index) => <tspan key={index} x={attrs.x} dy={index ? Number(attrs['font-size']) * 1.6 : 0}>{line}</tspan>);
    return createElement(node.tag, properties, ...children);
  };

  return <figure tabIndex={0} className="teaching-diagram focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring" aria-label={diagram.title} onKeyDown={event => {
    if (event.target instanceof HTMLElement && event.target.closest('input,textarea,select')) return;
    if (event.target === stage.current && stage.current.scrollWidth > stage.current.clientWidth) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || window.getSelection()?.toString()) return;
    if (event.key === 'ArrowRight' && !whole && !predictionHidden && step < diagram.steps.length) { event.preventDefault(); move(step + 1); }
    if (event.key === 'ArrowLeft' && (whole || step > 1)) { event.preventDefault(); move(whole ? diagram.steps.length : step - 1); }
  }}>
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="min-w-0 break-words font-medium">{diagram.title}</h3><span className="text-xs text-dim">{kindLabels[diagram.kind]}图 · {whole ? '全貌' : step + ' / ' + diagram.steps.length}</span></div>
    <p className="teaching-pan-hint text-xs text-dim">可横向滑动查看完整画面；点选对象后可追问。</p>
    <div className="teaching-navigation" aria-label="图解浏览"><Button type="button" size="sm" variant="outline" className="min-h-11" disabled={step === 1 && !whole} onClick={() => move(whole ? diagram.steps.length : step - 1)}><ArrowLeft size={14} />上一步</Button><Button type="button" size="sm" variant="ghost" className="min-h-11" aria-pressed={whole} onClick={() => { navigated.current = true; setWhole(value => !value); setSelected(null); }}><Layers size={14} />{whole ? '回到分步' : '看全图'}</Button><Button type="button" size="sm" variant="outline" className="min-h-11" disabled={whole || step === diagram.steps.length || predictionHidden} onClick={() => move(step + 1)}>下一步<ArrowRight size={14} /></Button></div>
    <div ref={stage} className="teaching-stage" tabIndex={0} role="region" aria-label="图解画布，可横向滚动">{render(picture, 'root')}</div>
    {predictionHidden ? <div className="teaching-caption" aria-live="polite"><p className="font-medium">{current.prediction!.question}</p><Button type="button" variant="outline" size="sm" className="mt-3 min-h-11" onClick={() => { navigated.current = true; setRevealed(values => [...values, step]); }}>看看结果与原因</Button></div> : <figcaption className="teaching-caption" aria-live="polite"><span className="font-medium">{whole ? '完整图解' : current.title}</span>{!whole && current.prediction && <p className="mt-2">{current.prediction.answer}</p>}</figcaption>}
    {active && <div className="teaching-selection"><div className="min-w-0 flex-1"><p className="font-medium">{active.label}{marks[active.id] && <span className="ml-2 text-sm">{markLabels[marks[active.id]!]}</span>}</p>{'description' in active && <p className="mt-1">{active.description}</p>}</div>{onAsk && <Button type="button" size="sm" variant="outline" className="min-h-11 shrink-0" disabled={pending} onClick={() => onAsk('description' in active ? active.label + '：' + active.description : active.label, active.id, visibleStep)}><MessageCircleQuestion size={14} />问这一处</Button>}</div>}
    <details className="text-sm"><summary className="min-h-11 cursor-pointer py-3">文字版图解与对象</summary><ol className="space-y-3">{diagram.steps.slice(0, shownStep).map((item, index) => <li key={index}><strong>{item.title}</strong><p className="mt-1 leading-relaxed">{item.explanation}</p></li>)}</ol><div className="mt-3 flex flex-wrap gap-2">{elements.filter(item => item.step <= shownStep).map(item => <button type="button" key={item.id} className="teaching-object-button" aria-pressed={selected === item.id} onClick={() => select(item.id)}>{item.label}{marks[item.id] && <small className="ml-2">{markLabels[marks[item.id]!]}</small>}</button>)}</div></details>
  </figure>;
}
