import { afterEach, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { readFileSync } from "node:fs";
import { defaultSpeech, handoffVoice, InterviewMic, QuestionAudio, spokenText, takeVoice } from "../src/lib/interview-audio";
import { isPlaybackEcho, pauseDuration } from "../src/lib/interview-conversation";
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
  const callbacks = { ready() { throw Error("should not start"); }, transcript() {}, level() {}, error(message: string) { errors.push(message); } };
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
