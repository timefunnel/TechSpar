import {
  elapsedMs, InterviewTimingViewSchema, newCheckpoint, type InterviewCheckpoint,
  type InterviewMinutes, type InterviewTiming,
} from '@techspar/contracts/events';

type Activity = 'wait' | 'answer' | 'speaking';
type Display = 'elapsed' | 'remaining' | 'hidden';
type Save = (sample: InterviewCheckpoint) => Promise<void>;

export function formatTime(ms: number) {
  const seconds = Math.floor(Math.abs(ms) / 1000);
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
}

export function restoredClock(raw: unknown) {
  const parsed = InterviewTimingViewSchema.safeParse(raw);
  if (!parsed.success) throw new Error('面试计时进度无效，请重新加载');
  return new InterviewClock(parsed.data.minutes, parsed.data);
}

// Only the currently open turn accrues time locally. Completed turns and the
// last checkpoint come from the resume state, never from a wall-clock timestamp.
export class InterviewClock {
  private current: InterviewCheckpoint;
  private completed: number;
  private last: number;
  private activity: Activity = 'wait';
  private pending?: InterviewCheckpoint;
  private stopped = false;
  private save?: Save;
  private notice = '';
  private listeners = new Set<() => void>();
  private display: Display = 'elapsed';

  constructor(readonly minutes: InterviewMinutes, saved?: InterviewTiming, private now = () => performance.now()) {
    this.last = Math.floor(now());
    this.current = saved ? { ...saved.current } : newCheckpoint(0);
    this.completed = saved ? elapsedMs(saved) - saved.current.elapsed_ms : 0;
  }

  get paused() { return this.current.paused; }
  get error() { return this.notice; }
  get mode() { return this.display; }
  get elapsed() { this.settle(); return this.completed + this.current.elapsed_ms; }
  get answerMs() { this.settle(); return this.current.elapsed_ms - this.current.interviewer_ms; }

  private settle() {
    const at = Math.floor(this.now());
    const delta = Math.max(0, at - this.last);
    this.last = at;
    if (!delta || this.stopped || this.paused || this.activity === 'wait') return;
    this.current.elapsed_ms += delta;
    if (this.activity === 'speaking') this.current.interviewer_ms += delta;
  }

  setActivity(next: Activity) {
    this.settle();
    this.activity = next;
  }

  // Each microphone worklet frame is 100 ms. Count only near-end speech
  // detected while the interviewer is silent, never typing or thinking time.
  voicedFrame() {
    this.settle();
    if (this.paused || this.stopped || this.activity !== 'answer') return;
    this.current.candidate_ms = Math.min(this.answerMs, this.current.candidate_ms + 100);
  }

  cycleDisplay() {
    this.display = this.display === 'hidden' ? 'elapsed' :
      this.display === 'elapsed' && this.minutes ? 'remaining' : 'hidden';
    this.notify();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private notify() { this.listeners.forEach(listener => listener()); }

  checkpoint() {
    this.settle();
    this.current.revision++;
    return { ...this.current };
  }

  setPaused(paused: boolean) {
    if (this.stopped || paused === this.paused) return;
    if (!paused && navigator.onLine === false) {
      this.notice = '网络已断开，请联网后继续';
      this.notify();
      return;
    }
    this.settle();
    this.current.paused = paused;
    this.notify();
    this.persist();
  }

  // SSE can start playing the next question before its done frame. Put
  // those milliseconds on the next turn but don't checkpoint until accepted.
  submit() {
    if (this.pending || this.paused || this.stopped) throw new Error('当前不能提交回答');
    this.pending = this.checkpoint();
    this.completed += this.pending.elapsed_ms;
    this.current = newCheckpoint(this.pending.turn + 1);
    this.activity = 'wait';
    return this.pending;
  }

  accepted() {
    this.pending = undefined;
    if (navigator.onLine !== false) this.notice = '';
    if (this.paused) this.persist();
    this.notify();
  }

  failed() {
    if (!this.pending) return;
    this.completed -= this.pending.elapsed_ms;
    this.current = { ...this.pending, paused: true };
    this.pending = undefined;
    this.activity = 'answer';
    this.notify();
  }

  stop() {
    const sample = this.checkpoint();
    this.stopped = true;
    return sample;
  }

  private persist() {
    if (!this.save || this.pending || this.stopped || navigator.onLine === false) return;
    const sample = this.checkpoint();
    const current = () => !this.stopped && navigator.onLine !== false &&
      this.current.turn === sample.turn && this.current.revision === sample.revision;
    void this.save(sample).then(() => {
      if (current() && this.notice) { this.notice = ''; this.notify(); }
    }, (error: unknown) => {
      if (!current()) return;
      this.settle();
      this.current.paused = true;
      this.notice = error instanceof Error ? error.message : '面试计时同步失败';
      this.notify();
    });
  }

  attach(save: Save) {
    const initialElapsed = this.elapsed;
    this.save = save;
    const hide = () => { if (document.hidden) this.setPaused(true); };
    const pause = () => this.setPaused(true);
    const online = () => this.persist();
    const offline = () => {
      this.notice = '网络已断开，请联网后继续';
      pause();
      this.notify();
    };
    const timer = window.setInterval(() => {
      if (!this.paused && this.activity !== 'wait') this.persist();
    }, 10000);
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', pause);
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    if (navigator.onLine === false) offline();
    else hide();
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', pause);
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
      if (this.activity !== 'wait' && !this.paused && this.elapsed > initialElapsed) this.persist();
      this.setActivity('wait');
      this.save = undefined;
    };
  }
}

export function timingStats(raw: unknown) {
  const timing = InterviewTimingViewSchema.parse(raw);
  const phases = new Map<string, number>();
  let candidate = 0;
  let interviewer = 0;
  let answering = 0;
  let answers = 0;
  function add(label: string, ms: number) {
    if (ms > 0) phases.set(label, (phases.get(label) || 0) + ms);
  }
  const labels = {
    greeting: '开场', self_intro: '自我介绍', technical: '技术基础', project_deep_dive: '项目深挖',
    behavioral: '行为面试', reverse_qa: '候选人反问', closing: '收尾',
  };
  for (const turn of [...timing.turns, { ...timing.current, phase: timing.phase }]) {
    candidate += turn.candidate_ms;
    interviewer += turn.interviewer_ms;
    const opening = turn.phase === 'self_intro' ? turn.interviewer_ms : 0;
    add(labels.greeting, opening);
    add(labels[turn.phase], turn.elapsed_ms - opening);
    if (!('turn' in turn) && turn.phase !== 'reverse_qa') {
      answers++;
      answering += turn.elapsed_ms - turn.interviewer_ms;
    }
  }
  return {
    minutes: timing.minutes, total: elapsedMs(timing), phases, answers,
    average: answers ? answering / answers : null,
    candidate, interviewer,
  };
}
