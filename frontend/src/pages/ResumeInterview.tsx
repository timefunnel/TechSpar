import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  ArrowUpRight,
  AudioLines,
  Square,
  Volume2,
  Briefcase,
  CheckCircle2,
  ChevronRight,
  Clock,
  FileText,
  History,
  Loader2,
  MessageCircle,
  Play,
  Sparkles,
} from "lucide-react";
import { interviewVoices, interviewTones, defaultInterviewMinutes, interviewMinutes, type InterviewMinutes, type InterviewSpeechOptions } from "@techspar/contracts/events";
import { defaultSpeech, openAudio, QuestionAudio, handoffVoice } from "../lib/interview-audio";
import { getHistory, getProfile, getResumeStatus, inferTargetRole, startInterview } from "../api/interview";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import useTaskStatus from "../hooks/useTaskStatus";

const DURATION_HINTS: Record<InterviewMinutes, string> = {
  15: "快速练习，聚焦核心技术和一个项目。",
  30: "日常模拟，兼顾基础和项目实践。",
  45: "标准面试，覆盖技术、项目和协作。",
  60: "深入面试，侧重系统设计和复杂决策。",
  0: "根据回答深度推进，不设时间上限。",
};

const INTERVIEW_STEPS = [
  { title: "自我介绍", desc: "建立候选人画像" },
  { title: "项目深挖", desc: "围绕真实经历动态追问" },
  { title: "能力考察", desc: "结合岗位要求探测边界" },
  { title: "总结反馈", desc: "生成评分与改进建议" },
];

type Preview = { player?: QuestionAudio; context?: AudioContext };

interface ResumeInterviewProps {
  embedded?: boolean;
}

interface ResumeFile {
  filename: string;
  size: number;
}

interface ResumeStatus {
  has_resume: boolean;
  filename?: string;
  size?: number;
}

interface ProfileResponse {
  target_role?: string;
}

interface HistorySession {
  session_id: string;
  status?: string;
  created_at?: string;
  avg_score?: number;
}

interface HistoryResponse {
  items?: HistorySession[];
}

interface StartInterviewResponse {
  session_id: string;
  [key: string]: unknown;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function ScorePill({ score }: { score?: number | null }) {
  if (score == null) {
    return (
      <Badge variant="secondary" className="rounded-full px-2.5 py-1 text-[11px]">
        未评分
      </Badge>
    );
  }
  const tone = score >= 8
    ? "border-green/20 bg-green/10 text-green"
    : score >= 6
      ? "border-primary/20 bg-primary/10 text-primary"
      : score >= 4
        ? "border-amber-500/20 bg-amber-500/10 text-amber-300"
        : "border-red/20 bg-red/10 text-red";
  return (
    <Badge variant="outline" className={cn("rounded-full px-2.5 py-1 text-[11px] font-semibold", tone)}>
      {score}/10
    </Badge>
  );
}

function formatDate(iso?: string) {
  if (!iso) return "";
  const date = new Date(iso);
  return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export default function ResumeInterview({ embedded = false }: ResumeInterviewProps) {
  const navigate = useNavigate();
  const [resumeFile, setResumeFile] = useState<ResumeFile | null>(null);
  const [resumeSelected, setResumeSelected] = useState(false);
  const [pageLoading, setPageLoading] = useState(true);
  const [history, setHistory] = useState<HistorySession[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [targetRole, setTargetRole] = useState("");
  const [jobDescription, setJobDescription] = useState("");
  const [targetRoleInferring, setTargetRoleInferring] = useState(false);
  const { creatingSessionMode, setCreatingSessionMode } = useTaskStatus();
  const loading = creatingSessionMode === "resume";
  const [durationMinutes, setDurationMinutes] = useState<InterviewMinutes>(defaultInterviewMinutes);
  const [immersive, setImmersive] = useState(false);
  const [options, setOptions] = useState<InterviewSpeechOptions>(defaultSpeech);
  const [captions, setCaptions] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [voiceError, setVoiceError] = useState("");
  const preview = useRef<Preview | null>(null);
  const starting = useRef<AudioContext | null>(null);
  const mounted = useRef(false);
  const ready = Boolean(resumeFile && resumeSelected && targetRole.trim() && !targetRoleInferring);

  const autoInferRole = async () => {
    setTargetRoleInferring(true);
    try {
      const { target_role } = (await inferTargetRole()) as { target_role?: string };
      if (target_role) setTargetRole(target_role);
    } catch {
      // 用户仍可手动输入岗位，推断失败不阻断页面。
    } finally {
      setTargetRoleInferring(false);
    }
  };

  useEffect(() => {
    Promise.all([
      getResumeStatus().catch(() => ({ has_resume: false })),
      getProfile().catch(() => ({})),
    ]).then(([statusResponse, profileResponse]) => {
      const status = statusResponse as ResumeStatus;
      const profile = profileResponse as ProfileResponse;
      if (status.has_resume) {
        setResumeFile({
          filename: status.filename || "resume.pdf",
          size: status.size || 0,
        });
        setResumeSelected(true);
      }
      const existingRole = (profile.target_role || "").trim();
      if (existingRole) {
        setTargetRole(existingRole);
      } else if (status.has_resume) {
        void autoInferRole();
      }
    }).finally(() => setPageLoading(false));

    getHistory(3, 0, "resume")
      .then((data) => setHistory((data as HistoryResponse).items || []))
      .catch(() => {})
      .finally(() => setHistoryLoading(false));
  }, []);

  function stopPreview() {
    preview.current?.player?.stop();
    void preview.current?.context?.close();
    preview.current = null;
    setPreviewing(false);
  }

  useEffect(() => {
    mounted.current = true;
    const hide = () => { if (document.hidden) stopPreview(); };
    document.addEventListener("visibilitychange", hide);
    return () => {
      mounted.current = false;
      document.removeEventListener("visibilitychange", hide);
      stopPreview();
      void starting.current?.close();
      starting.current = null;
    };
  }, []);

  async function togglePreview() {
    if (preview.current) return stopPreview();
    const current: Preview = {};
    preview.current = current;
    setPreviewing(true);
    setVoiceError("");
    try {
      const context = await openAudio();
      if (current !== preview.current) { void context.close(); return; }
      current.context = context;
      current.player = new QuestionAudio({ context, options, captions }, {
        speaking() {},
        done: stopPreview,
        error(message) { stopPreview(); setVoiceError(message); },
      });
      current.player.preview();
    } catch (error) {
      if (current !== preview.current) return;
      stopPreview();
      setVoiceError(errorMessage(error));
    }
  }

  const handleStart = async () => {
    if (!ready || loading) return;
    stopPreview();
    setVoiceError("");
    setCreatingSessionMode("resume");
    try {
      if (immersive) {
        const context = await openAudio();
        if (!mounted.current) { void context.close(); return; }
        starting.current = context;
      }
      const data = (await startInterview("resume", null, {
        immersive,
        durationMinutes,
        targetRole: targetRole.trim(),
        jobDescription: jobDescription.trim() || undefined,
      })) as StartInterviewResponse;
      if (!mounted.current) return;
      if (immersive && starting.current) {
        handoffVoice(data.session_id, { context: starting.current, options, captions });
        starting.current = null;
      }
      navigate(`/interview/${data.session_id}`, { state: { ...data, voiceLaunch: immersive } });
    } catch (error) {
      void starting.current?.close();
      starting.current = null;
      if (immersive) setVoiceError(errorMessage(error));
      else alert("启动失败: " + errorMessage(error));
    } finally {
      setCreatingSessionMode(null);
    }
  };

  return (
    <div className={cn(
      "w-full animate-in fade-in duration-300",
      embedded ? "pb-10 pt-4" : "mx-auto max-w-[1180px] px-4 py-8 md:px-7 xl:px-8"
    )}>
      {!embedded && (
        <header className="mb-6">
          <h1 className="text-3xl font-display font-bold tracking-tight text-text">实时模拟</h1>
          <p className="mt-2 text-sm leading-6 text-dim">补充面试资料，开始一轮会根据回答动态追问的完整模拟。</p>
        </header>
      )}

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <Card className="overflow-hidden border-border/80 bg-card/70 shadow-sm">
          <CardContent className="p-5 md:p-6 xl:p-7">
            <div className="flex flex-col gap-2 border-b border-border/70 pb-5 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex items-start gap-3">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                  <FileText size={18} />
                </div>
                <div>
                  <h2 className="text-lg font-semibold text-text">面试资料</h2>
                  <p className="mt-1 text-[13px] leading-5 text-dim">简历与目标岗位决定本轮追问的方向和深度。</p>
                </div>
              </div>
              <Badge variant={resumeFile ? "success" : "secondary"} className="self-start rounded-full">
                {resumeFile ? "已关联简历" : "缺少简历"}
              </Badge>
            </div>

            <section className="pt-5">
              <div className="mb-2.5 flex items-center justify-between gap-3">
                <label className="text-[13px] font-semibold text-text">本次面试简历</label>
                <button
                  type="button"
                  onClick={() => navigate("/resume-manager")}
                  className="flex items-center gap-1 text-[12px] font-medium text-dim transition-colors hover:text-primary"
                >
                  简历管理 <ArrowUpRight size={13} />
                </button>
              </div>

              {pageLoading ? (
                <Skeleton className="h-[104px] w-full rounded-2xl" />
              ) : resumeFile ? (
                <label className={cn(
                  "flex cursor-pointer items-center gap-3.5 rounded-2xl border p-4 transition-all",
                  resumeSelected
                    ? "border-primary/35 bg-primary/8 shadow-sm shadow-primary/5"
                    : "border-border/80 bg-background/45 hover:border-primary/25"
                )}>
                  <input
                    type="checkbox"
                    className="h-4 w-4 shrink-0 accent-primary"
                    checked={resumeSelected}
                    onChange={(event) => setResumeSelected(event.target.checked)}
                  />
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-card text-primary">
                    <FileText size={20} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold text-text">{resumeFile.filename}</div>
                    <div className="mt-1 text-[12px] text-dim">
                      {(resumeFile.size / 1024).toFixed(0)} KB · {resumeSelected ? "用于本次面试" : "未选中"}
                    </div>
                  </div>
                  <CheckCircle2 size={18} className={resumeSelected ? "text-primary" : "text-dim/40"} />
                </label>
              ) : (
                <div className="flex flex-col gap-4 rounded-2xl border border-dashed border-border/80 bg-background/35 p-5 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="text-sm font-semibold text-text">还没有面试简历</div>
                    <div className="mt-1 text-[12px] leading-5 text-dim">上传一份 PDF，返回后会自动选中。</div>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => navigate("/resume-manager")}>
                    上传简历
                  </Button>
                </div>
              )}
            </section>

            <section className="mt-5 border-t border-border/60 pt-5">
              <div className="mb-2.5 flex items-center gap-2">
                <Briefcase size={14} className="text-dim" />
                <label className="text-[13px] font-semibold text-text">本次面试目标岗位</label>
              </div>
              <div className="flex gap-2">
                <Input
                  value={targetRole}
                  onChange={(event) => setTargetRole(event.target.value)}
                  placeholder={targetRoleInferring ? "正在根据简历推断..." : "如：AI 应用开发工程师"}
                  disabled={targetRoleInferring}
                  className="h-11 flex-1 rounded-xl bg-background/55"
                />
                <Button
                  variant="outline"
                  size="icon"
                  className="h-11 w-11 shrink-0 rounded-xl"
                  disabled={!resumeFile || targetRoleInferring}
                  onClick={autoInferRole}
                  title="根据简历推断岗位"
                >
                  {targetRoleInferring ? <Loader2 size={15} className="animate-spin" /> : <Sparkles size={15} />}
                </Button>
              </div>
            </section>

            <section className="mt-5 border-t border-border/60 pt-5">
              <div className="mb-2.5 flex items-end justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <label className="text-[13px] font-semibold text-text">目标岗位 JD</label>
                    <Badge variant="secondary" className="rounded-full px-2 py-0 text-[10px]">选填</Badge>
                  </div>
                  <p className="mt-1 text-[12px] leading-5 text-dim">粘贴职责、要求和技术栈，追问会更贴近真实岗位。</p>
                </div>
                <span className="shrink-0 text-[11px] tabular-nums text-dim">{jobDescription.length} 字</span>
              </div>
              <Textarea
                value={jobDescription}
                onChange={(event) => setJobDescription(event.target.value)}
                maxLength={12000}
                placeholder="粘贴完整 JD，包括岗位职责、任职要求、业务背景和加分项。"
                className="min-h-[220px] resize-y rounded-2xl bg-background/55 px-4 py-3.5 leading-6"
              />
            </section>
          </CardContent>
        </Card>

        <aside className="xl:sticky xl:top-6 xl:self-start">
          <Card className="overflow-hidden border-primary/20 bg-[radial-gradient(circle_at_top_left,rgba(245,158,11,0.11),transparent_38%),linear-gradient(180deg,rgba(255,255,255,0.98),rgba(248,248,248,0.94))] shadow-sm dark:bg-[radial-gradient(circle_at_top_left,rgba(245,158,11,0.12),transparent_38%),linear-gradient(180deg,rgba(24,24,27,0.98),rgba(20,20,22,0.96))]">
            <CardContent className="p-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-[0.16em] text-dim/70">实时模拟</div>
                  <h2 className="mt-1 text-lg font-semibold text-text">本轮面试安排</h2>
                </div>
                <Badge variant={ready ? "success" : "secondary"} className="rounded-full">
                  {ready ? "可以开始" : "待完善"}
                </Badge>
              </div>

              <div className="mt-4 grid grid-cols-2 gap-1 rounded-xl border border-border/70 bg-hover/60 p-1">
                {[false, true].map(voice => (
                  <button key={String(voice)} type="button" disabled={loading} aria-pressed={immersive === voice}
                    className={cn("flex cursor-pointer items-center justify-center gap-1.5 rounded-lg py-2.5 text-[13px] font-medium",
                      immersive === voice ? "bg-card text-text shadow-sm" : "text-dim hover:text-text")}
                    onClick={() => { stopPreview(); setVoiceError(""); setImmersive(voice); }}>
                    {voice ? <AudioLines size={16} className="text-primary" /> : <MessageCircle size={15} />}
                    {voice ? "沉浸面试" : "文字面试"}
                  </button>
                ))}
              </div>

              <fieldset className="mt-5 border-b border-border/65 pb-4" disabled={loading}>
                <legend className="text-[13px] font-medium">预计时长</legend>
                <div className="mt-2 grid grid-cols-5 gap-1.5">
                  {interviewMinutes.map(minutes => (
                    <button key={minutes} type="button" aria-label={minutes ? minutes + " 分钟" : "不限时"}
                      aria-pressed={durationMinutes === minutes} onClick={() => setDurationMinutes(minutes)}
                      className={cn("cursor-pointer rounded-lg border py-2 text-xs font-medium tabular-nums", minutes === durationMinutes
                        ? "border-primary/60 bg-primary/10 text-text" : "border-border text-dim hover:text-text")}>
                      {minutes ? minutes + " 分" : "不限"}
                    </button>
                  ))}
                </div>
                <p className="mt-2 text-xs leading-5 text-dim">
                  {DURATION_HINTS[durationMinutes]}{durationMinutes > 0 && "面试官会根据回答调整节奏，到点也可以继续说完。"}
                </p>
              </fieldset>

              {immersive ? (
                <fieldset disabled={loading} className="mt-5 space-y-4 text-[13px]">
                  <div className="flex gap-2">
                    <select className="min-w-0 flex-1 rounded-lg border border-border bg-card px-3 text-text" aria-label="面试官音色"
                      value={options.voice} onChange={event => {
                        stopPreview();
                        setOptions({ ...options, voice: event.target.value as InterviewSpeechOptions["voice"] });
                      }}>
                      {Object.entries(interviewVoices).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                    </select>
                    <Button variant="outline" type="button" className="h-10" onClick={togglePreview}>
                      {previewing ? <><Square />停止</> : <><Volume2 />试听</>}
                    </Button>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {Object.entries(interviewTones).map(([tone, label]) => (
                      <button key={tone} type="button" aria-pressed={options.tone === tone}
                        onClick={() => { stopPreview(); setOptions({ ...options, tone: tone as InterviewSpeechOptions["tone"] }); }}
                        className={cn("cursor-pointer rounded-lg border py-2 text-xs", options.tone === tone ?
                          "border-primary/50 bg-primary/10 font-medium text-text" : "border-border text-dim hover:text-text")}>
                        {label}
                      </button>
                    ))}
                  </div>
                  <label className="flex items-center gap-3">语速
                    <input type="range" min="0.75" max="1.5" step="0.05" className="min-w-0 flex-1 accent-primary"
                      value={options.rate} onChange={event => { stopPreview(); setOptions({ ...options, rate: Number(event.target.value) }); }} />
                    <span className="w-10 text-right tabular-nums">{options.rate}×</span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-2">
                    <input type="checkbox" className="h-4 w-4 accent-primary" checked={captions} onChange={event => setCaptions(event.target.checked)} />
                    显示实时字幕
                  </label>
                  <p className="text-xs leading-5 text-dim">开始后将持续使用麦克风，可直接开口打断。提问和收音由阿里云百炼处理，使用你的 API Key 计费。建议佩戴耳机。</p>
                  {voiceError && <div role="alert" className="text-xs leading-5 text-red">{voiceError}</div>}
                </fieldset>
              ) : (
              <div className="mt-5 space-y-2.5">
                {INTERVIEW_STEPS.map((step, index) => (
                  <div key={step.title} className="flex items-start gap-3 rounded-xl border border-border/65 bg-card/55 px-3.5 py-3">
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[11px] font-semibold text-primary">
                      {String(index + 1).padStart(2, "0")}
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-text">{step.title}</div>
                      <div className="mt-0.5 text-[12px] leading-5 text-dim">{step.desc}</div>
                    </div>
                  </div>
                ))}
              </div>
              )}

              <div className="mt-5 border-t border-border/65 pt-5">
                <Button
                  variant="gradient"
                  size="lg"
                  className="h-12 w-full rounded-xl font-semibold"
                  disabled={!ready || loading}
                  onClick={handleStart}
                >
                  {loading ? (
                    <><Loader2 size={17} className="animate-spin" /> 正在创建面试...</>
                  ) : (
                    <><Play size={17} className="fill-current" /> {immersive ? "开始沉浸面试" : "开始实时模拟"}</>
                  )}
                </Button>
                <p className="mt-2.5 text-center text-[11px] leading-5 text-dim">
                  开始前请确认简历和目标岗位信息准确。
                </p>
              </div>
            </CardContent>
          </Card>
        </aside>
      </div>

      <Card className="mt-5 border-border/80 bg-card/55">
        <CardContent className="p-5 md:p-6">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-hover text-dim">
                <History size={16} />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-text">最近面试</h2>
                <p className="mt-0.5 text-[11px] text-dim">继续未完成的面试，或查看最近复盘。</p>
              </div>
            </div>
            {history.length > 0 && (
              <button
                type="button"
                onClick={() => navigate("/history")}
                className="flex items-center gap-1 text-[12px] font-medium text-dim transition-colors hover:text-primary"
              >
                查看全部 <ChevronRight size={13} />
              </button>
            )}
          </div>

          <div className="mt-4">
            {historyLoading ? (
              <div className="grid gap-3 lg:grid-cols-3">
                {[1, 2, 3].map((item) => <Skeleton key={item} className="h-[92px] rounded-2xl" />)}
              </div>
            ) : history.length === 0 ? (
              <div className="flex min-h-[112px] flex-col items-center justify-center rounded-2xl border border-dashed border-border/70 bg-background/25 px-5 text-center">
                <MessageCircle size={20} className="text-dim/60" />
                <div className="mt-2 text-sm font-medium text-text">完成第一轮面试后，复盘会显示在这里</div>
              </div>
            ) : (
              <div className="grid gap-3 lg:grid-cols-3">
                {history.map((session) => {
                  const reviewed = (session.status || "reviewed") === "reviewed";
                  const title = reviewed
                    ? "实时模拟"
                    : session.status === "review_failed"
                      ? "复盘生成失败"
                      : session.status === "reviewing"
                        ? "正在生成复盘"
                        : "面试未完成";
                  return (
                    <button
                      key={session.session_id}
                      type="button"
                      className="group flex items-center gap-3 rounded-2xl border border-border/70 bg-background/35 p-3.5 text-left transition-all hover:border-primary/30 hover:bg-card"
                      onClick={() => navigate(reviewed ? `/review/${session.session_id}` : `/interview/${session.session_id}`)}
                    >
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border/60 bg-card text-dim transition-colors group-hover:text-primary">
                        <Clock size={17} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-semibold text-text">{title}</div>
                        <div className="mt-1 text-[11px] tabular-nums text-dim">{formatDate(session.created_at)}</div>
                      </div>
                      <ScorePill score={session.avg_score} />
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
