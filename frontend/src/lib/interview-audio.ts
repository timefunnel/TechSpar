import {
  VoiceEventSchema, speechFormat, type InterviewSpeechOptions, type VoiceCommand, type VoiceEvent,
} from '@techspar/contracts/events';
import { getAuthToken } from './authSession';

export const defaultSpeech: InterviewSpeechOptions = { voice: 'xunanchuan_v3.1', tone: 'professional', rate: 1 };
export type VoiceSetup = { context: AudioContext; options: InterviewSpeechOptions; captions: boolean };

// Only a click can create an audio context. A one-use in-memory handoff keeps
// history navigation and refreshes from granting microphone access.
let pending: { id: string; setup: VoiceSetup; timer: number } | undefined;
export function handoffVoice(id: string, setup: VoiceSetup) {
  if (pending) {
    window.clearTimeout(pending.timer);
    void pending.setup.context.close();
  }
  pending = { id, setup, timer: window.setTimeout(() => {
    pending = undefined;
    void setup.context.close();
  }, 15000) };
}

export function takeVoice(id: string) {
  if (!pending || pending.id !== id) return;
  window.clearTimeout(pending.timer);
  const setup = pending.setup;
  pending = undefined;
  return setup;
}

export async function openAudio() {
  if (!window.AudioContext) throw new Error('此浏览器不支持实时语音，请换用新版浏览器');
  const context = new AudioContext({ latencyHint: 'interactive' });
  let timer: number | undefined;
  try {
    await Promise.race([context.resume(), new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error('播放被浏览器暂停，请允许声音后重试')), 4000);
    })]);
    if (context.state !== 'running') throw new Error('浏览器未启动声音，请允许播放后重试');
    return context;
  } catch (error) {
    void context.close();
    throw error;
  } finally { window.clearTimeout(timer); }
}

type Init = Extract<VoiceCommand, { token: string }>;
type Start = { [K in Init['type']]: Omit<Extract<Init, { type: K }>, 'token'> }[Init['type']];

class VoiceChannel {
  private ws: WebSocket;
  private closed = false;
  private timer: number;

  constructor(start: Start, receive: (event: VoiceEvent | ArrayBuffer) => void, private error: (message: string) => void) {
    const token = getAuthToken();
    if (!token) throw new Error('请先登录后使用面试语音');
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = this.ws = new WebSocket(protocol + '//' + window.location.host + '/ws/interview-voice');
    ws.binaryType = 'arraybuffer';
    this.timer = window.setTimeout(() => this.fail('语音服务连接超时，请检查网络后重试'), 18000);
    ws.onopen = () => this.send({ ...start, token });
    ws.onmessage = ({ data }) => {
      if (this.closed) return;
      try {
        if (data instanceof ArrayBuffer) return receive(data);
        const event = VoiceEventSchema.parse(JSON.parse(data));
        if (event.type === 'error') return this.fail(event.message);
        if (event.type === 'ready') window.clearTimeout(this.timer);
        if (event.type === 'done') this.close();
        receive(event);
      } catch (error) {
        console.error('面试语音处理失败', error instanceof Error ? error.name : 'UnknownError');
        this.fail('无法处理面试语音，请重新连接');
      }
    };
    ws.onerror = ws.onclose = () => this.fail('语音连接中断，请检查网络后重试');
  }

  send(data: VoiceCommand | ArrayBuffer) {
    if (this.closed) return;
    if (this.ws.bufferedAmount > 64000) return this.fail('语音发送积压，请检查网络后重新连接');
    try { this.ws.send(data instanceof ArrayBuffer ? data : JSON.stringify(data)); }
    catch { this.fail('语音发送失败，请重新连接'); }
  }

  private fail(message: string) {
    if (this.closed) return;
    this.close();
    this.error(message);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    window.clearTimeout(this.timer);
    this.ws.onopen = this.ws.onmessage = this.ws.onerror = this.ws.onclose = null;
    this.ws.close();
  }
}

// Keep incomplete Markdown and the private evaluation tail out of the audio stream.
export function spokenText(text: string): string {
  return text.split(/<!--|\[错误\]/, 1)[0]
    .replace(/```[\s\S]*?(?:```|$)/g, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^(?:\s*[-#*>]+|\d+[.)、])\s+/gm, '')
    .replace(/[*_`~]/g, '').trim();
}

export class QuestionAudio {
  private channel?: VoiceChannel;
  private sources = new Set<AudioBufferSourceNode>();
  private next = 0;
  private ready = false;
  private ended = false;
  private stopped = false;
  private pending = '';
  private sent = false;
  private complete = false;
  private analyser: AnalyserNode;
  private gain: GainNode;
  private samples = new Float32Array(256);

  constructor(private setup: VoiceSetup, private handlers: {
    speaking(): void; buffering?(): void; done(): void; error(message: string): void;
  }, private sessionId?: string) {
    this.analyser = setup.context.createAnalyser();
    this.analyser.fftSize = this.samples.length;
    this.gain = setup.context.createGain();
    this.analyser.connect(this.gain).connect(setup.context.destination);
  }

  lowerVolume(duck: boolean) {
    const volume = this.gain.gain;
    const now = this.setup.context.currentTime;
    volume.cancelScheduledValues(now);
    volume.setTargetAtTime(duck ? 0.2 : 1, now, duck ? 0.02 : 0.08);
  }

  level() {
    this.analyser.getFloatTimeDomainData(this.samples);
    return Math.sqrt(this.samples.reduce((sum, sample) => sum + sample * sample, 0) / this.samples.length);
  }

  private fail = (message: string) => {
    if (this.stopped) return;
    this.stop();
    this.handlers.error(message);
  };

  private connect() {
    if (this.channel || this.stopped) return;
    const { context, options } = this.setup;
    if (context.state !== 'running') return this.fail('浏览器暂停了声音，请点击重播');
    try {
      this.channel = new VoiceChannel(this.sessionId ? { type: 'speak', sessionId: this.sessionId, options } : { type: 'preview', options },
        event => {
          if (event instanceof ArrayBuffer) this.play(event);
          else if (event.type === 'ready') { this.ready = true; this.flush(); }
          else if (event.type === 'done') { this.ended = true; this.checkEnd(); }
        }, this.fail);
    } catch (error) { this.fail(error instanceof Error ? error.message : '语音连接失败'); }
  }

  preview() { this.connect(); }

  append(token: string) {
    if (this.stopped || this.complete) return;
    this.pending += token;
    this.connect();
    this.flush();
  }

  finish() {
    if (this.stopped) return;
    this.complete = true;
    if (!this.channel) return this.fail('没有可朗读的提问');
    this.flush();
  }

  private flush() {
    if (!this.ready || this.stopped || !this.sessionId) return;
    // Send coherent phrases through one duplex task. Never send a token by itself.
    const end = this.complete ? this.pending.length :
      this.pending.split(/<!--|\[|```/, 1)[0].match(/^[\s\S]*[。！？；\n，]/)?.[0].length || 0;
    if (!end && !this.complete) return;
    const text = spokenText(this.pending.slice(0, end));
    this.pending = this.pending.slice(end);
    if (text) {
      this.sent = true;
      this.channel?.send({ type: 'text', text });
    }
    if (this.complete) {
      if (!this.sent) return this.fail('没有可朗读的提问');
      this.channel?.send({ type: 'finish' });
    }
  }

  private play(bytes: ArrayBuffer) {
    const { context } = this.setup;
    if (context.state !== 'running') return this.fail('浏览器暂停了声音，请点击重播');
    if (!bytes.byteLength || bytes.byteLength % 2) return this.fail('语音数据格式错误');
    const view = new DataView(bytes);
    const buffer = context.createBuffer(1, bytes.byteLength / 2, speechFormat.outputRate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.analyser);
    source.onended = () => {
      source.disconnect();
      this.sources.delete(source);
      if (!this.ended && !this.sources.size) this.handlers.buffering?.();
      this.checkEnd();
    };
    const start = Math.max(context.currentTime + 0.015, this.next);
    source.start(start);
    this.sources.add(source);
    if (this.sources.size === 1) this.handlers.speaking();
    this.next = start + buffer.duration;
  }

  private checkEnd() {
    if (!this.ended || this.stopped || this.sources.size) return;
    if (!this.next) return this.fail('未收到合成语音');
    this.stop();
    this.handlers.done();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.channel?.close();
    for (const source of this.sources) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    this.sources.clear();
    this.analyser.disconnect();
    this.gain.disconnect();
  }
}

const modules = new WeakMap<AudioContext, Promise<void>>();
export class InterviewMic {
  private stream?: MediaStream;
  private channel?: VoiceChannel;
  private processor?: AudioWorkletNode;
  private source?: MediaStreamAudioSourceNode;
  private stopped = false;
  private timer?: number;
  private listening = false;
  private finishing = false;

  constructor(private context: AudioContext, private sessionId: string, private callbacks: {
    ready(): void; finished(): void; level(rms: number): void; transcript(text: string, final: boolean): void; error(message: string): void;
  }) {}

  private fail = (message: string) => {
    if (this.stopped) return;
    this.stop();
    this.callbacks.error(message);
  };

  async start() {
    const context = this.context;
    try {
      if (!navigator.mediaDevices?.getUserMedia || !context.audioWorklet) return this.fail('实时收音需要 HTTPS 和支持 AudioWorklet 的浏览器');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: {
        channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
      } });
      if (this.stopped) { stream.getTracks().forEach(track => track.stop()); return; }
      this.stream = stream;
      const track = stream.getAudioTracks()[0];
      if (!track || track.readyState !== 'live') return this.fail('未获取到可用麦克风，请检查设备');
      track.onended = () => this.fail('麦克风已断开，请重新开麦');
      let loaded = modules.get(context);
      if (!loaded) {
        loaded = context.audioWorklet.addModule(new URL('./copilot-pcm-worklet.js?no-inline', import.meta.url).href);
        modules.set(context, loaded);
        loaded.catch(() => modules.delete(context));
      }
      await loaded;
      if (this.stopped) return;
      if (context.sampleRate < speechFormat.inputRate) return this.fail('麦克风采样率低于 16 kHz，请更换音频设备');
      const source = this.source = context.createMediaStreamSource(stream);
      const processor = this.processor = new AudioWorkletNode(context, 'copilot-pcm', {
        processorOptions: { inputRate: context.sampleRate, outputRate: speechFormat.inputRate },
      });
      processor.onprocessorerror = () => this.fail('麦克风音频处理失败，请重新开麦');
      let last = Date.now();
      this.timer = window.setInterval(() => {
        if (Date.now() - last > 4000 || track.muted) this.fail('麦克风收音中断，请检查设备后重新开麦');
      }, 1000);
      processor.port.onmessage = ({ data }: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
        if (this.stopped) return;
        last = Date.now();
        if (!this.listening) return;
        this.channel?.send(data.pcm);
        this.callbacks.level(data.rms);
      };
      source.connect(processor).connect(context.destination);
      this.listen();
    } catch (error) {
      this.fail(error instanceof Error && error.name === 'NotAllowedError' ? '未获麦克风授权，请允许访问后重新开麦' :
        '无法启动收音，请检查麦克风和浏览器权限。' + (error instanceof Error ? error.message : ''));
    }
  }

  // Keep the device open, but scope recognition to one answer. A finished
  // socket cannot inject late captions into the following question.
  listen() {
    if (this.stopped || this.channel || !this.processor) return;
    try {
      this.channel = new VoiceChannel({ type: 'listen', sessionId: this.sessionId }, event => {
        if (event instanceof ArrayBuffer) return this.fail('语音识别响应异常');
        if (event.type === 'ready') {
          this.listening = true;
          this.callbacks.ready();
        } else if (event.type === 'done') {
          if (!this.finishing) return this.fail('语音识别意外结束，请重新开麦');
          this.finishing = false;
          this.channel = undefined;
          this.callbacks.finished();
        } else if (event.type === 'interim' || event.type === 'final') {
          this.callbacks.transcript(event.text, event.type === 'final');
        }
      }, this.fail);
    } catch (error) { this.fail(error instanceof Error ? error.message : '语音识别连接失败'); }
  }

  finish() {
    if (this.stopped || this.finishing) return;
    if (!this.listening || !this.channel) return this.fail('语音识别尚未就绪，请重新开麦');
    this.listening = false;
    this.finishing = true;
    this.channel.send({ type: 'finish' });
  }

  stop() {
    this.stopped = true;
    window.clearInterval(this.timer);
    this.channel?.close();
    if (this.processor) {
      this.processor.port.onmessage = null;
      this.processor.port.close();
      this.processor.disconnect();
    }
    this.source?.disconnect();
    this.stream?.getTracks().forEach(track => { track.onended = null; track.stop(); });
  }
}
