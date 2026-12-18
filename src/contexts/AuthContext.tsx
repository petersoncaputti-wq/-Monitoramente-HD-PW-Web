import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { AuthSession, UserProfile } from '@/types/auth';
import {
  clearStoredSession,
  initialTabId,
  getMyProfile,
  loadTab,
  saveStoredSession,
  signInWithPassword,
  signOut,
} from '@/services/apiClient';

interface AuthContextValue {
  accessToken: string | null;
  getValidAccessToken: () => Promise<string | null>;
  profile: UserProfile | null;
  session: AuthSession | null;
  status: 'loading' | 'authenticated' | 'unauthenticated';
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  reloadProfile: () => Promise<void>;
  setProfile: (profile: UserProfile) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

// Consumir o fragmento uma vez, inclusive com os efeitos duplicados do StrictMode.
const initialId = initialTabId();
const entryTab = initialId && /^[a-f0-9]{64}$/.test(initialId) ? initialId : null;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [status, setStatus] = useState<AuthContextValue['status']>(entryTab ? 'loading' : 'unauthenticated');

  const loadProfile = useCallback(async (accessToken: string, userId: string) => {
    const loadedProfile = await getMyProfile(accessToken, userId);
    setProfile(loadedProfile);
  }, []);

  const reloadProfile = useCallback(async () => {
    if (!session) {
      return;
    }

    await loadProfile(session.accessToken, session.user.id);
  }, [loadProfile, session]);

  const getValidAccessToken = useCallback(async () => session?.accessToken ?? null, [session]);

  const lock = useCallback(() => {
    clearStoredSession();
    setSession(null);
    setProfile(null);
    setStatus('unauthenticated');
  }, []);

  const accept = useCallback((result: Awaited<ReturnType<typeof loadTab>>) => {
    saveStoredSession(result.session);
    setSession(result.session);
    setProfile(result.profile);
    setStatus('authenticated');
  }, []);

  useEffect(() => {
    let active = true;
    if (!entryTab) clearStoredSession();
    else
      void loadTab(entryTab).then(
        (result) => {
          if (active) accept(result);
        },
        () => {
          if (active) lock();
        },
      );
    return () => {
      active = false;
    };
  }, [accept, lock]);

  const login = useCallback(
    async (email: string, password: string) => {
      setStatus('loading');
      try {
        accept(await signInWithPassword(email, password));
      } catch (error) {
        lock();
        throw error;
      }
    },
    [accept, lock],
  );

  const logout = useCallback(async () => {
    lock();
    if (session) await signOut(session.tabId).catch(() => undefined);
  }, [session, lock]);

  useEffect(() => {
    if (!session) return;
    // O cookie é compartilhado pelo navegador. Outro login invalida a tela da aba anterior.
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('panel-session') : null;
    if (channel) {
      channel.onmessage = () => lock();
      channel.postMessage('login');
    }
    const deadline = session.expiresAt;
    let timer: number;
    function check() {
      window.clearTimeout(timer);
      const remaining = deadline - Date.now();
      if (remaining <= 0) lock();
      else timer = window.setTimeout(check, Math.min(remaining, 2147483647));
    }
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) lock();
      else check();
    };
    check();
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pageshow', onShow);
    return () => {
      window.clearTimeout(timer);
      channel?.close();
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pageshow', onShow);
    };
  }, [session, lock]);

  const value = useMemo<AuthContextValue>(
    () => ({
      accessToken: session?.accessToken ?? null,
      getValidAccessToken,
      login,
      logout,
      profile,
      reloadProfile,
      session,
      setProfile,
      status,
    }),
    [getValidAccessToken, login, logout, profile, reloadProfile, session, status],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);

  if (!context) {
    throw new Error('useAuth precisa ser usado dentro de AuthProvider.');
  }

  return context;
}
