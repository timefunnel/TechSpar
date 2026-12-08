import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import Copilot from '../src/pages/Copilot';
import HistoryView from '../src/pages/copilot/HistoryView';
import AuthContext from '../src/contexts/AuthContextBase';
import { saveSession } from '../src/lib/authSession';

const originalFetch = globalThis.fetch, storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), desktop = Object.getOwnPropertyDescriptor(window, 'techsparDesktop');
let root: Root | undefined, requests: string[], readonly: boolean;
const input = '8f128e5c-68f4-4910-8dfb-1353fd1b0d41', output = '8091491a-914c-4f62-a266-31f960128cc4';
const saved = () => ({ session_id: 'saved-session', prep_id: 'saved-prep', status: 'active', created_at: '', updated_at: '', turn_count: 1, read_only: readonly, source_revision: '3', last_node_id: null,
  conversation: [{ message_id: input, parent_message_id: null, role: 'hr', text: '原始面试提问', at: '' }],
  outputs: [{ kind: 'answer', output_id: output, input_message_id: input, input_manifest_hash: 'a'.repeat(64), accepted_at: '', text: '原已保存答案', raw_model_output: '原已保存答案', input_manifest: { messages: [{ role: 'user', content: '<script>不应执行的模型原文</script>' }] } }] });
async function mount(component: React.ReactNode) { const host = document.createElement('div'); document.body.append(host); root = createRoot(host); await act(async () => root!.render(component)); await act(async () => { await new Promise(done => setTimeout(done, 0)); }); }
beforeEach(() => {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage });
  Reflect.deleteProperty(window, 'techsparDesktop');
  localStorage.clear(); saveSession('synthetic-history-token', { id: 'user-a' }); requests = []; readonly = true;
  globalThis.fetch = (async url => { const path = String(url); requests.push(path); return Response.json(path.endsWith('/preps') ? [] : saved()); }) as typeof fetch;
});
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; document.body.replaceChildren(); globalThis.fetch = originalFetch; localStorage.clear(); });
afterAll(() => { for (const [target, key, descriptor] of [[globalThis, 'localStorage', storage], [window, 'techsparDesktop', desktop]] as const) { if (descriptor) Object.defineProperty(target, key, descriptor); else Reflect.deleteProperty(target, key); } });

test('the browser can read synchronized Copilot history and model materials without an audio or execution connection', async () => {
  let continued = 0;
  await mount(<HistoryView sessionId="saved-session" onBack={() => {}} onContinue={() => { continued++; }} />);
  expect(document.body.textContent).toContain('原始面试提问'); expect(document.body.textContent).toContain('原已保存答案');
  expect(document.body.textContent).toContain('来自其他设备 · 只读'); expect(document.body.textContent).toContain('不应执行的模型原文');
  expect(document.querySelector('script')).toBeNull(); expect(document.body.textContent).not.toContain('在本机继续会话');
  expect(requests).toEqual(['/api/copilot/sessions/saved-session']); expect(continued).toBe(0);
});

test('a failed history read offers an explicit read retry and does not present an empty saved conversation', async () => {
  globalThis.fetch = (async () => Response.json({ detail: '原附件未同步完成' }, { status: 409 })) as typeof fetch;
  await mount(<HistoryView sessionId="saved-session" onBack={() => {}} onContinue={() => {}} />);
  expect(document.body.textContent).toContain('原附件未同步完成'); expect(document.body.textContent).not.toContain('尚无保存的发言');
  globalThis.fetch = (async () => Response.json(saved())) as typeof fetch;
  await act(async () => [...document.querySelectorAll('button')].find(button => button.textContent === '重新读取')!.click());
  await act(async () => { await new Promise(done => setTimeout(done, 0)); });
  expect(document.body.textContent).toContain('原始面试提问'); expect(document.body.textContent).not.toContain('原附件未同步完成');
});

test('the browser Copilot route exposes saved preparations without offering desktop audio or preparation actions', async () => {
  const auth = { user: { id: 'user-a' }, loading: false } as never;
  await mount(<MemoryRouter><AuthContext.Provider value={auth}><Copilot /></AuthContext.Provider></MemoryRouter>);
  expect(document.body.textContent).toContain('面试 Copilot'); expect(document.body.textContent).toContain('还没有面试准备');
  expect(document.body.textContent).not.toContain('仅桌面');
  expect([...document.querySelectorAll('button')].some(button => button.textContent?.includes('新建面试准备'))).toBe(false);
  expect(requests).toEqual(['/api/copilot/preps']);
});
