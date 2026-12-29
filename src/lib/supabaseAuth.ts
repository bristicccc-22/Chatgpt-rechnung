export interface AuthSessionUser {
  uid: string;
  email: string;
}

export interface AuthSession {
  token: string;
  user: AuthSessionUser;
  provider: 'supabase_gotrue' | 'supabase_postgres';
}

export interface AuthConfigDto {
  provider: 'supabase_gotrue' | 'supabase_postgres';
  hasUsers: boolean;
}

export interface RegisterResultDto {
  token: string | null;
  user: AuthSessionUser;
  provider: 'supabase_gotrue' | 'supabase_postgres';
  needsEmailConfirmation?: boolean;
}

type AuthListener = (session: AuthSession | null) => void;

// Held strictly in JS memory (never persisted to localStorage or sessionStorage)
let currentSession: AuthSession | null = null;
const listeners = new Set<AuthListener>();

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener(currentSession);
    } catch {
      // Isolate individual listener errors
    }
  }
}

export function getCurrentAuthSession(): AuthSession | null {
  return currentSession;
}

export function getCurrentAuthToken(): string | null {
  return currentSession?.token ?? null;
}

export function getCurrentAuthUser(): AuthSessionUser | null {
  return currentSession?.user ?? null;
}

export function setAuthSession(session: AuthSession | null): void {
  currentSession = session;
  notifyListeners();
}

export function clearAuthSession(): void {
  if (currentSession === null) return;
  currentSession = null;
  notifyListeners();
}

export function subscribeAuth(listener: AuthListener): () => void {
  listeners.add(listener);
  listener(currentSession);
  return () => {
    listeners.delete(listener);
  };
}

export async function fetchAuthConfig(): Promise<AuthConfigDto> {
  const res = await fetch('/api/auth/config', {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    return { provider: 'supabase_postgres', hasUsers: true };
  }
  return (await res.json()) as AuthConfigDto;
}

export async function signInWithSupabase(
  email: string,
  password: string
): Promise<AuthSession> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ email, password }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.token || !data?.user?.uid) {
    throw new Error(
      data?.error || 'Anmeldung fehlgeschlagen. Bitte Zugangsdaten prüfen.'
    );
  }

  const session: AuthSession = {
    token: String(data.token),
    user: {
      uid: String(data.user.uid),
      email: String(data.user.email || email),
    },
    provider:
      data.provider === 'supabase_gotrue'
        ? 'supabase_gotrue'
        : 'supabase_postgres',
  };
  setAuthSession(session);
  return session;
}

export async function registerWithSupabase(
  email: string,
  password: string
): Promise<RegisterResultDto> {
  const res = await fetch('/api/auth/register', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ email, password }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      data?.error || 'Konto konnte nicht erstellt werden.'
    );
  }

  const result: RegisterResultDto = {
    token: data?.token ? String(data.token) : null,
    user: {
      uid: String(data?.user?.uid ?? ''),
      email: String(data?.user?.email || email),
    },
    provider:
      data?.provider === 'supabase_gotrue'
        ? 'supabase_gotrue'
        : 'supabase_postgres',
    needsEmailConfirmation: Boolean(data?.needsEmailConfirmation),
  };

  if (result.token && result.user.uid) {
    setAuthSession({
      token: result.token,
      user: result.user,
      provider: result.provider,
    });
  }

  return result;
}
