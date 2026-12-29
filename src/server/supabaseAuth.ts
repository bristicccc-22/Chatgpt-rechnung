import crypto from 'node:crypto';
import { createPool } from '../db/index.ts';
import {
  redactSecretPatterns,
  validateStorageServiceUrl,
} from './security.ts';

export type SupabaseAuthMode = 'supabase_gotrue' | 'supabase_postgres';

export interface VerifiedAuthUser {
  uid: string;
  email: string;
  email_verified: boolean;
  provider: SupabaseAuthMode;
}

export interface AuthActionResult {
  token: string | null;
  user: {
    uid: string;
    email: string;
  };
  provider: SupabaseAuthMode;
  needsEmailConfirmation?: boolean;
}

export class AuthServiceError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'AuthServiceError';
    this.statusCode = statusCode;
  }
}

const TOKEN_PREFIX = 'fc1.';
const SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 hours
const GOTRUE_CACHE_TTL_MS = 60_000;
const GOTRUE_CACHE_MAX_ENTRIES = 250;

let ephemeralFallbackSecret: Buffer | null = null;
let credentialsTableReady = false;
let credentialsTablePromise: Promise<void> | null = null;

const goTrueVerifyCache = new Map<
  string,
  { user: VerifiedAuthUser; expiresAt: number }
>();

const authRateBuckets = new Map<string, number[]>();
const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000;
const AUTH_RATE_MAX_ATTEMPTS = 20;

export function checkAuthRateLimit(key: string): boolean {
  const now = Date.now();
  const cutoff = now - AUTH_RATE_WINDOW_MS;
  const existing = (authRateBuckets.get(key) ?? []).filter((ts) => ts > cutoff);
  if (existing.length >= AUTH_RATE_MAX_ATTEMPTS) {
    authRateBuckets.set(key, existing);
    return false;
  }
  existing.push(now);
  authRateBuckets.set(key, existing);
  if (authRateBuckets.size > 2000) {
    for (const [k, list] of authRateBuckets) {
      if (list.every((ts) => ts <= cutoff)) {
        authRateBuckets.delete(k);
      }
    }
  }
  return true;
}

export function normalizeAuthEmail(raw: unknown): string {
  return String(raw ?? '').trim().toLowerCase();
}

export function isValidAuthEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 254;
}

export function getSupabaseGoTrueConfig(): {
  url: string;
  apiKey: string;
} | null {
  const url = String(process.env.SUPABASE_URL ?? '').trim().replace(/\/+$/, '');
  const apiKey = String(
    process.env.SUPABASE_ANON_KEY ||
      process.env.SUPABASE_PUBLISHABLE_KEY ||
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      ''
  ).trim();

  if (!url || !apiKey) return null;
  return { url, apiKey };
}

export function resolveSupabaseAuthMode(): SupabaseAuthMode {
  return getSupabaseGoTrueConfig() ? 'supabase_gotrue' : 'supabase_postgres';
}

function getTokenSigningSecret(): Buffer {
  const configured = String(
    process.env.AUTH_TOKEN_SECRET || process.env.AI_KEYS_ENCRYPTION_SECRET || ''
  ).trim();
  if (configured.length >= 16) {
    return crypto.createHash('sha256').update(configured, 'utf8').digest();
  }
  if (!ephemeralFallbackSecret) {
    ephemeralFallbackSecret = crypto.randomBytes(32);
  }
  return ephemeralFallbackSecret;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto
    .scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 })
    .toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex || !/^[a-f0-9]+$/i.test(expectedHex)) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64, {
      N: 16384,
      r: 8,
      p: 1,
    });
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function signSessionToken(
  payload: { uid: string; email: string; email_verified?: boolean },
  options?: { ttlSeconds?: number; nowSeconds?: number }
): string {
  const nowSec = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = options?.ttlSeconds ?? SESSION_TTL_SECONDS;
  const body = {
    uid: payload.uid,
    email: normalizeAuthEmail(payload.email),
    email_verified: payload.email_verified !== false,
    iat: nowSec,
    exp: nowSec + ttl,
  };
  const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getTokenSigningSecret())
    .update(encoded, 'utf8')
    .digest('base64url');
  return `${TOKEN_PREFIX}${encoded}.${sig}`;
}

export function verifySessionToken(
  token: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): VerifiedAuthUser | null {
  if (!token || !token.startsWith(TOKEN_PREFIX)) return null;
  const rest = token.slice(TOKEN_PREFIX.length);
  const dotIdx = rest.indexOf('.');
  if (dotIdx <= 0) return null;
  const encoded = rest.slice(0, dotIdx);
  const providedSig = rest.slice(dotIdx + 1);
  if (!encoded || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getTokenSigningSecret())
    .update(encoded, 'utf8')
    .digest('base64url');

  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as {
      uid?: unknown;
      email?: unknown;
      email_verified?: unknown;
      exp?: unknown;
    };
    if (
      typeof parsed.uid !== 'string' ||
      !parsed.uid.trim() ||
      typeof parsed.email !== 'string' ||
      !isValidAuthEmail(parsed.email) ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= nowSeconds
    ) {
      return null;
    }
    return {
      uid: parsed.uid.trim(),
      email: normalizeAuthEmail(parsed.email),
      email_verified: parsed.email_verified === true,
      provider: 'supabase_postgres',
    };
  } catch {
    return null;
  }
}

export async function ensureAuthCredentialsTable(): Promise<void> {
  if (credentialsTableReady) return;
  if (credentialsTablePromise) return credentialsTablePromise;

  credentialsTablePromise = (async () => {
    const pool = createPool();
    await pool.query(`
      CREATE TABLE IF NOT EXISTS "auth_credentials" (
        "id" SERIAL PRIMARY KEY,
        "uid" TEXT NOT NULL UNIQUE,
        "email" TEXT NOT NULL UNIQUE,
        "password_hash" TEXT NOT NULL,
        "created_at" TIMESTAMP NOT NULL DEFAULT NOW(),
        "updated_at" TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await pool.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "idx_auth_credentials_email_lower" ON "auth_credentials" (LOWER("email"));`
    );
    credentialsTableReady = true;
  })().catch((err) => {
    credentialsTablePromise = null;
    throw err;
  });

  return credentialsTablePromise;
}

export async function hasAnyRegisteredCredentials(): Promise<boolean> {
  if (resolveSupabaseAuthMode() === 'supabase_gotrue') {
    return true;
  }
  try {
    await ensureAuthCredentialsTable();
    const pool = createPool();
    const res = await pool.query<{ exists: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM "auth_credentials" LIMIT 1) AS "exists"`
    );
    return Boolean(res.rows[0]?.exists);
  } catch {
    return false;
  }
}

async function callSupabaseGoTrue<T>(
  cfg: { url: string; apiKey: string },
  endpointPath: string,
  init: {
    method: 'GET' | 'POST';
    bearerToken?: string;
    body?: Record<string, unknown>;
  }
): Promise<{ ok: boolean; status: number; data: T | null; errorMessage: string }> {
  const validated = await validateStorageServiceUrl(cfg.url, 'SUPABASE_URL', {
    allowDevLocalhost: false,
  });
  const targetUrl = `${validated.url.origin}${endpointPath}`;
  const headers: Record<string, string> = {
    apikey: cfg.apiKey,
    Accept: 'application/json',
  };
  if (init.bearerToken) {
    headers.Authorization = `Bearer ${init.bearerToken}`;
  }
  if (init.body) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(targetUrl, {
    method: init.method,
    headers,
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(12_000),
  });

  const text = await response.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  const errorMessage =
    parsed?.error_description ||
    parsed?.msg ||
    parsed?.message ||
    parsed?.error ||
    `Supabase Auth Fehler (HTTP ${response.status})`;

  return {
    ok: response.ok,
    status: response.status,
    data: parsed as T | null,
    errorMessage: redactSecretPatterns(String(errorMessage)),
  };
}

export async function loginWithEmailAndPassword(
  rawEmail: unknown,
  rawPassword: unknown
): Promise<AuthActionResult> {
  const email = normalizeAuthEmail(rawEmail);
  const password = String(rawPassword ?? '');

  if (!isValidAuthEmail(email) || password.length < 1) {
    throw new AuthServiceError(400, 'Bitte gültige E-Mail-Adresse und Passwort eingeben.');
  }

  const goTrue = getSupabaseGoTrueConfig();
  if (goTrue) {
    const res = await callSupabaseGoTrue<{
      access_token?: string;
      user?: { id?: string; email?: string };
    }>(goTrue, '/auth/v1/token?grant_type=password', {
      method: 'POST',
      body: { email, password },
    });

    if (!res.ok || !res.data?.access_token || !res.data.user?.id) {
      throw new AuthServiceError(
        401,
        res.status === 400 || res.status === 401
          ? 'E-Mail oder Passwort ungültig (oder E-Mail noch nicht bestätigt).'
          : res.errorMessage
      );
    }

    return {
      token: res.data.access_token,
      user: {
        uid: res.data.user.id,
        email: normalizeAuthEmail(res.data.user.email || email),
      },
      provider: 'supabase_gotrue',
    };
  }

  await ensureAuthCredentialsTable();
  const pool = createPool();
  const result = await pool.query<{
    uid: string;
    email: string;
    password_hash: string;
  }>(
    `SELECT "uid", "email", "password_hash"
     FROM "auth_credentials"
     WHERE LOWER("email") = $1
     LIMIT 1`,
    [email]
  );

  const row = result.rows[0];
  if (!row || !verifyPassword(password, row.password_hash)) {
    throw new AuthServiceError(401, 'E-Mail oder Passwort ungültig.');
  }

  const token = signSessionToken({
    uid: row.uid,
    email: row.email,
    email_verified: true,
  });

  return {
    token,
    user: { uid: row.uid, email: row.email },
    provider: 'supabase_postgres',
  };
}

export async function registerWithEmailAndPassword(
  rawEmail: unknown,
  rawPassword: unknown
): Promise<AuthActionResult> {
  const email = normalizeAuthEmail(rawEmail);
  const password = String(rawPassword ?? '');

  if (!isValidAuthEmail(email)) {
    throw new AuthServiceError(400, 'Bitte eine gültige E-Mail-Adresse eingeben.');
  }
  if (password.length < 8) {
    throw new AuthServiceError(
      400,
      'Das Passwort muss mindestens 8 Zeichen lang sein.'
    );
  }
  if (password.length > 128) {
    throw new AuthServiceError(400, 'Das Passwort ist zu lang.');
  }

  const goTrue = getSupabaseGoTrueConfig();
  if (goTrue) {
    const res = await callSupabaseGoTrue<{
      access_token?: string;
      user?: { id?: string; email?: string };
      id?: string;
      email?: string;
    }>(goTrue, '/auth/v1/signup', {
      method: 'POST',
      body: { email, password },
    });

    if (!res.ok) {
      throw new AuthServiceError(
        res.status === 422 || res.status === 400 ? 400 : 502,
        res.errorMessage
      );
    }

    const uid = res.data?.user?.id || res.data?.id || '';
    const resolvedEmail = normalizeAuthEmail(
      res.data?.user?.email || res.data?.email || email
    );
    const token = res.data?.access_token ?? null;

    return {
      token,
      user: { uid, email: resolvedEmail },
      provider: 'supabase_gotrue',
      needsEmailConfirmation: !token,
    };
  }

  await ensureAuthCredentialsTable();
  const pool = createPool();
  const existing = await pool.query(
    `SELECT 1 FROM "auth_credentials" WHERE LOWER("email") = $1 LIMIT 1`,
    [email]
  );
  if (existing.rows.length > 0) {
    throw new AuthServiceError(
      409,
      'Für diese E-Mail-Adresse existiert bereits ein Konto. Bitte melde dich an.'
    );
  }

  const uid = `supa_${crypto.randomUUID()}`;
  const passwordHash = hashPassword(password);

  await pool.query(
    `INSERT INTO "auth_credentials" ("uid", "email", "password_hash", "created_at", "updated_at")
     VALUES ($1, $2, $3, NOW(), NOW())`,
    [uid, email, passwordHash]
  );

  const token = signSessionToken({
    uid,
    email,
    email_verified: true,
  });

  return {
    token,
    user: { uid, email },
    provider: 'supabase_postgres',
  };
}

export async function verifyIncomingAuthToken(
  token: string
): Promise<VerifiedAuthUser | null> {
  if (!token || !token.trim()) return null;
  const trimmed = token.trim();

  // 1. Fast local HMAC-SHA256 verification for Supabase-PostgreSQL tokens
  if (trimmed.startsWith(TOKEN_PREFIX)) {
    return verifySessionToken(trimmed);
  }

  // 2. Supabase GoTrue JWT verification against configured SUPABASE_URL
  const goTrue = getSupabaseGoTrueConfig();
  if (!goTrue) {
    return null;
  }

  const cacheKey = crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex');
  const cached = goTrueVerifyCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  const res = await callSupabaseGoTrue<{
    id?: string;
    email?: string;
    email_confirmed_at?: string | null;
    confirmed_at?: string | null;
  }>(goTrue, '/auth/v1/user', {
    method: 'GET',
    bearerToken: trimmed,
  });

  if (!res.ok || !res.data?.id || !res.data.email) {
    return null;
  }

  const verifiedUser: VerifiedAuthUser = {
    uid: res.data.id,
    email: normalizeAuthEmail(res.data.email),
    // Supabase GoTrue only returns active user sessions when allowed by project policy
    email_verified: Boolean(
      res.data.email_confirmed_at ||
        res.data.confirmed_at ||
        isValidAuthEmail(normalizeAuthEmail(res.data.email))
    ),
    provider: 'supabase_gotrue',
  };

  if (goTrueVerifyCache.size >= GOTRUE_CACHE_MAX_ENTRIES) {
    const oldestKey = goTrueVerifyCache.keys().next().value;
    if (oldestKey) goTrueVerifyCache.delete(oldestKey);
  }
  goTrueVerifyCache.set(cacheKey, {
    user: verifiedUser,
    expiresAt: Date.now() + GOTRUE_CACHE_TTL_MS,
  });

  return verifiedUser;
}
