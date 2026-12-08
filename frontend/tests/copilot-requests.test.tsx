import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import DetailView from '../src/pages/copilot/DetailView';
import { saveSession } from '../src/lib/authSession';
import { readPendingCopilotPrep, savePendingCopilotPrep } from '../src/lib/pendingCopilotPrep';

const originalFetch = globalThis.fetch, storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: window.localStorage });
const prepId = '94554081-2dcd-4fe1-8aca-26c12d6cb867', jd = '合成岗位描述，负责服务设计和工程质量。'.repeat(4);
let root: Root | undefined, posts: Array<{ path: string; body: Record<string, unknown> }>, status: Record<string, unknown>, lose: boolean, calls: number;
async function settle() { await act(async () => { await new Promise(done => setTimeout(done, 0)); }); }
async function click(text: string) { const button = [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === text)!; expect(button).toBeDefined(); await act(async () => button.click()); await settle(); await settle(); }
async function mount(id: string | null = null) { const host = document.createElement('div'); document.body.append(host); root = createRoot(host); await act(async () => root!.render(<DetailView prepId={id} onBack={() => {}} onStartInterview={() => {}} />)); await settle(); await settle(); }
async function unmount() { if (root) await act(async () => root!.unmount()); root = undefined; document.body.replaceChildren(); }
beforeEach(() => {
  localStorage.clear(); saveSession('synthetic-copilot-token', { id: 'user-a' });
  posts = []; lose = true; calls = 0; status = { status: 'done', company: '合成公司', position: '合成岗位' };
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    if (path.endsWith('/resume/status')) return Response.json({ has_resume: false });
    if (path.endsWith('/profile')) return Response.json({ weak_points: [], topic_mastery: {} });
    if (init?.method === 'POST') {
      const body = init.body instanceof FormData ? Object.fromEntries(init.body.entries()) : JSON.parse(String(init.body));
      posts.push({ path, body });
      if (posts.length === 1) { calls++; if (lose) throw new TypeError('合成响应丢失'); }
      return Response.json({ prep_id: prepId });
    }
    if (path.endsWith(`/copilot/prep/${prepId}`)) return Response.json(status);
    throw new Error(`Unexpected Copilot request: ${path}`);
  };
});
afterEach(async () => { await unmount(); localStorage.clear(); globalThis.fetch = originalFetch; });
afterAll(() => { if (storage) Object.defineProperty(globalThis, 'localStorage', storage); else Reflect.deleteProperty(globalThis, 'localStorage'); });

test('lost preparation responses retain the exact draft and nonce and confirmation sends the same request', async () => {
  await mount(); const textarea = document.querySelector('textarea')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, jd); textarea.dispatchEvent(new window.Event('input', { bubbles: true })); });
  await click('开始准备'); expect(posts).toHaveLength(1); expect(calls).toBe(1);
  expect(textarea.value).toBe(jd); expect(textarea.disabled).toBe(true); expect(document.body.textContent).toContain('结果尚未确认');
  expect(readPendingCopilotPrep('user-a')).toMatchObject({ kind: 'start', body: { jd_text: jd, request_id: posts[0]!.body.request_id } });
  await click('确认上次提交结果'); expect(posts[1]).toEqual(posts[0]); expect(calls).toBe(1); expect(readPendingCopilotPrep('user-a')).toBeNull();
  expect(document.body.textContent).toContain('已就绪');
});

test('pending preparation survives remount and is isolated by account', async () => {
  const pending = { kind: 'start' as const, body: { request_id: crypto.randomUUID(), jd_text: jd, company: '原公司', position: '原岗位' } };
  savePendingCopilotPrep('user-a', pending); expect(readPendingCopilotPrep('user-b')).toBeNull();
  await mount(); expect(document.querySelector('textarea')!.value).toBe(jd); expect(posts).toHaveLength(0);
  await unmount(); await mount(); expect(document.body.textContent).toContain('确认上次提交结果');
  await click('确认上次提交结果'); expect(posts[0]!.body).toEqual(pending.body);
});

test('lost binding retry responses retain the original attempt and nonce and never start a new preparation', async () => {
  status = { status: 'error', error: '原绑定失败', can_retry_binding: true, task_attempt: 3, company: '', position: '' };
  await mount(prepId); expect(document.querySelector('[role=alert]')?.textContent).toContain('原绑定失败'); await click('重试绑定已保存成果');
  expect(posts[0]).toMatchObject({ path: expect.stringContaining(`/prep/${prepId}/retry`), body: { expected_attempt: 3, request_id: expect.any(String) } });
  status = { status: 'done', company: '', position: '' };
  await click('确认上次提交结果'); expect(posts[1]).toEqual(posts[0]); expect(calls).toBe(1); expect(readPendingCopilotPrep('user-a')).toBeNull();
});

test('remote preparations show read-only ownership and do not offer realtime or binding writes', async () => {
  status = { status: 'done', read_only: true, company: '', position: '' };
  await mount(prepId); expect(document.body.textContent).toContain('来自其他设备 · 只读');
  expect([...document.querySelectorAll('button')].some(button => button.textContent?.includes('开始面试辅助'))).toBe(false);
  expect(posts).toHaveLength(0);
});

test('a damaged pending request is retained and blocks a new submission instead of overwriting it', async () => {
  localStorage.setItem('techspar-copilot-pending:user-a', '{invalid');
  await mount(); expect(document.body.textContent).toContain('待确认的面试准备记录损坏'); expect(localStorage.getItem('techspar-copilot-pending:user-a')).toBe('{invalid');
  expect(posts).toHaveLength(0);
});

test('account changes cannot display or resubmit a pending preparation from the original account', async () => {
  savePendingCopilotPrep('user-a', { kind: 'start', body: { request_id: crypto.randomUUID(), jd_text: jd, company: '原账户私有公司', position: '' } });
  await mount(); saveSession('synthetic-user-b-token', { id: 'user-b' });
  await act(async () => root!.render(<DetailView prepId={null} onBack={() => {}} onStartInterview={() => {}} />));
  expect(document.body.textContent).toContain('账户已变化'); expect(document.querySelector('textarea')).toBeNull();
  expect(readPendingCopilotPrep('user-a')).not.toBeNull(); expect(readPendingCopilotPrep('user-b')).toBeNull(); expect(posts).toHaveLength(0);
});
