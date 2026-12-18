import type { AppRole, AuthSession, AuthUser, SystemKey, UserProfile } from '@/types/auth';

const SESSION_STORAGE_KEY = 'monitoramento-hd-pw.session';

interface AuthResponse {
  remainingMs: number;
  profile: UserProfile;
  user: AuthUser;
}

async function parseResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const details = await response.text().catch(() => '');
    let message = '';

    try {
      const parsed = JSON.parse(details) as { error?: string; message?: string };
      message = parsed.error || parsed.message || '';
    } catch {
      message = '';
    }

    throw new Error(message || details || `Erro HTTP ${response.status}.`);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return response.json() as Promise<T>;
}

function request(path: string, init: RequestInit = {}) {
  return fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
}

// Só a aba que concluiu o login pode restaurar a interface em um reload.
export function initialTabId() {
  if (typeof window === 'undefined') return null;
  const match = /^#saml=([a-f0-9]{64})$/.exec(location.hash);
  if (match) {
    history.replaceState(history.state, '', location.pathname + location.search);
    return match[1];
  }
  const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  return navigation?.type === 'reload' ? sessionStorage.getItem(SESSION_STORAGE_KEY) : null;
}

export function clearStoredSession() {
  sessionStorage.removeItem(SESSION_STORAGE_KEY);
  localStorage.removeItem(SESSION_STORAGE_KEY);
}

export async function loadTab(tabId: string) {
  const start = Date.now();
  const result = await parseResponse<AuthResponse>(
    await request('/api/auth/me', { headers: { 'X-Panel-Tab': tabId }, cache: 'no-store' }),
  );
  const session: AuthSession = {
    tabId,
    accessToken: 'cookie-session',
    expiresAt: start + result.remainingMs,
    user: result.user,
  };
  if (!(session.expiresAt > Date.now())) throw new Error('Sessão expirada.');
  return { session, profile: result.profile };
}

export function saveStoredSession(session: AuthSession) {
  sessionStorage.setItem(SESSION_STORAGE_KEY, session.tabId);
}

export async function signInWithPassword(email: string, password: string) {
  const result = await parseResponse<{ tabId: string }>(
    await request('/api/auth/login', { body: JSON.stringify({ email, password }), method: 'POST' }),
  );
  return loadTab(result.tabId);
}

export async function signOut(tabId: string) {
  await parseResponse<void>(await request('/api/auth/logout', { method: 'POST', body: JSON.stringify({ tabId }) }));
}

export async function getMyProfile(_accessToken: string, _userId: string): Promise<UserProfile> {
  return (await parseResponse<AuthResponse>(await request('/api/auth/me'))).profile;
}

export async function listUserProfiles(_accessToken: string): Promise<UserProfile[]> {
  return parseResponse<UserProfile[]>(await request('/api/admin-users'));
}

export async function updateMyProfile(_accessToken: string, fullName: string): Promise<UserProfile> {
  return parseResponse<UserProfile>(
    await request('/api/auth/me', {
      body: JSON.stringify({ fullName }),
      method: 'PATCH',
    }),
  );
}

export async function updateMyPassword(_accessToken: string, currentPassword: string, password: string): Promise<void> {
  return parseResponse<void>(
    await request('/api/auth/password', {
      body: JSON.stringify({ currentPassword, password }),
      method: 'PATCH',
    }),
  );
}

async function adminUsersRequest<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown) {
  return parseResponse<T>(
    await request('/api/admin-users', {
      body: body ? JSON.stringify(body) : undefined,
      method,
    }),
  );
}

export async function listAdminUserProfiles(_accessToken: string): Promise<UserProfile[]> {
  return adminUsersRequest<UserProfile[]>('GET');
}

export async function createAdminUser(
  _accessToken: string,
  input: {
    email: string;
    fullName: string;
    password: string;
    role: AppRole;
    microsoftOnly?: boolean;
    systems: SystemKey[];
  },
): Promise<UserProfile> {
  return adminUsersRequest<UserProfile>('POST', input);
}

export async function updateAdminUser(
  _accessToken: string,
  input: { fullName: string; id: string; role: AppRole; systems: SystemKey[] },
): Promise<UserProfile> {
  return adminUsersRequest<UserProfile>('PATCH', input);
}

export async function resetAdminUserPassword(
  _accessToken: string,
  id: string,
  password: string,
  requirePasswordChange: boolean,
): Promise<void> {
  return parseResponse<void>(
    await request('/api/admin-users/password', {
      body: JSON.stringify({ id, password, requirePasswordChange }),
      method: 'PATCH',
    }),
  );
}

export async function unlinkAdminUserMicrosoft(_accessToken: string, id: string): Promise<void> {
  return parseResponse<void>(
    await request('/api/admin-users/microsoft-link', { body: JSON.stringify({ id }), method: 'DELETE' }),
  );
}

export async function getSamlStatus(): Promise<boolean> {
  try {
    const response = await fetch('/api/auth/saml/config', { credentials: 'same-origin' });
    return response.ok && (await response.json()).enabled === true;
  } catch {
    return false;
  }
}

export async function deleteAdminUser(_accessToken: string, id: string): Promise<{ id: string }> {
  return adminUsersRequest<{ id: string }>('DELETE', { id });
}
