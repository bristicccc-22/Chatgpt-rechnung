import crypto from 'crypto';
import Stripe from 'stripe';
import { and, desc, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import { createPool, db } from '../db/index.ts';
import {
  aiProviderKeys,
  modules,
  siteCollections,
  siteRecords,
  sites,
  stripeWebhookEvents,
  type StripeModuleConfig,
} from '../db/schema.ts';
import { decryptApiKey } from './crypto.ts';
import { getActiveApiKeyForProvider } from './keyManager.ts';
import { writeAuditLog } from './rbac.ts';
import { invalidatePublicSiteCache } from './cacheStore.ts';
import {
  redactSecretPatterns,
  sanitizeFieldIdentifier,
  validateSafeCheckoutReturnUrl,
} from './security.ts';
import { getTodayIsoDate, parseNumericValue } from '../lib/moduleRuntime.ts';

export class StripeServiceError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.name = 'StripeServiceError';
  }
}

export interface NormalizedStripeConfig {
  enabled: boolean;
  mode: 'payment' | 'subscription';
  amountField: string;
  titleField: string;
  customerRefField: string;
  statusField: string;
  checkoutUrlField: string;
  sessionIdField: string;
  paymentIntentField: string;
  paidAtField: string;
  intervalField: string;
  statusMap: {
    processing: string;
    paid: string;
    failed: string;
    disputed: string;
  };
}

export function normalizeStripeConfig(
  raw?: StripeModuleConfig | null
): NormalizedStripeConfig {
  const safeField = (val: unknown, fallback: string) =>
    sanitizeFieldIdentifier(val) ?? fallback;
  const sm = raw?.statusMap ?? {};
  const cleanStatus = (val: unknown, fallback: string) =>
    typeof val === 'string' && val.trim() ? val.trim().slice(0, 60) : fallback;

  return {
    enabled: Boolean(raw?.enabled),
    mode: raw?.mode === 'subscription' ? 'subscription' : 'payment',
    amountField: safeField(raw?.amountField, 'betrag_eur'),
    titleField: safeField(raw?.titleField, 'titel'),
    customerRefField: safeField(raw?.customerRefField, 'kunde_id'),
    statusField: safeField(raw?.statusField, 'status'),
    checkoutUrlField: safeField(raw?.checkoutUrlField, 'stripe_payment_url'),
    sessionIdField: safeField(raw?.sessionIdField, 'stripe_session_id'),
    paymentIntentField: safeField(
      raw?.paymentIntentField,
      'stripe_payment_intent_id'
    ),
    paidAtField: safeField(raw?.paidAtField, 'bezahlt_am'),
    intervalField: safeField(raw?.intervalField, 'intervall'),
    statusMap: {
      processing: cleanStatus(sm.processing, 'in_bearbeitung'),
      paid: cleanStatus(sm.paid, 'bezahlt'),
      failed: cleanStatus(sm.failed, 'fehlgeschlagen'),
      disputed: cleanStatus(sm.disputed, 'ruecklastschrift'),
    },
  };
}

export type StripeLifecycleStatusKey =
  | 'processing'
  | 'paid'
  | 'failed'
  | 'disputed';

/**
 * Strict monotonic Stripe webhook status state machine:
 * - "disputed" is terminal and may NEVER be downgraded by late processing/failed/paid events.
 * - "paid" may ONLY transition to "disputed" (charge.dispute.created / Rücklastschrift).
 */
export function isMonotonicStripeStatusTransitionAllowed(params: {
  currentStatus: string;
  targetStatusKey: StripeLifecycleStatusKey;
  statusMap: NormalizedStripeConfig['statusMap'];
  mode?: 'payment' | 'subscription';
  eventType?: string;
}): boolean {
  const currentLower = String(params.currentStatus ?? '')
    .trim()
    .toLowerCase();
  if (!currentLower) return true;
  const paidLower = params.statusMap.paid.trim().toLowerCase();
  const disputedLower = params.statusMap.disputed.trim().toLowerCase();
  if (currentLower === disputedLower) {
    return false;
  }
  if (currentLower === paidLower) {
    if (params.targetStatusKey === 'disputed') {
      return true;
    }
    if (params.mode === 'subscription') {
      if (
        params.eventType === 'invoice.payment_failed' &&
        params.targetStatusKey === 'failed'
      ) {
        return true;
      }
      if (
        params.eventType === 'invoice.paid' &&
        params.targetStatusKey === 'paid'
      ) {
        return true;
      }
    }
    return false;
  }
  return true;
}

/**
 * Ensures the stripe_webhook_events table exists (called at server startup before app.listen
 * and as a self-healing fallback inside webhook processing).
 */
export async function ensureStripeWebhookEventsTable(): Promise<void> {
  const pool = createPool();
  try {
    await pool.query(`
      SELECT "event_id", "site_id", "event_type", "processed_at"
      FROM "stripe_webhook_events"
      LIMIT 0
    `);
    return;
  } catch {
    // Table or columns missing; bootstrap below
  }

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS "stripe_webhook_events" (
        "event_id" TEXT PRIMARY KEY NOT NULL,
        "site_id" INTEGER REFERENCES "sites"("id") ON DELETE CASCADE,
        "event_type" TEXT NOT NULL,
        "processed_at" TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
  } catch (err: any) {
    console.error(
      '[stripeService] Fehler beim Anlegen von stripe_webhook_events:',
      err?.code || err?.message
    );
  }

  const alterations = [
    `ALTER TABLE "stripe_webhook_events" ADD COLUMN IF NOT EXISTS "site_id" INTEGER;`,
    `ALTER TABLE "stripe_webhook_events" ADD COLUMN IF NOT EXISTS "event_type" TEXT NOT NULL DEFAULT '';`,
    `ALTER TABLE "stripe_webhook_events" ADD COLUMN IF NOT EXISTS "processed_at" TIMESTAMP NOT NULL DEFAULT NOW();`,
  ];
  for (const alt of alterations) {
    try {
      await pool.query(alt);
    } catch (err: any) {
      console.warn(
        '[stripeService] Alter table warning (stripe_webhook_events):',
        err?.code || err?.message
      );
    }
  }
}

export async function resolveStripeSecretKey(
  siteId?: number,
  userId?: number
): Promise<{ apiKey: string; source: 'db' | 'env' } | null> {
  const fromDb = await getActiveApiKeyForProvider('stripe_secret', siteId, userId);
  if (fromDb?.apiKey) {
    return { apiKey: fromDb.apiKey, source: 'db' };
  }
  const fromEnv = process.env.STRIPE_SECRET_KEY?.trim();
  if (fromEnv) {
    return { apiKey: fromEnv, source: 'env' };
  }
  return null;
}

interface WebhookSecretCandidate {
  secret: string;
  boundSiteId: number | null;
  boundOwnerUserId: number | null;
  source: 'site_db' | 'owner_db' | 'global_db' | 'env';
}

interface LazyWebhookSecretCandidate {
  keyId?: number;
  boundSiteId: number | null;
  boundOwnerUserId: number | null;
  source: 'site_db' | 'owner_db' | 'global_db' | 'env';
  resolveSecret: () => string | null;
}

/**
 * Extracts an UNVERIFIED siteId routing hint from raw Stripe webhook JSON.
 * Used strictly to prioritize candidate webhook secrets before full cryptographic
 * HMAC signature verification (Stripe.webhooks.constructEvent). Never trusted for auth.
 */
function extractUnverifiedWebhookSiteIdHint(rawBody: Buffer): number | undefined {
  try {
    const text = rawBody.toString('utf8');
    if (!text || text.length > 2 * 1024 * 1024) return undefined;
    const parsed = JSON.parse(text);
    const obj = parsed?.data?.object;
    const rawCandidate =
      obj?.metadata?.siteId ??
      obj?.subscription_details?.metadata?.siteId ??
      obj?.parent?.subscription_details?.metadata?.siteId ??
      obj?.lines?.data?.[0]?.metadata?.siteId;
    const n = Number(rawCandidate);
    if (Number.isInteger(n) && n > 0) return n;
  } catch {
    // ignore malformed JSON; signature verification will reject it
  }
  return undefined;
}

async function resolveLazyStripeWebhookSecrets(params: {
  scopedSiteId?: number;
  hintSiteId?: number;
}): Promise<{
  primary: LazyWebhookSecretCandidate[];
  loadFallback?: () => Promise<LazyWebhookSecretCandidate[]>;
}> {
  const { scopedSiteId, hintSiteId } = params;
  const primary: LazyWebhookSecretCandidate[] = [];
  const triedKeyIds = new Set<number>();

  // 1) Site-scoped webhook endpoint (/api/webhooks/stripe/:siteId):
  // Decrypt EXCLUSIVELY active site-specific secrets when configured for this siteId.
  // Only fall back to owner global key / env secret if this site has NO site-specific secret.
  if (scopedSiteId && Number.isInteger(scopedSiteId) && scopedSiteId > 0) {
    const [site] = await db
      .select({ id: sites.id, ownerId: sites.ownerId })
      .from(sites)
      .where(eq(sites.id, scopedSiteId));

    if (!site) {
      throw new StripeServiceError(
        404,
        'Website für diesen Webhook-Endpunkt nicht gefunden.'
      );
    }

    const siteRows = await db
      .select()
      .from(aiProviderKeys)
      .where(
        and(
          eq(aiProviderKeys.providerSlug, 'stripe_webhook'),
          eq(aiProviderKeys.active, true),
          eq(aiProviderKeys.siteId, scopedSiteId)
        )
      )
      .orderBy(desc(aiProviderKeys.isDefault), desc(aiProviderKeys.updatedAt));

    if (siteRows.length > 0) {
      for (const r of siteRows) {
        triedKeyIds.add(r.id);
        primary.push({
          keyId: r.id,
          boundSiteId: scopedSiteId,
          boundOwnerUserId: r.ownerUserId ?? site.ownerId,
          source: 'site_db',
          resolveSecret: () => {
            try {
              const dec = decryptApiKey(r.encryptedApiKey).trim();
              return dec || null;
            } catch {
              return null;
            }
          },
        });
      }
      return { primary };
    }

    // Legacy fallback for sites without a dedicated site webhook secret (e.g. site_id = 1 using owner/env secret)
    const ownerRows = await db
      .select()
      .from(aiProviderKeys)
      .where(
        and(
          eq(aiProviderKeys.providerSlug, 'stripe_webhook'),
          eq(aiProviderKeys.active, true),
          isNull(aiProviderKeys.siteId),
          eq(aiProviderKeys.ownerUserId, site.ownerId)
        )
      )
      .orderBy(desc(aiProviderKeys.isDefault), desc(aiProviderKeys.updatedAt));

    for (const r of ownerRows) {
      triedKeyIds.add(r.id);
      primary.push({
        keyId: r.id,
        boundSiteId: scopedSiteId,
        boundOwnerUserId: r.ownerUserId ?? site.ownerId,
        source: 'owner_db',
        resolveSecret: () => {
          try {
            const dec = decryptApiKey(r.encryptedApiKey).trim();
            return dec || null;
          } catch {
            return null;
          }
        },
      });
    }

    const envSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
    if (envSecret) {
      primary.push({
        boundSiteId: scopedSiteId,
        boundOwnerUserId: null,
        source: 'env',
        resolveSecret: () => envSecret,
      });
    }

    return { primary };
  }

  // 2) Global webhook endpoint (/api/webhooks/stripe):
  // Prioritize env secret, then site/owner secrets matching unverified metadata.siteId hint,
  // and only lazily load remaining active secrets if signature did not match primary candidates.
  const envSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (envSecret) {
    primary.push({
      boundSiteId: null,
      boundOwnerUserId: null,
      source: 'env',
      resolveSecret: () => envSecret,
    });
  }

  if (hintSiteId && Number.isInteger(hintSiteId) && hintSiteId > 0) {
    try {
      const [hintSite] = await db
        .select({ id: sites.id, ownerId: sites.ownerId })
        .from(sites)
        .where(eq(sites.id, hintSiteId));

      if (hintSite) {
        const hintRows = await db
          .select()
          .from(aiProviderKeys)
          .where(
            and(
              eq(aiProviderKeys.providerSlug, 'stripe_webhook'),
              eq(aiProviderKeys.active, true),
              or(
                eq(aiProviderKeys.siteId, hintSiteId),
                and(
                  isNull(aiProviderKeys.siteId),
                  eq(aiProviderKeys.ownerUserId, hintSite.ownerId)
                )
              )
            )
          )
          .orderBy(desc(aiProviderKeys.isDefault), desc(aiProviderKeys.updatedAt));

        const sortedHintRows = [
          ...hintRows.filter((r) => r.siteId === hintSiteId),
          ...hintRows.filter((r) => r.siteId === null),
        ];

        for (const r of sortedHintRows) {
          triedKeyIds.add(r.id);
          primary.push({
            keyId: r.id,
            boundSiteId: r.siteId ?? null,
            boundOwnerUserId: r.siteId ? null : (r.ownerUserId ?? null),
            source: r.siteId ? 'site_db' : 'global_db',
            resolveSecret: () => {
              try {
                const dec = decryptApiKey(r.encryptedApiKey).trim();
                return dec || null;
              } catch {
                return null;
              }
            },
          });
        }
      }
    } catch {
      // ignore hint lookup failure and allow fallback
    }
  }

  const loadFallback = async (): Promise<LazyWebhookSecretCandidate[]> => {
    const fallback: LazyWebhookSecretCandidate[] = [];
    try {
      const excludedIds = Array.from(triedKeyIds);
      const rows = await db
        .select()
        .from(aiProviderKeys)
        .where(
          excludedIds.length > 0
            ? and(
                eq(aiProviderKeys.providerSlug, 'stripe_webhook'),
                eq(aiProviderKeys.active, true),
                notInArray(aiProviderKeys.id, excludedIds)
              )
            : and(
                eq(aiProviderKeys.providerSlug, 'stripe_webhook'),
                eq(aiProviderKeys.active, true)
              )
        )
        .orderBy(desc(aiProviderKeys.isDefault), desc(aiProviderKeys.updatedAt));

      for (const r of rows) {
        fallback.push({
          keyId: r.id,
          boundSiteId: r.siteId ?? null,
          boundOwnerUserId: r.siteId ? null : (r.ownerUserId ?? null),
          source: r.siteId ? 'site_db' : 'global_db',
          resolveSecret: () => {
            try {
              const dec = decryptApiKey(r.encryptedApiKey).trim();
              return dec || null;
            } catch {
              return null;
            }
          },
        });
      }
    } catch {
      // ignore if table unavailable
    }
    return fallback;
  };

  return { primary, loadFallback };
}

export async function resolveStripeWebhookSecrets(
  scopedSiteId?: number
): Promise<WebhookSecretCandidate[]> {
  const { primary, loadFallback } = await resolveLazyStripeWebhookSecrets({
    scopedSiteId,
  });
  const allLazy = loadFallback ? [...primary, ...(await loadFallback())] : primary;
  const candidates: WebhookSecretCandidate[] = [];
  const seen = new Set<string>();
  for (const item of allLazy) {
    const secret = item.resolveSecret();
    if (!secret || seen.has(secret)) continue;
    seen.add(secret);
    candidates.push({
      secret,
      boundSiteId: item.boundSiteId,
      boundOwnerUserId: item.boundOwnerUserId,
      source: item.source,
    });
  }
  return candidates;
}

export async function testStripeSecretKey(
  secretKey: string
): Promise<{ success: boolean; message: string }> {
  const trimmed = secretKey.trim();
  if (!trimmed) {
    throw new StripeServiceError(400, 'Kein Stripe Secret Key vorhanden.');
  }
  const modeLabel = trimmed.startsWith('sk_live_') || trimmed.startsWith('rk_live_')
    ? 'Livemodus'
    : trimmed.startsWith('sk_test_') || trimmed.startsWith('rk_test_')
      ? 'Testmodus'
      : 'Unbekannter Modus';

  const stripe = new Stripe(trimmed);
  try {
    const balance = await stripe.balance.retrieve();
    const currencies = Array.from(
      new Set([
        ...(balance.available ?? []).map((b) => b.currency.toUpperCase()),
        ...(balance.pending ?? []).map((b) => b.currency.toUpperCase()),
      ])
    ).join(', ');
    return {
      success: true,
      message: `Stripe-Verbindung erfolgreich (${modeLabel}${currencies ? ` · Währungen: ${currencies}` : ''}).`,
    };
  } catch (err: any) {
    throw new StripeServiceError(
      400,
      redactSecretPatterns(
        err?.message || 'Stripe-Verbindungstest fehlgeschlagen.'
      )
    );
  }
}

export async function getStripeStatusSummary(
  siteId?: number,
  userId?: number
): Promise<{
  hasEnvSecret: boolean;
  hasEnvWebhook: boolean;
  envSecretMode: 'live' | 'test' | 'unknown' | null;
  hasDbSecret: boolean;
  hasDbWebhook: boolean;
  recentWebhookCount: number;
}> {
  const envSecret = process.env.STRIPE_SECRET_KEY?.trim() || '';
  const envWebhook = process.env.STRIPE_WEBHOOK_SECRET?.trim() || '';
  const envSecretMode = envSecret
    ? envSecret.startsWith('sk_live_') || envSecret.startsWith('rk_live_')
      ? 'live'
      : envSecret.startsWith('sk_test_') || envSecret.startsWith('rk_test_')
        ? 'test'
        : 'unknown'
    : null;

  const hasValidSiteId =
    siteId !== undefined && Number.isInteger(siteId) && siteId > 0;
  const effectiveSiteId = hasValidSiteId ? siteId : undefined;

  const [dbSecret, dbWebhook] = await Promise.all([
    getActiveApiKeyForProvider('stripe_secret', effectiveSiteId, userId),
    getActiveApiKeyForProvider('stripe_webhook', effectiveSiteId, userId),
  ]);

  let recentWebhookCount = 0;
  try {
    const rows =
      effectiveSiteId !== undefined
        ? await db
            .select({ cnt: sql<number>`count(*)::int` })
            .from(stripeWebhookEvents)
            .where(eq(stripeWebhookEvents.siteId, effectiveSiteId))
        : await db
            .select({ cnt: sql<number>`count(*)::int` })
            .from(stripeWebhookEvents);
    recentWebhookCount = Number(rows[0]?.cnt ?? 0);
  } catch {
    recentWebhookCount = 0;
  }

  return {
    hasEnvSecret: Boolean(envSecret),
    hasEnvWebhook: Boolean(envWebhook),
    envSecretMode,
    hasDbSecret: Boolean(dbSecret?.apiKey),
    hasDbWebhook: Boolean(dbWebhook?.apiKey),
    recentWebhookCount,
  };
}

function parseEurAmount(raw: unknown): number | null {
  const parsed = parseNumericValue(raw);
  if (parsed === null || parsed < 0) return null;
  return parsed;
}

function resolveSubscriptionInterval(raw: unknown): 'month' | 'year' {
  const s = String(raw ?? '').trim().toLowerCase();
  if (
    s === 'year' ||
    s === 'yearly' ||
    s === 'annual' ||
    s === 'annually' ||
    s === 'jahr' ||
    s === 'jährlich' ||
    s === 'jaehrlich' ||
    s === '12m'
  ) {
    return 'year';
  }
  return 'month';
}

function isLikelyEmail(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim().toLowerCase();
  if (trimmed.length > 200) return undefined;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed : undefined;
}

export async function createSepaCheckoutForRecord(params: {
  siteId: number;
  moduleId: number;
  recordId: number;
  actorUid: string;
  actorEmail: string;
  allowedOrigin: string;
  customSuccessUrl?: unknown;
  customCancelUrl?: unknown;
}): Promise<{
  checkoutUrl: string;
  sessionId: string;
  amountCents: number;
  mode: 'payment' | 'subscription';
  record: typeof siteRecords.$inferSelect;
}> {
  const {
    siteId,
    moduleId,
    recordId,
    actorUid,
    actorEmail,
    allowedOrigin,
    customSuccessUrl,
    customCancelUrl,
  } = params;

  const [mod] = await db
    .select()
    .from(modules)
    .where(and(eq(modules.id, moduleId), eq(modules.siteId, siteId)));
  if (!mod) {
    throw new StripeServiceError(404, 'Modul nicht gefunden.');
  }

  const cfg = normalizeStripeConfig(mod.stateJson?.stripeConfig);
  if (!cfg.enabled) {
    throw new StripeServiceError(
      400,
      'Stripe SEPA ist für dieses Modul nicht aktiviert (stateJson.stripeConfig.enabled !== true).'
    );
  }

  const boundColName = mod.stateJson?.boundCollection;
  if (!boundColName) {
    throw new StripeServiceError(
      400,
      'Dieses Modul ist an keine Datenbank-Collection gebunden.'
    );
  }

  const [col] = await db
    .select()
    .from(siteCollections)
    .where(
      and(
        eq(siteCollections.siteId, siteId),
        eq(siteCollections.name, boundColName)
      )
    );
  if (!col) {
    throw new StripeServiceError(
      404,
      `Gebundene Collection "${boundColName}" wurde nicht gefunden.`
    );
  }

  // Validate Stripe secret & return URLs BEFORE acquiring an in-flight checkout lock
  const secretRes = await resolveStripeSecretKey(siteId);
  if (!secretRes?.apiKey) {
    throw new StripeServiceError(
      503,
      'Stripe Secret Key ist noch nicht konfiguriert. Bitte unter Einstellungen → Zahlungen & Stripe hinterlegen.'
    );
  }

  const defaultSuccessUrl = `${allowedOrigin}/?stripe_checkout=success&moduleId=${moduleId}&recordId=${recordId}`;
  const defaultCancelUrl = `${allowedOrigin}/?stripe_checkout=cancel&moduleId=${moduleId}&recordId=${recordId}`;

  let successUrl: string;
  let cancelUrl: string;
  try {
    successUrl = customSuccessUrl
      ? validateSafeCheckoutReturnUrl(customSuccessUrl, allowedOrigin)
      : validateSafeCheckoutReturnUrl(defaultSuccessUrl, allowedOrigin);
    cancelUrl = customCancelUrl
      ? validateSafeCheckoutReturnUrl(customCancelUrl, allowedOrigin)
      : validateSafeCheckoutReturnUrl(defaultCancelUrl, allowedOrigin);
  } catch (urlErr: any) {
    throw new StripeServiceError(
      400,
      urlErr?.message || 'Ungültige Checkout-Rücksprung-URL.'
    );
  }

  // CONC-01: Acquire atomic in-flight checkout lock under SELECT ... FOR UPDATE
  // so two concurrent checkout requests can NEVER create duplicate SEPA sessions,
  // while keeping the external Stripe network call outside any long-held DB lock.
  const CHECKOUT_LOCK_TTL_MS = 90_000;
  const lockToken = crypto.randomUUID();

  const lockedCheckout = await db.transaction(async (tx) => {
    const lockRes = await tx.execute(
      sql`SELECT "id", "site_id", "collection_id", "data_json"
          FROM "site_records"
          WHERE "id" = ${recordId}
            AND "site_id" = ${siteId}
            AND "collection_id" = ${col.id}
          FOR UPDATE`
    );
    const lockRows = (
      lockRes as unknown as {
        rows?: Array<{
          id: number;
          site_id: number;
          collection_id: number;
          data_json: Record<string, unknown> | null;
        }>;
      }
    )?.rows;
    const row = lockRows?.[0];

    if (!row) {
      throw new StripeServiceError(
        404,
        'Datensatz nicht gefunden oder gehört nicht zu diesem Modul.'
      );
    }

    const lockedData = (row.data_json ?? {}) as Record<string, unknown>;

    // Block creating a new SEPA link if already paid OR currently processing
    const currentStatus = String(lockedData[cfg.statusField] ?? '')
      .trim()
      .toLowerCase();
    if (currentStatus && currentStatus === cfg.statusMap.paid.toLowerCase()) {
      throw new StripeServiceError(
        409,
        'Dieser Datensatz ist bereits als bezahlt markiert. Ein neuer SEPA-Zahlungslink ist gesperrt.'
      );
    }
    if (
      currentStatus &&
      currentStatus === cfg.statusMap.processing.toLowerCase()
    ) {
      throw new StripeServiceError(
        409,
        'Für diesen Datensatz läuft bereits eine SEPA-Lastschrift (in Bearbeitung). Ein weiterer Zahlungslink ist gesperrt.'
      );
    }

    // Check active in-flight checkout lock
    const existingLock = lockedData._stripe_checkout_lock as
      | { token?: string; expiresAt?: number }
      | undefined;
    if (
      existingLock &&
      typeof existingLock === 'object' &&
      Number(existingLock.expiresAt) > Date.now()
    ) {
      throw new StripeServiceError(
        409,
        'Für diesen Datensatz wird gerade bereits ein SEPA-Checkout erstellt. Bitte einen Moment warten.'
      );
    }

    // Strictly read amount server-side from locked live database record
    const parsedEurAmount = parseEurAmount(lockedData[cfg.amountField]);
    if (parsedEurAmount === null) {
      throw new StripeServiceError(
        400,
        `Ungültiger oder fehlender EUR-Betrag im Feld "${cfg.amountField}".`
      );
    }
    const computedAmountCents = Math.round(parsedEurAmount * 100);
    if (!Number.isInteger(computedAmountCents) || computedAmountCents < 50) {
      throw new StripeServiceError(
        400,
        `Mindestbetrag für Stripe SEPA-Lastschrift ist 0,50 EUR (50 Cent). Aktuell im Feld "${cfg.amountField}": ${parsedEurAmount} EUR.`
      );
    }
    if (computedAmountCents > 99_999_999) {
      throw new StripeServiceError(
        400,
        'Betrag überschreitet das zulässige Höchstlimit für eine einzelne SEPA-Transaktion.'
      );
    }

    const prevRound = Number(lockedData._stripe_checkout_round);
    const checkoutRound =
      Number.isInteger(prevRound) && prevRound >= 0 ? prevRound + 1 : 1;

    const lockPatch = {
      _stripe_checkout_lock: {
        token: lockToken,
        expiresAt: Date.now() + CHECKOUT_LOCK_TTL_MS,
      },
      _stripe_checkout_round: checkoutRound,
    };

    // Atomic JSONB merge so parallel edits to unrelated fields are preserved
    await tx.execute(
      sql`UPDATE "site_records"
          SET "data_json" = COALESCE("data_json", '{}'::jsonb) || ${JSON.stringify(lockPatch)}::jsonb,
              "updated_at" = NOW()
          WHERE "id" = ${row.id}
            AND "site_id" = ${siteId}`
    );

    return {
      recId: row.id,
      data: lockedData,
      eurAmount: parsedEurAmount,
      amountCents: computedAmountCents,
      checkoutRound,
    };
  });

  const { recId, data, amountCents, checkoutRound } = lockedCheckout;
  const idempotencyKey = `sepa-checkout-s${siteId}-r${recId}-a${amountCents}-n${checkoutRound}`;

  const releaseInFlightLock = async () => {
    try {
      await db.execute(
        sql`UPDATE "site_records"
            SET "data_json" = "data_json" - '_stripe_checkout_lock',
                "updated_at" = NOW()
            WHERE "id" = ${recId}
              AND "site_id" = ${siteId}
              AND ("data_json" -> '_stripe_checkout_lock' ->> 'token') = ${lockToken}`
      );
    } catch {
      // best-effort cleanup; TTL expires lock automatically
    }
  };

  let session: Stripe.Checkout.Session;
  try {
    // Resolve product title safely
    const rawTitle =
      data[cfg.titleField] ??
      data.titel ??
      data.title ??
      data.rechnungsnummer ??
      data.name;
    const lineItemTitle =
      typeof rawTitle === 'string' && rawTitle.trim()
        ? rawTitle.trim().slice(0, 180)
        : `${mod.name} #${recId}`;

    // Optionally resolve customer email & name via customerRefField within same site
    let customerEmail: string | undefined = isLikelyEmail(
      data.email ?? data.kunden_email
    );
    let customerName: string | undefined;

    const refRaw = data[cfg.customerRefField];
    if (refRaw !== undefined && refRaw !== null && String(refRaw).trim() !== '') {
      const fieldSchema = Array.isArray(col.schemaJson)
        ? col.schemaJson.find((f) => f.name === cfg.customerRefField)
        : undefined;

      if (fieldSchema?.refCollection) {
        const [refCol] = await db
          .select()
          .from(siteCollections)
          .where(
            and(
              eq(siteCollections.siteId, siteId),
              eq(siteCollections.name, fieldSchema.refCollection)
            )
          );
        if (refCol) {
          const refIdNum = Number(refRaw);
          if (Number.isInteger(refIdNum) && refIdNum > 0) {
            const [custRec] = await db
              .select()
              .from(siteRecords)
              .where(
                and(
                  eq(siteRecords.id, refIdNum),
                  eq(siteRecords.siteId, siteId),
                  eq(siteRecords.collectionId, refCol.id)
                )
              );
            if (custRec?.dataJson) {
              const cData = custRec.dataJson as Record<string, unknown>;
              customerEmail =
                isLikelyEmail(cData.email) ??
                isLikelyEmail(cData.e_mail) ??
                isLikelyEmail(cData.mail) ??
                customerEmail;
              const nameVal =
                cData.name ?? cData.firma ?? cData.company ?? cData.vollname;
              if (typeof nameVal === 'string' && nameVal.trim()) {
                customerName = nameVal.trim().slice(0, 120);
              }
            }
          }
        }
      }
    }

    const metadata: Record<string, string> = {
      siteId: String(siteId),
      collectionName: col.name,
      recordId: String(recId),
      moduleId: String(mod.id),
    };

    const stripe = new Stripe(secretRes.apiKey);

    const productData: Stripe.Checkout.SessionCreateParams.LineItem.PriceData.ProductData =
      {
        name: lineItemTitle,
        ...(customerName ? { description: `Kunde: ${customerName}` } : {}),
      };

    const createParams: Stripe.Checkout.SessionCreateParams = {
      allowed_payment_method_types: ['sepa_debit'],
      currency: 'eur',
      mode: cfg.mode,
      locale: 'de',
      metadata,
      success_url: successUrl,
      cancel_url: cancelUrl,
      ...(customerEmail ? { customer_email: customerEmail } : {}),
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'eur',
            unit_amount: amountCents,
            product_data: productData,
            ...(cfg.mode === 'subscription'
              ? {
                  recurring: {
                    interval: resolveSubscriptionInterval(
                      data[cfg.intervalField]
                    ),
                  },
                }
              : {}),
          },
        },
      ],
      ...(cfg.mode === 'payment'
        ? { payment_intent_data: { metadata } }
        : { subscription_data: { metadata } }),
    };

    session = await stripe.checkout.sessions.create(createParams, {
      idempotencyKey,
    });
  } catch (stripeErr: any) {
    await releaseInFlightLock();
    if (stripeErr instanceof StripeServiceError) {
      throw stripeErr;
    }
    throw new StripeServiceError(
      502,
      redactSecretPatterns(
        stripeErr?.message ||
          'Stripe Checkout-Session konnte nicht erstellt werden.'
      )
    );
  }

  if (!session.url) {
    await releaseInFlightLock();
    throw new StripeServiceError(
      502,
      'Stripe hat keine Checkout-URL zurückgegeben.'
    );
  }

  // CONC-01c/d: Atomically merge checkout URL & session ID onto live locked row
  // while releasing _stripe_checkout_lock (never overwriting unrelated fields from stale snapshot).
  const checkoutPatch = {
    [cfg.checkoutUrlField]: session.url,
    [cfg.sessionIdField]: session.id,
  };

  const txSave = await db.transaction(async (tx) => {
    const checkRes = await tx.execute(
      sql`SELECT "id", "data_json"
          FROM "site_records"
          WHERE "id" = ${recId}
            AND "site_id" = ${siteId}
          FOR UPDATE`
    );
    const liveRow = (
      checkRes as unknown as {
        rows?: Array<{ id: number; data_json: Record<string, unknown> | null }>;
      }
    )?.rows?.[0];

    if (!liveRow) {
      throw new StripeServiceError(404, 'Datensatz existiert nicht mehr.');
    }

    const liveData = (liveRow.data_json ?? {}) as Record<string, unknown>;
    const liveStatus = String(liveData[cfg.statusField] ?? '')
      .trim()
      .toLowerCase();
    if (
      liveStatus &&
      (liveStatus === cfg.statusMap.paid.toLowerCase() ||
        liveStatus === cfg.statusMap.processing.toLowerCase())
    ) {
      await tx.execute(
        sql`UPDATE "site_records"
            SET "data_json" = "data_json" - '_stripe_checkout_lock',
                "updated_at" = NOW()
            WHERE "id" = ${recId}
              AND "site_id" = ${siteId}`
      );
      return { conflict: true as const, record: null };
    }

    const updateRes = await tx.execute(
      sql`UPDATE "site_records"
          SET "data_json" = (COALESCE("data_json", '{}'::jsonb) - '_stripe_checkout_lock') || ${JSON.stringify(checkoutPatch)}::jsonb,
              "updated_at" = NOW()
          WHERE "id" = ${recId}
            AND "site_id" = ${siteId}
          RETURNING "id", "site_id", "collection_id", "data_json", "created_at", "updated_at"`
    );
    const u = (
      updateRes as unknown as {
        rows?: Array<{
          id: number;
          site_id: number;
          collection_id: number;
          data_json: Record<string, unknown> | null;
          created_at: Date;
          updated_at: Date;
        }>;
      }
    )?.rows?.[0];
    return {
      conflict: false as const,
      record: u
        ? {
            id: u.id,
            siteId: u.site_id,
            collectionId: u.collection_id,
            dataJson: u.data_json ?? {},
            createdAt: u.created_at,
            updatedAt: u.updated_at,
          }
        : null,
    };
  });

  if (txSave.conflict) {
    throw new StripeServiceError(
      409,
      'Der Zahlungsstatus dieses Datensatzes wurde zwischenzeitlich aktualisiert. Bitte Ansicht neu laden.'
    );
  }
  if (!txSave.record) {
    throw new StripeServiceError(404, 'Datensatz konnte nicht aktualisiert werden.');
  }
  const updated = txSave.record;

  await invalidatePublicSiteCache({ siteId });

  await writeAuditLog({
    siteId,
    actorUid,
    actorEmail,
    tenantId: String(col.id),
    tenantName: col.name,
    action: 'stripe.checkout_created',
    targetType: 'siteRecord',
    targetId: String(recId),
    beforeSummary: {
      [cfg.statusField]: data[cfg.statusField] ?? null,
      [cfg.sessionIdField]: data[cfg.sessionIdField] ?? null,
    },
    afterSummary: {
      mode: cfg.mode,
      amountCents,
      currency: 'eur',
      sessionId: session.id,
      checkoutUrlSet: true,
    },
  });

  return {
    checkoutUrl: session.url,
    sessionId: session.id,
    amountCents,
    mode: cfg.mode,
    record: updated,
  };
}

interface ParsedStripeMetadata {
  siteId?: number;
  collectionName?: string;
  recordId?: number;
  moduleId?: number;
}

function parseMetadataBag(meta: unknown): ParsedStripeMetadata {
  if (!meta || typeof meta !== 'object') return {};
  const m = meta as Record<string, unknown>;
  const toPosInt = (v: unknown) => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  return {
    siteId: toPosInt(m.siteId),
    recordId: toPosInt(m.recordId),
    moduleId: toPosInt(m.moduleId),
    collectionName:
      typeof m.collectionName === 'string' && m.collectionName.trim()
        ? m.collectionName.trim()
        : undefined,
  };
}

export interface StripeWebhookObjectLike {
  id?: unknown;
  object?: unknown;
  metadata?: unknown;
  payment_status?: unknown;
  payment_intent?: unknown;
  charge?: unknown;
  payments?: {
    data?: Array<{
      payment?: {
        payment_intent?: unknown;
      };
    }>;
  };
  parent?: { subscription_details?: { metadata?: unknown } };
  subscription_details?: { metadata?: unknown };
  lines?: { data?: Array<{ metadata?: unknown }> };
}

function extractInvoiceMetadata(
  invoice: StripeWebhookObjectLike | null | undefined
): ParsedStripeMetadata {
  const candidates = [
    invoice?.parent?.subscription_details?.metadata,
    invoice?.subscription_details?.metadata,
    invoice?.lines?.data?.[0]?.metadata,
    invoice?.metadata,
  ];
  for (const bag of candidates) {
    const parsed = parseMetadataBag(bag);
    if (parsed.siteId && parsed.recordId) return parsed;
  }
  return {};
}

export function extractPaymentIntentId(
  obj: StripeWebhookObjectLike | null | undefined
): string | undefined {
  const paymentsData = obj?.payments?.data;
  if (Array.isArray(paymentsData)) {
    for (const entry of paymentsData) {
      const nestedPi = entry?.payment?.payment_intent;
      if (typeof nestedPi === 'string' && nestedPi.trim()) {
        return nestedPi.trim();
      }
      if (nestedPi && typeof nestedPi === 'object') {
        const nestedPiId = (nestedPi as { id?: unknown }).id;
        if (typeof nestedPiId === 'string' && nestedPiId.trim()) {
          return nestedPiId.trim();
        }
      }
    }
  }
  const pi = obj?.payment_intent;
  if (typeof pi === 'string' && pi.trim()) return pi.trim();
  if (pi && typeof pi === 'object') {
    const piId = (pi as { id?: unknown }).id;
    if (typeof piId === 'string' && piId.trim()) {
      return piId.trim();
    }
  }
  if (obj?.object === 'payment_intent' && typeof obj?.id === 'string') {
    return obj.id.trim();
  }
  return undefined;
}

export async function processStripeWebhook(params: {
  rawBody: Buffer;
  signature: string;
  scopedSiteId?: number;
}): Promise<{
  received: boolean;
  duplicate?: boolean;
  ignored?: boolean;
  eventId?: string;
  eventType?: string;
  updatedRecordId?: number;
  newStatus?: string;
}> {
  const { rawBody, signature, scopedSiteId } = params;

  if (!signature || !signature.trim()) {
    throw new StripeServiceError(400, 'Fehlender Stripe-Signature-Header.');
  }

  await ensureStripeWebhookEventsTable();

  const hintSiteId = scopedSiteId
    ? undefined
    : extractUnverifiedWebhookSiteIdHint(rawBody);
  const { primary, loadFallback } = await resolveLazyStripeWebhookSecrets({
    scopedSiteId,
    hintSiteId,
  });

  let testedCount = 0;
  const seenSecrets = new Set<string>();

  const tryCandidates = (
    list: LazyWebhookSecretCandidate[]
  ): { event: Stripe.Event; candidate: LazyWebhookSecretCandidate } | null => {
    for (const candidate of list) {
      const secret = candidate.resolveSecret();
      if (!secret || seenSecrets.has(secret)) continue;
      seenSecrets.add(secret);
      testedCount += 1;
      try {
        const verified = Stripe.webhooks.constructEvent(
          rawBody,
          signature,
          secret
        );
        return { event: verified, candidate };
      } catch {
        // Try next candidate secret
      }
    }
    return null;
  };

  let matchResult = tryCandidates(primary);
  if (!matchResult && loadFallback) {
    const fallbackCandidates = await loadFallback();
    matchResult = tryCandidates(fallbackCandidates);
  }

  if (testedCount === 0) {
    throw new StripeServiceError(
      503,
      'Kein Stripe Webhook-Secret konfiguriert.'
    );
  }

  if (!matchResult) {
    throw new StripeServiceError(400, 'Ungültige Stripe-Webhook-Signatur.');
  }

  const event = matchResult.event;
  const matchedSecret = matchResult.candidate;
  const eventId = event.id;
  const eventType = event.type;
  const eventObj = event.data.object as unknown as StripeWebhookObjectLike;

  let targetStatusKey: 'processing' | 'paid' | 'failed' | 'disputed' | null = null;
  let parsedMeta: ParsedStripeMetadata = {};
  let paymentIntentId: string | undefined;
  let checkoutSessionId: string | undefined;

  switch (eventType) {
    case 'checkout.session.completed': {
      parsedMeta = parseMetadataBag(eventObj?.metadata);
      paymentIntentId = extractPaymentIntentId(eventObj);
      if (typeof eventObj?.id === 'string') checkoutSessionId = eventObj.id;
      targetStatusKey =
        eventObj?.payment_status === 'paid' ? 'paid' : 'processing';
      break;
    }
    case 'payment_intent.processing': {
      parsedMeta = parseMetadataBag(eventObj?.metadata);
      paymentIntentId = extractPaymentIntentId(eventObj);
      targetStatusKey = 'processing';
      break;
    }
    case 'payment_intent.succeeded': {
      parsedMeta = parseMetadataBag(eventObj?.metadata);
      paymentIntentId = extractPaymentIntentId(eventObj);
      targetStatusKey = 'paid';
      break;
    }
    case 'payment_intent.payment_failed': {
      parsedMeta = parseMetadataBag(eventObj?.metadata);
      paymentIntentId = extractPaymentIntentId(eventObj);
      targetStatusKey = 'failed';
      break;
    }
    case 'invoice.paid': {
      parsedMeta = extractInvoiceMetadata(eventObj);
      paymentIntentId = extractPaymentIntentId(eventObj);
      targetStatusKey = 'paid';
      break;
    }
    case 'invoice.payment_failed': {
      parsedMeta = extractInvoiceMetadata(eventObj);
      paymentIntentId = extractPaymentIntentId(eventObj);
      targetStatusKey = 'failed';
      break;
    }
    case 'charge.dispute.created': {
      parsedMeta = parseMetadataBag(eventObj?.metadata);
      paymentIntentId = extractPaymentIntentId(eventObj);
      targetStatusKey = 'disputed';
      break;
    }
    default: {
      // Record unhandled event idempotently and return 200 OK
      await db
        .insert(stripeWebhookEvents)
        .values({
          eventId,
          siteId: scopedSiteId ?? matchedSecret.boundSiteId ?? null,
          eventType,
        })
        .onConflictDoNothing({ target: stripeWebhookEvents.eventId });
      return { received: true, ignored: true, eventId, eventType };
    }
  }

  // Enforce strict tenant boundary:
  // 1) If webhook arrived on /api/webhooks/stripe/:siteId OR matched a site-scoped DB webhook secret,
  //    ONLY records of enforcedSiteId may ever be accessed or updated.
  // 2) If webhook matched an owner-global DB webhook secret (global_db), ONLY sites owned by
  //    matchedSecret.boundOwnerUserId may be accessed or updated.
  const enforcedSiteId = scopedSiteId ?? matchedSecret.boundSiteId ?? undefined;
  const enforcedOwnerUserId =
    !enforcedSiteId && matchedSecret.source === 'global_db'
      ? matchedSecret.boundOwnerUserId ?? undefined
      : undefined;

  if (enforcedSiteId && parsedMeta.siteId && parsedMeta.siteId !== enforcedSiteId) {
    throw new StripeServiceError(
      400,
      'Webhook-Metadaten passen nicht zur adressierten Website.'
    );
  }

  // Resolve target module + record (either via metadata or fallback via paymentIntentId)
  let targetSiteId = enforcedSiteId ?? parsedMeta.siteId;

  // Stripe SDK v23 (2026-11-18.endive): Invoice webhooks may omit expanded payments / payment_intent,
  // and dispute webhooks may only reference charge. Fetch targeted resource if metadata or paymentIntentId is missing.
  if (
    (eventType === 'invoice.paid' ||
      eventType === 'invoice.payment_failed' ||
      eventType === 'charge.dispute.created') &&
    (!paymentIntentId || !parsedMeta.siteId || !parsedMeta.recordId)
  ) {
    const secretRes = await resolveStripeSecretKey(
      targetSiteId,
      enforcedOwnerUserId
    );
    if (secretRes?.apiKey) {
      const stripeClient = new Stripe(secretRes.apiKey);
      if (
        (eventType === 'invoice.paid' ||
          eventType === 'invoice.payment_failed') &&
        typeof eventObj?.id === 'string' &&
        eventObj.id.trim()
      ) {
        try {
          const retrieved = (await stripeClient.invoices.retrieve(
            eventObj.id.trim(),
            { expand: ['payments'] }
          )) as unknown as StripeWebhookObjectLike;
          if (!paymentIntentId) {
            paymentIntentId = extractPaymentIntentId(retrieved);
          }
          if (!parsedMeta.siteId || !parsedMeta.recordId) {
            const retrievedMeta = extractInvoiceMetadata(retrieved);
            parsedMeta = {
              siteId: parsedMeta.siteId ?? retrievedMeta.siteId,
              recordId: parsedMeta.recordId ?? retrievedMeta.recordId,
              moduleId: parsedMeta.moduleId ?? retrievedMeta.moduleId,
              collectionName:
                parsedMeta.collectionName ?? retrievedMeta.collectionName,
            };
          }
        } catch {
          // Best-effort enrichment; fall through to standard lookup
        }
      } else if (eventType === 'charge.dispute.created') {
        const rawCharge = eventObj?.charge;
        const chargeId =
          typeof rawCharge === 'string' && rawCharge.trim()
            ? rawCharge.trim()
            : rawCharge &&
                typeof rawCharge === 'object' &&
                typeof (rawCharge as { id?: unknown }).id === 'string' &&
                String((rawCharge as { id?: unknown }).id).trim()
              ? String((rawCharge as { id?: unknown }).id).trim()
              : undefined;
        if (chargeId) {
          try {
            const retrievedCharge = (await stripeClient.charges.retrieve(
              chargeId
            )) as unknown as StripeWebhookObjectLike;
            if (!paymentIntentId) {
              paymentIntentId = extractPaymentIntentId(retrievedCharge);
            }
            if (!parsedMeta.siteId || !parsedMeta.recordId) {
              const chargeMeta = parseMetadataBag(retrievedCharge?.metadata);
              parsedMeta = {
                siteId: parsedMeta.siteId ?? chargeMeta.siteId,
                recordId: parsedMeta.recordId ?? chargeMeta.recordId,
                moduleId: parsedMeta.moduleId ?? chargeMeta.moduleId,
                collectionName:
                  parsedMeta.collectionName ?? chargeMeta.collectionName,
              };
            }
          } catch {
            // Best-effort enrichment; fall through to standard lookup
          }
        }
      }
      if (
        enforcedSiteId &&
        parsedMeta.siteId &&
        parsedMeta.siteId !== enforcedSiteId
      ) {
        throw new StripeServiceError(
          400,
          'Webhook-Metadaten passen nicht zur adressierten Website.'
        );
      }
      targetSiteId = enforcedSiteId ?? parsedMeta.siteId;
    }
  }

  let targetModule: typeof modules.$inferSelect | undefined;
  let targetRecord: typeof siteRecords.$inferSelect | undefined;
  let targetCollection: typeof siteCollections.$inferSelect | undefined;

  // If matched via owner-global DB key, verify targetSiteId actually belongs to that owner before reading records
  if (targetSiteId && enforcedOwnerUserId) {
    const [ownerSite] = await db
      .select({ id: sites.id, ownerId: sites.ownerId })
      .from(sites)
      .where(
        and(eq(sites.id, targetSiteId), eq(sites.ownerId, enforcedOwnerUserId))
      );
    if (!ownerSite) {
      throw new StripeServiceError(
        403,
        'Webhook-Secret gehört nicht zum Eigentümer der Ziel-Website.'
      );
    }
  }

  if (targetSiteId && parsedMeta.moduleId) {
    const [m] = await db
      .select()
      .from(modules)
      .where(
        and(eq(modules.id, parsedMeta.moduleId), eq(modules.siteId, targetSiteId))
      );
    if (m && m.stateJson?.stripeConfig?.enabled && m.stateJson?.boundCollection) {
      targetModule = m;
    }
  }

  if (targetSiteId && parsedMeta.recordId) {
    const [r] = await db
      .select()
      .from(siteRecords)
      .where(
        and(
          eq(siteRecords.id, parsedMeta.recordId),
          eq(siteRecords.siteId, targetSiteId)
        )
      );
    if (r) {
      const [col] = await db
        .select()
        .from(siteCollections)
        .where(
          and(
            eq(siteCollections.id, r.collectionId),
            eq(siteCollections.siteId, targetSiteId)
          )
        );
      // Verify record's collection matches metadata collectionName (if provided) and targetModule's boundCollection
      const collectionNameMatches =
        !parsedMeta.collectionName ||
        (col && col.name === parsedMeta.collectionName);
      const moduleBoundMatches =
        !targetModule ||
        (col && targetModule.stateJson?.boundCollection === col.name);

      if (col && collectionNameMatches && moduleBoundMatches) {
        targetRecord = r;
        targetCollection = col;
      }
    }
  }

  // Fallback lookup by paymentIntentId (especially important for charge.dispute.created)
  // CONC-02d: Never perform an unfiltered full-table scan on `modules`; always filter
  // strictly by tenant scope AND JSONB stripeConfig.enabled = 'true'.
  if (!targetRecord && paymentIntentId) {
    const stripeEnabledPred = sql`(${modules.stateJson} -> 'stripeConfig' ->> 'enabled') = 'true'`;
    let candidateModules: Array<typeof modules.$inferSelect> = [];
    if (enforcedSiteId) {
      candidateModules = await db
        .select()
        .from(modules)
        .where(and(eq(modules.siteId, enforcedSiteId), stripeEnabledPred));
    } else if (targetSiteId) {
      candidateModules = await db
        .select()
        .from(modules)
        .where(and(eq(modules.siteId, targetSiteId), stripeEnabledPred));
    } else if (enforcedOwnerUserId) {
      const ownerSites = await db
        .select({ id: sites.id })
        .from(sites)
        .where(eq(sites.ownerId, enforcedOwnerUserId));
      const allowedSiteIds = ownerSites.map((s) => s.id);
      if (allowedSiteIds.length > 0) {
        candidateModules = await db
          .select()
          .from(modules)
          .where(
            and(inArray(modules.siteId, allowedSiteIds), stripeEnabledPred)
          );
      }
    } else {
      // env-configured platform webhook secret without siteId metadata: filter strictly to Stripe-enabled modules
      candidateModules = await db
        .select()
        .from(modules)
        .where(stripeEnabledPred);
    }

    for (const m of candidateModules) {
      const mCfg = normalizeStripeConfig(m.stateJson?.stripeConfig);
      if (!mCfg.enabled || !m.stateJson?.boundCollection) continue;
      if (
        parsedMeta.collectionName &&
        m.stateJson.boundCollection !== parsedMeta.collectionName
      ) {
        continue;
      }
      const [col] = await db
        .select()
        .from(siteCollections)
        .where(
          and(
            eq(siteCollections.siteId, m.siteId),
            eq(siteCollections.name, m.stateJson.boundCollection)
          )
        );
      if (!col) continue;
      // Parameterized GIN-indexed JSONB containment lookup (utilizes idx_site_records_data_json_gin)
      // instead of loading the entire collection into Node memory.
      const safePiField = sanitizeFieldIdentifier(mCfg.paymentIntentField);
      if (!safePiField || paymentIntentId.length > 200) continue;
      const pool = createPool();
      const piRes = await pool.query<{
        id: number;
        site_id: number;
        collection_id: number;
        data_json: Record<string, unknown>;
        created_at: Date;
        updated_at: Date;
      }>(
        `SELECT "id", "site_id", "collection_id", "data_json", "created_at", "updated_at"
         FROM "site_records"
         WHERE "site_id" = $1
           AND "collection_id" = $2
           AND "data_json" @> jsonb_build_object($3::text, $4::text)
         LIMIT 1`,
        [m.siteId, col.id, safePiField, paymentIntentId]
      );
      const hitRow = piRes.rows[0];
      if (hitRow) {
        targetSiteId = m.siteId;
        targetModule = m;
        targetCollection = col;
        targetRecord = {
          id: hitRow.id,
          siteId: hitRow.site_id,
          collectionId: hitRow.collection_id,
          dataJson: hitRow.data_json ?? {},
          createdAt: hitRow.created_at,
          updatedAt: hitRow.updated_at,
        };
        break;
      }
    }
  }

  // Final strict module & tenant verification: never mutate a record unless it belongs to
  // a Stripe-enabled module's bound collection AND strictly matches enforcedSiteId.
  if (targetSiteId && targetRecord && targetCollection && !targetModule) {
    const siteMods = await db
      .select()
      .from(modules)
      .where(eq(modules.siteId, targetSiteId));
    targetModule = siteMods.find(
      (m) =>
        m.stateJson?.boundCollection === targetCollection!.name &&
        Boolean(m.stateJson?.stripeConfig?.enabled)
    );
  }

  if (
    targetRecord &&
    (!targetSiteId ||
      !targetModule ||
      !targetCollection ||
      !targetModule.stateJson?.stripeConfig?.enabled ||
      targetModule.stateJson?.boundCollection !== targetCollection.name ||
      targetRecord.siteId !== targetSiteId ||
      targetRecord.collectionId !== targetCollection.id ||
      (enforcedSiteId !== undefined && targetSiteId !== enforcedSiteId))
  ) {
    targetRecord = undefined;
    targetModule = undefined;
    targetCollection = undefined;
  }

  // CONC-02a/b/c: Atomically claim event_id, lock target site_record with SELECT ... FOR UPDATE,
  // enforce strict monotonic status state machine, and apply JSONB merge on the live locked row.
  // If the record update fails, the entire transaction (including stripe_webhook_events) rolls back.
  let auditPayload: Parameters<typeof writeAuditLog>[0] | null = null;

  const txResult = await db.transaction(async (tx) => {
    const insertedEvents = await tx
      .insert(stripeWebhookEvents)
      .values({
        eventId,
        siteId: targetSiteId ?? enforcedSiteId ?? null,
        eventType,
      })
      .onConflictDoNothing({ target: stripeWebhookEvents.eventId })
      .returning({ eventId: stripeWebhookEvents.eventId });

    if (insertedEvents.length === 0) {
      return { duplicate: true as const };
    }

    if (!targetRecord || !targetSiteId || !targetModule || !targetStatusKey) {
      return { duplicate: false as const, ignored: true as const };
    }

    // Lock the live site_record row strictly inside this transaction (prevents Lost Updates)
    const lockRes = await tx.execute(
      sql`SELECT "id", "collection_id", "data_json"
          FROM "site_records"
          WHERE "id" = ${targetRecord.id}
            AND "site_id" = ${targetSiteId}
            AND "collection_id" = ${targetRecord.collectionId}
          FOR UPDATE`
    );
    const liveRow = (
      lockRes as unknown as {
        rows?: Array<{
          id: number;
          collection_id: number;
          data_json: Record<string, unknown> | null;
        }>;
      }
    )?.rows?.[0];

    if (!liveRow) {
      return { duplicate: false as const, ignored: true as const };
    }

    const cfg = normalizeStripeConfig(targetModule.stateJson?.stripeConfig);
    const liveData = (liveRow.data_json ?? {}) as Record<string, unknown>;
    const currentStatusRaw = String(liveData[cfg.statusField] ?? '').trim();
    const statusTransitionAllowed = isMonotonicStripeStatusTransitionAllowed({
      currentStatus: currentStatusRaw,
      targetStatusKey,
      statusMap: cfg.statusMap,
      mode: cfg.mode,
      eventType,
    });

    const nextStatus = cfg.statusMap[targetStatusKey];
    const patch: Record<string, unknown> = {};

    if (statusTransitionAllowed) {
      patch[cfg.statusField] = nextStatus;
      if (
        targetStatusKey === 'paid' &&
        (!liveData[cfg.paidAtField] ||
          (cfg.mode === 'subscription' && eventType === 'invoice.paid'))
      ) {
        patch[cfg.paidAtField] = getTodayIsoDate(0);
      }
    }

    if (
      paymentIntentId &&
      (!liveData[cfg.paymentIntentField] ||
        (cfg.mode === 'subscription' &&
          (eventType === 'invoice.paid' ||
            eventType === 'invoice.payment_failed') &&
          liveData[cfg.paymentIntentField] !== paymentIntentId))
    ) {
      patch[cfg.paymentIntentField] = paymentIntentId;
    }
    if (checkoutSessionId && !liveData[cfg.sessionIdField]) {
      patch[cfg.sessionIdField] = checkoutSessionId;
    }

    if (Object.keys(patch).length === 0) {
      return {
        duplicate: false as const,
        ignored: true as const,
        updatedRecordId: targetRecord.id,
        newStatus: String(liveData[cfg.statusField] ?? ''),
      };
    }

    await tx.execute(
      sql`UPDATE "site_records"
          SET "data_json" = (COALESCE("data_json", '{}'::jsonb) - '_stripe_checkout_lock') || ${JSON.stringify(patch)}::jsonb,
              "updated_at" = NOW()
          WHERE "id" = ${targetRecord.id}
            AND "site_id" = ${targetSiteId}`
    );

    const effectiveStatus = statusTransitionAllowed
      ? nextStatus
      : String(liveData[cfg.statusField] ?? '');

    auditPayload = {
      siteId: targetSiteId,
      actorUid: 'stripe-webhook',
      actorEmail: 'stripe-webhook@system',
      tenantId: String(targetRecord.collectionId),
      tenantName:
        targetCollection?.name ?? parsedMeta.collectionName ?? null,
      action: statusTransitionAllowed
        ? `stripe.webhook.${eventType}`
        : `stripe.webhook.${eventType}.downgrade_blocked`,
      targetType: 'siteRecord',
      targetId: String(targetRecord.id),
      beforeSummary: {
        [cfg.statusField]: liveData[cfg.statusField] ?? null,
        [cfg.paidAtField]: liveData[cfg.paidAtField] ?? null,
      },
      afterSummary: {
        eventId,
        eventType,
        statusTransitionAllowed,
        [cfg.statusField]: effectiveStatus,
        ...(patch[cfg.paidAtField]
          ? { [cfg.paidAtField]: patch[cfg.paidAtField] }
          : {}),
        ...(paymentIntentId ? { [cfg.paymentIntentField]: paymentIntentId } : {}),
      },
    };

    return {
      duplicate: false as const,
      ignored: !statusTransitionAllowed,
      updatedRecordId: targetRecord.id,
      newStatus: effectiveStatus,
    };
  });

  if (txResult.duplicate) {
    return { received: true, duplicate: true, eventId, eventType };
  }

  if (auditPayload) {
    await writeAuditLog(auditPayload);
  }
  if (targetSiteId && !txResult.ignored) {
    await invalidatePublicSiteCache({ siteId: targetSiteId });
  }

  return {
    received: true,
    duplicate: false,
    ignored: txResult.ignored,
    eventId,
    eventType,
    updatedRecordId: txResult.updatedRecordId,
    newStatus: txResult.newStatus,
  };
}
