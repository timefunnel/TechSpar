import { useState, useEffect, useRef, useCallback, type ReactNode } from "react";
import AuthContext, { type AuthUser } from "./AuthContextBase";
import { setResumeAccount } from "../resume/store/resumeAccount";
import { clearSession, readSession, saveSession, saveCookieSession, getCsrfToken, setCsrfToken, getSessionIdentity, SESSION_KEY } from "../lib/authSession";

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState(readSession);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [verification, setVerification] = useState(0);
  const [needsOnboarding, setNeedsOnboarding] = useState(false);
  const revision = useRef(0);

  const resetSession = useCallback(() => {
    revision.current += 1;
    void setResumeAccount(null);
    setSession(readSession());
    setUser(null);
    setNeedsOnboarding(false);
    setLoading(Boolean(readSession()));
    setError('');
  }, []);

  const clearLocalSession = useCallback(() => {
    clearSession();
    resetSession();
  }, [resetSession]);

  function logout() {
    if (readSession()?.mode !== 'cookie') { clearLocalSession(); return; }
    const startedAt = revision.current, csrf = getCsrfToken();
    return fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': csrf ?? '' } })
      .then(async response => {
        if (!response.ok && response.status !== 401) throw new Error('退出失败，请重试');
        if (startedAt === revision.current) clearLocalSession();
      }).catch(failure => { if (startedAt === revision.current) setError(failure instanceof Error ? failure.message : '退出失败，请重试'); });
  }

  function login(token: string | undefined, userData: AuthUser, csrf?: string) {
    revision.current += 1;
    void setResumeAccount(null);
    try {
      if (csrf) saveCookieSession(userData, csrf);
      else saveSession(token ?? '', userData);
    } catch {
      clearLocalSession();
      throw new Error("无法保存登录状态，请释放浏览器存储空间后重试");
    }
    resetSession();
  }

  useEffect(() => {
    let cancelled = false;
    const startedAt = revision.current;
    const identityKey = getSessionIdentity();
    const isCurrent = () => !cancelled && startedAt === revision.current &&
      getSessionIdentity() === identityKey;
    const headers: Record<string, string> = session?.token ? { Authorization: `Bearer ${session.token}` } : {};
    (async () => {
        if (!session) {
          const configuration = await fetch('/api/auth/config', { credentials: 'same-origin' });
          if (!configuration.ok) throw new Error('无法验证登录状态，请检查连接后重试');
          const body = await configuration.json();
          if (!isCurrent() || body.session_mode !== 'cookie') return;
        }
        const identityRes = await fetch('/api/auth/me', { headers, credentials: 'same-origin' });
        if (!isCurrent()) return;
        if (identityRes.status === 401) { clearLocalSession(); return; }
        if (!identityRes.ok) throw new Error('无法验证登录状态，请检查连接后重试');
        const identity = await identityRes.json();
        if (!isCurrent()) return;
        // Local metadata is never evidence of ownership. The server verifies
        // the exact token used above and returns its subject.
        if (typeof identity?.id !== 'string' || (session?.token && identity.id !== session.user.id)) {
          clearLocalSession();
          return;
        }
        if (identity.session_mode === 'cookie') {
          if (typeof identity.csrf_token !== 'string' || !identity.csrf_token || identity.user?.id !== identity.id) throw new Error('服务端登录响应不完整，请重试');
          if (!session || session.mode !== 'cookie' || session.user.id !== identity.id) {
            saveCookieSession(identity.user, identity.csrf_token); resetSession(); return;
          }
          setCsrfToken(identity.csrf_token);
        } else if (!session?.token) throw new Error('服务端登录模式与客户端不一致');
        const settingsRes = await fetch('/api/settings', { headers, credentials: 'same-origin' });
        if (!isCurrent()) return;
        if (settingsRes.status === 401) { clearLocalSession(); return; }
        const settings = settingsRes.ok ? await settingsRes.json() : null;
        if (!isCurrent()) return;
        const configured = settings?.configured;
        setNeedsOnboarding(settingsRes.ok && !(configured?.llm && configured?.embedding));
        // Identity is established before loading account-owned resumes. A
        // resume sync error stays visible in the resume UI and must not turn
        // into a false logout of an otherwise valid session.
        await setResumeAccount(identity.id).catch(() => undefined);
        if (!isCurrent()) return;
        setUser(identity.user ?? session!.user);
        setError('');
      })()
      .catch(() => {
        if (isCurrent()) {
          setError('无法验证登录状态，请检查连接后重试');
        }
      })
      .finally(() => { if (isCurrent()) setLoading(false); });
    return () => { cancelled = true; };
  }, [session, verification, clearLocalSession, resetSession]);

  useEffect(() => {
    const syncSession = (event: StorageEvent) => {
      if (event.storageArea !== localStorage ||
          ![SESSION_KEY, "token", "user", null].includes(event.key)) return;
      resetSession();
    };
    window.addEventListener("storage", syncSession);
    return () => {
      window.removeEventListener("storage", syncSession);
      revision.current += 1;
      void setResumeAccount(null);
    };
  }, [resetSession]);

  return (
    <AuthContext.Provider value={{ user, token: session?.token ?? null, loading,
      needsOnboarding, setNeedsOnboarding, login, logout, error,
      retry: () => { setLoading(true); setError(''); setVerification(value => value + 1); } }}>
      {children}
    </AuthContext.Provider>
  );
}
