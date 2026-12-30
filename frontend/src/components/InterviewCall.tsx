import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AudioLines, Captions, Check, Keyboard, Mic, MicOff, PhoneOff, RotateCcw, Square } from "lucide-react";
import { interviewVoices } from "@techspar/contracts/events";
import { InterviewConversation, pauseDuration } from "../lib/interview-conversation";
import { spokenText } from "../lib/interview-audio";
import { cn } from "@/lib/utils";
import { TimeControls } from "./InterviewTiming";
import { Button } from "./ui/button";

function VoiceWave({ call }: { call: InterviewConversation }) {
  const wave = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!wave.current || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const bars = Array.from(wave.current.children) as HTMLElement[];
    const levels = bars.map(() => 0);
    const timer = window.setInterval(() => {
      levels.shift();
      levels.push(Math.min(1, Math.sqrt(call.level * 6)));
      for (let i = 0; i < bars.length; i++) {
        bars[i].style.height = 5 + levels[i] * 64 * Math.sin(Math.PI * (i + 1) / (bars.length + 1)) + "px";
      }
    }, 60);
    return () => window.clearInterval(timer);
  }, [call]);

  return (
    <div className="relative grid h-44 w-44 shrink-0 place-items-center rounded-full border border-current/15 bg-current/5 sm:h-52 sm:w-52" aria-hidden>
      <div className="absolute inset-3 rounded-full border border-current/15 bg-current/5" />
      <div className="absolute inset-6 rounded-full bg-card shadow-xl shadow-black/5" />
      <div ref={wave} className="relative flex h-20 items-center gap-[3px]">
        {Array.from({ length: 17 }, (_, i) => (
          <span key={i} className="w-1 rounded-full bg-current transition-[height] duration-100 motion-reduce:transition-none"
            style={{ height: 8 + 26 * Math.sin((i + 1) * Math.PI / 18) ** 2 * (1 - (i % 3) / 3) }} />
        ))}
      </div>
    </div>
  );
}

function LegacyElapsed() {
  const [start] = useState(Date.now);
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [start]);
  return <span className="font-mono text-xs tabular-nums text-dim">{String(Math.floor(seconds / 60)).padStart(2, "0")}:{String(seconds % 60).padStart(2, "0")}</span>;
}

export default function InterviewCall({ call, paused, role, onLeave, onEnd }: {
  call: InterviewConversation; paused: boolean; role?: string; onLeave(): void; onEnd(): void;
}) {
  const { captions, question, answer, partial, mic, playback, restoring, finalizing, confirmDraft, waiting, closing, remaining, pause, micError, audioError } =
    useSyncExternalStore(call.subscribe, call.snapshot);
  const transcript = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = transcript.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [answer, partial, question, captions]);
  const speaking = playback !== "idle";
  const active = mic === "live";
  const muted = mic === "muted";
  const audioLocked = paused || restoring || finalizing;
  const draft = answer + partial;
  const title = paused ? "面试已暂停" : restoring ? "正在恢复声音" : finalizing ? "正在确认最后一句" : closing ? "面试官正在收尾" : playback === "playing" ? "面试官正在提问" : playback === "preparing" ? "面试官准备开口" :
    waiting ? "面试官正在思考" : confirmDraft ? "请核对回答" : muted ? "麦克风已关闭" : !active ? "正在连接麦克风" :
      draft ? "正在听你回答" : "请开始回答";
  const hint = paused ? "已停止计时和收音，点击继续即可恢复" : restoring ? "恢复期间不计时、不收音" : finalizing ? "收到完整字幕后会自动提交，无需重复点击" : closing ? "播放完毕后将生成复盘" : speaking ? (active && playback === "playing" ? "持续说话或点击「打断」即可接话" : "可以点击「打断」提前回答") :
    waiting ? "正在根据你的回答准备追问" : confirmDraft ? "点击「回答完毕」提交，或切换文字修改" :
      muted ? "开麦后继续，或切换到文字交流" : !active ? "请允许使用麦克风" :
        remaining !== null ? remaining + " 秒后发送，继续说话可延长" :
          pause && draft && !Number.isFinite(pauseDuration(draft, pause)) ? "慢慢想，继续说话后再提交" :
          pause ? "停顿 " + pause + " 秒后自动发送" : "回答完成后点击「回答完毕」";
  const voice = interviewVoices[call.setup.options.voice].split(" · ")[0];
  const hearing = active && !speaking && !waiting && !finalizing;

  return (
    <div className="fixed inset-0 z-50 flex flex-col overflow-y-auto bg-bg text-text" role="dialog" aria-modal="true" aria-label="沉浸面试">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-4 sm:px-8">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <AudioLines size={20} className="shrink-0 text-primary" />
          <span className="truncate text-sm font-semibold">{role || "沉浸面试"}</span>
          {!call.clock && <LegacyElapsed />}
        </div>
        {call.clock && (
          <div className="order-last flex w-full justify-center sm:order-none sm:w-auto">
            <TimeControls clock={call.clock} locked={waiting || finalizing || closing} />
          </div>
        )}
        <div className="flex shrink-0 items-center gap-1 sm:gap-3">
          <Button variant={captions ? "secondary" : "ghost"} size="sm" aria-pressed={captions} onClick={() => call.toggleCaptions()}>
            <Captions />字幕
          </Button>
          <Button variant="ghost" size="sm" className="text-red hover:text-red" disabled={waiting || finalizing} onClick={onEnd}>
            <PhoneOff />结束面试
          </Button>
        </div>
      </header>
      <section className="mx-auto flex w-full max-w-2xl flex-1 flex-col items-center justify-center px-5 py-7 text-center sm:py-10">
        <div className={cn("relative flex justify-center transition-colors", hearing ? "text-teal" : "text-primary")}>
          <div className="pointer-events-none absolute -inset-14 rounded-full bg-current/10 blur-3xl" />
          <VoiceWave call={call} />
        </div>
        <div className="relative mt-6 text-[13px] text-dim">AI 面试官 · {voice}</div>
        <h1 role="status" className="relative mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">{title}</h1>
        <div className="mt-2 min-h-6 text-sm text-dim">{hint}</div>
        {captions && (
          <div ref={transcript} className="mt-5 max-h-[22dvh] w-full overflow-auto break-words rounded-xl border border-border/60 bg-card/70 px-5 py-4 text-left text-[15px] leading-7">
            {question && <p><span className="mr-2 text-xs font-semibold text-primary">{voice}</span>{spokenText(question)}</p>}
            {draft && <p className="mt-1.5"><span className="mr-2 text-xs font-semibold text-teal">你</span>{answer}<span className="text-dim">{partial}</span></p>}
            {!draft && !question && <p className="text-center text-sm text-dim">等待对话…</p>}
          </div>
        )}
        {(micError || audioError) && (
          <div role="alert" className="mt-4 text-sm leading-6 text-red">
            {Array.from(new Set([micError, audioError].filter(Boolean))).map(error => <p key={error}>{error}</p>)}
          </div>
        )}
      </section>
      <footer className="flex flex-col items-center gap-4 px-3 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:pb-10">
        <div className="flex w-full max-w-lg items-center justify-evenly gap-1 rounded-[24px] border border-border/75 bg-card px-1 py-3 shadow-lg shadow-black/5 sm:gap-4 sm:px-5">
          <button type="button" className="flex min-w-14 cursor-pointer flex-col items-center gap-2 rounded-xl p-1 text-xs text-dim hover:text-text"
            disabled={audioLocked || closing} onClick={() => muted ? call.unmute() : call.mute()}>
            {muted ? <MicOff size={20} className="text-red" /> : <Mic size={20} className="text-teal" />}
            {muted ? "开麦" : active ? "静音" : "取消开麦"}
          </button>
          <button type="button" className="flex min-w-14 cursor-pointer flex-col items-center gap-2 rounded-xl p-1 text-xs text-dim hover:text-text disabled:opacity-40"
            disabled={audioLocked || (!speaking && (waiting || !question))} onClick={() => speaking ? call.interrupt() : call.replay()}>
            {speaking ? <Square size={20} /> : <RotateCcw size={20} />}{speaking ? "打断" : "重播"}
          </button>
          <Button className="h-11 rounded-full px-4 font-semibold text-zinc-950 sm:px-6" disabled={audioLocked || waiting || closing || speaking || mic === "connecting" || !draft.trim()} onClick={() => call.send()}>
            <Check />{finalizing ? "确认中…" : "回答完毕"}
          </Button>
          <button type="button" className="flex min-w-14 cursor-pointer flex-col items-center gap-2 rounded-xl p-1 text-xs text-dim hover:text-text" onClick={onLeave}>
            <Keyboard size={20} />切换文字
          </button>
        </div>
        <label className="flex items-center gap-2 text-xs text-dim">回答提交
          <select className="cursor-pointer rounded-md border border-border bg-card px-2 py-1.5 text-text" disabled={finalizing} value={pause} onChange={event => call.setPause(Number(event.target.value))}>
            <option value={2}>停顿 2 秒</option><option value={3}>停顿 3 秒</option>
            <option value={5}>停顿 5 秒</option><option value={0}>手动提交</option>
          </select>
        </label>
      </footer>
    </div>
  );
}
