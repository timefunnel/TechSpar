import { useEffect, useState, useSyncExternalStore } from "react";
import { Clock3, Pause, Play } from "lucide-react";
import { formatTime, timingStats, type InterviewClock } from "../lib/interview-clock";
import { Button } from "./ui/button";

export function TimeControls({ clock, locked = false }: { clock: InterviewClock; locked?: boolean }) {
  const [ms, setMs] = useState(() => clock.elapsed);
  const paused = useSyncExternalStore(clock.subscribe, () => clock.paused);
  const mode = useSyncExternalStore(clock.subscribe, () => clock.mode);
  const error = useSyncExternalStore(clock.subscribe, () => clock.error);
  useEffect(() => {
    const refresh = () => setMs(clock.elapsed);
    const unsubscribe = clock.subscribe(refresh);
    const timer = window.setInterval(refresh, 500);
    return () => { unsubscribe(); window.clearInterval(timer); };
  }, [clock]);
  const left = clock.minutes * 60000 - ms;
  const hidden = mode === "hidden";
  const remaining = mode === "remaining";
  const hint = hidden ? "显示已用时间" : remaining || !clock.minutes ? "隐藏计时" : "显示剩余时间";
  const approaching = !!clock.minutes && left <= 180000;
  return (
    <div className="flex flex-wrap items-center gap-x-1 text-xs">
      <button type="button" onClick={() => clock.cycleDisplay()} title={hint} aria-label={hint}
        className="flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-dim hover:bg-hover hover:text-text">
        <Clock3 size={14} />
        {!hidden && <>
          <span>{remaining ? left < 0 ? "已超出" : "剩余" : "已用"}</span>
          <span className="font-mono text-[13px] tabular-nums text-text">{formatTime(remaining ? left : ms)}</span>
        </>}
      </button>
      <Button type="button" size="sm" variant={paused ? "secondary" : "ghost"} disabled={locked}
        onClick={() => clock.setPaused(!paused)} aria-label={paused ? "继续面试" : "暂停面试"}>
        {paused ? <><Play />继续</> : <><Pause />暂停</>}
      </Button>
      {!hidden && approaching && !paused && !locked && <span className="text-dim">{left < 0 ? "可以继续说完" : "即将收尾"}</span>}
      {error && <span role="alert" className="basis-full text-red">{error}</span>}
    </div>
  );
}

function reviewTime(ms: number) {
  return ms > 0 && ms < 1000 ? "不足 1 秒" : formatTime(ms);
}

export function TimingReview({ timing }: { timing: unknown }) {
  const stats = timingStats(timing);
  const speech = stats.candidate + stats.interviewer;
  const share = speech ? Math.round(stats.candidate / speech * 100) : 0;
  return (
    <section aria-label="面试用时" className="mb-6 rounded-2xl border border-border bg-card px-5 py-5 sm:px-7">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold">面试用时 <span className="ml-2 font-mono tabular-nums">{reviewTime(stats.total)}</span></h2>
        <span className="text-xs text-dim">{stats.minutes ? "预计 " + stats.minutes + " 分钟" : "不限时"}</span>
      </div>
      <div className="mt-1 text-[13px] text-dim">
        {stats.answers} 次回答{stats.average !== null && " · 平均每次 " + reviewTime(stats.average) + "（含思考）"}
      </div>
      <div className="mt-4 space-y-2">
        {Array.from(stats.phases, ([name, ms]) => (
          <div key={name} className="flex items-center gap-3 text-[13px]">
            <span className="w-20">{name}</span>
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-hover">
              <div className="h-full rounded-full bg-primary" style={{ width: (100 * ms / stats.total) + "%" }} />
            </div>
            <span className="font-mono text-xs tabular-nums">{reviewTime(ms)}</span>
          </div>
        ))}
      </div>
      {speech > 0 && (
        <div className="mt-5 border-t border-border pt-4">
          <div className="flex justify-between gap-3 text-[13px]">
            <span>你 · {share}%</span><span>面试官 · {100 - share}%</span>
          </div>
          <div className="mt-2 flex h-1.5 overflow-hidden rounded-full bg-primary">
            <div className="bg-teal" style={{ width: share + "%" }} />
          </div>
          <p className="mt-2 text-xs text-dim">发言占比按沉浸面试中的人声检测和提问播放时间估算。</p>
        </div>
      )}
      <p className="mt-3 text-xs leading-5 text-dim">有效用时不含暂停、断线和等待面试官生成回复的时间。</p>
    </section>
  );
}
