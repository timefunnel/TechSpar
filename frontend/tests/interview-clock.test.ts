import { expect, test } from "bun:test";
import { newCheckpoint, type InterviewCheckpoint, type InterviewTimingView } from "@techspar/contracts/events";
import { formatTime, InterviewClock, restoredClock, timingStats } from "../src/lib/interview-clock";

function session() {
  let now = 0;
  const clock = new InterviewClock(45, undefined, () => now);
  return { clock, advance: (ms: number) => { now += ms; } };
}

test("counts speech and thinking, excluding setup, playback gaps and manual pauses", () => {
  const { clock, advance } = session();
  advance(4000);
  clock.setActivity("speaking");
  advance(1200);
  clock.voicedFrame();
  clock.setActivity("wait");
  advance(1800);
  clock.setActivity("speaking");
  advance(800);
  clock.setActivity("answer");
  advance(1200);
  clock.voicedFrame();
  clock.setPaused(true);
  advance(30000);
  clock.voicedFrame();
  expect(() => clock.submit()).toThrow();
  expect(clock.answerMs).toBe(1200);
  clock.setPaused(false);
  advance(100);
  clock.voicedFrame();
  expect(clock.submit()).toMatchObject({ elapsed_ms: 3300, candidate_ms: 200, interviewer_ms: 2000, turn: 0 });
});

test("early playback in a stream belongs to the next turn, even when it exceeds the estimate", () => {
  const { clock, advance } = session();
  clock.setActivity("answer");
  advance(49 * 60000);
  const submitted = clock.submit();
  advance(8000);
  clock.setActivity("speaking");
  advance(900);
  clock.accepted();
  advance(1100);
  expect(clock.elapsed).toBe(submitted.elapsed_ms + 2000);
  expect(clock.stop()).toMatchObject({ elapsed_ms: 2000, interviewer_ms: 2000, turn: 1 });
  advance(20000);
  expect(formatTime(clock.elapsed)).toBe("49:02");
  expect(() => clock.submit()).toThrow();
});

test("a broken stream pauses the original turn, resuming text answers counts time again", () => {
  const { clock, advance } = session();
  clock.setActivity("answer");
  advance(800);
  clock.submit();
  advance(2000);
  clock.setActivity("speaking");
  advance(300);
  clock.failed();
  expect(clock.paused).toBeTrue();
  advance(4000);
  clock.setPaused(false);
  advance(200);
  expect(clock.checkpoint()).toMatchObject({ turn: 0, elapsed_ms: 1000, interviewer_ms: 0 });
});

test("restoration and review use each recorded interval exactly once", () => {
  const data: InterviewTimingView = {
    minutes: 30, phase: "closing",
    turns: [
      { phase: "self_intro", elapsed_ms: 30000, interviewer_ms: 5000, candidate_ms: 12000 },
      { phase: "technical", elapsed_ms: 40000, interviewer_ms: 8000, candidate_ms: 26000 },
    ],
    current: { ...newCheckpoint(2), elapsed_ms: 3000, interviewer_ms: 3000, paused: true, revision: 5 },
  };
  const clock = restoredClock(data);
  expect(clock.elapsed).toBe(73000);
  expect(clock.paused).toBeTrue();
  expect(clock.checkpoint()).toMatchObject({ turn: 2, revision: 6 });
  const stats = timingStats(data);
  expect(stats).toMatchObject({ total: 73000, candidate: 38000, interviewer: 16000, answers: 2, average: 28500 });
  expect([...stats.phases]).toEqual([["开场", 5000], ["自我介绍", 25000], ["技术基础", 40000], ["收尾", 3000]]);
  expect(() => restoredClock({})).toThrow("面试计时进度无效");
});

test("candidate questions count towards total time but do not shorten the average interview answer", () => {
  const stats = timingStats({
    minutes: 45, phase: "closing",
    turns: [
      { phase: "technical", elapsed_ms: 130000, interviewer_ms: 10000, candidate_ms: 85000 },
      { phase: "reverse_qa", elapsed_ms: 8000, interviewer_ms: 5000, candidate_ms: 2000 },
    ],
    current: newCheckpoint(2),
  });
  expect(stats).toMatchObject({ total: 138000, answers: 1, average: 120000 });
  expect(stats.phases.get("候选人反问")).toBe(8000);
});

test("unlimited interviews skip countdown, hiding the display does not pause", () => {
  const { clock, advance } = session();
  clock.setActivity("answer");
  clock.cycleDisplay();
  expect(clock.mode).toBe("remaining");
  clock.cycleDisplay();
  expect(clock.mode).toBe("hidden");
  advance(1200);
  clock.cycleDisplay();
  expect(clock.elapsed).toBe(1200);
  const unlimited = new InterviewClock(0);
  unlimited.cycleDisplay();
  expect(unlimited.mode).toBe("hidden");
  unlimited.cycleDisplay();
  expect(unlimited.mode).toBe("elapsed");
});

test("detaching an unchanged restored clock does not save or change its revision", () => {
  const clock = new InterviewClock(45, {
    minutes: 45, turns: [], current: { ...newCheckpoint(0), elapsed_ms: 3000, revision: 1 },
  }, () => 0);
  const samples: InterviewCheckpoint[] = [];
  const detach = clock.attach(async sample => { samples.push(sample); });
  clock.setActivity("answer");
  detach();
  expect(samples).toEqual([]);
  expect(clock.checkpoint().revision).toBe(2);
});

test("offline pauses locally and reconnecting saves the pause without resuming", async () => {
  const { clock, advance } = session();
  const samples: InterviewCheckpoint[] = [];
  const previous = Object.getOwnPropertyDescriptor(navigator, "onLine");
  const online = (value: boolean) => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value });
    window.dispatchEvent(new window.Event(value ? "online" : "offline"));
  };
  const detach = clock.attach(async sample => { samples.push(sample); });
  try {
    clock.setActivity("answer");
    advance(4000);
    online(false);
    advance(60000);
    clock.setPaused(false);
    expect(clock.paused).toBeTrue();
    expect(clock.error).toContain("网络已断开");
    expect(samples).toHaveLength(0);
    online(true);
    await Promise.resolve();
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ paused: true, elapsed_ms: 4000 });
    expect(clock.error).toBe("");
    expect(clock.paused).toBeTrue();
  } finally {
    detach();
    if (previous) Object.defineProperty(navigator, "onLine", previous);
    else Reflect.deleteProperty(navigator, "onLine");
  }
});

test("a stale save failure cannot undo a later resume, a current failure is visible", async () => {
  const { clock } = session();
  const rejects: Array<(error: Error) => void> = [];
  const detach = clock.attach(() => new Promise<void>((_, reject) => { rejects.push(reject); }));
  try {
    clock.setPaused(true);
    clock.setPaused(false);
    rejects[0](new Error("过期"));
    await Promise.resolve();
    expect(clock.paused).toBeFalse();
    expect(clock.error).toBe("");
    rejects[1](new Error("面试进度已更新"));
    await Promise.resolve();
    expect(clock.paused).toBeTrue();
    expect(clock.error).toBe("面试进度已更新");
  } finally { detach(); }
});
