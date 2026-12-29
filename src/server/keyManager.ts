import { and, desc, eq, isNull, or } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { aiProviderKeys, siteMemberships, sites } from '../db/schema.ts';
import { decryptApiKey } from './crypto.ts';
import { isPrimaryOwnerEmail } from './rbac.ts';

export type ApiKeySource = 'db' | 'env' | 'none';

export const STANDARD_AI_PROVIDER_SLUGS = new Set([
  'openai',
  'anthropic',
  'gemini',
  'openrouter',
]);

export const PINNED_PROVIDER_ENDPOINTS = {
  openai: {
    chatCompletions: 'https://api.openai.com/v1/chat/completions',
    models: 'https://api.openai.com/v1/models',
  },
  openrouter: {
    chatCompletions: 'https://openrouter.ai/api/v1/chat/completions',
    models: 'https://openrouter.ai/api/v1/models',
  },
  anthropic: {
    messages: 'https://api.anthropic.com/v1/messages',
  },
} as const;

const PLACEHOLDER_KEY_PATTERNS = [
  'my_gemini_api_key',
  'my_openai_api_key',
  'my_anthropic_api_key',
  'my_openrouter_api_key',
  'my_api_key',
  'your-api-key',
  'your_api_key',
  'your-key',
  'your_key',
  'replace_me',
  'replace-me',
  'changeme',
  'change_me',
  'change-me',
  'placeholder',
  'dummy',
  'example',
  'insert_key',
  'insert-key',
  'enter_key',
  'enter-key',
  'put_your',
  'put-your',
  'test_key',
  'test-key',
  'fake_key',
  'fake-key',
  'xxxx',
  'todo',
];

export function isValidConfiguredApiKey(
  providerSlug: string,
  rawKey: string | undefined | null,
  hasCustomBaseUrl = false
): boolean {
  if (typeof rawKey !== 'string') return false;
  const trimmed = rawKey.trim();
  if (trimmed.length < 12) return false;
  if (/\s/.test(trimmed)) return false;

  // Reject template/bracket placeholders such as <YOUR_KEY>, [API_KEY], ${KEY}
  if (
    trimmed.startsWith('<') ||
    trimmed.startsWith('[') ||
    trimmed.startsWith('{') ||
    trimmed.startsWith('$') ||
    trimmed.endsWith('>')
  ) {
    return false;
  }

  const lower = trimmed.toLowerCase();
  if (PLACEHOLDER_KEY_PATTERNS.some((pattern) => lower.includes(pattern))) {
    return false;
  }

  const normalizedProvider = providerSlug.toLowerCase().trim();
  if (normalizedProvider === 'gemini') {
    if (!trimmed.startsWith('AIza') || trimmed.length < 20) {
      return false;
    }
  } else if (!hasCustomBaseUrl) {
    if (normalizedProvider === 'openai' && (!trimmed.startsWith('sk-') || trimmed.length < 20)) {
      return false;
    }
    if (normalizedProvider === 'anthropic' && (!trimmed.startsWith('sk-ant-') || trimmed.length < 20)) {
      return false;
    }
    if (normalizedProvider === 'openrouter' && (!trimmed.startsWith('sk-or-') || trimmed.length < 20)) {
      return false;
    }
  }

  return true;
}

export function getEnvApiKeyForProvider(providerSlug: string): string | undefined {
  const normalized = providerSlug.toLowerCase().trim();
  if (normalized === 'gemini') return process.env.GEMINI_API_KEY;
  if (normalized === 'openai') return process.env.OPENAI_API_KEY;
  if (normalized === 'anthropic') return process.env.ANTHROPIC_API_KEY;
  if (normalized === 'openrouter') return process.env.OPENROUTER_API_KEY;
  return undefined;
}

export async function resolveProviderKeyInfo(
  providerSlug: string,
  siteId?: number,
  userId?: number
): Promise<{
  active: boolean;
  source: ApiKeySource;
  apiKey?: string;
  baseUrl?: string;
  defaultModel?: string;
}> {
  const normalized = providerSlug.toLowerCase().trim();
  const dbKey = await getActiveApiKeyForProvider(normalized, siteId, userId);
  if (
    dbKey &&
    isValidConfiguredApiKey(normalized, dbKey.apiKey, Boolean(dbKey.baseUrl))
  ) {
    return {
      active: true,
      source: 'db',
      apiKey: dbKey.apiKey.trim(),
      baseUrl: dbKey.baseUrl,
      defaultModel: dbKey.defaultModel,
    };
  }

  const envKey = getEnvApiKeyForProvider(normalized);
  if (isValidConfiguredApiKey(normalized, envKey, false)) {
    return {
      active: true,
      source: 'env',
      apiKey: envKey!.trim(),
    };
  }

  return {
    active: false,
    source: 'none',
  };
}

export async function getActiveApiKeyForProvider(
  providerSlug: string,
  siteId?: number,
  userId?: number
): Promise<{ apiKey: string; baseUrl?: string; defaultModel?: string } | null> {
  try {
    const normalized = providerSlug.toLowerCase().trim();

    let effectiveOwnerId = userId;
    if (siteId && !effectiveOwnerId) {
      const [site] = await db
        .select({ ownerId: sites.ownerId })
        .from(sites)
        .where(eq(sites.id, siteId));
      if (site) {
        effectiveOwnerId = site.ownerId;
      }
    }

    // Strict tenant scoping: never match another tenant's site keys or global keys
    const scopeConditions = [];
    if (siteId) {
      scopeConditions.push(eq(aiProviderKeys.siteId, siteId));
    }
    if (effectiveOwnerId) {
      scopeConditions.push(
        and(
          isNull(aiProviderKeys.siteId),
          eq(aiProviderKeys.ownerUserId, effectiveOwnerId)
        )
      );
    }

    if (scopeConditions.length === 0) {
      return null;
    }

    const keys = await db
      .select()
      .from(aiProviderKeys)
      .where(
        and(
          eq(aiProviderKeys.providerSlug, normalized),
          eq(aiProviderKeys.active, true),
          scopeConditions.length === 1 ? scopeConditions[0] : or(...scopeConditions)
        )
      )
      .orderBy(desc(aiProviderKeys.isDefault), desc(aiProviderKeys.updatedAt));

    if (keys.length === 0) {
      return null;
    }

    // Prioritize site-specific key over owner's global key
    const siteKey = siteId ? keys.find((k) => k.siteId === siteId) : undefined;
    const chosen = siteKey ?? keys[0];

    const plaintext = decryptApiKey(chosen.encryptedApiKey);
    return {
      apiKey: plaintext,
      // Standard providers strictly use pinned official endpoints; custom baseUrl is only permitted for providerSlug === 'custom'
      baseUrl: normalized === 'custom' ? chosen.baseUrl || undefined : undefined,
      defaultModel: chosen.defaultModel || undefined,
    };
  } catch {
    console.error('[keyManager] API-Key konnte nicht geladen oder entschlüsselt werden.');
    return null;
  }
}

const STRIPE_PROVIDER_SLUGS = new Set(['stripe_secret', 'stripe_webhook']);

export function isStripeProviderSlug(providerSlug: string): boolean {
  return STRIPE_PROVIDER_SLUGS.has(providerSlug.toLowerCase().trim());
}

export async function checkUserIsSuperAdminOrOwner(
  userId: number,
  userEmail: string,
  siteId?: number
): Promise<boolean> {
  const emailLower = userEmail.trim().toLowerCase();

  if (siteId) {
    const [site] = await db
      .select({ ownerId: sites.ownerId })
      .from(sites)
      .where(eq(sites.id, siteId));
    if (!site) return false;
    if (site.ownerId === userId) return true;
    if (isPrimaryOwnerEmail(emailLower)) return true;

    const [membership] = await db
      .select({ role: siteMemberships.role, active: siteMemberships.active })
      .from(siteMemberships)
      .where(
        and(
          eq(siteMemberships.siteId, siteId),
          eq(siteMemberships.active, true),
          or(
            eq(siteMemberships.userId, userId),
            eq(siteMemberships.email, emailLower)
          )
        )
      );

    return Boolean(
      membership && membership.active && membership.role === 'super_admin'
    );
  }

  // Global settings/key endpoints without siteId are strictly restricted to configured platform primary owners
  return isPrimaryOwnerEmail(emailLower);
}

export async function checkUserCanManageKeys(
  userId: number,
  userEmail: string,
  siteId?: number
): Promise<boolean> {
  // Strictly limited to site owner / super_admin (or platform primary owner for global keys).
  // Non-admin roles including 'designer', 'support', 'viewer', 'accounting', and 'customer' are blocked.
  return checkUserIsSuperAdminOrOwner(userId, userEmail, siteId);
}

export async function canAccessApiKeyRecord(
  userId: number,
  userEmail: string,
  keyRow: { siteId: number | null; ownerUserId: number | null; providerSlug?: string }
): Promise<boolean> {
  if (keyRow.siteId !== null) {
    return checkUserIsSuperAdminOrOwner(userId, userEmail, keyRow.siteId);
  }
  // Global key (no siteId): strictly owner-only AND platform primary owner
  if (keyRow.ownerUserId === null || keyRow.ownerUserId !== userId) {
    return false;
  }
  return checkUserIsSuperAdminOrOwner(userId, userEmail, undefined);
}

