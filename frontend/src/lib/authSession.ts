import type { AuthUser } from "../contexts/AuthContextBase";

export const SESSION_KEY = "techspar-session";
export interface AuthSession { token?: string; mode?: 'cookie'; user: AuthUser & { id: string } }
let csrfToken: string | null = null;

export function readSession(): AuthSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    // Released clients used separate keys. Their identity must still be verified
    // by /auth/me before any account data is hydrated.
    const session = raw !== null ? JSON.parse(raw) : {
      token: localStorage.getItem("token"),
      user: JSON.parse(localStorage.getItem("user") || "null"),
    };
    if ((session?.mode !== 'cookie' && (typeof session?.token !== "string" || !session.token)) ||
        typeof session.user?.id !== "string" || !session.user.id.trim()) return null;
    if (session.mode === 'cookie') return { mode: 'cookie', user: session.user };
    return session;
  } catch { return null; }
}

export function getAuthToken(): string | null {
  return readSession()?.token ?? null;
}

export function getSessionIdentity(): string | null {
  const session = readSession();
  return session ? session.token ?? `cookie:${session.user.id}` : null;
}
export function setCsrfToken(value: string | null): void { csrfToken = value; }
export function getCsrfToken(): string | null { return csrfToken; }
export function saveCookieSession(user: AuthUser, csrf: string): void {
  if (typeof user.id !== 'string' || !user.id.trim() || !csrf) throw new Error('登录信息无效，请重新登录');
  localStorage.setItem(SESSION_KEY, JSON.stringify({ mode: 'cookie', user }));
  localStorage.removeItem('token'); localStorage.removeItem('user');
  csrfToken = csrf;
}

/** Redirects after authentication are restricted to paths within this application. */
export function safeReturnPath(value: string | null): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('\\') || [...value].some(character => character.charCodeAt(0) <= 32)) return '/';
  const parsed = new URL(value, window.location.origin);
  return parsed.origin === window.location.origin && parsed.pathname !== '/login' ? parsed.pathname + parsed.search : '/';
}

export function saveSession(token: string, user: AuthUser): void {
  if (!token || typeof user.id !== "string" || !user.id.trim()) {
    throw new Error("登录信息无效，请重新登录");
  }
  // A single setItem is atomic: quota failure cannot combine two accounts.
  localStorage.setItem(SESSION_KEY, JSON.stringify({ token, user }));
  localStorage.removeItem("token");
  localStorage.removeItem("user");
}

export function clearSession(): void {
  csrfToken = null;
  localStorage.removeItem(SESSION_KEY);
  localStorage.removeItem("token");
  localStorage.removeItem("user");
}
