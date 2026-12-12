import type { InterviewClock } from './interview-clock';
import { getAuthToken } from './authSession';
import { InterviewMic, QuestionAudio, type VoiceSetup } from './interview-audio';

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
  mic: 'muted' | 'connecting' | 'live';
  playback: 'idle' | 'preparing' | 'playing';
  question: string;
  answer: string;
  partial: string;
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
  private lastSpeech = 0;
  private echoUntil = 0;
  private loudFrames = 0;
  private ducked = false;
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
      captions: setup.captions, mic: 'muted', playback: 'idle', question, answer: draft, partial: '',
      waiting: false, closing: false, remaining: null, pause: draft ? 0 : 3, micError: '', audioError: '',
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
      playback === 'preparing' || waiting || mic === 'connecting' || micError ? 'wait' : 'answer');
    this.listeners.forEach(listener => listener());
  }

  start() {
    if (this.disposed) return;
    this.timer = window.setInterval(() => this.tick(), 100);
    document.addEventListener('visibilitychange', this.visibility);
    window.addEventListener('pagehide', this.suspend);
    window.addEventListener('storage', this.checkAccount);
    if (this.clock) {
      let held = this.clock.paused;
      this.unsubscribeClock = this.clock.subscribe(() => {
        if (!this.clock || held === this.clock.paused) return;
        held = this.clock.paused;
        if (held) {
          this.resumeMic = this.view.mic !== 'muted';
          this.resumeQuestion = !!this.opening || this.view.waiting || this.view.playback !== 'idle';
          this.interrupt();
          this.mute();
        } else if (this.resumeMic) {
          if (this.resumeQuestion && !this.draft) this.opening = this.view.question;
          this.unmute();
        } else if (this.resumeQuestion) this.replay();
      });
    }
    if (document.hidden) this.suspend();
    else this.unmute();
  }

  private checkAccount = () => {
    if (getAuthToken() !== this.identity) this.suspend();
  };
  private visibility = () => { if (document.hidden) this.suspend(); };
  private suspend = () => {
    if (this.clock && !this.disposed) {
      this.clock.setPaused(true);
      return;
    }
    this.interrupt();
    this.mute();
    this.update({ micError: '面试语音已暂停，返回后请手动开麦或重播' });
  };

  get draft() { return (this.view.answer + this.view.partial).trim(); }
  get level() { return this.view.playback === 'playing' ? this.speaker?.level() || 0 : this.volume; }

  setPause(seconds: number) {
    this.lastSpeech = Date.now();
    this.update({ pause: seconds, remaining: null });
  }

  toggleCaptions() { this.update({ captions: !this.view.captions }); }

  mute() {
    if (this.ducked) this.speaker?.lowerVolume(false);
    this.ducked = false;
    this.loudFrames = 0;
    this.mic?.stop();
    this.mic = undefined;
    this.volume = 0;
    this.update({ mic: 'muted', answer: this.draft, partial: '', remaining: null,
      ...(this.view.partial ? { pause: 0, captions: true } : {}) });
  }

  unmute() {
    if (this.mic || this.disposed || document.hidden || this.view.closing || this.clock?.paused) return;
    if (!this.identity || this.identity !== getAuthToken()) return this.update({ micError: '登录已变更，请重新进入面试' });
    this.update({ mic: 'connecting', micError: '' });
    void this.setup.context.resume().catch(() => this.suspend());
    this.mic = new InterviewMic(this.setup.context, this.sessionId, {
      ready: () => {
        this.lastSpeech = Date.now();
        this.update({ mic: 'live' });
        if (this.opening) this.replay();
      },
      level: rms => {
        this.volume = rms;
        // Track steady background noise separately from near-field speech.
        if (rms < 0.04) this.noiseFloor = 0.97 * this.noiseFloor + 0.03 * rms;
        if (rms > Math.max(0.009, this.noiseFloor * 2.3)) {
          this.lastSpeech = Date.now();
          this.clock?.voicedFrame();
        }
        // Duck after two loud 100 ms frames. Only recognized non-echo speech
        // cancels the turn, so a keystroke or a cough does not skip a question.
        if (this.view.playback === 'playing') {
          this.loudFrames = rms > Math.max(0.025, this.noiseFloor * 3) ? this.loudFrames + 1 : 0;
          if (this.ducked !== (this.loudFrames >= 2)) {
            this.ducked = !this.ducked;
            this.speaker?.lowerVolume(this.ducked);
          }
        }
      },
      transcript: (text, final) => this.transcript(text, final),
      error: micError => {
        this.mute();
        this.update({ micError });
        if (this.opening) this.replay();
      },
    });
    void this.mic.start();
  }

  private transcript(text: string, final: boolean) {
    if (this.view.mic !== 'live') return;
    if (!normalize(text)) {
      if (this.view.partial) this.update({ partial: '' });
      return;
    }
    if ((this.view.playback === 'playing' || Date.now() < this.echoUntil) &&
        isPlaybackEcho(text, this.view.question)) return;
    if (this.view.playback !== 'idle' || this.view.waiting) this.interrupt();
    this.lastSpeech = Date.now();
    this.update(final ? { answer: this.view.answer + text, partial: '', remaining: null } :
      { partial: text, remaining: null });
  }

  private tick() {
    if (this.disposed || this.view.mic !== 'live') return;
    if (this.identity !== getAuthToken() || document.hidden) return this.suspend();
    const { pause, answer, partial, waiting, playback } = this.view;
    if (partial && Date.now() - this.lastSpeech > 10000) {
      this.mute();
      return this.update({ micError: '未收到完整识别结果，已保留临时字幕。请确认内容后再提交。', captions: true, pause: 0 });
    }
    const delay = pauseDuration(answer, pause);
    const counting = !waiting && playback === 'idle' && !partial && Number.isFinite(delay);
    const remaining = counting ? Math.ceil((delay - (Date.now() - this.lastSpeech)) / 1000) : null;
    if (remaining !== null && remaining <= 0) return this.send();
    if (remaining !== this.view.remaining) this.update({ remaining });
  }

  send() {
    if (!this.draft || this.view.partial || this.view.waiting || this.disposed || this.clock?.paused || this.identity !== getAuthToken()) return;
    this.submit(this.draft);
  }

  interrupt() {
    this.opening = '';
    this.ducked = false;
    this.loudFrames = 0;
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
    if (this.disposed || this.clock?.paused || this.view.waiting || !this.view.question || document.hidden || this.identity !== getAuthToken()) return;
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
    this.update({ waiting: true, answer: '', partial: '', question: '', audioError: '' });
  }

  token(text: string) {
    if (this.disposed) return;
    this.update({ question: this.view.question + text });
    if (!this.interrupted && !this.clock?.paused) (this.speaker || this.newSpeaker()).append(text);
  }

  completeTurn() {
    if (this.disposed) return;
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
    this.interrupt();
    this.mute();
    void this.setup.context.close();
  }
}
