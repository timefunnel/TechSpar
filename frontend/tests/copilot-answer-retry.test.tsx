import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import RealtimePhase from '../src/pages/copilot/RealtimePhase';
import { saveSession } from '../src/lib/authSession';
import { readPendingCopilotAnswer, savePendingCopilotAnswer } from '../src/lib/pendingCopilotAnswer';

const originalSocket = globalThis.WebSocket, originalFetch = globalThis.fetch;
const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), desktop = Object.getOwnPropertyDescriptor(window, 'techsparDesktop'), media = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
const sessionId = '386c015c-10a0-46c6-a78a-8af2dc85629e', inputId = '3c5300f9-7cd4-4c81-9c2b-8bb6e62047d0';
const original = { type: 'retry_answer' as const, request_id: 'f04a5067-2775-43ae-9b8a-9a22d0d8e480', input_message_id: inputId, expected_revision: '2' };
let root: Root | undefined, records: Map<string, string>, sends: Array<Record<string, unknown>>, calls: number;
class Socket {
  static OPEN = 1; readyState = 0; bufferedAmount = 0;
  onopen: (() => void) | null = null; onclose: (() => void) | null = null; onerror: (() => void) | null = null; onmessage: ((event: { data: string }) => void) | null = null;
  constructor(_url: string) { queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
  emit(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
  send(raw: string) {
    const request = JSON.parse(raw);
    if (request.type === 'start') { this.emit({ type: 'started', session_id: sessionId, protocol_version: 1, retry_supported: true, head_message_id: inputId, audio_ready: false }); return; }
    if (request.type !== 'retry_answer') return;
    sends.push(request);
    if (!records.has(request.request_id)) { calls++; records.set(request.request_id, 'done'); this.close(); return; }
    this.emit({ type: 'answer_restored', request_id: request.request_id, input_message_id: request.input_message_id, text: '已保存的原重试答案' });
  }
  close() { this.readyState = 3; this.onclose?.(); }
}
const button = (label: string) => [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === label)!;
async function settle() { await act(async () => { await new Promise(done => setTimeout(done, 0)); }); }
async function mount() { const host = document.createElement('div'); document.body.append(host); root = createRoot(host); await act(async () => root!.render(<RealtimePhase prepId="saved-prep" sessionId={sessionId} onBack={() => {}} />)); await settle(); await settle(); }
async function unmount() { if (root) await act(async () => root!.unmount()); root = undefined; document.body.replaceChildren(); }
beforeEach(() => {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage });
  Object.defineProperty(window, 'techsparDesktop', { configurable: true, value: {} });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { async enumerateDevices() { return []; }, addEventListener() {}, removeEventListener() {} } });
  localStorage.clear(); saveSession('synthetic-answer-token', { id: 'user-a' }); savePendingCopilotAnswer('user-a', sessionId, original);
  records = new Map([[original.request_id, 'done']]); sends = []; calls = 0; globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  globalThis.fetch = (async url => {
    const path = String(url);
    if (path.endsWith('/ticket')) return Response.json({ ticket: 't'.repeat(43), expires_in: 20 });
    if (path.includes('/requests/')) { const id = path.split('/').at(-1)!; return Response.json({ request_id: id, input_message_id: inputId, status: records.get(id) ?? 'not_registered' }); }
    return Response.json({ session_id: sessionId, prep_id: 'saved-prep', status: 'active', created_at: '', updated_at: '', turn_count: 1, read_only: false, source_revision: '3', last_node_id: null,
      conversation: [{ message_id: inputId, parent_message_id: null, role: 'hr', text: '原始提问', at: '' }], outputs: [] });
  }) as typeof fetch;
});
afterEach(async () => { await unmount(); localStorage.clear(); globalThis.WebSocket = originalSocket; globalThis.fetch = originalFetch; });
afterAll(() => { for (const [target, key, descriptor] of [[globalThis, 'localStorage', storage], [window, 'techsparDesktop', desktop], [navigator, 'mediaDevices', media]] as const) { if (descriptor) Object.defineProperty(target, key, descriptor); else Reflect.deleteProperty(target, key); } });

test('confirming a persisted answer retry reads its receipt and restores the exact request without another paid generation', async () => {
  await mount(); expect(document.body.textContent).toContain('原始提问');
  await act(async () => button('确认上次回答结果').click()); await settle();
  expect(sends).toEqual([original]); expect(calls).toBe(0); expect(readPendingCopilotAnswer('user-a', sessionId)).toBeNull();
  expect(document.body.textContent).toContain('已保存的原重试答案');
});

test('unknown execution requires an explicit new generation, and a lost response preserves the new nonce across remount', async () => {
  records.set(original.request_id, 'unknown'); await mount();
  await act(async () => button('确认上次回答结果').click()); await settle();
  expect(document.body.textContent).toContain('重新生成可能再次产生模型费用'); expect(sends).toHaveLength(0); expect(calls).toBe(0);
  await act(async () => button('基于原问题重新生成（调用 AI）').click()); await settle();
  const pending = readPendingCopilotAnswer('user-a', sessionId)!;
  expect(pending.request_id).not.toBe(original.request_id); expect(pending).toMatchObject({ input_message_id: inputId, expected_revision: '3' }); expect(calls).toBe(1);
  expect(readPendingCopilotAnswer('user-b', sessionId)).toBeNull(); await unmount(); await mount();
  await act(async () => button('确认上次回答结果').click()); await settle();
  expect(sends[1]).toEqual(sends[0]); expect(calls).toBe(1); expect(readPendingCopilotAnswer('user-a', sessionId)).toBeNull();
});
