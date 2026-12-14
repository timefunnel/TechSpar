import { useEffect, useRef, useState } from 'react';
import type { Editor } from '@tiptap/react';
import { closeHistory } from '@tiptap/pm/history';
import { Loader2, Wand2 } from 'lucide-react';
import { optimizeResume } from '../../api/resumeAdvice';
import { HandledApiError } from '../../api/client';
import { getResumeAccount, subscribeResumeAccount } from '../store/resumeAccount';
import { useResumeStore } from '../store/useResumeStore';
import { Button } from '../ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';

function capture(editor: Editor) {
  const account = getResumeAccount();
  const id = useResumeStore.getState().activeResumeId;
  if (!account || !id) throw new Error('请先登录并打开简历');
  const { doc, selection } = editor.state;
  const { $from, $to, empty } = selection;
  if (!$from.sameParent($to) || !$from.parent.isTextblock) throw new Error('请只选择一段中的文字');
  let from = empty ? $from.start() : selection.from;
  let to = empty ? $from.end() : selection.to;
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isInline || node.isText) return;
    if (!empty) throw new Error('请只选择同一段连续的文字');
    if (pos < selection.from) from = pos + node.nodeSize;
    else to = Math.min(to, pos);
  });
  const raw = doc.textBetween(from, to);
  const text = raw.trim();
  if (!text) throw new Error('请先选中文字或将光标放入需要润色的段落');
  if (/[\r\n]/.test(text)) throw new Error('请只选择一段中的文字');
  const start = from + raw.indexOf(text);
  return { account, id, doc, from: start, to: start + text.length, text, label: empty ? '当前段落' : '选中文字' };
}

export default function PolishSelection({ editor }: { editor: Editor }) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<ReturnType<typeof capture> | null>(null);
  const [after, setAfter] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const close = () => {
    controller.current?.abort(); controller.current = null; setBusy(false);
    setOpen(false); setSource(null); setAfter(null); setReason(''); setError('');
  };
  useEffect(() => {
    const account = getResumeAccount();
    const unsubscribe = subscribeResumeAccount(next => { if (next !== account) close(); });
    return () => { unsubscribe(); controller.current?.abort(); };
  }, []);
  const valid = (snapshot: ReturnType<typeof capture>) => {
    if (editor.isDestroyed || editor.state.doc !== snapshot.doc || getResumeAccount() !== snapshot.account ||
        useResumeStore.getState().activeResumeId !== snapshot.id) {
      throw new Error('账号或正文已变化，请重新选择文字');
    }
  };
  const polish = async () => {
    if (controller.current) return;
    const abort = new AbortController(); controller.current = abort;
    setOpen(true); setBusy(true); setError('');
    try {
      const snapshot = capture(editor);
      setSource(snapshot);
      const { text, label } = snapshot;
      const { optimization } = await optimizeResume({
        source: 'editor', resume_text: text, target_role: '', jd_text: '', fields: [{ id: 'selection', label, text }],
      }, abort.signal);
      if (abort.signal.aborted) return;
      valid(snapshot);
      const change = optimization.changes[0];
      setReason(change?.reason ?? optimization.summary);
      if (change) setAfter(change.after);
    } catch (err) {
      if (!abort.signal.aborted && !(err instanceof HandledApiError)) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (controller.current === abort) { controller.current = null; setBusy(false); }
    }
  };
  const replace = () => {
    if (!source || after === null) return;
    try {
      valid(source);
      const text = after.trim();
      if (!text || text === source.text || text.length > 12000 || /[\r\n]|<\/?[a-z][^>]*>/i.test(text)) throw new Error('请填写与原文不同的单段纯文本，最多 12000 字符');
      editor.view.dispatch(closeHistory(editor.state.tr).insertText(text, source.from, source.to));
      close();
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };
  return <>
    <Button type="button" size="sm" variant="outline" className="ml-1 h-8 gap-1.5 px-2 text-xs"
      title="只发送选中文字或当前段落，确认后替换" onMouseDown={event => event.preventDefault()} onClick={() => void polish()}>
      <Wand2 className="h-3.5 w-3.5" />AI 润色
    </Button>
    <Dialog open={open} onOpenChange={value => { if (!value) close(); }}>
      <DialogContent className="max-h-[85dvh] w-[calc(100%-1rem)] overflow-y-auto">
        <DialogHeader><DialogTitle>AI 润色</DialogTitle><DialogDescription>仅润色选中文字或当前段落。确认后直接替换编辑器中的原文，可撤销。</DialogDescription></DialogHeader>
        {source && <div className="space-y-2 text-sm"><p className="font-medium">{source.label}</p><p className="whitespace-pre-wrap break-words rounded bg-muted/40 p-3">{source.text}</p></div>}
        {busy && <p role="status" className="flex items-center gap-2 text-sm"><Loader2 className="h-4 w-4 animate-spin" />正在润色…</p>}
        {reason && <p className="text-sm text-muted-foreground">{reason}</p>}
        {source && after !== null && <label className="space-y-2 text-sm font-medium">润色后
          <textarea value={after} onChange={event => { setAfter(event.target.value); setError(''); }} className="min-h-28 w-full rounded-md border bg-background p-2 font-normal" />
        </label>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={close}>{busy ? '取消等待' : '取消'}</Button>
          {after !== null && <Button type="button" className="text-zinc-900" disabled={!after.trim() || after.trim() === source?.text} onClick={replace}>确认替换</Button>}
        </div>
      </DialogContent>
    </Dialog>
  </>;
}
