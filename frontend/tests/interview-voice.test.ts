import { afterEach, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { readFileSync } from "node:fs";
import { defaultSpeech, handoffVoice, InterviewMic, QuestionAudio, spokenText, takeVoice } from "../src/lib/interview-audio";
import { InterviewConversation, isPlaybackEcho, pauseDuration } from "../src/lib/interview-conversation";
import { InterviewClock } from "../src/lib/interview-clock";
import { SESSION_KEY } from "../src/lib/authSession";

const restore: Array<() => void> = [];
afterEach(() => { while (restore.length) restore.pop()!(); });

function replace(owner: object, key: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(owner, key);
  Object.defineProperty(owner, key, { configurable: true, value });
  restore.push(() => {
    if (previous) Object.defineProperty(owner, key, previous);
    else Reflect.deleteProperty(owner, key);
  });
}

test("a short thinking pause is distinct from a complete answer, explicit hold, or manual mode", () => {
  expect(pauseDuration("我负责订单服务。", 3)).toBe(3000);
  expect(pauseDuration("当时因为，", 2)).toBe(6000);
  expect(pauseDuration("嗯……", 3)).toBe(6000);
  for (const phrase of ["让我想想。", "请稍等一下", ""]) expect(pauseDuration(phrase, 3)).toBe(Infinity);
  expect(pauseDuration("手动回答", 0)).toBe(Infinity);
});

test("identifies loudspeaker feedback without discarding a reply about the same project", () => {
  const question = "你好，能聊聊订单系统的延迟问题吗？";
  expect(isPlaybackEcho("能聊聊订单系统的延迟问题", question)).toBe(true);
  expect(isPlaybackEcho("你好能聊聊订单系统的延时问题吗", question)).toBe(true);
  expect(isPlaybackEcho("订单系统的延迟是我负责排查的。", question)).toBe(false);
  expect(isPlaybackEcho("我想先澄清一点", question)).toBe(false);
});

test("never speaks internal evaluations, code fences, markdown links or errors", () => {
  expect(spokenText("**请介绍** [Redis](https://example.com)？<!--EVAL:{\"score\":8}-->")).toBe("请介绍 Redis？");
  expect(spokenText("说说思路。\n```js\nconst x = 1;\n```")).toBe("说说思路。");
  expect(spokenText("[错误] 连接失败")).toBe("");
});

test.each([16000, 44100, 48000])("worklet converts %i Hz into continuous mono PCM16 frames", rate => {
  const frames: Array<{ pcm: ArrayBuffer; rms: number }> = [];
  let processor;
  runInNewContext(readFileSync(new URL("../src/lib/copilot-pcm-worklet.js", import.meta.url), "utf8"), {
    AudioWorkletProcessor: class { port = { postMessage(data) { frames.push(data); } }; },
    registerProcessor(_name, Class) {
      processor = new Class(rate === 16000 ? {} : { processorOptions: { inputRate: rate, outputRate: 16000 } });
    },
  });
  for (let i = 0; i < rate; i += 128) processor.process([[new Float32Array(128).fill(-0.5)]]);
  expect(frames.length).toBe(10);
  for (const frame of frames) {
    expect(frame.pcm.byteLength).toBe(3200);
    expect(new DataView(frame.pcm).getInt16(0, true)).toBe(-16384);
    expect(frame.rms).toBeCloseTo(0.5);
  }
});

test("audio handoff is session-specific and one use only", () => {
  const setup = { context: {} as AudioContext, options: defaultSpeech, captions: false };
  handoffVoice("first", setup);
  expect(takeVoice("other")).toBeUndefined();
  expect(takeVoice("first")).toBe(setup);
  expect(takeVoice("first")).toBeUndefined();
});

test("denied permission is visible and late permission cannot revive a stopped mic", async () => {
  const errors: string[] = [];
  const callbacks = { ready() { throw Error("should not start"); }, finished() {}, transcript() {}, level() {}, error(message: string) { errors.push(message); } };
  const context = { audioWorklet: {} } as AudioContext;
  replace(navigator, "mediaDevices", { getUserMedia: async () => { throw Object.assign(new Error(), { name: "NotAllowedError" }); } });
  await new InterviewMic(context, "s", callbacks).start();
  expect(errors[0]).toContain("未获麦克风授权");
  let stopped = false;
  replace(navigator, "mediaDevices", { getUserMedia: async () => ({ getTracks: () => [{ stop() { stopped = true; } }] }) });
  const mic = new InterviewMic(context, "s", callbacks);
  const pending = mic.start();
  mic.stop();
  await pending;
  expect(stopped).toBe(true);
  expect(errors.length).toBe(1);
});

function playerHarness() {
  const events: string[] = [];
  const sent: Array<{ type: string; text?: string }> = [];
  const sockets = [];
  const sources: Array<{ stopped: boolean; onended(): void }> = [];
  replace(globalThis, "localStorage", { getItem: key => key === SESSION_KEY ? JSON.stringify({ token: "test", user: { id: "u" } }) : null });
  replace(globalThis, "WebSocket", class {
    constructor(url: string) { expect(url).not.toContain("test"); sockets.push(this); }
    send(data) { sent.push(JSON.parse(data)); }
    close() {}
  });
  const context = {
    state: "running", currentTime: 0,
    createAnalyser: () => ({ connect(node) { return node; }, disconnect() {} }),
    createGain: () => ({ connect() {}, disconnect() {} }),
    createBuffer: (_n, count, rate) => ({ getChannelData: () => new Float32Array(count), duration: count / rate }),
    createBufferSource: () => {
      const source = { stopped: false, start() {}, stop() { this.stopped = true; }, connect() {}, disconnect() {}, onended() {} };
      sources.push(source);
      return source;
    },
  } as unknown as AudioContext;
  const player = new QuestionAudio({ context, options: defaultSpeech, captions: false }, {
    done: () => events.push("done"), speaking: () => events.push("speaking"),
    buffering: () => events.push("buffering"), error: message => events.push(message),
  }, "s");
  player.append("你好，");
  const [socket] = sockets;
  socket.onopen();
  socket.onmessage({ data: JSON.stringify({ type: "ready" }) });
  const receiveAudio = () => socket.onmessage?.({ data: new ArrayBuffer(320) });
  return { player, events, sent, socket, sources, receiveAudio };
}

test("streams phrases before completion, hides a split marker and waits for playback to drain", () => {
  const h = playerHarness();
  expect(h.sent[1]).toEqual({ type: "text", text: "你好，" });
  h.player.append("请介绍项目。<!-");
  h.player.append("-EVAL:{\"brief\":\"不应朗读。\"}-->");
  h.player.finish();
  expect(h.sent.slice(2)).toEqual([{ type: "text", text: "请介绍项目。" }, { type: "finish" }]);
  h.receiveAudio();
  h.socket.onmessage({ data: JSON.stringify({ type: "done" }) });
  expect(h.events).toEqual(["speaking"]);
  h.sources[0].onended();
  expect(h.events).toEqual(["speaking", "done"]);
});

test("signals buffering only when queued audio has run out before the end", () => {
  const h = playerHarness();
  h.receiveAudio();
  h.receiveAudio();
  h.sources[0].onended();
  expect(h.events).toEqual(["speaking"]);
  h.sources[1].onended();
  h.receiveAudio();
  h.player.finish();
  h.socket.onmessage({ data: JSON.stringify({ type: "done" }) });
  h.sources[2].onended();
  expect(h.events).toEqual(["speaking", "buffering", "speaking", "done"]);
});

test("interruption clears all scheduled audio and rejects late tokens and PCM", () => {
  const h = playerHarness();
  h.receiveAudio();
  h.receiveAudio();
  h.player.stop();
  h.player.append("不再播放。");
  h.receiveAudio();
  expect(h.sources.length).toBe(2);
  expect(h.sources.every(source => source.stopped)).toBe(true);
  expect(h.sent.length).toBe(2);
  expect(h.events).toEqual(["speaking"]);
});

test("an interrupted connection is an error and never a successful completion", () => {
  const h = playerHarness();
  h.socket.onclose();
  h.player.finish();
  expect(h.events).toHaveLength(1);
  expect(h.events[0]).toContain("语音连接中断");
});

// Drive the real mic, player and conversation with independently scheduled ASR,
// SSE and Web Audio events. No physical device, network, or wall-clock sleeps.
async function conversationHarness(question = "", clock?: InterviewClock) {
  let now = 10000;
  const intervals = new Map<number, () => void>();
  let seq = 0;
  replace(Date, "now", () => now);
  replace(window, "setInterval", (fn: () => void) => { intervals.set(++seq, fn); return seq; });
  replace(window, "clearInterval", (id: number) => intervals.delete(id));
  replace(document, "hidden", false);
  replace(globalThis, "localStorage", { getItem: key => key === SESSION_KEY ? JSON.stringify({ token: "test", user: { id: "u" } }) : null });
  const sockets: FakeSocket[] = [];
  class FakeSocket {
    sent: string[] = [];
    onopen?: () => void;
    onmessage?: (event: { data: string | ArrayBuffer }) => void;
    constructor() { sockets.push(this); }
    send(data: string | ArrayBuffer) { if (typeof data === "string") this.sent.push(JSON.parse(data).type); }
    close() {}
    event(type: string, text?: string) {
      this.onmessage?.({ data: JSON.stringify(type === "error" ? { type, message: text } : { type, text }) });
    }
    pcm() { this.onmessage?.({ data: new ArrayBuffer(4800) }); }
    ready() { this.onopen!(); this.event("ready"); }
  }
  replace(globalThis, "WebSocket", FakeSocket);
  const port = { onmessage: null as null | ((e: { data: { pcm: ArrayBuffer; rms: number } }) => void), close() {} };
  const node = { connect(node) { return node; }, disconnect() {} };
  const track = { readyState: "live", stop() {} };
  replace(navigator, "mediaDevices", { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) });
  replace(globalThis, "AudioWorkletNode", class { port = port; connect = node.connect; disconnect = node.disconnect; });
  const sources: Array<{ stopped: boolean; onended(): void }> = [];
  const volumes: number[] = [];
  const contexts: FakeContext[] = [];
  class FakeContext {
    state = "running";
    currentTime = 0;
    sampleRate = 48000;
    audioWorklet = { async addModule() {} };
    constructor() { contexts.push(this); }
    async resume() {}
    async close() { this.state = "closed"; }
    createMediaStreamSource() { expect(this.state).toBe("running"); return node; }
    createAnalyser() { return node; }
    createGain() { return { ...node, gain: { cancelScheduledValues() {}, setTargetAtTime(value: number) { volumes.push(value); } } }; }
    createBuffer(_n: number, count: number, rate: number) { return { getChannelData: () => new Float32Array(count), duration: count / rate }; }
    createBufferSource() {
      expect(this.state).toBe("running");
      const source = { ...node, start() {}, stop() { this.stopped = true; }, stopped: false, onended() {} };
      sources.push(source); return source;
    }
  }
  replace(window, "AudioContext", FakeContext);
  replace(globalThis, "AudioContext", FakeContext);
  const context = new FakeContext() as unknown as AudioContext;
  const answers: string[] = [];
  const call = new InterviewConversation({ context, options: defaultSpeech, captions: false }, "test", question, "", text => {
    answers.push(text); call.beginTurn();
  }, clock);
  restore.push(() => call.dispose());
  call.start();
  await Bun.sleep(0);
  const mic = sockets[0];
  if (!clock?.paused) mic.ready();
  function frames(count: number, rms = 0) {
    for (let i = 0; i < count; i++) {
      now += 100;
      port.onmessage?.({ data: { pcm: new ArrayBuffer(3200), rms } });
      for (const fn of intervals.values()) fn();
    }
  }
  const visibility = (hidden: boolean) => {
    replace(document, "hidden", hidden);
    document.dispatchEvent(new window.Event("visibilitychange"));
  };
  return { call, mic, sockets, answers, frames, sources, volumes, contexts, FakeContext, visibility };
}

test("a paused voice handoff releases the original audio and waits for Continue before opening the mic", async () => {
  const clock = new InterviewClock(45);
  clock.setPaused(true);
  const { call, contexts, sockets } = await conversationHarness("介绍一下项目？", clock);
  expect(contexts[0].state).toBe("closed");
  expect(sockets).toHaveLength(0);
  clock.setPaused(false);
  await Bun.sleep(0);
  sockets[0].ready(); sockets[1].ready(); sockets[1].pcm();
  expect(call.snapshot()).toMatchObject({ mic: "live", playback: "playing" });
});

test("returning from a hidden tab waits for Continue, then restarts the interrupted question on fresh audio", async () => {
  const clock = new InterviewClock(45);
  const { call, contexts, visibility, sockets, answers, sources } = await conversationHarness("介绍一下项目？", clock);
  sockets[1].ready(); sockets[1].pcm();
  visibility(true);
  expect(clock.paused).toBeTrue();
  expect(sources[0].stopped).toBeTrue();
  expect(contexts[0].state).toBe("closed");
  visibility(false);
  expect(call.snapshot()).toMatchObject({ mic: "muted", playback: "idle" });
  expect(contexts).toHaveLength(1);
  expect(sockets).toHaveLength(2);
  clock.setPaused(false);
  await Bun.sleep(0);
  expect(contexts).toHaveLength(2);
  expect(call.setup.context).toBe(contexts[1]);
  sockets[2].ready(); sockets[3].ready(); sockets[3].pcm();
  expect(sockets[3].sent).toEqual(["speak", "text", "finish"]);
  expect(call.snapshot()).toMatchObject({ mic: "live", playback: "playing" });
  sockets[3].event("done"); sources[1].onended();
  sockets[2].event("final", "我负责订单服务。");
  call.send(); sockets[2].event("done");
  call.token("你如何处理并发？"); call.completeTurn();
  sockets[4].ready(); sockets[5].ready(); sockets[5].pcm();
  expect(call.snapshot().playback).toBe("playing");
  expect(contexts).toHaveLength(2);
  expect(answers).toEqual(["我负责订单服务。"]);
});

test("resuming during an answer keeps the partial draft without replay or automatic submission", async () => {
  const clock = new InterviewClock(45);
  const { call, mic, visibility, sockets, answers, frames } = await conversationHarness("", clock);
  mic.event("interim", "我想补充一点");
  visibility(true); visibility(false);
  clock.setPaused(false);
  await Bun.sleep(0);
  sockets[1].ready();
  frames(60);
  expect(call.snapshot()).toMatchObject({ mic: "live", answer: "我想补充一点", confirmDraft: true, playback: "idle" });
  expect(sockets).toHaveLength(2);
  expect(answers).toEqual([]);
});

test("returning to a muted call restores only the interrupted interviewer", async () => {
  const clock = new InterviewClock(45);
  const { call, visibility, sockets } = await conversationHarness("请继续。", clock);
  sockets[1].ready(); sockets[1].pcm();
  call.mute();
  visibility(true); visibility(false);
  clock.setPaused(false);
  await Bun.sleep(0);
  sockets[2].ready(); sockets[2].pcm();
  expect(sockets[2].sent).toEqual(["speak", "text", "finish"]);
  expect(call.snapshot()).toMatchObject({ mic: "muted", playback: "playing" });
  expect(sockets).toHaveLength(3);
});

test("a second pause cancels pending audio and preserves the original mic and question", async () => {
  const clock = new InterviewClock(45);
  const { call, visibility, contexts, sockets } = await conversationHarness("请继续。", clock);
  visibility(true); visibility(false);
  clock.setPaused(false);
  expect(call.snapshot().restoring).toBeTrue();
  call.unmute(); call.replay();
  visibility(true); visibility(false);
  clock.setPaused(false);
  await Bun.sleep(0);
  expect(contexts[1].state).toBe("closed");
  expect(call.setup.context).toBe(contexts[2]);
  expect(sockets).toHaveLength(3);
  sockets[2].ready(); sockets[3].ready(); sockets[3].pcm();
  expect(call.snapshot()).toMatchObject({ restoring: false, mic: "live", playback: "playing" });
});

test("failed audio restoration pauses visibly and a user retry retains the interrupted question", async () => {
  const clock = new InterviewClock(45);
  const { call, contexts, FakeContext, sockets } = await conversationHarness("请继续。", clock);
  clock.setPaused(true);
  FakeContext.prototype.resume = async function () { this.state = "suspended"; };
  clock.setPaused(false);
  await Bun.sleep(0);
  expect(clock.paused).toBeTrue();
  expect(contexts[1].state).toBe("closed");
  expect(call.snapshot()).toMatchObject({ restoring: false, mic: "muted", playback: "idle", captions: true });
  expect(call.snapshot().audioError).toContain("声音恢复失败");
  expect(sockets).toHaveLength(2);
  FakeContext.prototype.resume = async function () { this.state = "running"; };
  clock.setPaused(false);
  await Bun.sleep(0);
  sockets[2].ready(); sockets[3].ready(); sockets[3].pcm();
  expect(call.snapshot()).toMatchObject({ mic: "live", playback: "playing", audioError: "" });
});

test("leaving while audio opens closes the late context without reconnecting", async () => {
  const clock = new InterviewClock(45);
  const { call, contexts, sockets } = await conversationHarness("请继续。", clock);
  clock.setPaused(true);
  clock.setPaused(false);
  call.dispose();
  await Bun.sleep(0);
  expect(contexts.map(context => context.state)).toEqual(["closed", "closed"]);
  expect(sockets).toHaveLength(2);
});

test("late recognition after an answer cannot cancel the next question while the interviewer is thinking", async () => {
  const { call, mic, answers } = await conversationHarness();
  mic.event("final", "我负责订单服务。");
  call.send();
  expect(mic.sent).toEqual(["listen", "finish"]);
  mic.event("done");
  expect(answers).toEqual(["我负责订单服务。"]);
  mic.event("final", "上一句迟到的字幕");
  call.token("你如何处理并发？");
  call.completeTurn();
  expect(call.snapshot().playback).toBe("preparing");
  expect(call.draft).toBe("");
});

test("an empty follow-up reports an error instead of asking for another answer", async () => {
  const { call, mic, answers } = await conversationHarness();
  mic.event("final", "这是我的回答。");
  call.send(); mic.event("done");
  call.completeTurn();
  expect(call.snapshot()).toMatchObject({ waiting: false, mic: "muted" });
  expect(call.snapshot().audioError).toContain("未收到面试官的提问");
  expect(answers).toEqual(["这是我的回答。"]);
});

test("stray partials and short sounds do not truncate a question even after stream completion", async () => {
  const { call, mic, sockets, sources, frames } = await conversationHarness("你是如何处理并发请求的？");
  const speech = sockets[1];
  speech.ready(); speech.pcm();
  frames(2, 0.06);
  mic.event("interim", "嗯");
  expect(call.snapshot().playback).toBe("playing");
  speech.event("done");
  expect(call.snapshot().playback).toBe("playing");
  sources[0].onended();
  expect(call.snapshot().playback).toBe("idle");
  mic.event("final", "嗯。");
  expect(call.draft).toBe("");
  mic.event("final", "我的方案是加锁。");
  expect(call.draft).toBe("我的方案是加锁。");
});

test("steady background noise does not keep postponing a finalized answer", async () => {
  const { call, mic, answers, frames } = await conversationHarness();
  mic.event("final", "我负责订单服务。");
  frames(60, 0.055);
  expect(mic.sent).toEqual(["listen", "finish"]);
  mic.event("done");
  expect(answers).toEqual(["我负责订单服务。"]);
  expect(call.snapshot().waiting).toBeTrue();
});

test("manual finish during recognition requests the last words and submits once", async () => {
  const { call, mic, answers } = await conversationHarness();
  mic.event("final", "第一点。");
  mic.event("interim", "第二");
  call.send(); call.send();
  expect(mic.sent).toEqual(["listen", "finish"]);
  expect(answers).toEqual([]);
  mic.event("interim", "");
  mic.event("final", "第二点。");
  mic.event("done");
  expect(answers).toEqual(["第一点。第二点。"]);
});

test("keeps one mic device across turns but closes the previous recognizer before the next question", async () => {
  const { call, mic, sockets, sources, frames, answers } = await conversationHarness();
  mic.event("final", "回答一。");
  const late = mic.onmessage!;
  call.send(); mic.event("done");
  call.token("接下来，");
  const next = sockets[1];
  next.ready();
  const speech = sockets[2];
  speech.ready();
  next.event("interim", "准备阶段不应被打断");
  speech.pcm();
  late({ data: JSON.stringify({ type: "final", text: "之前的答案" }) });
  frames(6, 0.05);
  next.event("interim", "接下来");
  sources[0].onended();
  expect(call.snapshot().playback).toBe("preparing");
  next.event("final", "一段背景音");
  call.token("如何设计幂等？");
  call.completeTurn();
  speech.pcm(); speech.event("done");
  expect(call.snapshot().playback).toBe("playing");
  expect(call.draft).toBe("");
  sources[1].onended();
  expect(call.snapshot().playback).toBe("idle");
  next.event("final", "回答二。");
  frames(31);
  expect(next.sent).toEqual(["listen", "finish"]);
  next.event("done");
  expect(answers).toEqual(["回答一。", "回答二。"]);
});

test("sustained voice needs a clear final phrase or growing non-echo words to interrupt", async () => {
  const { call, mic, frames, sockets, sources } = await conversationHarness("请介绍你的工作内容。");
  sockets[1].ready(); sockets[1].pcm();
  mic.event("final", "没有对应音频的识别文字");
  frames(5, 0.06);
  mic.event("interim", "请介绍你的工作内容");
  mic.event("final", "嗯嗯嗯嗯");
  mic.event("interim", "我想先澄清");
  mic.event("interim", "我想先澄清");
  expect(call.snapshot().playback).toBe("playing");
  mic.event("interim", "我想先澄清一点");
  expect(sources[0].stopped).toBeTrue();
  expect(call.snapshot().playback).toBe("idle");
  mic.event("final", "我想先澄清一点。");
  expect(call.draft).toBe("我想先澄清一点。");
});

test("an isolated hypothesis expires even with continuous noise, sustained speech can still interrupt", async () => {
  const { call, mic, frames, sockets, sources, volumes } = await conversationHarness("请举个例子。");
  sockets[1].ready(); sockets[1].pcm();
  frames(5, 0.06);
  mic.event("interim", "我可以补充");
  frames(15, 0.06);
  expect(volumes.at(-1)).toBe(1);
  mic.event("interim", "我可以补充一点");
  expect(call.snapshot().playback).toBe("playing");
  mic.event("final", "我可以补充一点。");
  expect(sources[0].stopped).toBeTrue();
  expect(call.draft).toBe("我可以补充一点。");
});

test("manual interruption still stops playback instantly", async () => {
  const { call, sockets, sources, mic } = await conversationHarness("请举一个例子。");
  sockets[1].ready(); sockets[1].pcm();
  call.interrupt();
  expect(sources[0].stopped).toBeTrue();
  mic.event("final", "好的。");
  expect(call.draft).toBe("好的。");
});

test("speech progress resets the pause, duplicate interim updates do not stall auto finish", async () => {
  const { call, mic, frames, answers } = await conversationHarness();
  mic.event("final", "第一句。");
  frames(28);
  frames(4, 0.05);
  expect(mic.sent).toEqual(["listen"]);
  mic.event("interim", "然后");
  frames(35);
  expect(mic.sent).toEqual(["listen"]);
  mic.event("interim", "然后优化接口");
  for (let i = 0; i < 4; i++) {
    frames(9);
    mic.event("interim", "然后优化接口");
  }
  expect(call.snapshot().finalizing).toBeTrue();
  mic.event("final", "然后优化接口耗时。");
  mic.event("done");
  expect(answers).toEqual(["第一句。然后优化接口耗时。"]);
});

test.each(["timeout", "disconnect", "unconfirmed"])("retains unconfirmed words for explicit review on %s", async reason => {
  const { call, mic, frames, answers } = await conversationHarness();
  mic.event("interim", "最后的内容");
  call.send();
  if (reason === "timeout") frames(81);
  else if (reason === "disconnect") mic.event("error", "识别连接中断");
  else mic.event("done");
  expect(call.snapshot()).toMatchObject({ mic: "muted", confirmDraft: true, captions: true, finalizing: false });
  if (reason === "disconnect") expect(call.snapshot().micError).toContain("识别连接中断");
  expect(call.draft).toBe("最后的内容");
  mic.event("final", "不应出现");
  frames(60);
  expect(answers).toEqual([]);
  call.send(); call.send();
  expect(answers).toEqual(["最后的内容"]);
});

test("a thinking request recognized during automatic finish keeps the answer open", async () => {
  const { call, mic, frames, sockets, answers } = await conversationHarness();
  mic.event("interim", "请让");
  frames(31);
  expect(mic.sent).toEqual(["listen", "finish"]);
  mic.event("final", "请让我想一下。");
  mic.event("done");
  expect(answers).toEqual([]);
  expect(call.snapshot()).toMatchObject({ mic: "connecting", finalizing: false });
  const next = sockets[1];
  next.ready();
  frames(100);
  expect(next.sent).toEqual(["listen"]);
  next.event("final", "我会先排查慢查询。");
  frames(31);
  expect(next.sent).toEqual(["listen", "finish"]);
  next.event("done");
  expect(answers).toEqual(["请让我想一下。我会先排查慢查询。"]);
});

test("manual mode and explicit requests for thinking time suppress auto submission", async () => {
  const { call, mic, frames } = await conversationHarness();
  mic.event("final", "请让我想一下。");
  frames(120);
  call.setPause(0);
  mic.event("interim", "我的答案");
  frames(120);
  expect(mic.sent).toEqual(["listen"]);
  expect(call.draft).toBe("请让我想一下。我的答案");
  call.send();
  expect(mic.sent).toEqual(["listen", "finish"]);
});
