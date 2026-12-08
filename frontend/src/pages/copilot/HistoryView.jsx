import { useEffect, useState } from "react";
import { getCopilotSession } from "@/api/copilot";
import { Button } from "@/components/ui/button";
import { isDesktopApp } from "@/lib/desktop";
import SavedMaterials from "./SavedMaterials";
import { PAGE_CLASS, formatTime } from "./shared";

export default function HistoryView({ sessionId, onBack, onContinue }) {
  const [saved, setSaved] = useState(null), [error, setError] = useState(""), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    getCopilotSession(sessionId, controller.signal).then(value => { if (!controller.signal.aborted) { setSaved(value); setError(""); } })
      .catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [sessionId, attempt]);
  return <div className={PAGE_CLASS}>
    <Button variant="ghost" className="mb-5" onClick={onBack}>返回准备详情</Button>
    <div className="flex flex-wrap items-start justify-between gap-4 mb-6">
      <div><h1 className="text-2xl font-semibold">已保存的面试会话</h1><p className="mt-2 text-sm text-dim">{saved ? `${formatTime(saved.updated_at)} · ${saved.turn_count} 次提问` : error ? "读取失败，原材料保留。" : "正在读取原输入与成果…"}</p></div>
      {saved && !saved.read_only && isDesktopApp() && <Button onClick={() => onContinue(saved.prep_id, saved.session_id)}>在本机继续会话</Button>}
    </div>
    {error && <div role="alert" className="mb-5 space-y-3"><p className="text-sm text-red">{error}</p><Button variant="outline" onClick={() => setAttempt(value => value + 1)}>重新读取</Button></div>}
    {saved?.read_only && <p className="mb-5 text-sm text-dim">来自其他设备 · 只读。原会话的输入和完整成果保留，请在原设备继续实时会话。</p>}
    {saved && saved.conversation.length === 0 && <p className="text-dim">会话已建立，尚无保存的发言。</p>}
    <ol className="space-y-7">
      {saved?.conversation.map(turn => <li key={turn.message_id} className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-3 mb-2"><span className="font-semibold">{turn.role === "hr" ? "面试官" : "我的回答"}</span><time className="text-xs text-dim">{formatTime(turn.at)}</time></div>
        <p className="whitespace-pre-wrap break-words text-sm leading-7">{turn.text}</p>
        <div className="space-y-4 mt-4">
          {saved.outputs.filter(output => output.input_message_id === turn.message_id).map(output => <div key={output.output_id} className="min-w-0 space-y-3">
            <h2 className="text-sm font-semibold">{output.kind === "answer" ? "已保存的参考回答" : output.kind === "monitor" ? "已保存的面试分析" : "已保存的面试官分析"}</h2>
            <pre className="whitespace-pre-wrap break-words text-sm leading-7 font-sans">{output.kind === "answer" ? output.text : JSON.stringify(output.data, null, 2)}</pre>
            {output.input_manifest && output.raw_model_output !== undefined ? <SavedMaterials value={output} filename={`copilot-output-${output.output_id}.json`} /> : <p className="text-xs text-dim">旧成果未保存完整模型请求与原文。</p>}
          </div>)}
          {turn.role === "hr" && !saved.outputs.some(output => output.input_message_id === turn.message_id && output.kind === "answer") && <p className="text-sm text-dim">原问题已保存，尚无已确认的完整回答。</p>}
        </div>
      </li>)}
    </ol>
  </div>;
}
