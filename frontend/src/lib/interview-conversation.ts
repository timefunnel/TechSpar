import type { InterviewClock } from './interview-clock';
import { getAuthToken } from './authSession';
import { InterviewMic, openAudio, QuestionAudio, type VoiceSetup } from './interview-audio';

function normalize(text: string) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

export function isPlaybackEcho(text: string, question: string) {
  const words = normalize(text);
  const prompt = normalize(question);
  if (!words || prompt.includes(words)) return true;
  // The recognizer may include an entire sentence with one mistranscribed word.
  if (words.length < 7) return false;
  let matches = 0;
  for (let i = 1; i < words.length; i++) {
    if (prompt.includes(words.slice(i - 1, i + 1))) matches++;
  }
  return matches / (words.length - 1) >= 0.8;
}

export function pauseDuration(text: string, seconds: number) {
  const words = normalize(text);
  // Leave room for fillers and unfinished clauses. Explicit requests for
  // thinking time stay in the draft until the speaker continues or submits.
  if (!seconds || !words || /(?:我想想|我想一下|稍等一下|等一下|等我一下|稍等)$/.test(words)) return Infinity;
  const unfinished = /(?:[嗯呃额啊]|然后|因为|比如|首先|所以|还有|一个是|另外|但是|就是说)$/.test(words);
  return Math.max(seconds * 1000, unfinished ? 6000 : 0);
}

type View = {
  captions: boolean;
  restoring: boolean;
  mic: 'muted' | 'connecting' | 'live';
  playback: 'idle' | 'preparing' | 'playing';
  question: string;
  answer: string;
  partial: string;
  finalizing: boolean;
  confirmDraft: boolean;
  waiting: boolean;
  closing: boolean;
  remaining: number | null;
  pause: number;
  micError: string;
  audioError: string;
};

export class InterviewConversation {
  private view: View;
  private listeners = new Set<() => void>();
  private identity = getAuthToken();
  private mic?: InterviewMic;
  private speaker?: QuestionAudio;
  private disposed = false;
  private interrupted = false;
  private playbackId = 0;
  private lastProgress = 0;
  private lastVoice = 0;
  private finishStarted = 0;
  private autoDelay?: number;
  private sustainedAt = -Infinity;
  private interruption?: { words: string; at: number };
  private echoUntil = 0;
  private loudFrames = 0;
  private noiseFloor = 0.002;
  private volume = 0;
  private opening = '';
  private timer?: number;
  private finishClosing?: () => void;
  private resumeMic = false;
  private resumeQuestion = false;
  private unsubscribeClock?: () => void;

  constructor(readonly setup: VoiceSetup, readonly sessionId: string, question: string, draft: string,
    private readonly submit: (answer: string) => void, readonly clock?: InterviewClock) {
    this.opening = draft ? '' : question;
    this.view = {
      captions: setup.captions, restoring: false, mic: 'muted', playback: 'idle', question, answer: draft, partial: '',
      finalizing: false, confirmDraft: false, waiting: false, closing: false, remaining: null, pause: draft ? 0 : 3, micError: '', audioError: '',
    };
  }

  snapshot = () => this.view;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<View>) {
    if (this.disposed) return;
    this.view = { ...this.view, ...patch };
    const { playback, waiting, mic, micError } = this.view;
    this.clock?.setActivity(playback === 'playing' ? 'speaking' :
      this.view.restoring || playback === 'preparing' || waiting || this.view.finalizing || mic === 'connecting' || micError ? 'wait' : 'answer');
    this.listeners.forEach(listener => listener());
  }

  start() {
    if (this.disposed) return;
    this.timer = window.setInterval(() => this.tick(), 100);
    document.addEventListener('visibilitychange', this.visibility);
    window.addEventListener('pagehide', this.suspend);
    window.addEventListener('storage', this.checkAccount);
    if (this.clock) {
      if (document.hidden) this.clock.setPaused(true);
      let held = this.clock.paused;
      this.unsubscribeClock = this.clock.subscribe(() => {
        if (!this.clock || held === this.clock.paused) return;
        held = this.clock.paused;
        if (held) this.pauseAudio();
        else void this.restoreAudio();
      });
      // The clock may have seen a hidden page before the voice handoff.
      if (held) {
        this.pauseAudio();
        this.resumeMic = true;
        return;
      }
    }
    if (document.hidden) this.suspend();
    else this.unmute();
  }

  private pauseAudio() {
    if (!this.view.restoring) {
      this.resumeMic = this.view.mic !== 'muted';
      this.resumeQuestion = !!this.opening || this.view.waiting || this.view.playback !== 'idle';
    }
    this.releaseAudio();
    this.update({ restoring: false });
  }

  private releaseAudio() {
    this.interrupt();
    this.mute();
    if (this.setup.context.state !== 'closed') void this.setup.context.close();
  }

  // A running Web Audio clock does not guarantee that output survived a
  // background interruption. Reopen the shared graph on the Continue gesture.
  private async restoreAudio() {
    const id = this.playbackId;
    this.update({ restoring: true, audioError: '' });
    if (document.hidden || this.identity !== getAuthToken()) return this.suspend();
    let context: AudioContext;
    try {
      context = await openAudio();
    } catch (error) {
      if (this.disposed || id !== this.playbackId) return;
      this.suspend();
      this.update({ captions: true, audioError: '声音恢复失败，请点击「继续」重试。' + (error instanceof Error ? error.message : '') });
      return;
    }
    if (this.disposed || id !== this.playbackId) {
      void context.close();
      return;
    }
    this.setup.context = context;
    if (document.hidden || this.identity !== getAuthToken()) return this.suspend();
    this.update({ restoring: false });
    if (this.resumeMic) {
      if (this.resumeQuestion && !this.draft) this.opening = this.view.question;
      this.unmute();
    } else if (this.resumeQuestion) this.replay();
  }

  private checkAccount = () => {
    if (getAuthToken() !== this.identity) this.suspend();
  };
  private visibility = () => { if (document.hidden) this.suspend(); };
  private suspend = () => {
    if (this.clock && !this.disposed) {
      this.clock.setPaused(true);
      if (this.identity !== getAuthToken()) this.update({ micError: '登录已变更，请重新进入面试' });
      return;
    }
    this.interrupt();
    this.mute();
    this.update({ micError: '面试语音已暂停，返回后请手动开麦或重播' });
  };

  get draft() { return (this.view.answer + this.view.partial).trim(); }
  get level() { return this.view.playback === 'playing' ? this.speaker?.level() || 0 : this.volume; }

  setPause(seconds: number) {
    this.lastProgress = Date.now();
    this.update({ pause: seconds, remaining: null });
  }

  toggleCaptions() { this.update({ captions: !this.view.captions }); }

  private resetInterruption() {
    if (this.interruption) this.speaker?.lowerVolume(false);
    this.interruption = undefined;
    this.loudFrames = 0;
    this.sustainedAt = -Infinity;
  }

  mute() {
    this.resetInterruption();
    this.mic?.stop();
    this.mic = undefined;
    this.volume = 0;
    this.update({ mic: 'muted', answer: this.draft, partial: '', finalizing: false, remaining: null,
      ...(this.view.partial || this.view.finalizing ? { confirmDraft: true, captions: true } : {}) });
  }

  unmute() {
    if (this.mic || this.disposed || document.hidden || this.view.closing || this.view.restoring || this.clock?.paused) return;
    if (!this.identity || this.identity !== getAuthToken()) return this.update({ micError: '登录已变更，请重新进入面试' });
    this.update({ mic: 'connecting', micError: '' });
    const { context } = this.setup;
    if (context.state !== 'running') void context.resume().catch(() => {
      if (context === this.setup.context && !this.disposed) this.suspend();
    });
    this.mic = new InterviewMic(context, this.sessionId, {
      ready: () => {
        this.lastProgress = Date.now();
        this.update({ mic: 'live' });
        if (this.opening) this.replay();
      },
      finished: () => this.finishAnswer(),
      level: rms => {
        this.volume = rms;
        const now = Date.now();
        if (rms < 0.04) this.noiseFloor = 0.97 * this.noiseFloor + 0.03 * rms;
        const voiced = rms > Math.max(0.009, this.noiseFloor * 2.3);
        if (voiced && !this.view.waiting && this.view.playback === 'idle') {
          this.lastVoice = now;
          this.clock?.voicedFrame();
        }
        if (this.view.playback === 'playing') {
          // Frames are 100 ms. Require sustained input plus actual recognition,
          // not a spike in mic level, before interrupting the audio queue.
          this.loudFrames = voiced ? this.loudFrames + 1 : 0;
          if (this.loudFrames >= 4) this.sustainedAt = now;
          if (this.interruption && now - this.interruption.at > 900) this.resetInterruption();
        }
      },
      transcript: (text, final) => this.transcript(text, final),
      error: micError => {
        if (this.view.finalizing) return this.unconfirmed(micError);
        this.mute();
        this.update({ micError });
        if (this.opening) this.replay();
      },
    });
    void this.mic.start();
  }

  private transcript(text: string, final: boolean) {
    if (this.view.mic !== 'live' || this.disposed || this.view.closing || this.clock?.paused) return;
    const { playback, waiting } = this.view;
    const words = normalize(text);
    // The provider clears interim text immediately before delivering a final.
    // Never expose that gap to the submit timer or drop the last pending words.
    if (!words) return;
    const now = Date.now();
    if (playback === 'preparing' || (waiting && playback === 'idle' && !this.interrupted)) return;
    if ((playback === 'playing' || now < this.echoUntil) &&
        (isPlaybackEcho(text, this.view.question) || /^[嗯啊呃额哦]+$/.test(words))) return;
    if (playback === 'playing') {
      if (now - this.sustainedAt > 900 || words.length < 4 || /^(?:嗯|啊|呃|额|哦|好|对)+$/.test(words)) return;
      // A single provisional hypothesis is often revised into speaker echo.
      // Accept a final phrase or two growing hypotheses from the same utterance.
      const previous = this.interruption;
      if (!final && (!previous || now - previous.at > 900 || words === previous.words || !words.startsWith(previous.words))) {
        if (!previous) this.speaker?.lowerVolume(true);
        if (!previous || words !== previous.words) this.interruption = { words, at: now };
        return;
      }
      this.interrupt();
    }
    if (!final && words === normalize(this.view.partial)) return;
    this.lastProgress = now;
    this.update(final ? { answer: this.view.answer + text, partial: '', remaining: null } :
      { partial: text, remaining: null });
  }

  private tick() {
    if (this.disposed || this.view.mic !== 'live') return;
    if (this.identity !== getAuthToken() || document.hidden) return this.suspend();
    const { pause, waiting, playback, finalizing, confirmDraft } = this.view;
    const now = Date.now();
    if (finalizing) {
      if (now - this.finishStarted >= 8000) this.unconfirmed('等待最后一句识别超时');
      return;
    }
    const delay = pauseDuration(this.draft, pause);
    const counting = !waiting && !confirmDraft && playback === 'idle' && Number.isFinite(delay);
    // Give speech recognition time to catch up when the user resumes talking.
    // Background audio alone must never postpone submission indefinitely.
    const deadline = Math.max(this.lastProgress, Math.min(this.lastVoice, this.lastProgress + 1500)) + delay;
    const remaining = counting ? Math.ceil((deadline - now) / 1000) : null;
    if (remaining !== null && remaining <= 0) return this.send(delay);
    if (remaining !== this.view.remaining) this.update({ remaining });
  }

  private unconfirmed(message: string) {
    this.mute();
    this.update({ micError: message + '，已保留字幕。请核对后点击「回答完毕」或切换文字修改。', captions: true, confirmDraft: true });
  }

  private finishAnswer() {
    if (!this.view.finalizing || this.disposed) return;
    if (this.view.partial) return this.unconfirmed('未收到最后一句的完整识别结果');
    // A corrected final can turn a complete phrase into a thinking pause.
    if (this.autoDelay !== undefined && pauseDuration(this.draft, this.view.pause) > this.autoDelay) {
      this.update({ finalizing: false, mic: 'connecting' });
      this.mic?.listen();
      return;
    }
    this.dispatchAnswer();
  }

  private dispatchAnswer() {
    if (this.identity !== getAuthToken() || document.hidden || this.clock?.paused) return this.suspend();
    this.submit(this.draft);
    // The page acknowledges a submission synchronously via beginTurn().
    if (!this.view.waiting && !this.disposed) this.unconfirmed('当前无法提交回答');
  }

  send(autoDelay?: number) {
    if (!this.draft || this.view.finalizing || this.view.waiting || this.view.closing || this.view.restoring || this.disposed ||
        this.view.playback !== 'idle' || this.clock?.paused || this.identity !== getAuthToken()) return;
    if (this.mic && this.view.mic === 'live') {
      this.finishStarted = Date.now();
      this.autoDelay = autoDelay;
      this.volume = 0;
      this.update({ finalizing: true, remaining: null });
      this.mic.finish();
    } else if (this.view.mic === 'muted') this.dispatchAnswer();
  }

  interrupt() {
    this.opening = '';
    this.resetInterruption();
    this.interrupted = true;
    this.playbackId++;
    this.speaker?.stop();
    this.speaker = undefined;
    if (this.view.playback === 'playing') this.echoUntil = Date.now() + 900;
    this.update({ playback: 'idle', remaining: null });
    this.finishClosing?.();
    this.finishClosing = undefined;
  }

  private newSpeaker() {
    this.update({ playback: 'preparing', audioError: '', remaining: null });
    return this.speaker = new QuestionAudio(this.setup, {
      speaking: () => this.update({ playback: 'playing' }),
      buffering: () => {
        this.echoUntil = Date.now() + 900;
        this.resetInterruption();
        this.update({ playback: 'preparing' });
      },
      done: () => this.interrupt(),
      error: audioError => {
        this.interrupt();
        this.update({ audioError, captions: true });
      },
    }, this.sessionId);
  }

  replay() {
    if (this.disposed || this.clock?.paused || this.view.restoring || this.view.waiting || this.view.finalizing || !this.view.question || document.hidden || this.identity !== getAuthToken()) return;
    this.interrupt();
    const id = this.playbackId;
    const play = () => {
      if (id !== this.playbackId || this.disposed) return;
      const player = this.newSpeaker();
      player.append(this.view.question);
      player.finish();
    };
    if (this.setup.context.state === 'running') play();
    else {
      this.update({ playback: 'preparing' });
      void this.setup.context.resume().then(play, () => {
        if (id !== this.playbackId) return;
        this.interrupt();
        this.update({ captions: true, audioError: '浏览器暂停了声音，请允许播放后重试' });
      });
    }
  }

  // The existing interview SSE owns the turn. Stopping audio never retries
  // the answer or starts a second model request.
  beginTurn() {
    this.interrupt();
    this.interrupted = false;
    this.lastVoice = 0;
    this.update({ waiting: true, finalizing: false, confirmDraft: false, mic: this.mic ? 'connecting' : 'muted',
      answer: '', partial: '', question: '', micError: '', audioError: '' });
  }

  token(text: string) {
    if (this.disposed) return;
    if (!this.view.question) this.mic?.listen();
    this.update({ question: this.view.question + text });
    if (!this.interrupted && !this.clock?.paused) (this.speaker || this.newSpeaker()).append(text);
  }

  completeTurn() {
    if (this.disposed) return;
    if (!this.view.question.trim()) return this.failTurn('未收到面试官的提问，请切换到文字核对面试记录。');
    this.speaker?.finish();
    this.update({ waiting: false });
  }

  async closeInterview() {
    if (this.disposed) return;
    this.mute();
    this.update({ closing: true });
    if (!this.speaker) return;
    await new Promise<void>(resolve => {
      // A final reply may include an answer as well as a sign-off. Let the
      // queue drain, or finish on interruption or a reported transport error.
      this.finishClosing = resolve;
      this.speaker?.finish();
    });
  }

  failTurn(message: string) {
    this.interrupt();
    this.mute();
    this.update({ waiting: false, question: '', audioError: message });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeClock?.();
    window.clearInterval(this.timer);
    document.removeEventListener('visibilitychange', this.visibility);
    window.removeEventListener('pagehide', this.suspend);
    window.removeEventListener('storage', this.checkAccount);
    this.releaseAudio();
  }
}
