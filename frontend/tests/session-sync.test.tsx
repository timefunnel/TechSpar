import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { Root } from "react-dom/client";
import TaskStatusContext, { type TaskStatusContextValue } from "../src/contexts/TaskStatusContextBase";
import { saveSession } from "../src/lib/authSession";

const browser = new Window({ url: "http://localhost" });
Object.defineProperty(browser, "SyntaxError", { configurable: true, value: SyntaxError });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({ window: browser, document: browser.document, navigator: browser.navigator,
  localStorage: browser.localStorage, HTMLElement: browser.HTMLElement, HTMLTextAreaElement: browser.HTMLTextAreaElement,
  HTMLInputElement: browser.HTMLInputElement, Node: browser.Node, Element: browser.Element, MutationObserver: browser.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true })) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { default: Interview } = await import("../src/pages/Interview");
const { createRoot } = await import("react-dom/client");
const originalFetch = globalThis.fetch;
let root: Root | undefined;
let calls: string[];
const taskContext: TaskStatusContextValue = { tasks: [], startTask() {}, dismissTask() {}, creatingSessionMode: null, setCreatingSessionMode() {} };
const packet = (mode: string, readOnly = true) => ({ session_id: "saved-session", mode, read_only: readOnly, status: "ongoing", topic: "java", questions: [{ id: "1", question: "合成事务问题" }, { id: "2", question: "合成第二题" }],
  transcript: [{ role: "assistant", content: "合成已保存问题" }, { role: "user", content: "合成历史回答" }], target_role: "合成岗位", job_description: "", meta: {}, can_continue: !readOnly, is_finished: false, has_review: false });
async function mount(data: ReturnType<typeof packet>, reply?: (url: string) => Response | Promise<Response>) {
  document.body.replaceChildren(document.createElement("div"));
  localStorage.clear(); saveSession("test-token", { id: "user-a" });
  calls = [];
  globalThis.fetch = async (input) => {
    const url = String(input); calls.push(url);
    if (url.endsWith("/resume")) return Response.json(data);
    if (reply) return reply(url);
    throw new Error(`Unexpected mutation ${url}`);
  };
  root = createRoot(document.body.firstElementChild!);
  await act(async () => root!.render(<TaskStatusContext.Provider value={taskContext}><MemoryRouter initialEntries={["/interview/saved-session"]}><Routes><Route path="/interview/:sessionId" element={<Interview />} /></Routes></MemoryRouter></TaskStatusContext.Provider>));
  await settle();
}
async function settle() { await act(async () => { await new Promise(done => setTimeout(done, 10)); }); }
async function type(text: string) {
  const textarea = document.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
    textarea.dispatchEvent(new browser.Event("input", { bubbles: true }));
  });
}
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; document.body.replaceChildren(); globalThis.fetch = originalFetch; localStorage.clear(); });
afterAll(() => { for (const [key, descriptor] of originals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } });

for (const mode of ["resume", "topic_drill", "jd_prep"]) test(`a synchronized ${mode} session exposes its saved content without writable controls`, async () => {
  await mount(packet(mode));
  expect(document.body.textContent).toContain("来自其他设备 · 只读");
  expect(document.body.textContent).toContain("合成历史回答");
  expect(document.body.textContent).toContain("合成事务问题");
  expect(document.querySelector("textarea")).toBeNull();
  expect(calls).toHaveLength(1);
});

test("a failed draft stays on the current question and retains the typed answer for explicit retry", async () => {
  await mount({ ...packet("topic_drill", false), transcript: [] }, () => new Response("合成保存失败", { status: 409 }));
  await type("需要保留的草稿");
  const next = Array.from(document.querySelectorAll("button")).find(button => button.textContent === "下一题")!;
  expect(next.disabled).toBeFalse();
  await act(async () => next.click()); await settle();
  expect(document.querySelector("textarea")!.value).toBe("需要保留的草稿");
  expect(document.querySelector('[role="alert"]')!.textContent).toContain("回答未保存");
  expect(document.body.textContent).toContain("合成事务问题");
  expect(calls.filter(url => url.includes("/draft/"))).toHaveLength(1);
});

test("an interrupted streaming request never submits a second paid request and restores the input", async () => {
  await mount({ ...packet("resume", false), questions: [] }, () => { throw new TypeError("合成网络中断"); });
  await type("需要保留的面试回答");
  const textarea = document.querySelector("textarea")!;
  await act(async () => textarea.dispatchEvent(new browser.KeyboardEvent("keydown", { bubbles: true, key: "Enter", ctrlKey: true })));
  await settle();
  expect(calls.filter(url => url.endsWith("/chat/stream"))).toHaveLength(1);
  expect(calls.filter(url => url.endsWith("/chat"))).toHaveLength(0);
  expect(textarea.value).toBe("需要保留的面试回答");
  expect(document.body.textContent).toContain("本次未自动重发");
});
