import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import RealtimePhase from '../src/pages/copilot/RealtimePhase';
import AuthContext from '../src/contexts/AuthContextBase';
import { saveSession } from '../src/lib/authSession';
import { readPendingCopilotMessage } from '../src/lib/pendingCopilotMessage';

const originalFetch = globalThis.fetch;
const originalSocket = globalThis.WebSocket, storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), desktop = Object.getOwnPropertyDescriptor(window, 'techsparDesktop'), media = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
const sessionId = '869b9368-0c5f-482f-9a5a-b214fbca3652';
let savedInput: Record<string,unknown> | null;
let root: Root | undefined, sockets: FakeSocket[], requests: Array<Record<string, unknown>>, calls: number, head: string | null, protocol: boolean;
class FakeSocket {
  static OPEN = 1; readyState = 0; bufferedAmount = 0;
  onopen: (() => void) | null = null; onmessage: ((event: { data: string }) => void) | null = null; onclose: (() => void) | null = null; onerror: (() => void) | null = null;
  constructor(url: string) { expect(url).not.toContain('token='); expect(url).toContain('ticket='); sockets.push(this); queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
  emit(value: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(value) }); }
  send(value: string | ArrayBuffer | ArrayBufferView) {
    if (typeof value !== 'string') return;
    const message = JSON.parse(value);
    if (message.type === 'start') { this.emit({ type: 'started', session_id: sessionId, audio_ready: false, ...(protocol ? { protocol_version: 1, head_message_id: head } : {}) }); return; }
    if (message.type === 'stop') return;
    requests.push(message);
    if (requests.length === 1) { calls++; head = message.message_id; savedInput = message; this.close(); return; }
    this.emit({ type: 'input_saved', message_id: message.message_id, parent_message_id: message.parent_message_id, head_message_id: head, role: message.type === 'manual' ? 'hr' : 'candidate' });
    this.emit({ type: 'answer_restored', input_message_id: message.message_id, text: '已保存的原回答' });
  }
  close() { this.readyState = 3; this.onclose?.(); }
}
async function settle() { await act(async () => { await new Promise(done => setTimeout(done, 0)); }); }
const auth = (id: string) => ({ user: { id }, token: `synthetic-${id}`, loading: false, needsOnboarding: false, setNeedsOnboarding() {}, login() {}, logout() {} });
async function mount() { const host = document.createElement('div'); document.body.append(host); root = createRoot(host); await act(async () => root!.render(<AuthContext.Provider value={auth('user-a')}><RealtimePhase prepId="synthetic-prep" sessionId={sessionId} onBack={() => {}} /></AuthContext.Provider>)); await settle(); await settle(); }
async function unmount() { if (root) await act(async () => root!.unmount()); root = undefined; document.body.replaceChildren(); }
beforeEach(() => {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: window.localStorage });
  Object.defineProperty(window, 'techsparDesktop', { configurable: true, value: {} });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { async enumerateDevices() { return []; }, addEventListener() {}, removeEventListener() {} } });
  globalThis.fetch = (async (url: string | URL | Request) => String(url).endsWith('/ticket') ? Response.json({ ticket: 't'.repeat(43), expires_in: 20 }) : Response.json({ session_id: sessionId, prep_id: 'synthetic-prep', status: 'active', created_at: '', updated_at: '', turn_count: savedInput ? 1 : 0, read_only: false, conversation: savedInput ? [{ ...savedInput, type: undefined, role: 'hr', at: '' }] : [], outputs: [], last_node_id: null })) as typeof fetch;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  localStorage.clear(); saveSession('synthetic-live-token', { id: 'user-a' }); sockets = []; requests = []; calls = 0; head = null; protocol = true; savedInput = null;
});
afterEach(async () => { await unmount(); localStorage.clear(); globalThis.WebSocket = originalSocket; globalThis.fetch = originalFetch; });
afterAll(() => { for (const [target, key, descriptor] of [[globalThis, 'localStorage', storage], [window, 'techsparDesktop', desktop], [navigator, 'mediaDevices', media]] as const) { if (descriptor) Object.defineProperty(target, key, descriptor); else Reflect.deleteProperty(target, key); } });

test('unconfirmed realtime sends retain the draft and exact nonce across remount, and confirmation restores a saved answer', async () => {
  await mount(); const input = document.querySelector('input[placeholder]')! as HTMLInputElement;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '原始发言'); input.dispatchEvent(new window.Event('input', { bubbles: true })); });
  await act(async () => (document.querySelector('[aria-label="发送发言"]') as HTMLButtonElement).click()); await settle();
  expect(requests).toHaveLength(1); expect(input.value).toBe('原始发言'); expect(calls).toBe(1);
  expect(readPendingCopilotMessage('user-a', sessionId)).toMatchObject({ message_id: requests[0]!.message_id, parent_message_id: null });
  await unmount(); await mount(); expect((document.querySelector('input[placeholder]') as HTMLInputElement).value).toBe('原始发言');
  const confirm = [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === '确认上次发送')!;
  await act(async () => confirm.click()); await settle();
  expect(requests[1]).toEqual(requests[0]); expect(calls).toBe(1); expect(readPendingCopilotMessage('user-a', sessionId)).toBeNull();
  expect(document.body.textContent).toContain('已保存的原回答'); expect((document.querySelector('input[placeholder]') as HTMLInputElement).value).toBe('');
});

test('a server without the identity protocol does not enable a new send', async () => {
  protocol = false; await mount();
  expect((document.querySelector('[aria-label="发送发言"]') as HTMLButtonElement).disabled).toBe(true);
  expect(document.body.textContent).toContain('发言确认'); expect(requests).toHaveLength(0);
});

test('account changes hide the previous realtime conversation and preserve its pending request', async () => {
  await mount(); const input = document.querySelector('input[placeholder]')! as HTMLInputElement;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '原账户发言'); input.dispatchEvent(new window.Event('input', { bubbles: true })); });
  await act(async () => (document.querySelector('[aria-label="发送发言"]') as HTMLButtonElement).click()); await settle();
  saveSession('synthetic-b-token', { id: 'user-b' });
  await act(async () => root!.render(<AuthContext.Provider value={auth('user-b')}><RealtimePhase prepId="synthetic-prep" sessionId={sessionId} onBack={() => {}} /></AuthContext.Provider>));
  expect(document.body.textContent).toContain('账户已变化');
  expect(document.body.textContent).not.toContain('原账户发言'); expect(readPendingCopilotMessage('user-a', sessionId)).not.toBeNull(); expect(readPendingCopilotMessage('user-b', sessionId)).toBeNull();
});
