import { useEffect, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import useAuth from '../hooks/useAuth';
import { authFetch } from '../api/client';
import { Button } from '../components/ui/button';
import { Card, CardHeader, CardContent } from '../components/ui/card';

type Approval = { device_name: string; device_id: string; redirect_uri: string; expires_at: number };
export default function SyncAuthorize() {
  const { user, loading, error: sessionError, retry } = useAuth();
  const location = useLocation(), request = new URLSearchParams(location.search).get('request');
  const [approval, setApproval] = useState<Approval | null>(null);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!user || !request) return;
    const controller = new AbortController();
    void authFetch(`/api/auth/requests/${encodeURIComponent(request)}`, { signal: controller.signal }).then(async response => {
      const body = await response.json();
      if (!response.ok) throw new Error(body.detail || '无法读取授权请求，请从桌面端重新连接');
      if (!controller.signal.aborted) { setApproval(body); setError(''); }
    }).catch(failure => { if (!controller.signal.aborted) setError(failure.message || '无法连接服务器，请重试'); });
    return () => controller.abort();
  }, [user, request]);
  if (loading) return <p className="p-6" role="status">正在验证登录状态…</p>;
  if (sessionError && !user) return <div className="p-6"><p role="alert">{sessionError}</p><Button onClick={retry}>重新验证</Button></div>;
  if (!user) return <Navigate to={`/login?return=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  async function approve() {
    if (!request || busy) return;
    setBusy(true); setError('');
    try {
      const response = await authFetch(`/api/auth/requests/${encodeURIComponent(request)}/approve`, { method: 'POST' });
      const body = await response.json();
      if (!response.ok) throw new Error(body.detail || '批准失败，请从桌面端重新连接');
      const callback = new URL(body.redirect_uri);
      if (callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' || callback.pathname !== '/oauth/callback' || !callback.port ||
        Number(callback.port) < 1024 || callback.username || callback.password || callback.hash || !callback.searchParams.get('code')) throw new Error('服务器返回了无效的桌面回调地址');
      window.location.assign(callback.href);
    } catch (failure) { setError(failure instanceof Error ? failure.message : '批准失败，请重试'); setBusy(false); }
  }
  return <main className="min-h-screen bg-bg flex items-center justify-center px-4 py-8">
    <Card className="w-full max-w-lg">
      <CardHeader><h1 className="text-xl font-semibold">连接桌面工作区</h1><p className="text-dim text-sm">批准后，桌面端会与此账户自动双向同步。</p></CardHeader>
      <CardContent className="space-y-5">
        <dl className="space-y-3 text-sm">
          <div><dt className="text-dim">云端账户</dt><dd className="text-text break-all">{String(user.email ?? user.name ?? user.id)}</dd></div>
          {approval && <div><dt className="text-dim">桌面设备</dt><dd className="text-text break-words">{approval.device_name}</dd></div>}
        </dl>
        <p className="text-sm text-dim leading-relaxed">同步内容包括简历与附件、知识库、已保存的训练和对话、画像及训练偏好。首次连接会保留两端已有内容，并提示需要处理的冲突。你可以在设置中撤销设备授权。</p>
        {!request && <p role="alert" className="text-sm text-danger">缺少授权请求，请从桌面端重新连接。</p>}
        {request && !approval && !error && <p role="status" className="text-sm text-dim">正在读取设备请求…</p>}
        {error && <p role="alert" className="text-sm text-danger break-words">{error}</p>}
        <div className="flex flex-wrap gap-3">
          <Button onClick={approve} disabled={!approval || busy}>{busy ? '正在批准…' : '批准并返回桌面'}</Button>
          <Button variant="outline" onClick={() => window.location.assign('/')} disabled={busy}>取消</Button>
        </div>
      </CardContent>
    </Card>
  </main>;
}
