import crypto from 'node:crypto';
import { and, asc, eq, gt } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  modules,
  siteCollections,
  siteRecords,
  sites,
  type CollectionFieldSchema,
  type MetricWhereCondition,
} from '../db/schema.ts';
import { updateRecordForSite } from '../db/queries.ts';
import { normalizeStripeConfig } from './stripeService.ts';
import {
  evaluateWhereCondition,
  resolveDynamicToken,
} from '../lib/moduleRuntime.ts';
import { registerJobHandler, type JobExecutionContext } from './jobRunner.ts';
import { writeAuditLog } from './rbac.ts';
import {
  normalizePublicHostname,
  pinnedHttpsRequest,
  resolvePublicHostIps,
} from './security.ts';
import {
  isCloudflareSaasConfigured,
  syncCloudflareCustomHostname,
  type CloudflareSslStatus,
} from './cloudflareDomains.ts';
import { invalidatePublicSiteCache } from './cacheStore.ts';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const JOB_BATCH_SIZE = 100;
const MAX_RECORDS_PER_JOB_RUN = 2000;
const normalizeHostname = normalizePublicHostname;
const resolvePublicDomainIps = resolvePublicHostIps;
const PROCESS_HEALTH_VERIFY_SECRET = crypto.randomBytes(32).toString('hex');

function getDomainHealthVerifySecret(): string {
  return (
    process.env.DOMAIN_VERIFY_TOKEN?.trim() ||
    process.env.AI_KEYS_ENCRYPTION_SECRET?.trim() ||
    process.env.SESSION_SECRET?.trim() ||
    PROCESS_HEALTH_VERIFY_SECRET
  );
}

export function computeHealthChallengeSignature(nonce: string): string {
  return crypto
    .createHmac('sha256', getDomainHealthVerifySecret())
    .update(`frozen-core-health:${nonce}`)
    .digest('hex');
}

export function isValidFrozenCoreHealthResponse(
  resp: {
    statusCode: number;
    headers?: Record<string, string | string[] | undefined>;
    body?: string;
    bodyText?: string;
  },
  expectedNonce: string
): boolean {
  if (resp.statusCode < 200 || resp.statusCode >= 300) return false;
  if (!expectedNonce || !/^[a-fA-F0-9]{16,64}$/.test(expectedNonce)) {
    return false;
  }
  let parsed: Record<string, unknown> | null = null;
  try {
    const raw = JSON.parse(resp.bodyText ?? resp.body ?? '');
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    return false;
  }
  if (parsed?.status !== 'ok' || parsed?.service !== 'frozen-core') {
    return false;
  }
  const headerRaw = resp.headers?.['x-frozen-core-verify'];
  const headerSig = Array.isArray(headerRaw)
    ? String(headerRaw[0] ?? '').trim()
    : typeof headerRaw === 'string'
      ? headerRaw.trim()
      : '';
  const bodySig =
    typeof parsed.verifySignature === 'string'
      ? parsed.verifySignature.trim()
      : '';
  const providedSig = headerSig || bodySig;
  if (!providedSig) return false;
  const expectedSig = computeHealthChallengeSignature(expectedNonce);
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function fetchRecordCursorBatch(
  siteId: number,
  collectionId: number,
  afterId: number,
  limit: number
) {
  return db
    .select()
    .from(siteRecords)
    .where(
      and(
        eq(siteRecords.siteId, siteId),
        eq(siteRecords.collectionId, collectionId),
        gt(siteRecords.id, afterId)
      )
    )
    .orderBy(asc(siteRecords.id))
    .limit(limit);
}

async function hasMoreRecordsAfterCursor(
  siteId: number,
  collectionId: number,
  afterId: number
): Promise<boolean> {
  const rows = await db
    .select({ id: siteRecords.id })
    .from(siteRecords)
    .where(
      and(
        eq(siteRecords.siteId, siteId),
        eq(siteRecords.collectionId, collectionId),
        gt(siteRecords.id, afterId)
      )
    )
    .orderBy(asc(siteRecords.id))
    .limit(1);
  return rows.length > 0;
}

function resolveStatusFieldValue(
  schema: CollectionFieldSchema[],
  fieldName: string,
  status: 'verified' | 'pending_dns' | 'error'
): string {
  const field = schema.find((f) => f.name === fieldName);
  if (field?.type === 'select' && Array.isArray(field.options) && field.options.length > 0) {
    if (field.options.includes(status)) return status;
    if (status === 'pending_dns' && field.options.includes('pending')) {
      return 'pending';
    }
  }
  return status;
}

function resolveSslStatusFieldValue(
  schema: CollectionFieldSchema[],
  fieldName: string,
  status: CloudflareSslStatus
): string {
  const field = schema.find((f) => f.name === fieldName);
  if (field?.type === 'select' && Array.isArray(field.options) && field.options.length > 0) {
    if (field.options.includes(status)) return status;
    if (status === 'pending_validation' && field.options.includes('pending')) {
      return 'pending';
    }
  }
  return status;
}

export async function handleCollectionStatusSync(
  ctx: JobExecutionContext
): Promise<Record<string, unknown>> {
  const rawRule =
    ctx.payload?.rule && typeof ctx.payload.rule === 'object'
      ? (ctx.payload.rule as Record<string, unknown>)
      : ctx.payload;

  const collectionName = String(rawRule?.collection ?? '').trim();
  const targetField = String(rawRule?.targetField ?? '').trim();

  if (!collectionName) {
    throw new Error('Regel für "collection_status_sync" benötigt eine Collection.');
  }
  if (!targetField || UNSAFE_KEYS.has(targetField)) {
    throw new Error('Regel für "collection_status_sync" benötigt ein gültiges targetField.');
  }

  const whereConditions = Array.isArray(rawRule?.where)
    ? (rawRule.where as MetricWhereCondition[])
    : [];
  const allowUnfilteredUpdate =
    rawRule?.allowUnfilteredUpdate === true ||
    ctx.payload?.allowUnfilteredUpdate === true;
  if (whereConditions.length === 0 && !allowUnfilteredUpdate) {
    throw new Error(
      'Regel für "collection_status_sync" benötigt mindestens eine where-Filterbedingung (oder explizit allowUnfilteredUpdate: true).'
    );
  }

  const [collection] = await db
    .select()
    .from(siteCollections)
    .where(
      and(
        eq(siteCollections.siteId, ctx.siteId),
        eq(siteCollections.name, collectionName)
      )
    );

  if (!collection) {
    throw new Error(`Collection "${collectionName}" in dieser Website nicht gefunden.`);
  }

  // SEC-06c: Enforce strict schema allowlist for targetField
  const schemaFields = Array.isArray(collection.schemaJson)
    ? collection.schemaJson
    : [];
  if (!schemaFields.some((f) => f.name === targetField)) {
    throw new Error(
      `Zielfeld "${targetField}" existiert nicht im Schema der Collection "${collection.name}".`
    );
  }

  // SEC-06c: Prevent non-super_admin jobs from overwriting protected Stripe fields
  const isSuperAdminJob =
    ctx.payload?._actorIsSuperAdmin === true ||
    ctx.userUid === 'system:scheduler';
  if (!isSuperAdminJob) {
    const targetLower = targetField.toLowerCase();
    const siteModules = await db
      .select()
      .from(modules)
      .where(eq(modules.siteId, ctx.siteId));
    const protectedStripeFieldsLower = new Set<string>();
    for (const mod of siteModules) {
      if (
        mod.stateJson?.boundCollection === collection.name &&
        mod.stateJson?.stripeConfig?.enabled === true
      ) {
        const cfg = normalizeStripeConfig(mod.stateJson.stripeConfig);
        if (!cfg) continue;
        protectedStripeFieldsLower.add(cfg.amountField.toLowerCase());
        protectedStripeFieldsLower.add(cfg.statusField.toLowerCase());
        protectedStripeFieldsLower.add(cfg.checkoutUrlField.toLowerCase());
        protectedStripeFieldsLower.add(cfg.sessionIdField.toLowerCase());
        protectedStripeFieldsLower.add(cfg.paymentIntentField.toLowerCase());
        protectedStripeFieldsLower.add(cfg.paidAtField.toLowerCase());
        protectedStripeFieldsLower.add(cfg.intervalField.toLowerCase());
      }
    }
    if (
      targetLower.startsWith('stripe_') ||
      protectedStripeFieldsLower.has(targetLower)
    ) {
      throw new Error(
        `Zielfeld "${targetField}" ist ein geschütztes Stripe-/Zahlungsfeld und darf nur durch super_admin oder System-Webhooks geändert werden.`
      );
    }
  }

  const resolvedTargetValue = resolveDynamicToken(
    rawRule?.targetValue ?? ''
  );

  await ctx.updateProgress(15, `Prüfe Datensätze in "${collection.name}" (Cursor-Batches)...`);

  let lastId = 0;
  let processedCount = 0;
  let batchCount = 0;
  let matchedCount = 0;
  let updatedCount = 0;
  let unchangedCount = 0;
  let cappedAtLimit = false;
  let hasMore = false;
  const updatedRecordIds: number[] = [];

  while (processedCount < MAX_RECORDS_PER_JOB_RUN) {
    const remaining = MAX_RECORDS_PER_JOB_RUN - processedCount;
    const batch = await fetchRecordCursorBatch(
      ctx.siteId,
      collection.id,
      lastId,
      Math.min(JOB_BATCH_SIZE, remaining)
    );
    if (batch.length === 0) break;

    batchCount += 1;
    for (const rec of batch) {
      lastId = rec.id;
      processedCount += 1;

      const isMatch = whereConditions.every((cond) =>
        evaluateWhereCondition(rec.dataJson ?? {}, cond)
      );
      if (!isMatch) continue;

      matchedCount += 1;
      const currentVal = rec.dataJson?.[targetField];
      if (currentVal === resolvedTargetValue) {
        unchangedCount += 1;
        continue;
      }

      const updated = await updateRecordForSite(
        ctx.siteId,
        rec.id,
        ctx.userId,
        { [targetField]: resolvedTargetValue },
        { skipOwnerCheck: true }
      );

      if (updated) {
        updatedCount += 1;
        updatedRecordIds.push(updated.id);
        await writeAuditLog({
          siteId: ctx.siteId,
          actorUid: ctx.userUid,
          actorEmail: ctx.userEmail,
          tenantId: String(collection.id),
          tenantName: collection.name,
          action: 'record.update',
          targetType: 'siteRecord',
          targetId: String(updated.id),
          beforeSummary: rec.dataJson,
          afterSummary: updated.dataJson,
        });
      }
    }

    // Refresh progress & lease heartbeat once per batch
    const pct = Math.min(
      95,
      20 + Math.round((processedCount / MAX_RECORDS_PER_JOB_RUN) * 75)
    );
    await ctx.updateProgress(
      pct,
      `Batch #${batchCount}: ${processedCount} Datensätze geprüft, ${updatedCount} aktualisiert...`
    );

    if (batch.length < Math.min(JOB_BATCH_SIZE, remaining)) {
      break;
    }
  }

  if (processedCount >= MAX_RECORDS_PER_JOB_RUN) {
    hasMore = await hasMoreRecordsAfterCursor(ctx.siteId, collection.id, lastId);
    cappedAtLimit = hasMore;
  }

  if (updatedCount > 0) {
    await invalidatePublicSiteCache({ siteId: ctx.siteId });
  }

  return {
    collection: collection.name,
    targetField,
    targetValue: resolvedTargetValue,
    totalRecords: processedCount,
    processedCount,
    batchCount,
    batchSize: JOB_BATCH_SIZE,
    maxRecordsPerRun: MAX_RECORDS_PER_JOB_RUN,
    cappedAtLimit,
    hasMore,
    lastProcessedRecordId: lastId > 0 ? lastId : null,
    matchedCount,
    updatedCount,
    unchangedCount,
    updatedRecordIds,
  };
}



async function verifySingleDomainRecord(params: {
  siteId: number;
  userId: number;
  userUid: string;
  userEmail: string;
  record: typeof siteRecords.$inferSelect;
  collection: typeof siteCollections.$inferSelect;
  domainField?: string;
  statusField: string;
  checkedAtField: string;
  platformHost: string | null;
  platformIps: string[];
}) {
  const {
    siteId,
    userId,
    userUid,
    userEmail,
    record,
    collection,
    domainField,
    statusField,
    checkedAtField,
    platformHost,
    platformIps,
  } = params;

  const data = record.dataJson ?? {};
  const candidateKeys = domainField
    ? [domainField]
    : ['domain', 'hostname', 'host', 'custom_domain', 'url'];
  let rawDomain: unknown = null;
  for (const k of candidateKeys) {
    if (typeof data[k] === 'string' && String(data[k]).trim()) {
      rawDomain = data[k];
      break;
    }
  }

  const hostname = normalizeHostname(rawDomain);
  const checkedAt = new Date().toISOString();

  if (!hostname) {
    const mappedStatus = resolveStatusFieldValue(
      collection.schemaJson,
      statusField,
      'error'
    );
    const updated = await updateRecordForSite(
      siteId,
      record.id,
      userId,
      {
        [statusField]: mappedStatus,
        [checkedAtField]: checkedAt,
      },
      { skipOwnerCheck: true }
    );
    if (updated) {
      await writeAuditLog({
        siteId,
        actorUid: userUid,
        actorEmail: userEmail,
        tenantId: String(collection.id),
        tenantName: collection.name,
        action: 'record.update',
        targetType: 'siteRecord',
        targetId: String(updated.id),
        beforeSummary: record.dataJson,
        afterSummary: updated.dataJson,
      });
    }
    return {
      recordId: record.id,
      domain: String(rawDomain ?? ''),
      dns_status: mappedStatus,
      reason: 'Ungültige oder fehlende öffentliche Domain.',
    };
  }

  const dnsRes = await resolvePublicDomainIps(hostname);

  if (dnsRes.hasPrivateIp) {
    const mappedStatus = resolveStatusFieldValue(
      collection.schemaJson,
      statusField,
      'error'
    );
    const updated = await updateRecordForSite(
      siteId,
      record.id,
      userId,
      {
        [statusField]: mappedStatus,
        [checkedAtField]: checkedAt,
      },
      { skipOwnerCheck: true }
    );
    if (updated) {
      await writeAuditLog({
        siteId,
        actorUid: userUid,
        actorEmail: userEmail,
        tenantId: String(collection.id),
        tenantName: collection.name,
        action: 'record.update',
        targetType: 'siteRecord',
        targetId: String(updated.id),
        beforeSummary: record.dataJson,
        afterSummary: updated.dataJson,
      });
    }
    return {
      recordId: record.id,
      domain: hostname,
      dns_status: mappedStatus,
      reason: 'Domain verweist auf eine nicht erlaubte interne/private IP-Adresse.',
    };
  }

  const cnameMatch =
    Boolean(platformHost) &&
    dnsRes.cnames.some(
      (c) => normalizeHostname(c) === platformHost
    );

  const ipMatch =
    platformIps.length > 0 &&
    dnsRes.ips.some((ip) => platformIps.includes(ip));

  let healthMatch = false;
  if (!cnameMatch && !ipMatch && dnsRes.ips.length > 0 && !dnsRes.hasPrivateIp) {
    try {
      const verifyNonce = crypto.randomBytes(16).toString('hex');
      const resp = await pinnedHttpsRequest({
        hostname,
        pinnedIp: dnsRes.ips[0],
        path: `/api/health?verify=${verifyNonce}`,
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeoutMs: 4500,
        maxResponseBytes: 4096,
      });
      if (isValidFrozenCoreHealthResponse(resp, verifyNonce)) {
        healthMatch = true;
      }
    } catch {
      healthMatch = false;
    }
  }

  let computedStatus: 'verified' | 'pending_dns' | 'error';
  if (cnameMatch || ipMatch || healthMatch) {
    computedStatus = 'verified';
  } else if (
    dnsRes.ips.length === 0 &&
    dnsRes.cnames.length === 0 &&
    dnsRes.dnsErrorCode &&
    dnsRes.dnsErrorCode !== 'ENOTFOUND' &&
    dnsRes.dnsErrorCode !== 'ENODATA'
  ) {
    computedStatus = 'error';
  } else {
    computedStatus = 'pending_dns';
  }

  const mappedStatus = resolveStatusFieldValue(
    collection.schemaJson,
    statusField,
    computedStatus
  );

  const patchData: Record<string, unknown> = {
    [statusField]: mappedStatus,
    [checkedAtField]: checkedAt,
  };

  let cloudflareSsl: Record<string, unknown> | undefined;
  const hasSslStatusSchemaField = collection.schemaJson.some(
    (f) => f.name === 'ssl_status'
  );
  if (isCloudflareSaasConfigured() && hasSslStatusSchemaField) {
    const cfRes = await syncCloudflareCustomHostname(hostname);
    const mappedSsl = resolveSslStatusFieldValue(
      collection.schemaJson,
      'ssl_status',
      cfRes.sslStatus
    );
    patchData['ssl_status'] = mappedSsl;
    cloudflareSsl = {
      ssl_status: mappedSsl,
      cloudflareHostnameId: cfRes.cloudflareHostnameId,
      message: cfRes.message,
    };
  }

  const updated = await updateRecordForSite(
    siteId,
    record.id,
    userId,
    patchData,
    { skipOwnerCheck: true }
  );

  if (updated) {
    await writeAuditLog({
      siteId,
      actorUid: userUid,
      actorEmail: userEmail,
      tenantId: String(collection.id),
      tenantName: collection.name,
      action: 'record.update',
      targetType: 'siteRecord',
      targetId: String(updated.id),
      beforeSummary: record.dataJson,
      afterSummary: updated.dataJson,
    });
  }

  return {
    recordId: record.id,
    domain: hostname,
    dns_status: mappedStatus,
    cnames: dnsRes.cnames,
    ips: dnsRes.ips,
    cnameMatch,
    ipMatch,
    healthMatch,
    dns_last_checked_at: checkedAt,
    ...(cloudflareSsl ? { cloudflareSsl } : {}),
  };
}

async function handleDnsVerify(
  ctx: JobExecutionContext
): Promise<Record<string, unknown>> {
  const payload = ctx.payload ?? {};
  const recordId =
    typeof payload.recordId === 'number' && Number.isInteger(payload.recordId)
      ? payload.recordId
      : Number(payload.recordId) > 0 && Number.isInteger(Number(payload.recordId))
        ? Number(payload.recordId)
        : null;
  const collectionName =
    typeof payload.collection === 'string' && payload.collection.trim()
      ? payload.collection.trim()
      : null;

  const domainField =
    typeof payload.domainField === 'string' && payload.domainField.trim()
      ? payload.domainField.trim()
      : undefined;
  const statusField =
    typeof payload.statusField === 'string' &&
    payload.statusField.trim() &&
    !UNSAFE_KEYS.has(payload.statusField.trim())
      ? payload.statusField.trim()
      : 'dns_status';
  const checkedAtField =
    typeof payload.checkedAtField === 'string' &&
    payload.checkedAtField.trim() &&
    !UNSAFE_KEYS.has(payload.checkedAtField.trim())
      ? payload.checkedAtField.trim()
      : 'dns_last_checked_at';

  const [site] = await db.select().from(sites).where(eq(sites.id, ctx.siteId));
  const envPlatformHost = process.env.APP_URL
    ? (() => {
        try {
          return new URL(process.env.APP_URL!).hostname;
        } catch {
          return null;
        }
      })()
    : null;
  const rawPlatformHost =
    payload.expectedHost ||
    process.env.PLATFORM_HOST ||
    envPlatformHost ||
    (site?.domain && !site.domain.endsWith('.example.de') ? site.domain : null);
  const platformHost = normalizeHostname(rawPlatformHost);

  let platformIps: string[] = [];
  if (platformHost) {
    const pDns = await resolvePublicDomainIps(platformHost);
    if (!pDns.hasPrivateIp) {
      platformIps = pDns.ips;
    }
  }

  let targetCollection: typeof siteCollections.$inferSelect | undefined;
  if (collectionName) {
    const [foundCol] = await db
      .select()
      .from(siteCollections)
      .where(
        and(
          eq(siteCollections.siteId, ctx.siteId),
          eq(siteCollections.name, collectionName)
        )
      );
    targetCollection = foundCol;
    if (!targetCollection) {
      throw new Error(`Collection "${collectionName}" nicht gefunden.`);
    }
  }

  let singleRecord: typeof siteRecords.$inferSelect | null = null;
  if (recordId) {
    const [rec] = await db
      .select()
      .from(siteRecords)
      .where(and(eq(siteRecords.id, recordId), eq(siteRecords.siteId, ctx.siteId)));
    if (!rec) {
      throw new Error(`Datensatz #${recordId} nicht gefunden.`);
    }
    if (targetCollection && rec.collectionId !== targetCollection.id) {
      throw new Error(`Datensatz #${recordId} gehört nicht zu "${collectionName}".`);
    }
    if (!targetCollection) {
      const [recCol] = await db
        .select()
        .from(siteCollections)
        .where(
          and(
            eq(siteCollections.id, rec.collectionId),
            eq(siteCollections.siteId, ctx.siteId)
          )
        );
      targetCollection = recCol;
    }
    singleRecord = rec;
  } else if (!targetCollection) {
    throw new Error('Für "dns_verify" wird entweder recordId oder collection benötigt.');
  }

  if (!targetCollection) {
    throw new Error('Zugehörige Domain-Collection nicht gefunden.');
  }

  const results: Array<Record<string, unknown>> = [];
  const errors: Array<{ recordId: number; error: string }> = [];
  let verifiedCount = 0;
  let pendingCount = 0;
  let errorCount = 0;
  let processedCount = 0;
  let batchCount = 0;
  let lastId = 0;
  let cappedAtLimit = false;
  let hasMore = false;

  const processBatch = async (batch: Array<typeof siteRecords.$inferSelect>) => {
    for (const rec of batch) {
      lastId = rec.id;
      processedCount += 1;
      let domainLabel = `#${rec.id}`;
      try {
        const check = await verifySingleDomainRecord({
          siteId: ctx.siteId,
          userId: ctx.userId,
          userUid: ctx.userUid,
          userEmail: ctx.userEmail,
          record: rec,
          collection: targetCollection!,
          domainField,
          statusField,
          checkedAtField,
          platformHost,
          platformIps,
        });
        results.push(check);
        domainLabel = check.domain || domainLabel;
        if (check.dns_status === 'verified') verifiedCount += 1;
        else if (check.dns_status === 'error') errorCount += 1;
        else pendingCount += 1;
      } catch (recErr: any) {
        errorCount += 1;
        const errMsg = String(
          recErr?.message || 'DNS-Verifikation für Datensatz fehlgeschlagen.'
        );
        errors.push({ recordId: rec.id, error: errMsg });
        results.push({
          recordId: rec.id,
          dns_status: 'error',
          error: errMsg,
        });
      }

      if (processedCount % 10 === 0 || singleRecord !== null) {
        const pct = singleRecord
          ? 90
          : Math.min(95, 25 + Math.round((processedCount / MAX_RECORDS_PER_JOB_RUN) * 70));
        await ctx.updateProgress(
          pct,
          `DNS geprüft (${processedCount}): ${domainLabel}`
        );
      }
    }
  };

  if (singleRecord) {
    batchCount = 1;
    await ctx.updateProgress(25, `Prüfe DNS & Health für Datensatz #${singleRecord.id}...`);
    await processBatch([singleRecord]);
  } else {
    await ctx.updateProgress(
      20,
      `Prüfe DNS & Health für "${targetCollection.name}" in Cursor-Batches...`
    );
    while (processedCount < MAX_RECORDS_PER_JOB_RUN) {
      const remaining = MAX_RECORDS_PER_JOB_RUN - processedCount;
      const batch = await fetchRecordCursorBatch(
        ctx.siteId,
        targetCollection.id,
        lastId,
        Math.min(JOB_BATCH_SIZE, remaining)
      );
      if (batch.length === 0) break;

      batchCount += 1;
      await processBatch(batch);

      const pct = Math.min(
        95,
        25 + Math.round((processedCount / MAX_RECORDS_PER_JOB_RUN) * 70)
      );
      await ctx.updateProgress(
        pct,
        `DNS-Batch #${batchCount} abgeschlossen (${processedCount} Datensätze geprüft)...`
      );

      if (batch.length < Math.min(JOB_BATCH_SIZE, remaining)) {
        break;
      }
    }

    if (processedCount >= MAX_RECORDS_PER_JOB_RUN) {
      hasMore = await hasMoreRecordsAfterCursor(
        ctx.siteId,
        targetCollection.id,
        lastId
      );
      cappedAtLimit = hasMore;
    }
  }

  await invalidatePublicSiteCache({ siteId: ctx.siteId });

  return {
    collection: targetCollection.name,
    platformHost,
    checkedCount: results.length,
    processedCount,
    batchCount,
    batchSize: JOB_BATCH_SIZE,
    maxRecordsPerRun: MAX_RECORDS_PER_JOB_RUN,
    cappedAtLimit,
    hasMore,
    lastProcessedRecordId: lastId > 0 ? lastId : null,
    verifiedCount,
    pendingCount,
    errorCount,
    errors,
    results,
  };
}

async function handleCloudflareSslSync(
  ctx: JobExecutionContext
): Promise<Record<string, unknown>> {
  // Seamless fallback to existing dns_verify when Cloudflare for SaaS is not configured
  if (!isCloudflareSaasConfigured()) {
    const fallbackRes = await handleDnsVerify(ctx);
    return {
      ...fallbackRes,
      cloudflareMode: 'manual_dns_fallback',
      message:
        'Cloudflare for SaaS nicht konfiguriert – stattdessen reguläre DNS-Prüfung ausgeführt.',
    };
  }

  const payload = ctx.payload ?? {};
  const recordId =
    typeof payload.recordId === 'number' && Number.isInteger(payload.recordId)
      ? payload.recordId
      : Number(payload.recordId) > 0 && Number.isInteger(Number(payload.recordId))
        ? Number(payload.recordId)
        : null;
  const collectionName =
    typeof payload.collection === 'string' && payload.collection.trim()
      ? payload.collection.trim()
      : null;

  const domainField =
    typeof payload.domainField === 'string' &&
    payload.domainField.trim() &&
    !UNSAFE_KEYS.has(payload.domainField.trim())
      ? payload.domainField.trim()
      : undefined;
  const requestedSslStatusField =
    typeof payload.sslStatusField === 'string' &&
    payload.sslStatusField.trim() &&
    !UNSAFE_KEYS.has(payload.sslStatusField.trim())
      ? payload.sslStatusField.trim()
      : typeof payload.statusField === 'string' &&
          payload.statusField.trim() &&
          !UNSAFE_KEYS.has(payload.statusField.trim())
        ? payload.statusField.trim()
        : 'ssl_status';
  const checkedAtField =
    typeof payload.checkedAtField === 'string' &&
    payload.checkedAtField.trim() &&
    !UNSAFE_KEYS.has(payload.checkedAtField.trim())
      ? payload.checkedAtField.trim()
      : 'ssl_last_checked_at';

  let targetCollection: typeof siteCollections.$inferSelect | undefined;
  if (collectionName) {
    const [foundCol] = await db
      .select()
      .from(siteCollections)
      .where(
        and(
          eq(siteCollections.siteId, ctx.siteId),
          eq(siteCollections.name, collectionName)
        )
      );
    targetCollection = foundCol;
    if (!targetCollection) {
      throw new Error(`Collection "${collectionName}" nicht gefunden.`);
    }
  }

  let singleRecord: typeof siteRecords.$inferSelect | null = null;
  if (recordId) {
    const [rec] = await db
      .select()
      .from(siteRecords)
      .where(and(eq(siteRecords.id, recordId), eq(siteRecords.siteId, ctx.siteId)));
    if (!rec) {
      throw new Error(`Datensatz #${recordId} nicht gefunden.`);
    }
    if (targetCollection && rec.collectionId !== targetCollection.id) {
      throw new Error(`Datensatz #${recordId} gehört nicht zu "${collectionName}".`);
    }
    if (!targetCollection) {
      const [recCol] = await db
        .select()
        .from(siteCollections)
        .where(
          and(
            eq(siteCollections.id, rec.collectionId),
            eq(siteCollections.siteId, ctx.siteId)
          )
        );
      targetCollection = recCol;
    }
    singleRecord = rec;
  } else if (!targetCollection) {
    throw new Error(
      'Für "cloudflare_ssl_sync" wird entweder recordId oder collection benötigt.'
    );
  }

  if (!targetCollection) {
    throw new Error('Zugehörige Domain-Collection nicht gefunden.');
  }

  const schemaFields = targetCollection.schemaJson ?? [];
  const hasCheckedAtField = schemaFields.some((f) => f.name === checkedAtField);
  const candidateKeys = domainField
    ? [domainField]
    : ['domain', 'hostname', 'host', 'custom_domain', 'url'];

  const results: Array<Record<string, unknown>> = [];
  const errors: Array<{ recordId: number; error: string }> = [];
  const touchedDomains: string[] = [];
  let activeCount = 0;
  let pendingCount = 0;
  let errorCount = 0;
  let processedCount = 0;
  let batchCount = 0;
  let lastId = 0;
  let cappedAtLimit = false;
  let hasMore = false;

  const processBatch = async (batch: Array<typeof siteRecords.$inferSelect>) => {
    for (const rec of batch) {
      lastId = rec.id;
      processedCount += 1;
      let domainLabel = `#${rec.id}`;

      try {
        const data = rec.dataJson ?? {};
        let rawDomain: unknown = null;
        for (const k of candidateKeys) {
          if (typeof data[k] === 'string' && String(data[k]).trim()) {
            rawDomain = data[k];
            break;
          }
        }

        const cfRes = await syncCloudflareCustomHostname(rawDomain);
        if (cfRes.hostname) {
          touchedDomains.push(cfRes.hostname);
          domainLabel = cfRes.hostname;
        }

        const mappedSsl = resolveSslStatusFieldValue(
          schemaFields,
          requestedSslStatusField,
          cfRes.sslStatus
        );
        const checkedAt = new Date().toISOString();
        const patchPayload: Record<string, unknown> = {
          [requestedSslStatusField]: mappedSsl,
        };
        if (hasCheckedAtField || schemaFields.length === 0) {
          patchPayload[checkedAtField] = checkedAt;
        }

        const updated = await updateRecordForSite(
          ctx.siteId,
          rec.id,
          ctx.userId,
          patchPayload,
          { skipOwnerCheck: true }
        );

        if (updated) {
          await writeAuditLog({
            siteId: ctx.siteId,
            actorUid: ctx.userUid,
            actorEmail: ctx.userEmail,
            tenantId: String(targetCollection!.id),
            tenantName: targetCollection!.name,
            action: 'record.update',
            targetType: 'siteRecord',
            targetId: String(updated.id),
            beforeSummary: rec.dataJson,
            afterSummary: updated.dataJson,
          });
        }

        if (cfRes.sslStatus === 'active') activeCount += 1;
        else if (cfRes.sslStatus === 'error') errorCount += 1;
        else pendingCount += 1;

        results.push({
          recordId: rec.id,
          domain: cfRes.hostname,
          ssl_status: mappedSsl,
          cloudflareHostnameId: cfRes.cloudflareHostnameId,
          ownershipVerification: cfRes.ownershipVerification,
          validationErrors: cfRes.validationErrors,
          message: cfRes.message,
          checkedAt,
        });
      } catch (recErr: any) {
        errorCount += 1;
        const errMsg = String(
          recErr?.message || 'Cloudflare SSL-Sync für Datensatz fehlgeschlagen.'
        );
        errors.push({ recordId: rec.id, error: errMsg });
        results.push({
          recordId: rec.id,
          ssl_status: 'error',
          error: errMsg,
        });
      }

      if (processedCount % 10 === 0 || singleRecord !== null) {
        const pct = singleRecord
          ? 90
          : Math.min(95, 25 + Math.round((processedCount / MAX_RECORDS_PER_JOB_RUN) * 70));
        await ctx.updateProgress(
          pct,
          `Cloudflare SSL geprüft (${processedCount}): ${domainLabel}`
        );
      }
    }
  };

  if (singleRecord) {
    batchCount = 1;
    await ctx.updateProgress(
      20,
      `Synchronisiere Cloudflare SSL für Datensatz #${singleRecord.id}...`
    );
    await processBatch([singleRecord]);
  } else {
    await ctx.updateProgress(
      20,
      `Synchronisiere Cloudflare SSL für "${targetCollection.name}" in Cursor-Batches...`
    );
    while (processedCount < MAX_RECORDS_PER_JOB_RUN) {
      const remaining = MAX_RECORDS_PER_JOB_RUN - processedCount;
      const batch = await fetchRecordCursorBatch(
        ctx.siteId,
        targetCollection.id,
        lastId,
        Math.min(JOB_BATCH_SIZE, remaining)
      );
      if (batch.length === 0) break;

      batchCount += 1;
      await processBatch(batch);

      const pct = Math.min(
        95,
        25 + Math.round((processedCount / MAX_RECORDS_PER_JOB_RUN) * 70)
      );
      await ctx.updateProgress(
        pct,
        `Cloudflare SSL Batch #${batchCount} abgeschlossen (${processedCount} Domains geprüft)...`
      );

      if (batch.length < Math.min(JOB_BATCH_SIZE, remaining)) {
        break;
      }
    }

    if (processedCount >= MAX_RECORDS_PER_JOB_RUN) {
      hasMore = await hasMoreRecordsAfterCursor(
        ctx.siteId,
        targetCollection.id,
        lastId
      );
      cappedAtLimit = hasMore;
    }
  }

  await invalidatePublicSiteCache({
    siteId: ctx.siteId,
    extraDomains: touchedDomains,
  });

  return {
    collection: targetCollection.name,
    cloudflareMode: 'cloudflare_saas',
    checkedCount: results.length,
    processedCount,
    batchCount,
    batchSize: JOB_BATCH_SIZE,
    maxRecordsPerRun: MAX_RECORDS_PER_JOB_RUN,
    cappedAtLimit,
    hasMore,
    lastProcessedRecordId: lastId > 0 ? lastId : null,
    activeCount,
    pendingCount,
    errorCount,
    errors,
    results,
  };
}

let handlersRegistered = false;

export function registerBuiltInJobHandlers() {
  if (handlersRegistered) return;
  registerJobHandler('collection_status_sync', handleCollectionStatusSync);
  registerJobHandler('dns_verify', handleDnsVerify);
  registerJobHandler('cloudflare_ssl_sync', handleCloudflareSslSync);
  handlersRegistered = true;
}
