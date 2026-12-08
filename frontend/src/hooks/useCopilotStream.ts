import { useState, useRef, useCallback, useEffect } from 'react';
import { encodeCopilotAudio, CopilotSocketTicketSchema, CopilotAnswerStatusSchema, type CopilotAnswerStatus } from '@techspar/contracts';
import { decodeCopilotEvent, type CopilotServerEvent } from '../api/events';
import { CopilotAudioCapture, emptyAudioLevel } from '../lib/copilot-audio';
import { isDesktopApp } from '../lib/desktop';
import { authFetch } from '../api/client';
import { readSession } from '../lib/authSession';
import { clearPendingCopilotAnswer, readPendingCopilotAnswer, savePendingCopilotAnswer, type PendingCopilotAnswer } from '../lib/pendingCopilotAnswer';
import { clearPendingCopilotMessage, readPendingCopilotMessage, savePendingCopilotMessage, type PendingCopilotMessage } from '../lib/pendingCopilotMessage';

export type CopilotMessage = CopilotServerEvent;
interface CopilotStreamOptions { prepId?: string; onUpdate?: (msg: CopilotMessage, input?: PendingCopilotMessage) => void }

export default function useCopilotStream({ prepId, onUpdate }: CopilotStreamOptions = {}) {
  const [connected, setConnected] = useState(false);
  const [listening, setListening] = useState(false);
  const [starting, setStarting] = useState(false);
  const [audioReady, setAudioReady] = useState(false);
  const [audioError, setAudioError] = useState('');
  const [pendingAnswer, setPendingAnswer] = useState<PendingCopilotAnswer | null>(null);
  const [pendingAnswerStatus, setPendingAnswerStatus] = useState<CopilotAnswerStatus['status'] | null>(null);
  const [answerRetryReady, setAnswerRetryReady] = useState(false);
  const answerPendingRef = useRef<PendingCopilotAnswer | null>(null);
  const answerStatusRef = useRef<CopilotAnswerStatus['status'] | null>(null);
  const [pendingInput, setPendingInput] = useState<PendingCopilotMessage | null>(null);
  const [asrText, setAsrText] = useState({ hr: '', candidate: '' });
  const [levels, setLevels] = useState({ system: emptyAudioLevel(), microphone: emptyAudioLevel() });
  const openingRef = useRef(false);
  const connectEpoch = useRef(0);
  const wsRef = useRef<WebSocket | null>(null);
  const captureRef = useRef<CopilotAudioCapture | null>(null);
  const readyRef = useRef(false);
  const onUpdateRef = useRef(onUpdate);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sessionIdRef = useRef<string | null>(null);
  const manualClose = useRef(false);
  const connectRef = useRef<((sessionId: string) => void) | null>(null);
  const accountRef = useRef<string | null>(null);
  const pendingRef = useRef<PendingCopilotMessage | null>(null);
  const headRef = useRef<string | null>(null);
  const headReady = useRef(false);
  useEffect(() => { onUpdateRef.current = onUpdate; }, [onUpdate]);

  const stopListening = useCallback(() => {
    captureRef.current?.stop();
    captureRef.current = null;
    setListening(false);
    setStarting(false);
    setLevels({ system: emptyAudioLevel(), microphone: emptyAudioLevel() });
    setAsrText({ hr: '', candidate: '' });
  }, []);

  const connect = useCallback(async (sessionId: string) => {
    if (!isDesktopApp() || openingRef.current || (wsRef.current && wsRef.current.readyState <= WebSocket.OPEN)) return;
    sessionIdRef.current = sessionId;
    const account = readSession()?.user.id;
    if (!account) { setAudioError('请登录后再发送发言'); return; }
    if (accountRef.current && accountRef.current !== account) { setAudioError('账户已变化，请重新进入会话'); return; }
    accountRef.current = account;
    try { pendingRef.current = readPendingCopilotMessage(account, sessionId); setPendingInput(pendingRef.current); answerPendingRef.current = readPendingCopilotAnswer(account, sessionId); setPendingAnswer(answerPendingRef.current); answerStatusRef.current = null; setPendingAnswerStatus(null); }
    catch (error) { setAudioError(error instanceof Error ? error.message : String(error)); return; }
    headReady.current = false; setAnswerRetryReady(false);
    manualClose.current = false;
    readyRef.current = false;
    setAudioReady(false);
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const epoch = ++connectEpoch.current;
    openingRef.current = true;
    let ticket: string;
    try {
      const response = await authFetch(`/api/copilot/sessions/${encodeURIComponent(sessionId)}/ticket`, { method: 'POST' });
      const body = await response.json();
      if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : '实时连接授权失败');
      ticket = CopilotSocketTicketSchema.parse(body).ticket;
    } catch (error) {
      if (connectEpoch.current === epoch) { openingRef.current = false; setAudioError(error instanceof Error ? error.message : '实时连接授权失败'); }
      return;
    }
    if (connectEpoch.current !== epoch || manualClose.current || readSession()?.user.id !== account) return;
    openingRef.current = false;
    const ws = new WebSocket(`${protocol}//${window.location.host}/ws/copilot/${encodeURIComponent(sessionId)}?ticket=${encodeURIComponent(ticket)}`);
    wsRef.current = ws;
    ws.onopen = () => {
      if (wsRef.current !== ws || manualClose.current) { ws.close(); return; }
      setConnected(true);
      ws.send(JSON.stringify({ type: 'start', prep_id: prepId, audio_mode: 'dual' }));
    };
    ws.onmessage = (event) => {
      if (wsRef.current !== ws || manualClose.current) return;
      if (readSession()?.user.id !== accountRef.current) { stopListening(); setAudioError('账户已变化，原发言保留在原账户'); manualClose.current = true; ws.close(); return; }
      let msg: CopilotServerEvent;
      try { msg = decodeCopilotEvent(event.data); }
      catch { stopListening(); setAudioError('服务端返回了无法识别的消息，请更新桌面端或重新进入'); return; }
      if (msg.type === 'started') {
        setAnswerRetryReady(msg.retry_supported === true);
        headReady.current = msg.protocol_version === 1 && msg.head_message_id !== undefined;
        if (headReady.current) headRef.current = msg.head_message_id ?? null;
        readyRef.current = msg.audio_ready === true && headReady.current;
        setAudioReady(readyRef.current);
        if (!headReady.current) setAudioError('服务端发言确认协议未就绪，请更新服务端后重新进入');
        else if (!readyRef.current) setAudioError('双路语音识别未就绪，请检查 DashScope 配置及服务端版本后重新进入');
      }
      if (answerPendingRef.current && (msg.type === 'answer_done' || msg.type === 'answer_restored') && msg.request_id === answerPendingRef.current?.request_id) {
        if (msg.input_message_id !== answerPendingRef.current!.input_message_id) { setAudioError('回答确认与原输入不一致，原请求保留'); ws.close(); return; }
        try { clearPendingCopilotAnswer(accountRef.current!, sessionId); } catch (error) { setAudioError(error instanceof Error ? error.message : String(error)); return; }
        answerPendingRef.current = null; answerStatusRef.current = null; setPendingAnswer(null); setPendingAnswerStatus(null);
      }
      let input: PendingCopilotMessage | undefined;
      if (msg.type === 'input_saved') {
        const pending = pendingRef.current;
        if (pending?.message_id === msg.message_id) {
          if (pending.parent_message_id !== msg.parent_message_id || (pending.type === 'manual' ? 'hr' : 'candidate') !== msg.role) { stopListening(); setAudioError('发言确认与原请求不一致，原输入保留'); ws.close(); return; }
          input = pending;
          try { clearPendingCopilotMessage(accountRef.current!, sessionId); }
          catch (error) { setAudioError(error instanceof Error ? error.message : String(error)); return; }
          pendingRef.current = null; setPendingInput(null);
        }
        headRef.current = msg.head_message_id; headReady.current = true;
      }
      if (msg.type === 'asr_interim') { setAsrText((prev) => ({ ...prev, [msg.role || 'hr']: msg.text })); return; }
      if (msg.type === 'asr_final') setAsrText((prev) => ({ ...prev, [msg.role || 'hr']: '' }));
      if (msg.type === 'error' && msg.message.startsWith('ASR')) {
        readyRef.current = false;
        setAudioReady(false);
        stopListening();
        setAudioError(msg.message);
      }
      onUpdateRef.current?.(msg, input);
    };
    ws.onclose = () => {
      if (wsRef.current !== ws) return;
      const wasCapturing = Boolean(captureRef.current);
      stopListening();
      readyRef.current = false;
      setAudioReady(false);
      setConnected(false);
      headReady.current = false;
      wsRef.current = null;
      if (wasCapturing) setAudioError('连接已断开，音频采集已停止。重连后请手动重新开始');
      if (!manualClose.current) {
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = setTimeout(() => { if (sessionIdRef.current) connectRef.current?.(sessionIdRef.current); }, 2000);
      }
    };
    ws.onerror = () => { if (wsRef.current === ws) ws.close(); };
  }, [prepId, stopListening]);
  useEffect(() => { connectRef.current = connect; }, [connect]);

  const startListening = useCallback(async (microphoneId?: string) => {
    if (!isDesktopApp() || captureRef.current || !readyRef.current || wsRef.current?.readyState !== WebSocket.OPEN) return;
    setAudioError('');
    setStarting(true);
    const capture = new CopilotAudioCapture({
      microphoneId,
      onPcm: (source, pcm) => {
        const ws = wsRef.current;
        if (ws?.readyState !== WebSocket.OPEN || !readyRef.current) return;
        if (ws.bufferedAmount > 1024 * 1024) {
          stopListening();
          setAudioError('网络发送过慢，已停止采集，避免声音持续延迟。请检查网络后重试');
          return;
        }
        ws.send(encodeCopilotAudio(source, pcm));
      },
      onLevel: (source, level) => setLevels((prev) => ({ ...prev, [source]: level })),
      onInterrupted: (message) => { stopListening(); setAudioError(message); },
    });
    captureRef.current = capture;
    try {
      await capture.start();
      if (captureRef.current !== capture) return;
      setStarting(false);
      setListening(true);
    } catch (error) {
      if (captureRef.current !== capture) return;
      stopListening();
      const name = error instanceof Error ? error.name : '';
      setAudioError(name === 'NotAllowedError' ? '音频授权未完成。请允许麦克风和系统音频访问，再重新开始' : name === 'NotFoundError' || name === 'OverconstrainedError' ? '所选麦克风不可用，请重新选择设备' : error instanceof Error ? error.message : '音频采集启动失败');
    }
  }, [stopListening]);

  const sendInput = useCallback((type: PendingCopilotMessage['type'], text: string, existing?: PendingCopilotMessage) => {
    const account = accountRef.current, session = sessionIdRef.current, ws = wsRef.current;
    if (!account || readSession()?.user.id !== account || !session) throw new Error('账户或会话已变化，原输入保留');
    if (ws?.readyState !== WebSocket.OPEN) throw new Error('连接未就绪，原输入保留');
    if (!headReady.current) throw new Error('服务端尚未提供发言身份协议，请更新服务端后确认');
    if (answerPendingRef.current) throw new Error('上次回答请求尚未确认，请先查看原执行状态');
    if (!existing && pendingRef.current) throw new Error('上次发言尚未确认，请先确认原请求');
    const input = existing ?? { type, text, message_id: crypto.randomUUID(), parent_message_id: headRef.current };
    savePendingCopilotMessage(account, session, input); pendingRef.current = input; setPendingInput(input);
    ws.send(JSON.stringify(input));
  }, []);
  const sendManualText = useCallback((text: string) => sendInput('manual', text), [sendInput]);
  const sendCandidateResponse = useCallback((text: string) => sendInput('candidate_response', text), [sendInput]);
  const confirmPendingInput = useCallback(() => { const input = pendingRef.current; if (input) sendInput(input.type, input.text, input); }, [sendInput]);
  const sendAnswerRetry = useCallback((inputId: string, revision: string) => {
    const account = accountRef.current, session = sessionIdRef.current, ws = wsRef.current;
    if (!account || readSession()?.user.id !== account || !session || ws?.readyState !== WebSocket.OPEN || !headReady.current) throw new Error('账户或连接已变化，原问题保留');
    if (pendingRef.current || answerPendingRef.current) throw new Error('上次请求尚未确认，请先确认原请求');
    const request: PendingCopilotAnswer = { type: 'retry_answer', request_id: crypto.randomUUID(), input_message_id: inputId, expected_revision: revision };
    savePendingCopilotAnswer(account, session, request); answerPendingRef.current = request; answerStatusRef.current = null; setPendingAnswer(request); setPendingAnswerStatus(null);
    stopListening(); ws.send(JSON.stringify(request));
  }, [stopListening]);
  const confirmPendingAnswer = useCallback(async () => {
    const request = answerPendingRef.current, account = accountRef.current, session = sessionIdRef.current;
    if (!request || !account || !session || readSession()?.user.id !== account) throw new Error('原账户或回答请求已变化');
    const response = await authFetch(`/api/copilot/sessions/${encodeURIComponent(session)}/requests/${request.request_id}`);
    const body = await response.json(); if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : '原执行状态读取失败');
    const status = CopilotAnswerStatusSchema.parse(body);
    if (readSession()?.user.id !== account || answerPendingRef.current?.request_id !== request.request_id) return;
    if (status.request_id !== request.request_id || (status.input_message_id && status.input_message_id !== request.input_message_id)) throw new Error('原执行回执与待确认请求不一致');
    answerStatusRef.current = status.status; setPendingAnswerStatus(status.status);
    if (status.status === 'done') {
      const ws = wsRef.current; if (ws?.readyState !== WebSocket.OPEN) throw new Error('原结果已保存，请重新连接后恢复');
      ws.send(JSON.stringify(request));
    }
  }, []);
  const acknowledgeFailedAnswer = useCallback(() => {
    const account = accountRef.current, session = sessionIdRef.current;
    if (!account || !session || readSession()?.user.id !== account || !['error', 'unknown', 'not_registered'].includes(answerStatusRef.current ?? '')) throw new Error('请先确认原执行状态');
    clearPendingCopilotAnswer(account, session); answerPendingRef.current = null; answerStatusRef.current = null; setPendingAnswer(null); setPendingAnswerStatus(null);
  }, []);
  const disconnect = useCallback(() => {
    manualClose.current = true;
    connectEpoch.current++; openingRef.current = false;
    clearTimeout(reconnectTimer.current);
    stopListening();
    readyRef.current = false;
    setAudioReady(false); setAnswerRetryReady(false);
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'stop' }));
    ws?.close();
    setConnected(false);
  }, [stopListening]);
  useEffect(() => () => disconnect(), [disconnect]);
  return { connected, listening, starting, audioReady, audioError, pendingInput, confirmPendingInput, pendingAnswer, pendingAnswerStatus, answerRetryReady, sendAnswerRetry, confirmPendingAnswer, acknowledgeFailedAnswer, levels, asrText, connect, startListening, stopListening, sendManualText, sendCandidateResponse, disconnect };
}
