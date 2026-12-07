import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import Knowledge from "../src/pages/Knowledge";
import { clearSession, saveSession } from "../src/lib/authSession";

const originalFetch = globalThis.fetch;
const descriptors = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({ localStorage: window.localStorage, alert: () => {}, confirm: () => true })) {
  descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const first = "530d66cb-c4d5-4baa-a1c0-33b9e201c948", second = "9b168f66-96c1-4b27-8c15-b9806edc522c";
let root: Root | undefined, files: Array<{ document_id: string; filename: string; content: string }>, failSave = false;
let hold: Promise<void> | undefined, release: (() => void) | undefined;
let writes: Array<{ method: string; id: string | null; content?: string }>;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); }
const button = (label: string) => [...document.querySelectorAll("button")].find(value => value.textContent?.trim() === label)!;
const headers = () => [...document.querySelectorAll("span")].filter(value => value.textContent === "同名.md").map(value => value.parentElement!);
async function click(element: HTMLElement) { await act(async () => { element.click(); }); await settle(); }
async function input(value: string) {
  const textarea = document.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}
beforeEach(async () => {
  files = [{ document_id: first, filename: "同名.md", content: "第一份材料" }, { document_id: second, filename: "同名.md", content: "第二份材料" }];
  writes = []; failSave = false; hold = undefined; release = undefined;
  saveSession("synthetic-knowledge-token", { id: "synthetic-user" });
  globalThis.fetch = async (request, init) => {
    const url = new URL(String(request), "http://localhost"), method = init?.method ?? "GET";
    if (url.pathname === "/api/topics") return json({ java: { name: "合成主题", icon: "", dir: "logical-directory" } });
    if (url.pathname.endsWith("/high_freq")) return json({ content: "" });
    if (url.pathname.endsWith("/core")) return json(files);
    if (method === "PUT") {
      const body = JSON.parse(String(init?.body)); writes.push({ method, id: url.searchParams.get("document_id"), content: body.content });
      if (hold) await hold;
      if (failSave) return json({ error: "synthetic save failure" }, 503);
      return json({ ok: true });
    }
    if (method === "DELETE") { writes.push({ method, id: url.searchParams.get("document_id") }); return json({ ok: true }); }
    throw new Error(`Unexpected knowledge request: ${method} ${url.pathname}`);
  };
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root!.render(<Knowledge />); }); await settle(); await settle();
});
afterEach(async () => {
  release?.(); if (root) await act(async () => root!.unmount()); root = undefined; document.body.innerHTML = "";
});
afterAll(() => {
  clearSession();
  globalThis.fetch = originalFetch;
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test("same-name documents have separate drafts and edit/delete requests carry the selected stable identity", async () => {
  expect(headers()).toHaveLength(2); await click(button("编辑")); await input("第一份修改"); await click(button("保存"));
  expect(writes[0]).toEqual({ method: "PUT", id: first, content: "第一份修改" });
  await click(headers()[1]!); await click(button("编辑")); expect(document.querySelector("textarea")!.value).toBe("第二份材料");
  await click(button("取消"));
  const remove = headers()[1]!.querySelector<HTMLButtonElement>('button[title="删除文件"]')!; await click(remove);
  expect(writes[1]).toEqual({ method: "DELETE", id: second }); expect(headers()).toHaveLength(1);
  await click(headers()[0]!); expect(document.body.textContent).toContain("第一份修改");
});
test("a pending or failed save never displays success and preserves the editor draft", async () => {
  hold = new Promise(resolve => { release = resolve }); failSave = true;
  await click(button("编辑")); await input("失败后保留的草稿"); await click(button("保存"));
  expect(button("保存中…").disabled).toBe(true); expect(document.body.textContent).not.toContain("已保存");
  release!(); await settle();
  expect(document.querySelector("textarea")!.value).toBe("失败后保留的草稿"); expect(document.body.textContent).not.toContain("已保存");
});
