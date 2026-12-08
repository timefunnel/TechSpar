import { useEffect, useState } from "react";
import { listCopilotSessions } from "@/api/copilot";
import { Button } from "@/components/ui/button";
import { formatTime } from "./shared";

export default function SavedSessions({ prepId, onSelect }) {
  const [items, setItems] = useState([]), [error, setError] = useState(""), [loading, setLoading] = useState(true), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    listCopilotSessions(prepId, controller.signal).then(value => { if (!controller.signal.aborted) { setItems(value); setError(""); } })
      .catch(error => { if (!controller.signal.aborted) setError(error.message); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [prepId, attempt]);
  return <section className="space-y-3 min-w-0">
    <h3 className="text-lg font-semibold">已保存的面试会话</h3>
    {loading ? <p className="text-sm text-dim">正在读取会话…</p> : error ? <div role="alert"><p className="text-sm text-red mb-2">{error}</p><Button variant="outline" onClick={() => { setLoading(true); setAttempt(value => value + 1); }}>重新读取</Button></div>
      : items.length === 0 ? <p className="text-sm text-dim">还没有已保存的会话。</p> : <ul className="divide-y divide-border">
        {items.map(item => <li key={item.session_id} className="py-3 flex items-center justify-between gap-3">
          <div className="min-w-0 text-sm"><p>{formatTime(item.updated_at)} · {item.turn_count} 次提问</p><p className="text-dim mt-1">{item.read_only ? "来自其他设备 · 只读" : "本机保存"}</p></div>
          <Button variant="outline" size="sm" className="shrink-0" onClick={() => onSelect(item.session_id)}>查看会话</Button>
        </li>)}
      </ul>}
  </section>;
}
