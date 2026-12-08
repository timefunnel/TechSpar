import { useCallback, useContext, useEffect, useRef, useState } from "react";
import {
  Brain,
  Loader2,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Send,
  Sparkles,
} from "lucide-react";

import useCopilotStream from "../../hooks/useCopilotStream";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";

import { getCopilotSession } from "@/api/copilot";
import CopilotPanel from "./CopilotPanel";
import AuthContext from "@/contexts/AuthContextBase";
import { readSession } from "@/lib/authSession";

export default function RealtimePhase({ prepId, sessionId: providedSessionId, onBack }) {
  const auth = useContext(AuthContext), account = typeof auth?.user?.id === "string" ? auth.user.id : readSession()?.user.id;
  const [originAccount] = useState(account);
  const [sessionId] = useState(() => providedSessionId || crypto.randomUUID());
  const [conversation, setConversation] = useState([]);
  const [manualInput, setManualInput] = useState("");
  const [currentUpdate, setCurrentUpdate] = useState(null);
  const [riskAlert, setRiskAlert] = useState(null);
  const [streamingAnswer, setStreamingAnswer] = useState("");
  const [answerLoading, setAnswerLoading] = useState(false);
  const [answerStreaming, setAnswerStreaming] = useState(false);
  const [hrProfile, setHrProfile] = useState(null);
  const [monitorData, setMonitorData] = useState(null);
  const [perfMetrics, setPerfMetrics] = useState(null);
  const [inputRole, setInputRole] = useState("hr");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [progressMsg, setProgressMsg] = useState("连接中...");
  const [started, setStarted] = useState(false);
  const [microphoneId, setMicrophoneId] = useState("");
  const [microphones, setMicrophones] = useState([]);
  const chatEndRef = useRef(null);
  const historyRequest = useRef(null), lastStart = useRef(null);
  const retrySubmitting = useRef(false);
  const [retryBusy, setRetryBusy] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const restoreHistory = useCallback(async (msg) => {
    historyRequest.current?.abort();
    const controller = new AbortController(); historyRequest.current = controller; lastStart.current = msg;
    setStarted(false); setHistoryError(""); setProgressMsg("正在恢复已保存会话…");
    try {
      const saved = await getCopilotSession(sessionId, controller.signal);
      if (controller.signal.aborted || readSession()?.user.id !== originAccount) return;
      if (saved.prep_id !== prepId || saved.read_only || (saved.conversation.at(-1)?.message_id ?? null) !== msg.head_message_id) throw new Error("会话输入已变化，请重新读取历史后确认");
      setConversation(saved.conversation.map(turn => ({ ...turn, confirmed: true })));
      setHrProfile(saved.outputs.filter(output => output.kind === "hr_profile").at(-1)?.data ?? null);
      setMonitorData(saved.outputs.filter(output => output.kind === "monitor").at(-1)?.data ?? null);
      const target = saved.conversation.filter(turn => turn.role === "hr").at(-1)?.message_id;
      const answers = saved.outputs.filter(output => output.kind === "answer" && output.input_message_id === target);
      setStreamingAnswer(answers.length === 1 ? answers[0].text : ""); setAnswerLoading(false); setAnswerStreaming(false); setPerfMetrics(null);
      setStarted(true); setProgressMsg(answers.length > 1 ? "原问题有多份已保存回答，请在会话历史中查看材料" : answers.length ? "已恢复保存的回答" : "");
    } catch (error) { if (!controller.signal.aborted) { setHistoryError(error.message); setProgressMsg(""); } }
  }, [sessionId, originAccount, prepId]);
  useEffect(() => () => historyRequest.current?.abort(), []);

  const handleUpdate = useCallback((msg, input) => {
    switch (msg.type) {
      case "input_saved":
        if (msg.role === "hr") setAnswerLoading(true);
        setConversation((prev) => {
          const exists = prev.some(turn => turn.message_id === msg.message_id);
          return exists ? prev.map(turn => turn.message_id === msg.message_id ? { ...turn, confirmed: true } : turn)
            : input ? [...prev, { role: msg.role, text: input.text, message_id: msg.message_id, confirmed: true }] : prev;
        });
        if (input) setManualInput("");
        break;
      case "answer_restored":
        setStreamingAnswer(msg.text); setAnswerLoading(false); setAnswerStreaming(false); setPerfMetrics(null); setProgressMsg("已恢复保存的回答");
        break;
      case "copilot_update":
        setCurrentUpdate(msg);
        setStreamingAnswer("");
        setAnswerLoading(true);
        setAnswerStreaming(false);
        setPerfMetrics(null);
        break;
      case "answer_chunk":
        setStreamingAnswer((prev) => prev + (msg.text || ""));
        setAnswerLoading(false);
        setAnswerStreaming(true);
        break;
      case "answer_meta":
        setPerfMetrics((prev) => ({ ...prev, warming: false, firstTokenMs: msg.first_token_ms }));
        break;
      case "answer_done":
        setAnswerLoading(false);
        setAnswerStreaming(false);
        setPerfMetrics((prev) => ({ ...prev, warming: false, totalMs: msg.total_ms, chunkCount: msg.chunk_count }));
        break;
      case "hr_profile_update":
        setHrProfile(msg);
        break;
      case "monitor_update":
        setMonitorData(msg);
        break;
      case "risk_alert":
        setRiskAlert(msg);
        break;
      case "progress":
        setProgressMsg(msg.message);
        break;
      case "started":
        if (msg.protocol_version === 1) void restoreHistory(msg);
        else { setStarted(false); setProgressMsg("服务端尚未支持发言确认，请更新后重新进入"); }
        setPerfMetrics(null);
        break;
      case "asr_final":
        if (msg.text) {
          const role = msg.role === "candidate" ? "candidate" : "hr";
          setConversation((prev) => [...prev, { role, text: msg.text, message_id: msg.message_id, confirmed: msg.message_id ? false : undefined }]);
        }
        break;
      case "error":
        setAnswerLoading(false);
        setAnswerStreaming(false);
        setProgressMsg(msg.message);
        break;
    }
  }, [restoreHistory]);

  const {
    connected,
    listening,
    starting,
    audioReady,
    audioError,
    pendingInput,
    confirmPendingInput,
    pendingAnswer, pendingAnswerStatus, answerRetryReady, sendAnswerRetry, confirmPendingAnswer, acknowledgeFailedAnswer,
    levels,
    asrText,
    connect,
    startListening,
    stopListening,
    sendManualText,
    sendCandidateResponse,
    disconnect,
  } = useCopilotStream({ prepId, onUpdate: handleUpdate });

  useEffect(() => { if (account !== originAccount) { historyRequest.current?.abort(); queueMicrotask(disconnect); } }, [account, originAccount, disconnect]);

  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        if (!cancelled) setMicrophones(devices.filter((device) => device.kind === "audioinput"));
      } catch { /* The default microphone remains selectable before permission. */ }
    };
    void refresh();
    navigator.mediaDevices.addEventListener("devicechange", refresh);
    return () => { cancelled = true; navigator.mediaDevices.removeEventListener("devicechange", refresh); };
  }, [listening]);

  useEffect(() => {
    connect(sessionId);
  }, [connect, sessionId]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [conversation, currentUpdate]);

  useEffect(() => {
    const onChange = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) {
      document.exitFullscreen();
    } else {
      document.documentElement.requestFullscreen();
    }
  };

  const handleManualSend = () => {
    const text = manualInput.trim();
    if (!text) return;

    try { if (inputRole === "hr") sendManualText(text); else sendCandidateResponse(text); }
    catch (error) { setProgressMsg(error.message); }
  };

  const handleKeyDown = (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      handleManualSend();
    }
  };

  if (account !== originAccount) return <div className="p-6"><p role="alert" className="mb-4">账户已变化，原发言和会话保留在原账户。请重新进入。</p><Button onClick={onBack}>返回列表</Button></div>;

  const handleAnswerRetry = async (replaceFailed = false) => {
    if (retrySubmitting.current) return;
    const target = pendingAnswer?.input_message_id ?? conversation.at(-1)?.message_id;
    if (!target) return;
    retrySubmitting.current = true; setRetryBusy(true);
    try {
      const saved = await getCopilotSession(sessionId);
      if (readSession()?.user.id !== originAccount) throw new Error("账户已变化，原问题保留");
      if (saved.read_only || !saved.source_revision || saved.conversation.at(-1)?.message_id !== target || saved.conversation.at(-1)?.role !== "hr") throw new Error("会话原问题或顺序已变化，请先查看历史");
      if (replaceFailed) acknowledgeFailedAnswer();
      sendAnswerRetry(target, saved.source_revision); setStreamingAnswer(""); setAnswerLoading(true); setAnswerStreaming(false); setProgressMsg("正在生成新的参考回答…");
    } catch (error) { setProgressMsg(error.message); }
    finally { retrySubmitting.current = false; setRetryBusy(false); }
  };
  const handleEnd = () => {
    disconnect();
    onBack();
  };

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden">
      <div className="flex items-center justify-between px-5 py-3 border-b border-border shrink-0 bg-card/50">
        <div className="flex items-center gap-3">
          <Brain size={20} className="text-primary" />
          <span className="font-semibold text-sm">面试 Copilot</span>
          <Badge variant={connected ? "green" : "destructive"} className={cn("text-xs", connected && "copilot-connected-pulse")}>
            <span className={cn("inline-block w-1.5 h-1.5 rounded-full mr-1.5", connected ? "bg-green copilot-breathe" : "bg-red")} />
            {connected ? "已连接" : "未连接"}
          </Badge>
          {perfMetrics && (
            <div className="flex items-center gap-1.5 text-[11px] text-dim/70 tabular-nums ml-2 bg-card/80 border border-border/50 rounded-full px-2.5 py-1">
              {perfMetrics.warming ? (
                <>
                  <Loader2 size={10} className="animate-spin text-primary/50" />
                  <span>LLM 测速中...</span>
                </>
              ) : (
                <>
                  <Sparkles size={10} className="text-primary/50" />
                  <span>{(perfMetrics.firstTokenMs / 1000).toFixed(1)}s 首token</span>
                  {perfMetrics.totalMs > 0 && (
                    <>
                      <span className="text-border">·</span>
                      <span>{(perfMetrics.totalMs / 1000).toFixed(1)}s 总耗时</span>
                    </>
                  )}
                </>
              )}
            </div>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant={listening ? "destructive" : "outline"}
            className="rounded-2xl"
            onClick={listening || starting ? stopListening : () => startListening(microphoneId)}
            disabled={!connected || !started || !audioReady}
          >
            {listening ? <MicOff size={14} className="mr-1.5" /> : <Mic size={14} className="mr-1.5" />}
            {starting ? "取消授权" : listening ? "停止采集" : "开始双路采集"}
          </Button>
          <Button size="icon" variant="ghost" className="rounded-2xl h-9 w-9" onClick={toggleFullscreen}>
            {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </Button>
          <Button size="sm" variant="ghost" className="rounded-2xl" onClick={handleEnd}>
            结束面试
          </Button>
        </div>
      </div>

      <div className="px-5 py-3 border-b border-border space-y-3 shrink-0">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <label htmlFor="copilot-microphone">你的麦克风</label>
          <select id="copilot-microphone" className="rounded-xl border border-border bg-background px-3 py-2" value={microphoneId} disabled={listening || starting} onChange={(event) => setMicrophoneId(event.target.value)}>
            <option value="">系统默认麦克风</option>
            {microphones.filter((device) => device.deviceId && device.deviceId !== "default").map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `麦克风 ${index + 1}`}</option>)}
          </select>
          <span className="text-xs text-dim">对方声音来自电脑播放的会议音频。建议戴耳机，并关闭音乐和通知声音。</span>
        </div>
        <div className="grid grid-cols-2 gap-4">
          {[['microphone', '自己 · 麦克风'], ['system', '对方 · 系统音频']].map(([source, label]) => (
            <div key={source} className="rounded-xl border border-border px-3 py-2 text-xs">
              <div className="flex justify-between gap-2"><span>{label}</span><span className="text-dim">{!listening ? '未采集' : levels[source].active ? '收到声音' : levels[source].heard ? '当前安静' : '尚未检测到声音'}</span></div>
              <meter className="mt-2 h-2 w-full" min="0" max="1" value={Math.min(1, levels[source].rms * 5)} aria-label={`${label}音量`} />
            </div>
          ))}
        </div>
        {listening && (!levels.system.heard || !levels.microphone.heard) && <p className="text-xs text-dim">请说一句话，并让会议播放声音，确认两路都有音量。若对方一路始终无声，请检查系统音频授权。</p>}
        {audioError && <div role="alert" className="text-sm text-red">{audioError}</div>}
        {!connected && <Button size="sm" variant="outline" onClick={() => connect(sessionId)}>重新连接</Button>}
        {audioError && <div className="flex gap-3 text-xs"><button onClick={() => window.techsparDesktop?.openAudioSettings?.('microphone')}>打开麦克风设置</button><button onClick={() => window.techsparDesktop?.openAudioSettings?.('system')}>打开系统音频设置</button></div>}
      </div>

      {historyError && <div role="alert" className="px-5 py-3 border-b border-border space-y-2"><p className="text-sm text-red">{historyError}</p><Button variant="outline" size="sm" onClick={() => { if (lastStart.current) void restoreHistory(lastStart.current); }}>重读历史</Button></div>}
      {progressMsg && (
        <div className="px-5 py-2.5 bg-gradient-to-r from-primary/8 to-primary/3 border-b border-primary/10 text-sm text-primary flex items-center gap-2 shrink-0">
          {answerLoading && <Loader2 size={14} className="animate-spin" />} {progressMsg}
        </div>
      )}

      <div className="flex-1 flex overflow-hidden">
        <div className="flex-1 flex flex-col border-r border-border min-w-0">
          {(asrText.hr || asrText.candidate) && (
            <div className="px-5 py-2.5 bg-card/50 border-b border-border/50 text-sm text-dim shrink-0">
              {asrText.hr && <p>对方：{asrText.hr}</p>}
              {asrText.candidate && <p>自己：{asrText.candidate}</p>}
            </div>
          )}

          <div className="px-5 py-3 border-b border-border/40 bg-background/40 backdrop-blur-md shrink-0 grid grid-cols-2 gap-3 shadow-[0_1px_15px_rgba(0,0,0,0.02)] z-10">
            <div className="min-w-0 rounded-xl border border-border/50 bg-card/65 px-4 py-2.5 shadow-sm">
              <div className="flex items-center gap-2 mb-1">
                <span className={cn("inline-block w-2 h-2 rounded-full shrink-0", monitorData?.phase ? "bg-cyan-500 animate-pulse shadow-[0_0_8px_rgba(6,182,212,0.8)]" : "bg-dim/30")} />
                <span className="font-bold text-text uppercase tracking-[0.16em] text-[11px]">
                  {monitorData?.phase || "监听引擎"}
                </span>
              </div>
              <p className={cn("text-[12.5px] leading-[1.55] line-clamp-2", monitorData?.strategy_tip ? "text-cyan-400/95 font-medium" : "text-dim/40")}>
                {monitorData?.strategy_tip || "等待对话启动分析..."}
              </p>
            </div>

            <div className="min-w-0 rounded-xl border border-border/50 bg-card/65 px-4 py-2.5 shadow-sm">
              <div className="flex items-center gap-2 mb-1">
                <span className={cn("inline-block w-2 h-2 rounded-full shrink-0", hrProfile ? "bg-violet-500 animate-pulse shadow-[0_0_8px_rgba(139,92,246,0.8)]" : "bg-dim/30")} />
                <span className="font-bold text-text uppercase tracking-[0.16em] text-[11px]">HR 行为基线</span>
              </div>
              <p className={cn("text-[12.5px] leading-[1.55] line-clamp-2", hrProfile ? "text-violet-400/95 font-medium" : "text-dim/40")}>
                {hrProfile ? `${hrProfile.style} · ${hrProfile.advice}` : "数据采集中 (0/3 轮)"}
              </p>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3 relative bg-card/10">
            {conversation.length === 0 && started && (
              <div className="flex flex-col items-center justify-center h-full text-dim text-sm relative">
                <div className="absolute inset-0 flex items-center justify-center pointer-events-none opacity-20 dark:opacity-30">
                  <div className="w-[120px] h-[120px] rounded-full border border-primary/20 animate-ping" style={{ animationDuration: "3s" }} />
                  <div className="absolute w-[240px] h-[240px] rounded-full border border-primary/10 animate-ping" style={{ animationDuration: "4s" }} />
                </div>

                <div className="relative mb-6 z-10 flex items-center justify-center w-16 h-16 rounded-full bg-primary/10 text-primary shadow-[0_0_20px_rgba(var(--primary-rgb),0.15)]">
                  <Mic size={28} className="animate-pulse" />
                </div>
                <p className="font-medium tracking-widest uppercase text-[12px] z-10 text-text/80">AI Copilot 雷达已开启</p>
                <p className="text-[12px] text-dim/50 mt-1.5 z-10">开始录音或在下方手动输入 HR 的开场白...</p>
              </div>
            )}
            {conversation.length === 0 && !started && (
              <div className="flex flex-col items-center justify-center h-full">
                <Loader2 size={28} className="animate-spin text-primary/30 mb-3" />
                <p className="text-sm text-dim/50 uppercase tracking-widest text-[10px] font-bold">Initializing Engine...</p>
              </div>
            )}
            {conversation.map((msg, index) => (
              <div
                key={index}
                className={cn(
                  "text-sm rounded-2xl px-4 py-3 max-w-[85%] shadow-sm",
                  msg.role === "hr" ? "bg-background border border-border/60" : "bg-primary/15 ml-auto border border-primary/10"
                )}
              >
                <span className="text-[10px] uppercase tracking-widest text-dim/70 font-bold block mb-1">
                  {msg.role === "hr" ? "HR" : "You"}
                </span>
                <span className="leading-relaxed">{msg.text}</span>
                {msg.confirmed === false && <span className="block mt-1 text-xs text-dim">输入尚未确认保存</span>}
              </div>
            ))}
            <div ref={chatEndRef} />
          </div>

          {pendingAnswer && <div className="px-5 py-3 border-t border-border space-y-2">
            <p className="text-sm">上次回答生成尚未确认，原问题和请求已保留。</p>
            <p className="text-sm text-dim">{pendingAnswerStatus === "running" ? "原回答仍在执行，请稍后确认。" : pendingAnswerStatus === "unknown" ? "执行结果未知。重新生成可能再次产生模型费用，原材料保留。" : pendingAnswerStatus === "error" ? "原回答生成失败，已返回材料保留。" : pendingAnswerStatus === "not_registered" ? "原请求尚未登记。可以按当前原问题明确重试。" : "确认只读取原执行状态和已保存的回答。"}</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" disabled={!connected || !started || retryBusy} onClick={async () => { try { await confirmPendingAnswer(); } catch (error) { setProgressMsg(error.message); } }}>确认上次回答结果</Button>
              {["error", "unknown", "not_registered"].includes(pendingAnswerStatus) && <Button disabled={!connected || !started || !answerRetryReady || retryBusy} onClick={() => handleAnswerRetry(true)}>基于原问题重新生成（调用 AI）</Button>}
            </div>
          </div>}
          {!pendingAnswer && !pendingInput && conversation.at(-1)?.role === "hr" && answerRetryReady && <div className="px-5 py-3 border-t border-border">
            <Button variant="outline" disabled={!connected || !started || answerLoading || answerStreaming || retryBusy} onClick={() => handleAnswerRetry()}>重新生成参考回答（调用 AI）</Button>
          </div>}
          {pendingInput && (
            <div className="px-5 py-3 border-t border-border space-y-2">
              <p className="text-sm">上次发言尚未确认，原输入已保留。</p>
              <Button disabled={!connected || !started} onClick={() => { try { confirmPendingInput(); } catch (error) { setProgressMsg(error.message); } }}>确认上次发送</Button>
            </div>
          )}
          <div className="px-5 py-4 border-t border-border shrink-0 flex gap-3 bg-card/20 md:px-6">
              <Button
                size="sm"
                variant={inputRole === "hr" ? "outline" : "secondary"}
                className="rounded-xl h-[46px] px-3 shrink-0 text-xs font-semibold min-w-[56px] shadow-sm transition-all"
                onClick={() => setInputRole(inputRole === "hr" ? "candidate" : "hr")}
                disabled={!connected || !started || !!pendingInput || !!pendingAnswer}
              >
                {inputRole === "hr" ? "HR" : "You"}
              </Button>
            <Input
              className="h-[46px] rounded-xl border-border/80 bg-background shadow-sm px-4 focus-visible:bg-card/50"
              placeholder={inputRole === "hr" ? "手动输入 HR 的问题..." : "记录你的回答..."}
              value={pendingInput?.text ?? manualInput}
              onChange={(event) => setManualInput(event.target.value)}
              onKeyDown={handleKeyDown}
              disabled={!connected || !started || !!pendingInput || !!pendingAnswer}
            />
            <Button
              size="icon"
              className="rounded-xl h-[46px] w-[46px] shrink-0 shadow-sm"
              onClick={handleManualSend}
              aria-label="发送发言"
              disabled={!manualInput.trim() || !started || !connected || !!pendingInput || !!pendingAnswer}
            >
              <Send size={16} />
            </Button>
          </div>
        </div>

        <div className="w-[340px] xl:w-[420px] shrink-0 overflow-y-auto bg-card/[0.03] border-l border-border/50">
          <CopilotPanel
            update={currentUpdate}
            riskAlert={riskAlert}
            streamingAnswer={streamingAnswer}
            answerLoading={answerLoading}
            answerStreaming={answerStreaming}
            monitorData={monitorData}
          />
        </div>
      </div>
    </div>
  );
}
