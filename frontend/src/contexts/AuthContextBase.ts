import { createContext } from "react";

export interface AuthUser {
  name?: string;
  username?: string;
  email?: string;
  [key: string]: unknown;
}

export interface AuthContextValue {
  user: AuthUser | null;
  token: string | null;
  loading: boolean;
  needsOnboarding: boolean;
  setNeedsOnboarding: (value: boolean) => void;
  login: (token: string | undefined, userData: AuthUser, csrfToken?: string) => void;
  logout: () => void | Promise<void>;
  error?: string;
  retry?: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export default AuthContext;
