import 'dotenv/config';
import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { and, asc, desc, eq, ilike, or, sql, type SQL } from 'drizzle-orm';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import {
  AuthServiceError,
  checkAuthRateLimit,
  hasAnyRegisteredCredentials,
  loginWithEmailAndPassword,
  normalizeAuthEmail,
  registerWithEmailAndPassword,
  resolveSupabaseAuthMode,
} from './src/server/supabaseAuth.ts';
import { db, createPool } from './src/db/index.ts';
import { ensureCoreBaseTables } from './src/db/bootstrapCoreTables.ts';
import {
  aiProviderKeys,
  auditLogs,
  domainRoutes,
  modules,
  siteCollections,
  siteMemberships,
  siteRecords,
  siteRoles,
  sites,
  teamInvites,
  type CollectionFieldType,
  type ModuleStateTree,
} from './src/db/schema.ts';
import {
  assertCryptoSecretReady,
  encryptApiKey,
  decryptApiKey,
  isUsingFallbackEncryptionSecret,
  makeKeyPreview,
} from './src/server/crypto.ts';
import {
  canAccessApiKeyRecord,
  checkUserCanManageKeys,
  checkUserIsSuperAdminOrOwner,
  isStripeProviderSlug,
  PINNED_PROVIDER_ENDPOINTS,
} from './src/server/keyManager.ts';
import {
  createSepaCheckoutForRecord,
  ensureStripeWebhookEventsTable,
  getStripeStatusSummary,
  normalizeStripeConfig,
  processStripeWebhook,
  StripeServiceError,
  testStripeSecretKey,
} from './src/server/stripeService.ts';
import {
  ensureSiteAssetsStorageColumns,
  getObjectStorageStatus,
  loadImageAssetBuffer,
  MAX_IMAGE_UPLOAD_BYTES,
  StorageAdapterError,
  storeValidatedImage,
} from './src/server/storageAdapter.ts';
import {
  AccessForbiddenError,
  computeModuleSqlMetrics,
  ensureScalingIndexes,
  getSiteCollectionCounts,
  queryCollectionRecordsForExport,
  queryPaginatedAccessibleSites,
  queryPaginatedCollectionRecords,
} from './src/server/dbScale.ts';
import {
  buildCollectionCsvExport,
  buildSafeExportFilename,
  CSV_EXPORT_MAX_ROWS,
  CsvImportBadRequestError,
  importCollectionFromCsv,
} from './src/server/csvTransfer.ts';

import {
  addMemoryTurn,
  buildCustomerScopeClassification,
  createCollectionForSite,
  createImageAssetForSite,
  createModuleForSite,
  createPendingSummaryDraft,
  createRecordForCollection,
  createSiteForUser,
  deleteModuleForSite,
  deleteOwnedSite,
  deleteRecordForSite,
  getImageAssetForSite,
  getSiteBundle,
  getSitesForUser,
  RecordForbiddenError,
  RecordValidationError,
  reviewFrozenSummary,
  updateModuleForSite,
  updateRecordForSite,
  updateSiteConfig,
} from './src/db/queries.ts';
import {
  createBookedExpense,
  createInvoicePortalLink,
  resolvePublicInvoicePortalByToken,
  revokeInvoicePortalLinks,
  scanReceiptWithGemini,
  stornoBookedExpense,
} from './src/server/expensesAndPortalCore.ts';
import {
  buildMetaPromptString,
  distillTurnsWithAi,
  formatCollectionFieldSpec,
  formatCollectionSchemaSummary,
  getProviderAvailability,
  runDatabaseSchemaAiEdit,
  runDesignTokensAiEdit,
  runMasterAiOrchestration,
  runModuleAiMutation,
  type ChatAttachment,
  type MasterProposedAction,
} from './src/server/aiRouter.ts';
import {
  applyBundleImportTransaction,
  buildMasterSnapshotBundle,
  parseAndPlanBundleImport,
  resolveModuleHierarchyPath,
  sanitizeDesignTokens,
  sanitizeModuleState,
  sanitizeProviderWindowConfig,
  validateModuleParentAssignment,
  validateSafeExternalUrl,
  sanitizeAccountingConfig,
} from './src/server/bundleSync.ts';
import {
  allocateNextDocumentNumber,
  appendJournalEntry,
  applyModuleCalculationsToRecordData,
  buildSiteDataflowReport,
  createStornoForJournalEntry,
  listJournalEntries,
  StornoConflictError,
  syncRecordToJournalIfConfigured,
} from './src/server/accountingCore.ts';
import { evaluateRecordDeleteGuard } from './src/server/appendOnlyGate.ts';
import {
  buildJournalEntryFromRecord,
  eurosToCents,
  evaluateModuleCalcRules,
  parseNumericValue,
  roundMoney,
} from './src/lib/accountingEngine.ts';
import {
  ensureCompanyCollectionsForSite,
  finalizeInvoiceDocument,
  InvoicingConflictError,
  InvoicingValidationError,
  markInvoicePaid,
  stornoInvoiceDocument,
} from './src/server/invoicingCore.ts';
import {
  buildEmployeeAccessScope,
  canRunSiteJobs,
  canViewAuditLogs,
  canViewSiteTeam,
  canWriteSiteRecords,
  checkEmployeeCollectionAccess,
  ensureDefaultSiteRoles,
  ensureSiteRolesSchema,
  getAccessibleSitesForUser,
  getPrimaryOwnerEmails,
  isCustomerAccessibleModule,
  isModuleAllowedForEmployee,
  isPrimaryOwnerEmail,
  isValidAssignableRoleForSite,
  listRolesForSite,
  normalizeEmail,
  normalizeModuleSlugList,
  normalizeNullableModuleSlugList,
  normalizeRoleSlug,
  RESERVED_ROLE_SLUGS,
  resolveSiteAccess,
  sanitizeSiteForNonAdmin,
  writeAuditLog,
  type SiteAccessContext,
} from './src/server/rbac.ts';
import {
  enqueueAppJob,
  ensureJobQueueBootstrap,
  getJobForSite,
  hasJobHandler,
  isJobSchedulerEnabled,
  listJobsForSite,
  startJobQueueAndScheduler,
  stopJobQueueAndScheduler,
} from './src/server/jobRunner.ts';
import {
  computeHealthChallengeSignature,
  registerBuiltInJobHandlers,
} from './src/server/jobHandlers.ts';
import {
  applyPrivateNoStoreHeaders,
  applyPublicCdnHeaders,
  computePayloadEtag,
  getCacheBackendMode,
  getCachedHostRoute,
  getCachedPublicSite,
  invalidatePublicSiteCache,
  isRequestAuthenticated,
  matchesIfNoneMatch,
  setCachedHostRoute,
  setCachedPublicSite,
  type CachedPublicSiteResponse,
} from './src/server/cacheStore.ts';
import { getCloudflareDomainsStatus } from './src/server/cloudflareDomains.ts';
import {
  assertSafeExternalUrl,
  createRateLimiter,
  normalizePublicHostname,
  pinnedHttpsRequest,
  redactSecretPatterns,
  sanitizeFieldIdentifier,
} from './src/server/security.ts';
import {
  deleteModuleSnapshotById,
  ensureModuleSnapshotsTable,
  getModuleSnapshotById,
  listModuleSnapshots,
  saveModuleSnapshot,
} from './src/server/moduleSnapshots.ts';
import {
  listUploadSecurityScansForSite,
  listWebsiteRevisionsForRecord,
  processWebsiteRevisionUpload,
  pullWebsiteRevisionBundle,
} from './src/server/websiteUploadGate.ts';
import {
  extractLegacySiteForAiStudio,
  LegacyExtractorError,
} from './src/server/legacySiteExtractor.ts';

function sanitizeAttachments(raw: unknown): ChatAttachment[] {
  if (!Array.isArray(raw)) return [];
  const allowedImageMimes = new Set(['image/png', 'image/jpeg', 'image/webp']);
  const out: ChatAttachment[] = [];
  for (const item of raw.slice(0, 5)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const name = String(obj.name ?? 'datei').slice(0, 120);
    const kind = obj.kind === 'image' ? 'image' : 'text';
    const mimeType = String(obj.mimeType ?? 'text/plain').slice(0, 80);
    const content = String(obj.content ?? '');
    if (kind === 'image') {
      if (!allowedImageMimes.has(mimeType)) continue;
      if (!content || content.length > 5_500_000) continue;
      out.push({ name, kind: 'image', mimeType, content });
    } else {
      out.push({
        name,
        kind: 'text',
        mimeType,
        content: content.slice(0, 40_000),
      });
    }
  }
  return out;
}

function applyCustomerBundleFiltering(access: any, bundle: any) {
  if (!access || access.role !== 'customer') {
    return bundle;
  }

  const allModules: any[] = Array.isArray(bundle.modules) ? bundle.modules : [];
  const allCollections: any[] = Array.isArray(bundle.collections)
    ? bundle.collections
    : [];
  const allRecords: any[] = Array.isArray(bundle.records) ? bundle.records : [];

  // Strip internal AI prompts, provider configs, git repo URLs, conversation memory, and frozen summaries
  bundle.site = sanitizeSiteForNonAdmin(bundle.site ?? {});
  bundle.memoryTurns = [];
  bundle.frozenCoreSummaries = [];

  // Customers only ever see frontend-visible modules
  const visibleModules = allModules.filter((m: any) => Boolean(m.frontendVisible));
  bundle.modules = visibleModules;

  const colByName = new Map<string, any>();
  for (const c of allCollections) {
    colByName.set(String(c.name), c);
  }

  // SEC-04 & SEC-05: Use shared 2nd-pass customer scope classifier so indirect customer-linked
  // collections are scoped and unscoped frontendVisible collections fail closed unless opted-in.
  const {
    directVisibleColIds,
    refOnlyColIds,
    colScopeMap,
    customerTargetColIds,
    publicReadColIds,
  } = buildCustomerScopeClassification(allModules, allCollections);

  const refLabelKeyByColId = new Map<number, string>();
  for (const colId of directVisibleColIds) {
    if (
      !colScopeMap.has(colId) &&
      !customerTargetColIds.has(colId) &&
      !publicReadColIds.has(colId)
    ) {
      continue;
    }
    const col = allCollections.find((c: any) => c.id === colId);
    if (!col || !Array.isArray(col.schemaJson)) continue;
    for (const f of col.schemaJson) {
      if (f?.refCollection) {
        const refCol = colByName.get(String(f.refCollection));
        if (refCol && !directVisibleColIds.has(refCol.id)) {
          if (!refLabelKeyByColId.has(refCol.id)) {
            refLabelKeyByColId.set(refCol.id, f.refLabelField || 'title');
          }
        }
      }
    }
  }

  const exposedMetaColIds = new Set<number>([
    ...directVisibleColIds,
    ...customerTargetColIds,
    ...refOnlyColIds,
  ]);
  bundle.collections = allCollections.filter((c: any) =>
    exposedMetaColIds.has(c.id)
  );

  // Fail closed: if customer membership is not bound to a valid customerRecordId, return zero records
  if (
    access.customerRecordId === null ||
    access.customerRecordId === undefined ||
    !Number.isInteger(Number(access.customerRecordId)) ||
    Number(access.customerRecordId) <= 0
  ) {
    bundle.records = [];
    return bundle;
  }

  const customerIdStr = String(access.customerRecordId);

  // 1) Filter directly bound visible collections and customer profile collection
  const primaryRecords = allRecords.filter((r: any) => {
    if (
      !directVisibleColIds.has(r.collectionId) &&
      !customerTargetColIds.has(r.collectionId)
    ) {
      return false;
    }

    const scopeField = colScopeMap.get(r.collectionId);
    if (scopeField) {
      return String(r.dataJson?.[scopeField] ?? '') === customerIdStr;
    }

    // Never leak other customers' profiles via refCollection dropdowns (e.g., kunden)
    if (customerTargetColIds.has(r.collectionId)) {
      return String(r.id) === customerIdStr;
    }

    // SEC-05: Allow full catalog read ONLY when explicitly opted in via customerPublicRead: true
    if (publicReadColIds.has(r.collectionId)) {
      return true;
    }

    return false;
  });

  // 2) For secondary refOnly collections (not directly visible & not customer-owned),
  // NEVER dump all rows or internal fields — include ONLY minimal display labels for IDs
  // explicitly referenced by this customer's own primaryRecords.
  const referencedIdsByRefCol = new Map<number, Set<string>>();
  for (const r of primaryRecords) {
    const col = allCollections.find((c: any) => c.id === r.collectionId);
    if (!col || !Array.isArray(col.schemaJson)) continue;
    for (const f of col.schemaJson) {
      if (!f?.refCollection) continue;
      const refCol = colByName.get(String(f.refCollection));
      if (!refCol || !refOnlyColIds.has(refCol.id)) continue;
      if (customerTargetColIds.has(refCol.id) || colScopeMap.has(refCol.id)) {
        continue;
      }
      const val = r.dataJson?.[f.name];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        let idSet = referencedIdsByRefCol.get(refCol.id);
        if (!idSet) {
          idSet = new Set<string>();
          referencedIdsByRefCol.set(refCol.id, idSet);
        }
        idSet.add(String(val));
      }
    }
  }

  const minimalRefRecords = allRecords
    .filter((r: any) => {
      if (
        customerTargetColIds.has(r.collectionId) ||
        colScopeMap.has(r.collectionId)
      ) {
        return false;
      }
      const allowedIds = referencedIdsByRefCol.get(r.collectionId);
      return Boolean(allowedIds && allowedIds.has(String(r.id)));
    })
    .map((r: any) => {
      const labelKey = refLabelKeyByColId.get(r.collectionId) || 'title';
      const label =
        r.dataJson?.[labelKey] ??
        r.dataJson?.title ??
        r.dataJson?.name ??
        `#${r.id}`;
      return {
        ...r,
        dataJson: { [labelKey]: String(label) },
      };
    });

  bundle.records = [...primaryRecords, ...minimalRefRecords];

  return bundle;
}

function applyEmployeeBundleFiltering(access: SiteAccessContext, bundle: any) {
  if (!access || access.isSuperAdmin || access.role === 'customer') {
    return bundle;
  }

  const allModules: any[] = Array.isArray(bundle.modules) ? bundle.modules : [];
  const allCollections: any[] = Array.isArray(bundle.collections)
    ? bundle.collections
    : [];
  const allRecords: any[] = Array.isArray(bundle.records) ? bundle.records : [];

  // Strip super_admin-only builder prompts and conversation memory from restricted employee payloads
  bundle.site = {
    ...bundle.site,
    systemPrompt: '',
  };
  bundle.memoryTurns = [];
  bundle.frozenCoreSummaries = [];

  const empScope = buildEmployeeAccessScope(access, allModules, allCollections);

  // Return only allowed modules + non-revoked parent containers (without blocked children or container data)
  bundle.modules = allModules
    .filter((m: any) => empScope.visibleModuleIds.has(m.id))
    .map((m: any) => {
      if (!empScope.containerOnlyModuleIds.has(m.id)) {
        return m;
      }
      return {
        ...m,
        stateJson: {
          headline: m.stateJson?.headline ?? m.name,
          subtitle: m.stateJson?.subtitle ?? '',
          layoutVariant: m.stateJson?.layoutVariant ?? 'grid',
          blocks: [],
        },
      };
    });

  // Expose ONLY collections directly bound to allowed modules (never blocked or foreign refOnly tables)
  bundle.collections = allCollections.filter((c: any) =>
    empScope.allowedCollectionIds.has(c.id)
  );

  const primaryRecords = allRecords.filter((r: any) =>
    empScope.allowedCollectionIds.has(r.collectionId)
  );

  // Keep refLabels readable on allowed modules without exposing foreign tables or non-label fields
  const colByName = new Map<string, any>();
  for (const c of allCollections) {
    colByName.set(String(c.name), c);
  }

  const referencedIdsByRefCol = new Map<number, Set<string>>();
  for (const r of primaryRecords) {
    const col = allCollections.find((c: any) => c.id === r.collectionId);
    if (!col || !Array.isArray(col.schemaJson)) continue;
    for (const f of col.schemaJson) {
      if (!f?.refCollection) continue;
      const refCol = colByName.get(String(f.refCollection));
      if (!refCol || !empScope.refOnlyCollectionIds.has(refCol.id)) continue;
      const val = r.dataJson?.[f.name];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        let idSet = referencedIdsByRefCol.get(refCol.id);
        if (!idSet) {
          idSet = new Set<string>();
          referencedIdsByRefCol.set(refCol.id, idSet);
        }
        idSet.add(String(val));
      }
    }
  }

  const minimalRefRecords = allRecords
    .filter((r: any) => {
      const allowedIds = referencedIdsByRefCol.get(r.collectionId);
      return Boolean(allowedIds && allowedIds.has(String(r.id)));
    })
    .map((r: any) => {
      const labelKey = empScope.refLabelKeyByColId.get(r.collectionId) || 'title';
      const label =
        r.dataJson?.[labelKey] ??
        r.dataJson?.title ??
        r.dataJson?.name ??
        `#${r.id}`;
      return {
        ...r,
        dataJson: { [labelKey]: String(label) },
      };
    });

  bundle.records = [...primaryRecords, ...minimalRefRecords];
  return bundle;
}

function areStripeFieldValuesEqual(a: unknown, b: unknown): boolean {
  const normEmpty = (v: unknown) =>
    v === undefined || v === null || (typeof v === 'string' && v.trim() === '')
      ? null
      : v;
  const na = normEmpty(a);
  const nb = normEmpty(b);
  if (na === null && nb === null) return true;
  if (na === null || nb === null) return false;
  if (
    (typeof na === 'number' || typeof na === 'string') &&
    (typeof nb === 'number' || typeof nb === 'string')
  ) {
    const numA = typeof na === 'number' ? na : Number(String(na).trim().replace(',', '.'));
    const numB = typeof nb === 'number' ? nb : Number(String(nb).trim().replace(',', '.'));
    if (Number.isFinite(numA) && Number.isFinite(numB)) {
      return Math.abs(numA - numB) < 1e-9;
    }
    return String(na).trim() === String(nb).trim();
  }
  return JSON.stringify(na) === JSON.stringify(nb);
}

function isPgUniqueViolation(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 6 && cur && typeof cur === 'object'; depth += 1) {
    if ((cur as { code?: unknown }).code === '23505') return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

async function customerRecordExistsInSite(
  siteId: number,
  recordId: number
): Promise<boolean> {
  const pool = createPool();
  const res = await pool.query<{ id: number }>(
    'SELECT id FROM site_records WHERE id = $1 AND site_id = $2 LIMIT 1',
    [recordId, siteId]
  );
  return res.rows.length > 0;
}

async function checkCustomerRecordAccess(
  siteId: number,
  access: any,
  collectionId: number,
  dataJson?: Record<string, unknown>,
  recordId?: number,
  action: 'create' | 'update' | 'delete' | 'checkout' = recordId
    ? dataJson
      ? 'update'
      : 'checkout'
    : 'create'
): Promise<string | null> {
  if (!access || access.role !== 'customer') {
    return null;
  }
  if (access.customerRecordId === null || access.customerRecordId === undefined) {
    return 'Kundenkonto ist keinem Datensatz zugeordnet.';
  }

  const mods = await db.select().from(modules).where(eq(modules.siteId, siteId));
  const [col] = await db
    .select()
    .from(siteCollections)
    .where(and(eq(siteCollections.id, collectionId), eq(siteCollections.siteId, siteId)));
  if (!col) return 'Collection nicht gefunden.';

  const boundMods = mods.filter(
    (m) =>
      isCustomerAccessibleModule(m) &&
      m.stateJson?.boundCollection === col.name
  );
  const rawScopeField = boundMods.find(
    (m) => m.stateJson?.customerScopeField
  )?.stateJson?.customerScopeField;
  const fieldName = sanitizeFieldIdentifier(rawScopeField);
  if (!fieldName) {
    return 'Kein Schreibzugriff auf diese Collection für Kunden.';
  }

  if (dataJson) {
    // Force customer ownership field server-side so callers cannot spoof customerScopeField
    dataJson[fieldName] = access.customerRecordId;
  }

  // SEC-09c: Collect all Stripe-managed fields (case-insensitively) for any Stripe-enabled
  // module bound to this collection AND always protect any stripe_* key on create & update.
  const stripeEnabledMods = boundMods.filter(
    (m) => m.stateJson?.stripeConfig?.enabled === true
  );
  const protectedStripeFieldsLower = new Set<string>();

  for (const sm of stripeEnabledMods) {
    const cfg = normalizeStripeConfig(sm.stateJson?.stripeConfig);
    if (!cfg) continue;
    protectedStripeFieldsLower.add(cfg.amountField.toLowerCase());
    protectedStripeFieldsLower.add(cfg.statusField.toLowerCase());
    protectedStripeFieldsLower.add(cfg.checkoutUrlField.toLowerCase());
    protectedStripeFieldsLower.add(cfg.sessionIdField.toLowerCase());
    protectedStripeFieldsLower.add(cfg.paymentIntentField.toLowerCase());
    protectedStripeFieldsLower.add(cfg.paidAtField.toLowerCase());
    protectedStripeFieldsLower.add(cfg.intervalField.toLowerCase());
  }

  const isProtectedStripeKey = (rawKey: string): boolean => {
    const lower = rawKey.trim().toLowerCase();
    return lower.startsWith('stripe_') || protectedStripeFieldsLower.has(lower);
  };

  if (stripeEnabledMods.length > 0 && action === 'delete') {
    return 'Zahlungsdatensätze können nicht durch Kunden gelöscht werden.';
  }

  if (recordId) {
    const [existing] = await db
      .select()
      .from(siteRecords)
      .where(
        and(
          eq(siteRecords.id, recordId),
          eq(siteRecords.siteId, siteId),
          eq(siteRecords.collectionId, collectionId)
        )
      );
    if (!existing) {
      return 'Datensatz nicht gefunden.';
    }
    if (String(existing.dataJson?.[fieldName]) !== String(access.customerRecordId)) {
      return 'Kein Zugriff auf fremde Datensätze.';
    }

    if (action === 'update' && dataJson) {
      const existingDataObj = (existing.dataJson ?? {}) as Record<string, unknown>;
      const existingByLower = new Map<string, unknown>();
      for (const [ek, ev] of Object.entries(existingDataObj)) {
        existingByLower.set(ek.toLowerCase(), ev);
      }

      for (const [rawKey, rawVal] of Object.entries(dataJson)) {
        if (!isProtectedStripeKey(rawKey)) continue;
        const existingVal = Object.prototype.hasOwnProperty.call(
          existingDataObj,
          rawKey
        )
          ? existingDataObj[rawKey]
          : existingByLower.get(rawKey.toLowerCase());
        if (!areStripeFieldValuesEqual(rawVal, existingVal)) {
          return 'Zahlungs-, Betrags- und Statusfelder können nicht durch Kunden geändert werden.';
        }
      }
    }
  } else if (action === 'create' && dataJson) {
    for (const [rawKey, rawVal] of Object.entries(dataJson)) {
      if (!isProtectedStripeKey(rawKey)) continue;
      const isEffectivelyEmpty =
        rawVal === undefined ||
        rawVal === null ||
        (typeof rawVal === 'string' && rawVal.trim() === '');
      if (!isEffectivelyEmpty) {
        return 'Geschützte Stripe-/Zahlungs-, Betrags- und Statusfelder können beim Erstellen nicht durch Kunden gesetzt werden.';
      }
      // Strip empty protected keys on create so defaults cannot be overwritten
      delete dataJson[rawKey];
    }
  }

  return null;
}

async function ensureAiProviderKeysTable() {
  const pool = createPool();
  try {
    await pool.query(`
      SELECT "id", "site_id", "owner_user_id", "provider_slug", "label",
             "encrypted_api_key", "key_preview", "base_url", "default_model",
             "is_default", "active", "created_at", "updated_at"
      FROM "ai_provider_keys"
      LIMIT 0
    `);
    return;
  } catch {
    // Table or columns missing; attempt DDL bootstrap below
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS "ai_provider_keys" (
        "id" SERIAL PRIMARY KEY,
        "site_id" INTEGER,
        "owner_user_id" INTEGER,
        "provider_slug" TEXT NOT NULL,
        "label" TEXT NOT NULL,
        "encrypted_api_key" TEXT NOT NULL,
        "key_preview" TEXT NOT NULL,
        "base_url" TEXT,
        "default_model" TEXT,
        "is_default" BOOLEAN NOT NULL DEFAULT false,
        "active" BOOLEAN NOT NULL DEFAULT true,
        "created_at" TIMESTAMP NOT NULL DEFAULT NOW(),
        "updated_at" TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
  } catch (err: any) {
    console.error('Error creating ai_provider_keys table:', err?.message, err?.code);
  }

  const alterations = [
    `ALTER TABLE ai_provider_keys ADD COLUMN IF NOT EXISTS site_id INTEGER;`,
    `ALTER TABLE ai_provider_keys ADD COLUMN IF NOT EXISTS owner_user_id INTEGER;`,
    `ALTER TABLE ai_provider_keys ADD COLUMN IF NOT EXISTS provider_slug TEXT NOT NULL DEFAULT '';`,
    `ALTER TABLE ai_provider_keys ADD COLUMN IF NOT EXISTS label TEXT NOT NULL DEFAULT '';`,
    `ALTER TABLE ai_provider_keys ADD COLUMN IF NOT EXISTS encrypted_api_key TEXT NOT NULL DEFAULT '';`,
    `ALTER TABLE ai_provider_keys ADD COLUMN IF NOT EXISTS key_preview TEXT NOT NULL DEFAULT '';`,
    `ALTER TABLE ai_provider_keys ADD COLUMN IF NOT EXISTS base_url TEXT DEFAULT '';`,
    `ALTER TABLE ai_provider_keys ADD COLUMN IF NOT EXISTS default_model TEXT DEFAULT '';`,
    `ALTER TABLE ai_provider_keys ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT false;`,
    `ALTER TABLE ai_provider_keys ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;`,
    `ALTER TABLE ai_provider_keys ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NOT NULL DEFAULT NOW();`,
    `ALTER TABLE ai_provider_keys ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NOT NULL DEFAULT NOW();`,
  ];

  for (const alt of alterations) {
    try {
      await pool.query(alt);
    } catch (err: any) {
      console.warn('Alter table warning for ai_provider_keys:', alt, err?.message);
    }
  }
}

async function startServer() {
  assertCryptoSecretReady();

  let coreDbReachable = true;
  try {
    const coreInit = await ensureCoreBaseTables();
    if (coreInit.created) {
      console.log('Core PostgreSQL schema bootstrapped successfully.');
    }
  } catch (err: any) {
    coreDbReachable = false;
    console.error(
      'CRITICAL: Failed to bootstrap core PostgreSQL tables at start of startServer:',
      redactSecretPatterns(err?.message || String(err))
    );
  }

  if (coreDbReachable) {
    try {
      await ensureAiProviderKeysTable();
    } catch (err: any) {
      console.error('CRITICAL: Failed to bootstrap ai_provider_keys table at start of startServer:', err?.message, err?.stack);
    }

    try {
      await ensureStripeWebhookEventsTable();
    } catch (err: any) {
      console.error('CRITICAL: Failed to bootstrap stripe_webhook_events table at start of startServer:', err?.message, err?.stack);
    }

    try {
      await ensureSiteAssetsStorageColumns();
    } catch (err: any) {
      console.error('CRITICAL: Failed to bootstrap site_assets storage columns at start of startServer:', err?.message, err?.stack);
    }

    try {
      await ensureScalingIndexes();
    } catch (err: any) {
      console.error('CRITICAL: Failed to bootstrap PostgreSQL scaling indexes at start of startServer:', err?.message, err?.stack);
    }

    try {
      await ensureModuleSnapshotsTable();
    } catch (err: any) {
      console.error('CRITICAL: Failed to bootstrap module_snapshots table at start of startServer:', err?.message, err?.stack);
    }

    try {
      await ensureSiteRolesSchema();
    } catch (err: any) {
      console.error('CRITICAL: Failed to bootstrap site_roles & RBAC columns at start of startServer:', err?.message, err?.stack);
    }

    const ensureColumnsIfMissing = async (
      tableName: string,
      cols: Array<[string, string]>
    ) => {
      try {
        const pool = createPool();
        const existingRes = await pool.query<{ column_name: string }>(
          `SELECT column_name
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = $1`,
          [tableName]
        );
        const existing = new Set(existingRes.rows.map((r) => r.column_name));
        for (const [colName, colDef] of cols) {
          if (existing.has(colName)) continue;
          await pool.query(
            `ALTER TABLE "${tableName}" ADD COLUMN IF NOT EXISTS "${colName}" ${colDef};`
          );
        }
      } catch (err) {
        console.warn(`Migration check warning (${tableName}):`, err);
      }
    };

    await ensureColumnsIfMissing('site_memberships', [
      ['customer_record_id', 'INTEGER'],
      ['can_publish', 'BOOLEAN NOT NULL DEFAULT false'],
      ['active', 'BOOLEAN NOT NULL DEFAULT true'],
      ['display_name', `TEXT NOT NULL DEFAULT ''`],
      ['role', `TEXT NOT NULL DEFAULT 'viewer'`],
    ]);

    await ensureColumnsIfMissing('app_jobs', [
      ['progress_percent', 'INTEGER NOT NULL DEFAULT 0'],
      ['progress_message', `TEXT NOT NULL DEFAULT ''`],
      ['result_json', 'JSONB'],
      ['error_message', 'TEXT'],
      ['created_by_user_id', 'INTEGER'],
      ['locked_until', 'TIMESTAMP'],
      ['heartbeat_at', 'TIMESTAMP'],
      ['run_after', 'TIMESTAMP NOT NULL DEFAULT NOW()'],
    ]);

    await ensureColumnsIfMissing('audit_logs', [
      ['tenant_id', 'TEXT'],
      ['tenant_name', 'TEXT'],
      ['before_summary', `TEXT NOT NULL DEFAULT '{}'`],
      ['after_summary', `TEXT NOT NULL DEFAULT '{}'`],
    ]);

    await ensureColumnsIfMissing('domain_routes', [
      ['tenant_id', 'TEXT'],
      ['status', `TEXT NOT NULL DEFAULT 'pending_dns'`],
    ]);

    try {
      const pool = createPool();
      const enumCheck = await pool.query(
        `SELECT 1
         FROM pg_type t
         LEFT JOIN pg_enum e ON e.enumtypid = t.oid AND e.enumlabel = 'customer'
         WHERE t.typname = 'role_enum' AND e.enumlabel IS NULL
         LIMIT 1`
      );
      if (enumCheck.rows.length > 0) {
        await pool.query(
          `ALTER TYPE role_enum ADD VALUE IF NOT EXISTS 'customer';`
        );
      }
    } catch {
      // ignore if role is text or enum doesn't exist
    }

    try {
      await ensureJobQueueBootstrap();
    } catch (err: any) {
      console.error(
        'CRITICAL: Failed to bootstrap durable job queue & scheduler tables at start of startServer:',
        redactSecretPatterns(err?.message || String(err))
      );
    }
  }

  registerBuiltInJobHandlers();

  if (coreDbReachable) {
    try {
      const queueInit = await startJobQueueAndScheduler();
      console.log(
        `Job Queue ready (requeued=${queueInit.requeued}, exhausted=${queueInit.exhausted}, scheduler=${queueInit.schedulerEnabled ? 'on' : 'off'}, cache=${getCacheBackendMode()})`
      );
    } catch (err: any) {
      console.error(
        'Job queue startup recovery warning:',
        redactSecretPatterns(err?.message || String(err))
      );
    }
  }

  if (isUsingFallbackEncryptionSecret()) {
    const msg =
      '[SECURITY] AI_KEYS_ENCRYPTION_SECRET ist nicht gesetzt. In Produktion zwingend als Secret konfigurieren.';
    if (process.env.NODE_ENV === 'production') {
      console.error(msg);
    } else {
      console.warn(msg);
    }
  }

  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.disable('x-powered-by');

  // SEC-12a: Configure Express trust proxy (default: 1 hop behind reverse proxy; configurable via TRUST_PROXY)
  const rawTrustProxy = process.env.TRUST_PROXY?.trim();
  const trustProxySetting: boolean | number | string =
    rawTrustProxy === undefined || rawTrustProxy === ''
      ? 1
      : rawTrustProxy.toLowerCase() === 'true'
        ? true
        : rawTrustProxy.toLowerCase() === 'false'
          ? false
          : Number.isInteger(Number(rawTrustProxy))
            ? Number(rawTrustProxy)
            : rawTrustProxy;
  app.set('trust proxy', trustProxySetting);

  // HTTP Security Headers (iframe-preview compatible: intentionally omits X-Frame-Options)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (process.env.NODE_ENV === 'production') {
      res.setHeader(
        'Strict-Transport-Security',
        'max-age=31536000; includeSubDomains'
      );
    }
    next();
  });

  // CRITICAL: Register Stripe Webhook routes with express.raw BEFORE global express.json()
  // so stripe.webhooks.constructEvent receives the exact untouched raw payload bytes.
  const stripeWebhookRateLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 240,
    keyPrefix: 'stripe-webhook',
  });

  async function handleIncomingStripeWebhook(
    req: express.Request,
    res: express.Response
  ) {
    try {
      const signature = String(req.headers['stripe-signature'] ?? '');
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(
            typeof req.body === 'string' ? req.body : '',
            'utf8'
          );

      let scopedSiteId: number | undefined;
      if (req.params.siteId !== undefined) {
        const parsed = Number(req.params.siteId);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          return res.status(400).json({ error: 'Ungültige Site-ID in Webhook-URL.' });
        }
        scopedSiteId = parsed;
      }

      const result = await processStripeWebhook({
        rawBody,
        signature,
        scopedSiteId,
      });

      return res.status(200).json(result);
    } catch (error: any) {
      const statusCode =
        error instanceof StripeServiceError ? error.statusCode : 500;
      return res.status(statusCode).json({
        error: redactSecretPatterns(
          error?.message || 'Stripe-Webhook konnte nicht verarbeitet werden.'
        ),
      });
    }
  }

  app.post(
    '/api/webhooks/stripe',
    stripeWebhookRateLimiter,
    express.raw({ type: 'application/json', limit: '2mb' }),
    handleIncomingStripeWebhook
  );
  app.post(
    '/api/webhooks/stripe/:siteId',
    stripeWebhookRateLimiter,
    express.raw({ type: 'application/json', limit: '2mb' }),
    handleIncomingStripeWebhook
  );

  const websiteUploadRateLimiter = createRateLimiter({
    windowMs: 5 * 60_000,
    max: 20,
    keyPrefix: 'website-upload',
    message: 'Zu viele Website-Paket-Uploads in kurzer Zeit. Bitte warte einige Minuten.',
  });
  app.post(
    '/api/sites/:siteId/websites/:websiteRecordId/revisions/upload',
    requireAuth,
    websiteUploadRateLimiter,
    express.json({ limit: '22mb' })
  );

  app.use(express.json({ limit: '10mb' }));

  // Sliding-window rate limiters for API endpoints
  const apiGeneralLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 300,
    keyPrefix: 'api',
  });
  const uploadRateLimiter = createRateLimiter({
    windowMs: 5 * 60_000,
    max: 30,
    keyPrefix: 'upload',
    message: 'Zu viele Bilduploads in kurzer Zeit. Bitte warte einige Minuten.',
  });
  const recordWriteRateLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 120,
    keyPrefix: 'rec-write',
  });
  const apiKeyRateLimiter = createRateLimiter({
    windowMs: 5 * 60_000,
    max: 30,
    keyPrefix: 'api-keys',
  });
  const jobAndAiRateLimiter = createRateLimiter({
    windowMs: 5 * 60_000,
    max: 40,
    keyPrefix: 'jobs-ai',
  });
  const inviteRateLimiter = createRateLimiter({
    windowMs: 15 * 60_000,
    max: 20,
    keyPrefix: 'invites',
  });
  const stripeCheckoutRateLimiter = createRateLimiter({
    windowMs: 5 * 60_000,
    max: 40,
    keyPrefix: 'stripe-checkout',
    message: 'Zu viele Zahlungsanfragen in kurzer Zeit. Bitte warte einen Moment.',
  });

  // Enforce strict private, no-store on all authenticated/internal API routes by default.
  // Only explicitly anonymous /api/public/* endpoints and explicitly public assets may use public CDN caching.
  app.use('/api', (req, res, next) => {
    if (!req.path.startsWith('/public/') && req.path !== '/health') {
      applyPrivateNoStoreHeaders(res);
    }
    next();
  });

  app.use('/api', apiGeneralLimiter);

  async function invalidateSiteCacheById(
    siteId: number,
    extra?: { slug?: string | null; domain?: string | null; extraDomains?: string[] }
  ): Promise<void> {
    try {
      const [siteRow] = await db
        .select({ slug: sites.slug, domain: sites.domain })
        .from(sites)
        .where(eq(sites.id, siteId));
      const routeRows = await db
        .select({ domain: domainRoutes.domain })
        .from(domainRoutes)
        .where(eq(domainRoutes.siteId, siteId));
      const domains = [
        ...(extra?.extraDomains ?? []),
        ...routeRows.map((r) => r.domain).filter(Boolean),
      ];
      await invalidatePublicSiteCache({
        siteId,
        slug: extra?.slug ?? siteRow?.slug ?? null,
        domain: extra?.domain ?? siteRow?.domain ?? null,
        extraDomains: domains,
      });
    } catch {
      await invalidatePublicSiteCache({
        siteId,
        slug: extra?.slug ?? null,
        domain: extra?.domain ?? null,
        extraDomains: extra?.extraDomains,
      });
    }
  }

  async function resolvePublicHostRoute(hostHeader: string) {
    const normHost = hostHeader.trim().toLowerCase();
    if (!normHost) return null;

    const cached = await getCachedHostRoute(normHost);
    if (cached === 'MISS') return null;
    if (cached) return { route: cached, hit: true };

    const [matchedDomainRoute] = await db
      .select()
      .from(domainRoutes)
      .where(eq(domainRoutes.domain, normHost));
    if (matchedDomainRoute) {
      const entry = {
        siteId: matchedDomainRoute.siteId,
        slug: matchedDomainRoute.slug,
        domain: matchedDomainRoute.domain,
        source: 'domain_routes' as const,
      };
      await setCachedHostRoute(normHost, entry);
      return { route: entry, hit: false };
    }

    const [matchedSite] = await db
      .select()
      .from(sites)
      .where(eq(sites.domain, normHost));
    if (matchedSite) {
      const entry = {
        siteId: matchedSite.id,
        slug: matchedSite.slug,
        domain: matchedSite.domain,
        source: 'sites' as const,
      };
      await setCachedHostRoute(normHost, entry);
      return { route: entry, hit: false };
    }

    await setCachedHostRoute(normHost, 'MISS');
    return null;
  }

  async function loadPublicSitePayloadBySlug(
    rawSlug: string,
    options?: { bypassCache?: boolean }
  ): Promise<{ entry: CachedPublicSiteResponse; hit: boolean } | null> {
    const slug = rawSlug.trim().toLowerCase();
    if (!slug || !/^[a-z0-9-]{1,120}$/.test(slug)) return null;

    if (!options?.bypassCache) {
      const cached = await getCachedPublicSite(slug);
      if (cached) {
        return { entry: cached, hit: true };
      }
    }

    const [site] = await db.select().from(sites).where(eq(sites.slug, slug));
    if (!site) return null;

    const siteMods = await db
      .select()
      .from(modules)
      .where(
        and(
          eq(modules.siteId, site.id),
          eq(modules.frontendVisible, true),
          eq(modules.executionLayer, 'frontend')
        )
      )
      .orderBy(asc(modules.sortOrder), asc(modules.id));

    // Public storefront payload strictly excludes secrets, systemPrompt, backend modules, and private customer data
    const publicPayload = {
      site: {
        id: site.id,
        name: site.name,
        slug: site.slug,
        domain: site.domain,
        description: site.description,
        designTokens: site.designTokens,
        updatedAt: site.updatedAt,
      },
      modules: siteMods.map((m) => ({
        id: m.id,
        parentId: m.parentId,
        name: m.name,
        slug: m.slug,
        moduleType: m.moduleType,
        sortOrder: m.sortOrder,
        stateJson: {
          headline: m.stateJson?.headline ?? '',
          subtitle: m.stateJson?.subtitle ?? '',
          layoutVariant: m.stateJson?.layoutVariant ?? 'grid',
          blocks: Array.isArray(m.stateJson?.blocks)
            ? m.stateJson.blocks.map((blk: any) => ({
                id: blk?.id,
                kind: blk?.kind,
                label: blk?.label,
                value: blk?.value,
                description: blk?.description,
              }))
            : [],
          customCssVars: m.stateJson?.customCssVars,
        },
        updatedAt: m.updatedAt,
      })),
    };

    const bodyJson = JSON.stringify(publicPayload);
    const entry: CachedPublicSiteResponse = {
      siteId: site.id,
      slug: site.slug,
      etag: computePayloadEtag(bodyJson),
      bodyJson,
      cachedAt: new Date().toISOString(),
    };

    if (!options?.bypassCache) {
      await setCachedPublicSite(slug, entry);
    }

    return { entry, hit: false };
  }

  async function requireSiteSuperAdmin(
    req: AuthRequest,
    res: express.Response,
    siteId: number
  ) {
    if (!Number.isInteger(siteId) || siteId <= 0) {
      res.status(400).json({ error: 'Ungültige Site-ID.' });
      return null;
    }
    const access = await resolveSiteAccess(
      siteId,
      req.dbUserId!,
      req.user?.email ?? ''
    );
    if (!access) {
      res.status(404).json({ error: 'Website nicht gefunden.' });
      return null;
    }
    if (!access.isSuperAdmin) {
      res.status(403).json({
        error:
          'Keine Berechtigung. Diese Aktion ist nur für Site-Owner / super_admin erlaubt.',
      });
      return null;
    }
    return access;
  }

  app.get('/api/health', (req, res) => {
    applyPrivateNoStoreHeaders(res);
    const verifyNonce =
      typeof req.query.verify === 'string' &&
      /^[a-fA-F0-9]{16,64}$/.test(req.query.verify.trim())
        ? req.query.verify.trim()
        : null;
    if (verifyNonce) {
      const verifySignature = computeHealthChallengeSignature(verifyNonce);
      res.setHeader('X-Frozen-Core-Verify', verifySignature);
      return res.json({
        status: 'ok',
        service: 'frozen-core',
        verifySignature,
      });
    }
    res.json({ status: 'ok', service: 'frozen-core' });
  });

  // ==========================================================================
  // SUPABASE AUTH API (GoTrue or direct Supabase PostgreSQL credentials)
  // ==========================================================================
  app.get('/api/auth/config', async (_req, res) => {
    applyPrivateNoStoreHeaders(res);
    const provider = resolveSupabaseAuthMode();
    const hasUsers = await hasAnyRegisteredCredentials();
    res.json({ provider, hasUsers });
  });

  app.post('/api/auth/login', async (req, res) => {
    applyPrivateNoStoreHeaders(res);
    try {
      const email = normalizeAuthEmail(req.body?.email);
      const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
      if (
        !checkAuthRateLimit(`login:ip:${ip}`) ||
        (email && !checkAuthRateLimit(`login:email:${email}`))
      ) {
        return res.status(429).json({
          error: 'Zu viele Anmeldeversuche. Bitte in einigen Minuten erneut versuchen.',
        });
      }
      const result = await loginWithEmailAndPassword(
        req.body?.email,
        req.body?.password
      );
      return res.json(result);
    } catch (err: any) {
      if (err instanceof AuthServiceError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      console.error('Supabase auth login error:', err);
      return res
        .status(500)
        .json({ error: 'Anmeldung fehlgeschlagen. Bitte später erneut versuchen.' });
    }
  });

  app.post('/api/auth/register', async (req, res) => {
    applyPrivateNoStoreHeaders(res);
    try {
      const email = normalizeAuthEmail(req.body?.email);
      const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
      if (
        !checkAuthRateLimit(`register:ip:${ip}`) ||
        (email && !checkAuthRateLimit(`register:email:${email}`))
      ) {
        return res.status(429).json({
          error: 'Zu viele Registrierungsversuche. Bitte in einigen Minuten erneut versuchen.',
        });
      }
      const result = await registerWithEmailAndPassword(
        req.body?.email,
        req.body?.password
      );
      return res.status(201).json(result);
    } catch (err: any) {
      if (err instanceof AuthServiceError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      console.error('Supabase auth register error:', err);
      return res
        .status(500)
        .json({ error: 'Registrierung fehlgeschlagen. Bitte später erneut versuchen.' });
    }
  });

  app.get('/api/auth/me', requireAuth, (req: AuthRequest, res) => {
    applyPrivateNoStoreHeaders(res);
    res.json({
      user: {
        uid: req.user?.uid ?? '',
        email: req.user?.email ?? '',
        id: req.dbUserId ?? null,
        role: req.dbUserRole ?? 'user',
      },
    });
  });

  // ==========================================================================
  // PUBLIC STOREFRONT & HOST-ROUTING CACHED API (Anonymous CDN-safe only)
  // ==========================================================================
  async function handlePublicSiteResolve(
    req: express.Request,
    res: express.Response
  ) {
    try {
      const authenticated = isRequestAuthenticated(req);
      const rawSlug =
        typeof req.params.slug === 'string'
          ? req.params.slug.trim().toLowerCase()
          : typeof req.query.site === 'string'
            ? req.query.site.trim().toLowerCase()
            : '';
      let slug = /^[a-z0-9-]{1,120}$/.test(rawSlug) ? rawSlug : '';

      if (!slug) {
        const rawHostHeader = String(req.hostname || '').trim().toLowerCase();
        const hostHeader = normalizePublicHostname(rawHostHeader);
        if (
          hostHeader &&
          hostHeader !== 'localhost' &&
          hostHeader !== '127.0.0.1' &&
          !hostHeader.endsWith('.run.app')
        ) {
          const resolvedHost = await resolvePublicHostRoute(hostHeader);
          if (resolvedHost) {
            slug = resolvedHost.route.slug;
          }
        }
      }

      if (!slug) {
        applyPrivateNoStoreHeaders(res);
        return res.status(404).json({ error: 'Öffentliche Website nicht gefunden.' });
      }

      const loaded = await loadPublicSitePayloadBySlug(slug, {
        bypassCache: authenticated,
      });
      if (!loaded) {
        applyPrivateNoStoreHeaders(res);
        return res.status(404).json({ error: 'Öffentliche Website nicht gefunden.' });
      }

      if (authenticated) {
        // Authenticated requests must NEVER receive public CDN cache headers
        applyPrivateNoStoreHeaders(res);
        res.setHeader('X-Cache', 'BYPASS');
        res.type('application/json').send(loaded.entry.bodyJson);
        return;
      }

      applyPublicCdnHeaders(res, loaded.entry.etag);
      res.setHeader('X-Cache', loaded.hit ? 'HIT' : 'MISS');

      if (matchesIfNoneMatch(req, loaded.entry.etag)) {
        return res.status(304).end();
      }

      res.type('application/json').send(loaded.entry.bodyJson);
    } catch {
      applyPrivateNoStoreHeaders(res);
      res.status(500).json({ error: 'Öffentliche Website konnte nicht geladen werden.' });
    }
  }

  app.get('/api/public/sites/:slug', handlePublicSiteResolve);
  app.get('/api/public/resolve', handlePublicSiteResolve);

  // Host-routing middleware (cached via TTL/LRU + optional Redis)
  app.use(async (req, res, next) => {
    if (
      req.path.startsWith('/api') ||
      req.path.startsWith('/assets') ||
      req.path.includes('.')
    ) {
      return next();
    }
    const authenticated = isRequestAuthenticated(req);
    const querySiteSlug =
      typeof req.query?.site === 'string' ? req.query.site.trim().toLowerCase() : '';

    if (querySiteSlug && /^[a-z0-9-]{1,120}$/.test(querySiteSlug)) {
      const loaded = await loadPublicSitePayloadBySlug(querySiteSlug, {
        bypassCache: authenticated,
      });
      if (loaded) {
        if (authenticated) {
          applyPrivateNoStoreHeaders(res);
        } else {
          applyPublicCdnHeaders(res, loaded.entry.etag);
          res.setHeader('X-Cache', loaded.hit ? 'HIT' : 'MISS');
          if (matchesIfNoneMatch(req, loaded.entry.etag)) {
            return res.status(304).end();
          }
        }
      }
      return next();
    }

    const rawHostHeader = String(req.get('host') || '').split(':')[0].toLowerCase();
    const hostHeader = normalizePublicHostname(rawHostHeader);
    if (
      hostHeader &&
      hostHeader !== 'localhost' &&
      hostHeader !== '127.0.0.1' &&
      !hostHeader.endsWith('.run.app')
    ) {
      const resolved = await resolvePublicHostRoute(hostHeader);
      if (resolved) {
        req.url =
          `/site/${resolved.route.slug}` + (req.url === '/' ? '' : req.url);
      }
    }
    next();
  });

  app.get(['/site/:slug', '/site/:slug/*'], async (req, res, next) => {
    const rawSlug = String(req.params.slug ?? '').trim().toLowerCase();
    if (!/^[a-z0-9-]{1,120}$/.test(rawSlug)) {
      applyPrivateNoStoreHeaders(res);
      return res.status(404).send('Website nicht gefunden.');
    }
    const slug = rawSlug;
    const authenticated = isRequestAuthenticated(req);
    const loaded = await loadPublicSitePayloadBySlug(slug, {
      bypassCache: authenticated,
    });
    if (!loaded) {
      applyPrivateNoStoreHeaders(res);
      return res.status(404).send('Website nicht gefunden.');
    }

    if (authenticated) {
      applyPrivateNoStoreHeaders(res);
    } else {
      applyPublicCdnHeaders(res, loaded.entry.etag);
      res.setHeader('X-Cache', loaded.hit ? 'HIT' : 'MISS');
      if (matchesIfNoneMatch(req, loaded.entry.etag)) {
        return res.status(304).end();
      }
    }

    if (process.env.NODE_ENV === 'production') {
      const distDir = path.resolve(process.cwd(), 'dist');
      return res.sendFile(path.join(distDir, 'index.html'));
    } else {
      return next();
    }
  });

  app.get('/api/providers', requireAuth, async (req: AuthRequest, res) => {
    try {
      const rawSiteId = req.query.siteId ? Number(req.query.siteId) : undefined;
      if (rawSiteId !== undefined) {
        if (!Number.isInteger(rawSiteId) || rawSiteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Site-ID.' });
        }
        const access = await resolveSiteAccess(
          rawSiteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(403).json({ error: 'Kein Zugriff.' });
        }
        if (!access.isSuperAdmin) {
          return res.json({
            gemini: false,
            openai: false,
            anthropic: false,
            openrouter: false,
            sources: {
              gemini: 'none',
              openai: 'none',
              anthropic: 'none',
              openrouter: 'none',
            },
          });
        }
      } else if (!isPrimaryOwnerEmail(req.user?.email)) {
        return res.status(403).json({
          error: 'Kein Zugriff auf globale Provider-Informationen.',
        });
      }
      const availability = await getProviderAvailability(rawSiteId);
      res.json(availability);
    } catch {
      res.status(500).json({ error: 'Provider-Status konnte nicht geladen werden.' });
    }
  });

  // ==========================================================================
  // CENTRAL AI API KEYS MANAGEMENT ENDPOINTS (Encrypted, Strict RBAC)
  // ==========================================================================
  async function handleListApiKeys(req: AuthRequest, res: express.Response) {
    try {
      const siteId = req.params.siteId
        ? Number(req.params.siteId)
        : req.query.siteId
          ? Number(req.query.siteId)
          : undefined;
      if (siteId !== undefined && (!Number.isInteger(siteId) || siteId <= 0)) {
        return res.status(400).json({ error: 'Ungültige Site-ID.' });
      }

      const canManage = await checkUserCanManageKeys(
        req.dbUserId!,
        req.user?.email ?? '',
        siteId
      );
      if (!canManage) {
        return res.status(403).json({
          error:
            'Kein Zugriff. API-Keys dürfen nur von Site-Owner und super_admin verwaltet werden.',
        });
      }

      const buildScopeWhere = () => {
        if (siteId) {
          return or(
            eq(aiProviderKeys.siteId, siteId),
            and(
              sql`${aiProviderKeys.siteId} IS NULL`,
              eq(aiProviderKeys.ownerUserId, req.dbUserId!)
            )
          );
        }
        return eq(aiProviderKeys.ownerUserId, req.dbUserId!);
      };

      let keys: any[] = [];
      try {
        keys = await db
          .select()
          .from(aiProviderKeys)
          .where(buildScopeWhere())
          .orderBy(desc(aiProviderKeys.createdAt));
      } catch (dbErr: any) {
        console.error(
          'Diagnostic error query ai_provider_keys (retrying after ensure):',
          dbErr?.code
        );
        await ensureAiProviderKeysTable();
        keys = await db
          .select()
          .from(aiProviderKeys)
          .where(buildScopeWhere())
          .orderBy(desc(aiProviderKeys.createdAt));
      }

      const isOwnerOrSuperAdmin = await checkUserIsSuperAdminOrOwner(
        req.dbUserId!,
        req.user?.email ?? '',
        siteId
      );

      const visibleKeys = isOwnerOrSuperAdmin
        ? keys
        : keys.filter((k) => !isStripeProviderSlug(String(k.providerSlug ?? '')));

      const sanitized = visibleKeys.map((k) => ({
        id: k.id,
        siteId: k.siteId,
        providerSlug: k.providerSlug,
        label: k.label,
        keyPreview: k.keyPreview,
        baseUrl: k.baseUrl,
        defaultModel: k.defaultModel,
        isDefault: k.isDefault,
        active: k.active,
        createdAt: k.createdAt,
        updatedAt: k.updatedAt,
      }));
      res.json(sanitized);
    } catch {
      res.status(500).json({ error: 'Fehler beim Laden der API-Keys.' });
    }
  }

  async function handleCreateApiKey(req: AuthRequest, res: express.Response) {
    try {
      const siteId = req.params.siteId
        ? Number(req.params.siteId)
        : req.body?.siteId
          ? Number(req.body.siteId)
          : undefined;
      if (siteId !== undefined && (!Number.isInteger(siteId) || siteId <= 0)) {
        return res.status(400).json({ error: 'Ungültige Site-ID.' });
      }

      const canManage = await checkUserCanManageKeys(
        req.dbUserId!,
        req.user?.email ?? '',
        siteId
      );
      if (!canManage) {
        return res.status(403).json({
          error:
            'Keine Berechtigung. API-Keys dürfen nur von Site-Owner und super_admin verwaltet werden.',
        });
      }

      const providerSlug = String(req.body?.providerSlug ?? '')
        .toLowerCase()
        .trim()
        .slice(0, 60);
      const apiKey = String(req.body?.apiKey ?? '').trim();
      const label = String(req.body?.label ?? '').trim().slice(0, 120);
      let baseUrl = String(req.body?.baseUrl ?? '').trim();
      const defaultModel = String(req.body?.defaultModel ?? '')
        .trim()
        .slice(0, 120);
      const isDefault = Boolean(req.body?.isDefault);
      const active = req.body?.active !== undefined ? Boolean(req.body?.active) : true;

      if (!providerSlug || !apiKey) {
        return res
          .status(400)
          .json({ error: 'Provider-Slug und API-Key sind erforderlich.' });
      }

      if (isStripeProviderSlug(providerSlug)) {
        const isSuperAdminOrOwner = await checkUserIsSuperAdminOrOwner(
          req.dbUserId!,
          req.user?.email ?? '',
          siteId
        );
        if (!isSuperAdminOrOwner) {
          return res.status(403).json({
            error:
              'Stripe-Einstellungen und Schlüssel sind strikt nur für Site-Owner und super_admin erlaubt.',
          });
        }
        if (
          providerSlug === 'stripe_secret' &&
          !/^(?:sk|rk)_(?:test|live)_/.test(apiKey)
        ) {
          return res.status(400).json({
            error:
              'Ungültiger Stripe Secret Key. Erwartetes Format: sk_test_... oder sk_live_... (bzw. rk_test_/rk_live_).',
          });
        }
        if (providerSlug === 'stripe_webhook' && !apiKey.startsWith('whsec_')) {
          return res.status(400).json({
            error:
              'Ungültiges Stripe Webhook-Secret. Erwartetes Format: whsec_...',
          });
        }
      }

      if (baseUrl) {
        if (providerSlug !== 'custom') {
          return res.status(400).json({
            error:
              'Eine benutzerdefinierte Base-URL ist ausschließlich für providerSlug === "custom" erlaubt.',
          });
        }
        try {
          const validated = await assertSafeExternalUrl(baseUrl, {
            resolveDns: true,
          });
          baseUrl = validated.url.toString();
        } catch (urlErr: any) {
          return res.status(400).json({
            error: `Ungültige Base-URL: ${urlErr?.message || 'Nur öffentliche https://-URLs erlaubt.'}`,
          });
        }
      }

      if (isDefault) {
        try {
          await db
            .update(aiProviderKeys)
            .set({ isDefault: false })
            .where(
              siteId
                ? and(
                    eq(aiProviderKeys.siteId, siteId),
                    eq(aiProviderKeys.providerSlug, providerSlug)
                  )
                : and(
                    sql`${aiProviderKeys.siteId} IS NULL`,
                    eq(aiProviderKeys.ownerUserId, req.dbUserId!),
                    eq(aiProviderKeys.providerSlug, providerSlug)
                  )
            );
        } catch {
          await ensureAiProviderKeysTable();
        }
      }

      const encryptedApiKey = encryptApiKey(apiKey);
      const keyPreview = makeKeyPreview(apiKey);

      let created: any;
      try {
        const resArr = await db
          .insert(aiProviderKeys)
          .values({
            siteId: siteId ?? null,
            ownerUserId: req.dbUserId!,
            providerSlug,
            label: label || providerSlug,
            encryptedApiKey,
            keyPreview,
            baseUrl,
            defaultModel,
            isDefault,
            active,
          })
          .returning();
        created = resArr[0];
      } catch {
        await ensureAiProviderKeysTable();
        const resArr = await db
          .insert(aiProviderKeys)
          .values({
            siteId: siteId ?? null,
            ownerUserId: req.dbUserId!,
            providerSlug,
            label: label || providerSlug,
            encryptedApiKey,
            keyPreview,
            baseUrl,
            defaultModel,
            isDefault,
            active,
          })
          .returning();
        created = resArr[0];
      }

      res.status(201).json({
        id: created.id,
        siteId: created.siteId,
        providerSlug: created.providerSlug,
        label: created.label,
        keyPreview: created.keyPreview,
        baseUrl: created.baseUrl,
        defaultModel: created.defaultModel,
        isDefault: created.isDefault,
        active: created.active,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      });
    } catch (error: any) {
      res.status(500).json({
        error: redactSecretPatterns(
          error?.message || 'API-Key konnte nicht gespeichert werden.'
        ),
      });
    }
  }

  app.get('/api/settings/api-keys', requireAuth, apiKeyRateLimiter, handleListApiKeys);
  app.get('/api/sites/:siteId/settings/api-keys', requireAuth, apiKeyRateLimiter, handleListApiKeys);

  app.post('/api/settings/api-keys', requireAuth, apiKeyRateLimiter, handleCreateApiKey);
  app.post('/api/sites/:siteId/settings/api-keys', requireAuth, apiKeyRateLimiter, handleCreateApiKey);

  app.patch(
    '/api/settings/api-keys/:id',
    requireAuth,
    apiKeyRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const keyId = Number(req.params.id);
        if (!Number.isInteger(keyId) || keyId <= 0) {
          return res.status(400).json({ error: 'Ungültige Key-ID.' });
        }
        const [existing] = await db
          .select()
          .from(aiProviderKeys)
          .where(eq(aiProviderKeys.id, keyId));
        if (!existing) {
          return res.status(404).json({ error: 'API-Key nicht gefunden.' });
        }
        const canAccess = await canAccessApiKeyRecord(
          req.dbUserId!,
          req.user?.email ?? '',
          existing
        );
        if (!canAccess) {
          return res.status(403).json({ error: 'Keine Berechtigung.' });
        }

        const patch: Record<string, unknown> = { updatedAt: new Date() };
        const hasNewApiKey =
          typeof req.body?.apiKey === 'string' &&
          req.body.apiKey.trim().length > 0;
        const incomingProviderSlug =
          typeof req.body?.providerSlug === 'string'
            ? req.body.providerSlug.toLowerCase().trim().slice(0, 60)
            : undefined;
        const providerSlugChanged =
          incomingProviderSlug !== undefined &&
          incomingProviderSlug !== existing.providerSlug.toLowerCase();
        const incomingBaseUrl =
          typeof req.body?.baseUrl === 'string'
            ? req.body.baseUrl.trim()
            : undefined;
        const baseUrlChanged =
          incomingBaseUrl !== undefined &&
          incomingBaseUrl !== (existing.baseUrl ?? '').trim();

        // SEC-01b: Any change to baseUrl or providerSlug MUST supply a new non-empty apiKey
        if ((providerSlugChanged || baseUrlChanged) && !hasNewApiKey) {
          return res.status(400).json({
            error:
              'Jede Änderung an baseUrl oder providerSlug erfordert zwingend die Übermittlung eines neuen, nicht-leeren apiKey im selben Request.',
          });
        }

        const effectiveProviderSlug = providerSlugChanged
          ? incomingProviderSlug!
          : existing.providerSlug.toLowerCase();

        if (providerSlugChanged) {
          if (!effectiveProviderSlug) {
            return res.status(400).json({ error: 'Ungültiger Provider-Slug.' });
          }
          patch.providerSlug = effectiveProviderSlug;
          if (effectiveProviderSlug !== 'custom' && incomingBaseUrl === undefined) {
            patch.baseUrl = '';
          }
        }

        if (typeof req.body?.label === 'string') {
          patch.label = req.body.label.trim().slice(0, 120);
        }
        if (incomingBaseUrl !== undefined) {
          if (incomingBaseUrl) {
            if (effectiveProviderSlug !== 'custom') {
              return res.status(400).json({
                error:
                  'Eine benutzerdefinierte Base-URL ist ausschließlich für providerSlug === "custom" erlaubt.',
              });
            }
            try {
              const validated = await assertSafeExternalUrl(incomingBaseUrl, {
                resolveDns: true,
              });
              patch.baseUrl = validated.url.toString();
            } catch (urlErr: any) {
              return res.status(400).json({
                error: `Ungültige Base-URL: ${urlErr?.message || 'Nur öffentliche https://-URLs erlaubt.'}`,
              });
            }
          } else {
            patch.baseUrl = '';
          }
        }
        if (typeof req.body?.defaultModel === 'string') {
          patch.defaultModel = req.body.defaultModel.trim().slice(0, 120);
        }
        if (typeof req.body?.active === 'boolean') patch.active = req.body.active;
        if (typeof req.body?.isDefault === 'boolean') {
          patch.isDefault = req.body.isDefault;
          if (req.body.isDefault) {
            await db
              .update(aiProviderKeys)
              .set({ isDefault: false })
              .where(
                existing.siteId
                  ? and(
                      eq(aiProviderKeys.siteId, existing.siteId),
                      eq(aiProviderKeys.providerSlug, effectiveProviderSlug)
                    )
                  : and(
                      sql`${aiProviderKeys.siteId} IS NULL`,
                      eq(aiProviderKeys.ownerUserId, req.dbUserId!),
                      eq(aiProviderKeys.providerSlug, effectiveProviderSlug)
                    )
              );
          }
        }
        if (hasNewApiKey) {
          const newKey = req.body.apiKey.trim();
          if (
            effectiveProviderSlug === 'stripe_secret' &&
            !/^(?:sk|rk)_(?:test|live)_/.test(newKey)
          ) {
            return res.status(400).json({
              error:
                'Ungültiger Stripe Secret Key. Erwartetes Format: sk_test_... oder sk_live_...',
            });
          }
          if (
            effectiveProviderSlug === 'stripe_webhook' &&
            !newKey.startsWith('whsec_')
          ) {
            return res.status(400).json({
              error:
                'Ungültiges Stripe Webhook-Secret. Erwartetes Format: whsec_...',
            });
          }
          patch.encryptedApiKey = encryptApiKey(newKey);
          patch.keyPreview = makeKeyPreview(newKey);
        }

        const [updated] = await db
          .update(aiProviderKeys)
          .set(patch)
          .where(eq(aiProviderKeys.id, keyId))
          .returning();
        res.json({
          id: updated.id,
          siteId: updated.siteId,
          providerSlug: updated.providerSlug,
          label: updated.label,
          keyPreview: updated.keyPreview,
          baseUrl: updated.baseUrl,
          defaultModel: updated.defaultModel,
          isDefault: updated.isDefault,
          active: updated.active,
          createdAt: updated.createdAt,
          updatedAt: updated.updatedAt,
        });
      } catch (error: any) {
        res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Aktualisierung fehlgeschlagen.'
          ),
        });
      }
    }
  );

  app.delete(
    '/api/settings/api-keys/:id',
    requireAuth,
    apiKeyRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const keyId = Number(req.params.id);
        if (!Number.isInteger(keyId) || keyId <= 0) {
          return res.status(400).json({ error: 'Ungültige Key-ID.' });
        }
        const [existing] = await db
          .select()
          .from(aiProviderKeys)
          .where(eq(aiProviderKeys.id, keyId));
        if (!existing) {
          return res.status(404).json({ error: 'API-Key nicht gefunden.' });
        }
        const canAccess = await canAccessApiKeyRecord(
          req.dbUserId!,
          req.user?.email ?? '',
          existing
        );
        if (!canAccess) {
          return res.status(403).json({ error: 'Keine Berechtigung.' });
        }

        await db.delete(aiProviderKeys).where(eq(aiProviderKeys.id, keyId));
        res.json({ deleted: true });
      } catch {
        res.status(500).json({ error: 'Löschen fehlgeschlagen.' });
      }
    }
  );

  app.post(
    '/api/settings/api-keys/:id/test',
    requireAuth,
    apiKeyRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const keyId = Number(req.params.id);
        if (!Number.isInteger(keyId) || keyId <= 0) {
          return res.status(400).json({ error: 'Ungültige Key-ID.' });
        }
        const [keyRow] = await db
          .select()
          .from(aiProviderKeys)
          .where(eq(aiProviderKeys.id, keyId));
        if (!keyRow) {
          return res.status(404).json({ error: 'API-Key nicht gefunden.' });
        }
        const canAccess = await canAccessApiKeyRecord(
          req.dbUserId!,
          req.user?.email ?? '',
          keyRow
        );
        if (!canAccess) {
          return res.status(403).json({ error: 'Keine Berechtigung.' });
        }

        const plaintext = decryptApiKey(keyRow.encryptedApiKey);
        const provider = keyRow.providerSlug.toLowerCase();
        let success = false;
        let message = 'Verbindung erfolgreich.';

        if (provider === 'gemini') {
          const ai = new (await import('@google/genai')).GoogleGenAI({
            apiKey: plaintext,
          });
          await ai.models.generateContent({
            model: keyRow.defaultModel || 'gemini-2.5-flash',
            contents: 'Ping',
          });
          success = true;
        } else if (provider === 'openai' || provider === 'openrouter') {
          // SEC-01c: Strictly pin official endpoints for standard providers (ignore stored baseUrl)
          const endpoint =
            provider === 'openai'
              ? PINNED_PROVIDER_ENDPOINTS.openai.models
              : PINNED_PROVIDER_ENDPOINTS.openrouter.models;
          const { url, hostname, pinnedIp } = await assertSafeExternalUrl(
            endpoint,
            { resolveDns: true }
          );
          const resp = await pinnedHttpsRequest({
            hostname,
            pinnedIp: pinnedIp!,
            path: `${url.pathname}${url.search}`,
            method: 'GET',
            headers: { Authorization: `Bearer ${plaintext}` },
            timeoutMs: 6000,
            rejectOnRedirect: true,
          });
          if (resp.statusCode >= 200 && resp.statusCode < 300) {
            success = true;
          } else {
            throw new Error(`Provider-Verbindungstest fehlgeschlagen (HTTP ${resp.statusCode}).`);
          }
        } else if (provider === 'anthropic') {
          const { url, hostname, pinnedIp } = await assertSafeExternalUrl(
            PINNED_PROVIDER_ENDPOINTS.anthropic.messages,
            { resolveDns: true }
          );
          const resp = await pinnedHttpsRequest({
            hostname,
            pinnedIp: pinnedIp!,
            path: `${url.pathname}${url.search}`,
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': plaintext,
              'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify({
              model: keyRow.defaultModel || 'claude-3-5-sonnet-20241022',
              max_tokens: 10,
              messages: [{ role: 'user', content: 'Ping' }],
            }),
            timeoutMs: 6000,
            rejectOnRedirect: true,
          });
          if (
            (resp.statusCode >= 200 && resp.statusCode < 300) ||
            resp.statusCode === 400
          ) {
            success = true;
          } else {
            throw new Error(`Provider-Verbindungstest fehlgeschlagen (HTTP ${resp.statusCode}).`);
          }
        } else if (provider === 'stripe_secret') {
          const stripeTest = await testStripeSecretKey(plaintext);
          success = stripeTest.success;
          message = stripeTest.message;
        } else if (provider === 'stripe_webhook') {
          if (plaintext.startsWith('whsec_') && plaintext.length >= 20) {
            success = true;
            message =
              'Webhook-Secret-Format ist gültig (whsec_...) und verschlüsselt im Backend aktiv.';
          } else {
            throw new Error(
              'Ungültiges Webhook-Secret-Format (muss mit whsec_ beginnen).'
            );
          }
        } else if (provider === 'custom') {
          const endpoint = keyRow.baseUrl
            ? `${keyRow.baseUrl.replace(/\/$/, '')}/models`
            : null;
          if (endpoint) {
            const { url, hostname, pinnedIp } = await assertSafeExternalUrl(
              endpoint,
              { resolveDns: true }
            );
            const resp = await pinnedHttpsRequest({
              hostname,
              pinnedIp: pinnedIp!,
              path: `${url.pathname}${url.search}`,
              method: 'GET',
              headers: { Authorization: `Bearer ${plaintext}` },
              timeoutMs: 6000,
              rejectOnRedirect: true,
            });
            if (resp.statusCode >= 200 && resp.statusCode < 300) {
              success = true;
            } else {
              throw new Error(`Provider-Verbindungstest fehlgeschlagen (HTTP ${resp.statusCode}).`);
            }
          } else {
            success = true;
            message = 'Key gespeichert.';
          }
        } else {
          success = true;
          message = 'Key gespeichert.';
        }

        res.json({ success, message });
      } catch (error: any) {
        res.status(400).json({
          success: false,
          error: redactSecretPatterns(
            error?.message || 'Verbindungstest fehlgeschlagen.'
          ),
        });
      }
    }
  );

  // ==========================================================================
  // STRIPE SEPA SETTINGS STATUS & CHECKOUT ENDPOINTS (Strict RBAC)
  // ==========================================================================
  async function handleGetStripeSettingsStatus(
    req: AuthRequest,
    res: express.Response
  ) {
    try {
      const siteId = req.params.siteId
        ? Number(req.params.siteId)
        : req.query.siteId
          ? Number(req.query.siteId)
          : undefined;
      if (siteId !== undefined && (!Number.isInteger(siteId) || siteId <= 0)) {
        return res.status(400).json({ error: 'Ungültige Site-ID.' });
      }

      const isSuperAdminOrOwner = await checkUserIsSuperAdminOrOwner(
        req.dbUserId!,
        req.user?.email ?? '',
        siteId
      );
      if (!isSuperAdminOrOwner) {
        return res.status(403).json({
          error:
            'Kein Zugriff auf Stripe-Einstellungen. Nur Site-Owner und super_admin erlaubt.',
        });
      }

      const scopeWhere = siteId
        ? or(
            eq(aiProviderKeys.siteId, siteId),
            and(
              sql`${aiProviderKeys.siteId} IS NULL`,
              eq(aiProviderKeys.ownerUserId, req.dbUserId!)
            )
          )
        : eq(aiProviderKeys.ownerUserId, req.dbUserId!);

      const allStripeRows = await db
        .select()
        .from(aiProviderKeys)
        .where(
          and(
            or(
              eq(aiProviderKeys.providerSlug, 'stripe_secret'),
              eq(aiProviderKeys.providerSlug, 'stripe_webhook')
            ),
            scopeWhere
          )
        )
        .orderBy(desc(aiProviderKeys.updatedAt));

      const status = await getStripeStatusSummary(
        siteId,
        siteId ? undefined : req.dbUserId!
      );

      res.json({
        ...status,
        keys: allStripeRows.map((k) => ({
          id: k.id,
          siteId: k.siteId,
          providerSlug: k.providerSlug,
          label: k.label,
          keyPreview: k.keyPreview,
          isDefault: k.isDefault,
          active: k.active,
          createdAt: k.createdAt,
          updatedAt: k.updatedAt,
        })),
      });
    } catch (error: any) {
      res.status(500).json({
        error: redactSecretPatterns(
          error?.message || 'Stripe-Status konnte nicht geladen werden.'
        ),
      });
    }
  }

  app.get(
    '/api/settings/stripe/status',
    requireAuth,
    apiKeyRateLimiter,
    handleGetStripeSettingsStatus
  );
  app.get(
    '/api/sites/:siteId/settings/stripe/status',
    requireAuth,
    apiKeyRateLimiter,
    handleGetStripeSettingsStatus
  );

  // ==========================================================================
  // OBJECT-STORAGE READ-ONLY STATUS ENDPOINT (Site-Owner / super_admin only)
  // ==========================================================================
  async function handleGetObjectStorageStatus(
    req: AuthRequest,
    res: express.Response
  ) {
    try {
      const siteId = req.params.siteId
        ? Number(req.params.siteId)
        : req.query.siteId
          ? Number(req.query.siteId)
          : undefined;
      if (siteId !== undefined && (!Number.isInteger(siteId) || siteId <= 0)) {
        return res.status(400).json({ error: 'Ungültige Site-ID.' });
      }

      const isSuperAdminOrOwner = await checkUserIsSuperAdminOrOwner(
        req.dbUserId!,
        req.user?.email ?? '',
        siteId
      );
      if (!isSuperAdminOrOwner) {
        return res.status(403).json({
          error:
            'Kein Zugriff auf Speicher-Einstellungen. Nur Site-Owner und super_admin erlaubt.',
        });
      }

      const status = await getObjectStorageStatus();
      res.json(status);
    } catch (error: any) {
      res.status(500).json({
        error: redactSecretPatterns(
          error?.message || 'Storage-Status konnte nicht geladen werden.'
        ),
      });
    }
  }

  app.get(
    '/api/settings/storage/status',
    requireAuth,
    apiKeyRateLimiter,
    handleGetObjectStorageStatus
  );
  app.get(
    '/api/sites/:siteId/settings/storage/status',
    requireAuth,
    apiKeyRateLimiter,
    handleGetObjectStorageStatus
  );

  // ==========================================================================
  // CLOUDFLARE FOR SAAS & RUNTIME READ-ONLY STATUS (Site-Owner / super_admin only)
  // ==========================================================================
  async function handleGetCloudflareSettingsStatus(
    req: AuthRequest,
    res: express.Response
  ) {
    try {
      const siteId = req.params.siteId
        ? Number(req.params.siteId)
        : req.query.siteId
          ? Number(req.query.siteId)
          : undefined;
      if (siteId !== undefined && (!Number.isInteger(siteId) || siteId <= 0)) {
        return res.status(400).json({ error: 'Ungültige Site-ID.' });
      }

      const isSuperAdminOrOwner = await checkUserIsSuperAdminOrOwner(
        req.dbUserId!,
        req.user?.email ?? '',
        siteId
      );
      if (!isSuperAdminOrOwner) {
        return res.status(403).json({
          error:
            'Kein Zugriff auf Domain-/SSL-Einstellungen. Nur Site-Owner und super_admin erlaubt.',
        });
      }

      res.json({
        ...getCloudflareDomainsStatus(),
        cacheBackend: getCacheBackendMode(),
        schedulerEnabled: isJobSchedulerEnabled(),
      });
    } catch (error: any) {
      res.status(500).json({
        error: redactSecretPatterns(
          error?.message || 'Cloudflare-Status konnte nicht geladen werden.'
        ),
      });
    }
  }

  app.get(
    '/api/settings/cloudflare/status',
    requireAuth,
    apiKeyRateLimiter,
    handleGetCloudflareSettingsStatus
  );
  app.get(
    '/api/sites/:siteId/settings/cloudflare/status',
    requireAuth,
    apiKeyRateLimiter,
    handleGetCloudflareSettingsStatus
  );

  app.post(
    '/api/sites/:siteId/payments/stripe/checkout',
    requireAuth,
    stripeCheckoutRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const moduleId = Number(req.body?.moduleId);
        const recordId = Number(req.body?.recordId);

        if (
          !Number.isInteger(siteId) ||
          siteId <= 0 ||
          !Number.isInteger(moduleId) ||
          moduleId <= 0 ||
          !Number.isInteger(recordId) ||
          recordId <= 0
        ) {
          return res.status(400).json({
            error: 'Gültige siteId, moduleId und recordId sind erforderlich.',
          });
        }

        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }

        // Strict role & module permission check:
        // Site-Owner / super_admin: unrestricted.
        // customer: own record only (existing fail-closed isolation).
        // employee roles: requires canWriteRecords AND module permission -> otherwise HTTP 403.
        if (
          !access.isSuperAdmin &&
          access.role !== 'customer' &&
          !canWriteSiteRecords(access)
        ) {
          return res.status(403).json({
            error: `Keine Berechtigung für SEPA-Checkout (Rolle "${access.role}" blockiert).`,
          });
        }

        if (!access.isSuperAdmin && access.role !== 'customer') {
          const [mod] = await db
            .select()
            .from(modules)
            .where(and(eq(modules.id, moduleId), eq(modules.siteId, siteId)));
          if (!mod) {
            return res.status(404).json({ error: 'Modul nicht gefunden.' });
          }
          if (!isModuleAllowedForEmployee(access, mod)) {
            return res.status(403).json({
              error: 'Kein Zugriff auf dieses Zahlungsmodul.',
            });
          }
          const boundColName = mod.stateJson?.boundCollection;
          if (!boundColName) {
            return res.status(403).json({
              error: 'Kein Zugriff auf diese Collection.',
            });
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
            return res.status(404).json({ error: 'Collection nicht gefunden.' });
          }
          const colAllowed = await checkEmployeeCollectionAccess(
            siteId,
            access,
            col.id
          );
          if (!colAllowed) {
            return res.status(403).json({
              error: 'Kein Zugriff auf diese Collection.',
            });
          }
        }

        if (access.role === 'customer') {
          const [mod] = await db
            .select()
            .from(modules)
            .where(and(eq(modules.id, moduleId), eq(modules.siteId, siteId)));
          if (
            !mod ||
            !mod.frontendVisible ||
            mod.stateJson?.stripeConfig?.enabled !== true
          ) {
            return res.status(403).json({
              error: 'Kein Zugriff auf dieses Zahlungsmodul.',
            });
          }
          const boundColName = mod.stateJson?.boundCollection;
          if (!boundColName) {
            return res.status(403).json({
              error: 'Kein Zugriff auf diese Collection.',
            });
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
            return res.status(404).json({ error: 'Collection nicht gefunden.' });
          }

          const customerErr = await checkCustomerRecordAccess(
            siteId,
            access,
            col.id,
            undefined,
            recordId,
            'checkout'
          );
          if (customerErr) {
            return res.status(403).json({ error: customerErr });
          }
        }

        // SEC-03: Determine trusted allowedOrigin strictly from canonical server configuration
        // (APP_URL, PLATFORM_HOST) or verified site.domain / verified domainRoutes.
        // Never trust X-Forwarded-Host or wildcard *.run.app hosts.
        const isProd = process.env.NODE_ENV === 'production';
        const trustedOriginsByHost = new Map<string, string>();
        let appUrlOrigin = '';
        let platformOrigin = '';
        let siteDomainOrigin = '';

        const rawAppUrl = (process.env.APP_URL ?? '').trim();
        if (rawAppUrl && rawAppUrl !== 'MY_APP_URL') {
          try {
            const parsedAppUrl = new URL(rawAppUrl);
            const isLocalAppHost =
              parsedAppUrl.hostname === 'localhost' ||
              parsedAppUrl.hostname === '127.0.0.1';
            const isValidAppOrigin =
              parsedAppUrl.protocol === 'https:' ||
              (!isProd && parsedAppUrl.protocol === 'http:' && isLocalAppHost);
            if (isValidAppOrigin) {
              appUrlOrigin = parsedAppUrl.origin;
              trustedOriginsByHost.set(
                parsedAppUrl.host.toLowerCase(),
                parsedAppUrl.origin
              );
              trustedOriginsByHost.set(
                parsedAppUrl.hostname.toLowerCase(),
                parsedAppUrl.origin
              );
            }
          } catch {
            appUrlOrigin = '';
          }
        }

        const rawPlatformHost = (process.env.PLATFORM_HOST ?? '').trim();
        if (rawPlatformHost) {
          const normPlatform = normalizePublicHostname(rawPlatformHost);
          if (normPlatform) {
            platformOrigin = `https://${normPlatform}`;
            trustedOriginsByHost.set(normPlatform, platformOrigin);
          }
        }

        const [[siteRow], registeredRoutes] = await Promise.all([
          db
            .select({ domain: sites.domain })
            .from(sites)
            .where(eq(sites.id, siteId)),
          db
            .select({
              domain: domainRoutes.domain,
              status: domainRoutes.status,
            })
            .from(domainRoutes)
            .where(eq(domainRoutes.siteId, siteId)),
        ]);

        if (siteRow?.domain) {
          const normSiteDomain = normalizePublicHostname(siteRow.domain);
          if (normSiteDomain) {
            siteDomainOrigin = `https://${normSiteDomain}`;
            trustedOriginsByHost.set(normSiteDomain, siteDomainOrigin);
          }
        }

        for (const route of registeredRoutes) {
          const routeStatus = String(route.status ?? '').toLowerCase();
          if (routeStatus !== 'verified' && routeStatus !== 'active') continue;
          const normRouteDomain = normalizePublicHostname(route.domain);
          if (normRouteDomain) {
            const routeOrigin = `https://${normRouteDomain}`;
            trustedOriginsByHost.set(normRouteDomain, routeOrigin);
            if (!siteDomainOrigin) siteDomainOrigin = routeOrigin;
          }
        }

        // Match only the direct Host header (never X-Forwarded-Host) against canonical trusted origins
        const directHostHeader = String(req.get('host') || '')
          .split(',')[0]
          .trim()
          .toLowerCase();
        let allowedOrigin = '';

        if (
          directHostHeader &&
          /^[a-z0-9.-]+(:\d{1,5})?$/.test(directHostHeader)
        ) {
          const hostWithoutPort = directHostHeader.split(':')[0];
          const matchedCanonical =
            trustedOriginsByHost.get(directHostHeader) ??
            trustedOriginsByHost.get(hostWithoutPort);
          if (matchedCanonical) {
            allowedOrigin = matchedCanonical;
          } else if (
            !isProd &&
            (hostWithoutPort === 'localhost' || hostWithoutPort === '127.0.0.1')
          ) {
            allowedOrigin = `http://${directHostHeader}`;
          }
        }

        if (!allowedOrigin) {
          allowedOrigin = appUrlOrigin || platformOrigin || siteDomainOrigin;
        }
        if (!allowedOrigin) {
          return res.status(400).json({
            error:
              'Kein vertrauenswürdiger Redirect-Origin für Zahlungs-Weiterleitung konfiguriert (APP_URL / PLATFORM_HOST / verifizierte Domain erforderlich).',
          });
        }

        const result = await createSepaCheckoutForRecord({
          siteId,
          moduleId,
          recordId,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
          allowedOrigin,
          customSuccessUrl: req.body?.successUrl,
          customCancelUrl: req.body?.cancelUrl,
        });

        res.status(201).json(result);
      } catch (error: any) {
        const statusCode =
          error instanceof StripeServiceError ? error.statusCode : 500;
        res.status(statusCode).json({
          error: redactSecretPatterns(
            error?.message || 'SEPA-Checkout konnte nicht erstellt werden.'
          ),
        });
      }
    }
  );


  app.get('/api/sites', requireAuth, async (req: AuthRequest, res) => {
    try {
      await getSitesForUser(req.dbUserId!, req.user?.email ?? '');
      const wantsPagination =
        req.query.page !== undefined ||
        req.query.limit !== undefined ||
        req.query.search !== undefined ||
        req.query.paginated === 'true';

      if (wantsPagination) {
        const result = await queryPaginatedAccessibleSites({
          userId: req.dbUserId!,
          email: req.user?.email ?? '',
          search:
            typeof req.query.search === 'string' ? req.query.search : undefined,
          page: req.query.page ? Number(req.query.page) : 1,
          limit: req.query.limit ? Number(req.query.limit) : 25,
        });
        return res.json(result);
      }

      const list = await getAccessibleSitesForUser(
        req.dbUserId!,
        req.user?.email ?? ''
      );
      res.json(list);
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'Fehler beim Laden' });
    }
  });

  // ==========================================================================
  // CORE JOBS, RBAC TEAM INVITES & AUDIT ENDPOINTS
  // ==========================================================================
  const MUTATING_JOB_TYPES = new Set([
    'collection_status_sync',
    'dns_verify',
    'cloudflare_ssl_sync',
  ]);

  function isJobAllowedForEmployeeScope(
    job: { payloadJson?: Record<string, unknown> | null },
    empScope: ReturnType<typeof buildEmployeeAccessScope>,
    colIdByName: Map<string, number>
  ): boolean {
    const payload = (job.payloadJson ?? {}) as Record<string, unknown>;
    const jobModId = Number(payload.moduleId);
    if (
      !Number.isInteger(jobModId) ||
      jobModId <= 0 ||
      !empScope.allowedModuleIds.has(jobModId)
    ) {
      return false;
    }
    if (typeof payload.collection === 'string' && payload.collection.trim()) {
      const colId = colIdByName.get(payload.collection.trim());
      if (colId === undefined || !empScope.allowedCollectionIds.has(colId)) {
        return false;
      }
    }
    return true;
  }

  app.get(
    '/api/sites/:siteId/jobs',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Site-ID.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(403).json({ error: 'Kein Zugriff.' });
        }
        if (!canRunSiteJobs(access)) {
          return res.status(403).json({
            error: `Keine Berechtigung für Hintergrund-Jobs (Rolle "${access.role}" blockiert).`,
          });
        }
        const jobs = await listJobsForSite(siteId);
        // SEC-06d: Strictly filter job list by employee module matrix
        if (!access.isSuperAdmin) {
          const [allModules, allCollections] = await Promise.all([
            db.select().from(modules).where(eq(modules.siteId, siteId)),
            db
              .select()
              .from(siteCollections)
              .where(eq(siteCollections.siteId, siteId)),
          ]);
          const empScope = buildEmployeeAccessScope(
            access,
            allModules,
            allCollections
          );
          const colIdByName = new Map(allCollections.map((c) => [c.name, c.id]));
          const filtered = jobs.filter((j) =>
            isJobAllowedForEmployeeScope(j, empScope, colIdByName)
          );
          return res.json(filtered);
        }
        res.json(jobs);
      } catch (error: any) {
        res.status(500).json({ error: error.message || 'Fehler' });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/jobs/run',
    requireAuth,
    jobAndAiRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Site-ID.' });
        }

        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }
        if (!canRunSiteJobs(access)) {
          return res.status(403).json({
            error: `Keine Ausführungsrechte für Hintergrund-Jobs (Rolle "${access.role}" blockiert).`,
          });
        }

        const rawModuleId = req.body?.moduleId ? Number(req.body.moduleId) : null;
        const rawJobRuleId =
          typeof req.body?.jobId === 'string' ? req.body.jobId.trim() : '';
        let jobType =
          typeof req.body?.jobType === 'string' ? req.body.jobType.trim() : '';
        const rawIncomingPayload =
          req.body?.payload &&
          typeof req.body.payload === 'object' &&
          !Array.isArray(req.body.payload)
            ? (req.body.payload as Record<string, unknown>)
            : {};

        let initialMessage = `Starte Hintergrund-Job...`;
        let resolvedRuleModule: typeof modules.$inferSelect | undefined;
        let effectivePayload: Record<string, unknown>;

        if (rawJobRuleId) {
          let ruleModule = rawModuleId
            ? (
                await db
                  .select()
                  .from(modules)
                  .where(and(eq(modules.id, rawModuleId), eq(modules.siteId, siteId)))
              )[0]
            : undefined;

          if (!ruleModule) {
            const siteModules = await db
              .select()
              .from(modules)
              .where(eq(modules.siteId, siteId));
            ruleModule = siteModules.find((m) =>
              (m.stateJson?.jobs ?? []).some((j) => j.id === rawJobRuleId)
            );
          }

          const matchedRule = ruleModule?.stateJson?.jobs?.find(
            (j) => j.id === rawJobRuleId
          );

          if (!matchedRule || !ruleModule) {
            return res.status(404).json({
              error: `Job-Regel "${rawJobRuleId}" wurde in keinem Modul dieser Website gefunden.`,
            });
          }

          resolvedRuleModule = ruleModule;
          jobType = matchedRule.jobType;
          initialMessage = matchedRule.label
            ? `Job "${matchedRule.label}" eingereiht...`
            : `Job "${matchedRule.id}" eingereiht...`;

          // SEC-06a: NEVER merge incomingPayload over matchedRule! All security- and data-relevant
          // parameters MUST come exclusively from the persisted matchedRule.
          const resolvedCollection =
            matchedRule.collection || ruleModule.stateJson?.boundCollection || '';

          effectivePayload = {
            moduleId: ruleModule.id,
            jobRuleId: matchedRule.id,
            ...(resolvedCollection ? { collection: resolvedCollection } : {}),
            ...(matchedRule.where ? { where: matchedRule.where } : {}),
            ...(matchedRule.targetField !== undefined
              ? { targetField: matchedRule.targetField }
              : {}),
            ...(matchedRule.targetValue !== undefined
              ? { targetValue: matchedRule.targetValue }
              : {}),
            ...(matchedRule.domainField !== undefined
              ? { domainField: matchedRule.domainField }
              : {}),
            ...(matchedRule.expectedHost !== undefined
              ? { expectedHost: matchedRule.expectedHost }
              : {}),
            ...(matchedRule.statusField !== undefined
              ? { statusField: matchedRule.statusField }
              : {}),
            ...(matchedRule.sslStatusField !== undefined
              ? { sslStatusField: matchedRule.sslStatusField }
              : {}),
            ...(matchedRule.checkedAtField !== undefined
              ? { checkedAtField: matchedRule.checkedAtField }
              : {}),
            ...(matchedRule.recordId !== undefined
              ? { recordId: matchedRule.recordId }
              : {}),
          };

          // Allow optional single recordId ONLY for dns_verify / cloudflare_ssl_sync when rule has no pinned recordId
          const callerRecordIdRaw =
            req.body?.recordId !== undefined
              ? req.body.recordId
              : rawIncomingPayload.recordId;
          if (
            callerRecordIdRaw !== undefined &&
            callerRecordIdRaw !== null &&
            String(callerRecordIdRaw).trim() !== '' &&
            (jobType === 'dns_verify' || jobType === 'cloudflare_ssl_sync') &&
            matchedRule.recordId === undefined
          ) {
            const parsedRecId = Number(callerRecordIdRaw);
            if (!Number.isInteger(parsedRecId) || parsedRecId <= 0) {
              return res.status(400).json({
                error: 'recordId muss eine positive Ganzzahl sein.',
              });
            }
            if (!resolvedCollection) {
              return res.status(400).json({
                error: 'Job-Regel ist an keine Collection gebunden.',
              });
            }
            const [targetCol] = await db
              .select({ id: siteCollections.id })
              .from(siteCollections)
              .where(
                and(
                  eq(siteCollections.siteId, siteId),
                  eq(siteCollections.name, resolvedCollection)
                )
              );
            if (!targetCol) {
              return res.status(404).json({
                error: 'Ziel-Collection der Job-Regel nicht gefunden.',
              });
            }
            const [targetRec] = await db
              .select({ id: siteRecords.id })
              .from(siteRecords)
              .where(
                and(
                  eq(siteRecords.id, parsedRecId),
                  eq(siteRecords.siteId, siteId),
                  eq(siteRecords.collectionId, targetCol.id)
                )
              );
            if (!targetRec) {
              return res.status(404).json({
                error:
                  'Angegebene recordId gehört nicht zur erlaubten Collection dieser Website.',
              });
            }
            effectivePayload.recordId = parsedRecId;
          }
        } else {
          // SEC-06a: Ad-hoc jobs without a persisted matchedRule are strictly super_admin only
          if (!access.isSuperAdmin) {
            return res.status(403).json({
              error:
                'Ad-hoc Hintergrund-Jobs ohne gespeicherte Modul-Regel sind ausschließlich für Site-Owner und super_admin erlaubt.',
            });
          }
          effectivePayload = { ...rawIncomingPayload };
          if (
            req.body?.recordId !== undefined &&
            effectivePayload.recordId === undefined
          ) {
            effectivePayload.recordId = req.body.recordId;
          }
          if (
            typeof req.body?.collection === 'string' &&
            effectivePayload.collection === undefined
          ) {
            effectivePayload.collection = req.body.collection;
          }
          if (rawModuleId && effectivePayload.moduleId === undefined) {
            effectivePayload.moduleId = rawModuleId;
          }
        }

        if (!jobType || !hasJobHandler(jobType)) {
          return res.status(400).json({
            error: `Ungültiger oder fehlender Job-Typ "${jobType || 'leer'}". Erlaubt: collection_status_sync, dns_verify, cloudflare_ssl_sync.`,
          });
        }

        // SEC-06b: Mutating job types strictly require record write permissions
        if (MUTATING_JOB_TYPES.has(jobType) && !canWriteSiteRecords(access)) {
          return res.status(403).json({
            error: `Keine Schreibrechte zum Ausführen ändernder Hintergrund-Jobs (Rolle "${access.role}" blockiert).`,
          });
        }

        // Strict module & collection enforcement for non-super_admin employees
        if (!access.isSuperAdmin) {
          const [allModules, allCollections] = await Promise.all([
            db.select().from(modules).where(eq(modules.siteId, siteId)),
            db
              .select()
              .from(siteCollections)
              .where(eq(siteCollections.siteId, siteId)),
          ]);
          const empScope = buildEmployeeAccessScope(
            access,
            allModules,
            allCollections
          );

          if (rawModuleId && !empScope.allowedModuleIds.has(rawModuleId)) {
            return res.status(403).json({
              error: 'Kein Zugriff auf dieses Modul für Job-Ausführung.',
            });
          }
          if (
            !resolvedRuleModule ||
            !empScope.allowedModuleIds.has(resolvedRuleModule.id)
          ) {
            return res.status(403).json({
              error: 'Kein Zugriff auf das Modul dieser Job-Regel.',
            });
          }

          const targetColName =
            typeof effectivePayload.collection === 'string'
              ? effectivePayload.collection.trim()
              : '';
          if (targetColName) {
            const targetCol = allCollections.find(
              (c) => c.name === targetColName
            );
            if (!targetCol || !empScope.allowedCollectionIds.has(targetCol.id)) {
              return res.status(403).json({
                error:
                  'Kein Zugriff auf die Ziel-Collection dieses Hintergrund-Jobs.',
              });
            }
          } else {
            return res.status(403).json({
              error:
                'Ungebundene System-Jobs sind ausschließlich Site-Owner & super_admin vorbehalten.',
            });
          }
        }

        // Server-authoritative actor privilege marker (cannot be spoofed by client)
        effectivePayload._actorIsSuperAdmin = Boolean(access.isSuperAdmin);
        delete effectivePayload.requestHost;

        const created = await enqueueAppJob({
          siteId,
          userId: req.dbUserId!,
          userUid: req.user!.uid,
          userEmail: access.email || req.user?.email || 'system',
          jobType,
          initialMessage,
          payload: effectivePayload,
        });

        res.status(202).json({
          jobId: created.id,
          status: created.status,
          job: created,
        });
      } catch (error: any) {
        res
          .status(500)
          .json({ error: error.message || 'Job konnte nicht gestartet werden.' });
      }
    }
  );

  app.get(
    '/api/sites/:siteId/jobs/:jobId',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Site-ID.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access || !canRunSiteJobs(access)) {
          return res.status(403).json({ error: 'Kein Zugriff.' });
        }
        const job = await getJobForSite(siteId, String(req.params.jobId));
        if (!job) {
          return res.status(404).json({ error: 'Job nicht gefunden.' });
        }
        // SEC-06d: Strictly enforce employee module matrix on individual job lookup
        if (!access.isSuperAdmin) {
          const [allModules, allCollections] = await Promise.all([
            db.select().from(modules).where(eq(modules.siteId, siteId)),
            db
              .select()
              .from(siteCollections)
              .where(eq(siteCollections.siteId, siteId)),
          ]);
          const empScope = buildEmployeeAccessScope(
            access,
            allModules,
            allCollections
          );
          const colIdByName = new Map(allCollections.map((c) => [c.name, c.id]));
          if (!isJobAllowedForEmployeeScope(job, empScope, colIdByName)) {
            return res.status(403).json({
              error:
                'Kein Zugriff auf diesen Hintergrund-Job (Modul nicht für deine Rolle freigegeben).',
            });
          }
        }
        res.json(job);
      } catch (error: any) {
        res.status(500).json({ error: error.message || 'Fehler' });
      }
    }
  );

  app.get(
    '/api/sites/:siteId/access',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Site-ID.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(403).json({ error: 'Kein Zugriff.' });
        }
        res.json({
          role: access.role,
          roleName: access.roleName,
          canWriteRecords: access.canWriteRecords,
          canRunJobs: access.canRunJobs,
          canPublish: access.canPublish,
          isSuperAdmin: access.isSuperAdmin,
          allowedModuleSlugs: access.allowedModuleSlugs,
          extraModuleSlugs: access.extraModuleSlugs,
          revokedModuleSlugs: access.revokedModuleSlugs,
          email: access.email,
          displayName: access.displayName,
          customerRecordId: access.customerRecordId ?? null,
        });
      } catch (error: any) {
        res.status(500).json({ error: error.message || 'Fehler' });
      }
    }
  );

  // ==========================================================================
  // CUSTOM SITE ROLES MANAGEMENT (Stage 8A — strictly Site-Owner & super_admin)
  // ==========================================================================
  app.get(
    '/api/sites/:siteId/roles',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const roles = await listRolesForSite(siteId);
        res.json(roles);
      } catch (error: any) {
        res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Rollen konnten nicht geladen werden.'
          ),
        });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/roles',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;

        await ensureDefaultSiteRoles(siteId);

        const name = String(req.body?.name ?? '').trim().slice(0, 80);
        if (!name) {
          return res.status(400).json({ error: 'Rollen-Name erforderlich.' });
        }

        const rawSlug =
          typeof req.body?.slug === 'string' && req.body.slug.trim()
            ? req.body.slug
            : name;
        const slug = normalizeRoleSlug(rawSlug);
        if (!slug) {
          return res.status(400).json({
            error:
              'Ungültiger Rollen-Slug. Erlaubt sind Kleinbuchstaben, Ziffern und Unterstriche (a-z0-9_).',
          });
        }
        if (RESERVED_ROLE_SLUGS.has(slug)) {
          return res.status(400).json({
            error: `Der Rollen-Slug "${slug}" ist reserviert und kann nicht angelegt werden.`,
          });
        }

        const [existing] = await db
          .select({ id: siteRoles.id })
          .from(siteRoles)
          .where(and(eq(siteRoles.siteId, siteId), eq(siteRoles.slug, slug)));
        if (existing) {
          return res.status(409).json({
            error: `Eine Rolle mit dem Slug "${slug}" existiert bereits.`,
          });
        }

        const canWriteRecords =
          req.body?.canWriteRecords !== undefined
            ? Boolean(req.body.canWriteRecords)
            : true;
        const canRunJobs = Boolean(req.body?.canRunJobs);
        const canPublish = Boolean(req.body?.canPublish);
        const defaultModuleSlugs =
          req.body?.defaultModuleSlugs === undefined ||
          req.body?.defaultModuleSlugs === null
            ? null
            : normalizeModuleSlugList(req.body.defaultModuleSlugs);

        const [created] = await db
          .insert(siteRoles)
          .values({
            siteId,
            slug,
            name,
            isSystem: false,
            canWriteRecords,
            canRunJobs,
            canPublish,
            defaultModuleSlugs,
          })
          .returning();

        await writeAuditLog({
          siteId,
          actorUid: req.user!.uid,
          actorEmail: adminAccess.email,
          action: 'role.create',
          targetType: 'siteRole',
          targetId: String(created.id),
          beforeSummary: {},
          afterSummary: {
            slug: created.slug,
            name: created.name,
            canWriteRecords: created.canWriteRecords,
            canRunJobs: created.canRunJobs,
            canPublish: created.canPublish,
            defaultModuleSlugs: created.defaultModuleSlugs,
          },
        });

        res.status(201).json(created);
      } catch (error: any) {
        res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Rolle konnte nicht erstellt werden.'
          ),
        });
      }
    }
  );

  app.patch(
    '/api/sites/:siteId/roles/:roleId',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const roleId = Number(req.params.roleId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        if (!Number.isInteger(roleId) || roleId <= 0) {
          return res.status(400).json({ error: 'Ungültige Rollen-ID.' });
        }

        await ensureDefaultSiteRoles(siteId);

        const [existing] = await db
          .select()
          .from(siteRoles)
          .where(and(eq(siteRoles.id, roleId), eq(siteRoles.siteId, siteId)));
        if (!existing) {
          return res.status(404).json({ error: 'Rolle nicht gefunden.' });
        }
        if (RESERVED_ROLE_SLUGS.has(existing.slug)) {
          return res.status(403).json({
            error: `Reservierte Rolle "${existing.slug}" darf nicht verändert werden.`,
          });
        }
        if (
          existing.slug === 'viewer' &&
          (req.body?.canWriteRecords === true ||
            req.body?.canRunJobs === true ||
            req.body?.canPublish === true)
        ) {
          return res.status(403).json({
            error:
              'Die System-Rolle "viewer" ist strikt schreibgeschützt und darf keine Schreib-, Job- oder Publish-Rechte erhalten.',
          });
        }

        const updates: Partial<typeof siteRoles.$inferInsert> = {
          updatedAt: new Date(),
        };
        if (typeof req.body?.name === 'string') {
          const trimmed = req.body.name.trim().slice(0, 80);
          if (!trimmed) {
            return res
              .status(400)
              .json({ error: 'Rollen-Name darf nicht leer sein.' });
          }
          updates.name = trimmed;
        }
        if (typeof req.body?.canWriteRecords === 'boolean') {
          updates.canWriteRecords = req.body.canWriteRecords;
        }
        if (typeof req.body?.canRunJobs === 'boolean') {
          updates.canRunJobs = req.body.canRunJobs;
        }
        if (typeof req.body?.canPublish === 'boolean') {
          updates.canPublish = req.body.canPublish;
        }
        if (Object.prototype.hasOwnProperty.call(req.body ?? {}, 'defaultModuleSlugs')) {
          updates.defaultModuleSlugs = normalizeNullableModuleSlugList(
            req.body.defaultModuleSlugs
          );
        }

        const [updated] = await db
          .update(siteRoles)
          .set(updates)
          .where(and(eq(siteRoles.id, roleId), eq(siteRoles.siteId, siteId)))
          .returning();

        await writeAuditLog({
          siteId,
          actorUid: req.user!.uid,
          actorEmail: adminAccess.email,
          action: 'role.update',
          targetType: 'siteRole',
          targetId: String(updated.id),
          beforeSummary: {
            slug: existing.slug,
            name: existing.name,
            canWriteRecords: existing.canWriteRecords,
            canRunJobs: existing.canRunJobs,
            canPublish: existing.canPublish,
            defaultModuleSlugs: existing.defaultModuleSlugs,
          },
          afterSummary: {
            slug: updated.slug,
            name: updated.name,
            canWriteRecords: updated.canWriteRecords,
            canRunJobs: updated.canRunJobs,
            canPublish: updated.canPublish,
            defaultModuleSlugs: updated.defaultModuleSlugs,
          },
        });

        res.json(updated);
      } catch (error: any) {
        res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Rolle konnte nicht aktualisiert werden.'
          ),
        });
      }
    }
  );

  app.delete(
    '/api/sites/:siteId/roles/:roleId',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const roleId = Number(req.params.roleId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        if (!Number.isInteger(roleId) || roleId <= 0) {
          return res.status(400).json({ error: 'Ungültige Rollen-ID.' });
        }

        await ensureDefaultSiteRoles(siteId);

        const [existing] = await db
          .select()
          .from(siteRoles)
          .where(and(eq(siteRoles.id, roleId), eq(siteRoles.siteId, siteId)));
        if (!existing) {
          return res.status(404).json({ error: 'Rolle nicht gefunden.' });
        }
        if (existing.isSystem || RESERVED_ROLE_SLUGS.has(existing.slug)) {
          return res.status(403).json({
            error: `System-Rolle "${existing.slug}" ist geschützt und kann nicht gelöscht werden.`,
          });
        }

        const [activeMembersUsingRole, activeInvitesUsingRole] =
          await Promise.all([
            db
              .select({ id: siteMemberships.id })
              .from(siteMemberships)
              .where(
                and(
                  eq(siteMemberships.siteId, siteId),
                  eq(siteMemberships.role, existing.slug),
                  eq(siteMemberships.active, true)
                )
              ),
            db
              .select({ id: teamInvites.id })
              .from(teamInvites)
              .where(
                and(
                  eq(teamInvites.siteId, siteId),
                  eq(teamInvites.role, existing.slug),
                  eq(teamInvites.active, true)
                )
              ),
          ]);

        if (
          activeMembersUsingRole.length > 0 ||
          activeInvitesUsingRole.length > 0
        ) {
          return res.status(409).json({
            error: `Rolle "${existing.name}" wird noch von ${activeMembersUsingRole.length} aktiven Mitgliedern und ${activeInvitesUsingRole.length} offenen Einladungen verwendet. Bitte zuerst umstellen.`,
          });
        }

        await db
          .delete(siteRoles)
          .where(and(eq(siteRoles.id, roleId), eq(siteRoles.siteId, siteId)));

        await writeAuditLog({
          siteId,
          actorUid: req.user!.uid,
          actorEmail: adminAccess.email,
          action: 'role.delete',
          targetType: 'siteRole',
          targetId: String(existing.id),
          beforeSummary: {
            slug: existing.slug,
            name: existing.name,
            defaultModuleSlugs: existing.defaultModuleSlugs,
          },
          afterSummary: { deleted: true },
        });

        res.json({ deleted: true, id: existing.id });
      } catch (error: any) {
        res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Rolle konnte nicht gelöscht werden.'
          ),
        });
      }
    }
  );

  app.get(
    '/api/sites/:siteId/team',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Site-ID.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access || !canViewSiteTeam(access)) {
          return res.status(403).json({
            error: `Kein Zugriff auf Team-Verwaltung (Rolle "${access?.role ?? 'unbekannt'}" blockiert).`,
          });
        }
        const [members, invites, roles] = await Promise.all([
          db
            .select()
            .from(siteMemberships)
            .where(eq(siteMemberships.siteId, siteId))
            .orderBy(asc(siteMemberships.id)),
          db
            .select()
            .from(teamInvites)
            .where(eq(teamInvites.siteId, siteId))
            .orderBy(desc(teamInvites.createdAt)),
          access.isSuperAdmin ? listRolesForSite(siteId) : Promise.resolve([]),
        ]);
        res.json(
          access.isSuperAdmin
            ? { members, invites, roles }
            : { members, invites }
        );
      } catch (error: any) {
        res.status(500).json({ error: error.message || 'Fehler' });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/team/invites',
    requireAuth,
    inviteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Site-ID.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access?.isSuperAdmin) {
          return res
            .status(403)
            .json({ error: 'Nur Super-Admins können einladen.' });
        }
        const email = normalizeEmail(req.body?.email);
        if (!email || !email.includes('@')) {
          return res.status(400).json({ error: 'Gültige E-Mail erforderlich.' });
        }
        const displayName = String(req.body?.displayName ?? '').trim();
        const rawRole = req.body?.role ?? 'designer';
        const validatedRole = await isValidAssignableRoleForSite(
          siteId,
          rawRole,
          { allowCustomer: true }
        );
        if (!validatedRole) {
          return res.status(400).json({
            error: `Unbekannte oder nicht zuweisbare Rolle "${String(rawRole)}".`,
          });
        }
        let customerRecordId: number | null = null;
        if (
          validatedRole === 'customer' &&
          req.body?.customerRecordId !== undefined &&
          req.body?.customerRecordId !== null &&
          req.body?.customerRecordId !== ''
        ) {
          const parsedCustId = Number(req.body.customerRecordId);
          if (!Number.isInteger(parsedCustId) || parsedCustId <= 0) {
            return res
              .status(400)
              .json({ error: 'Ungültige customerRecordId.' });
          }
          if (!(await customerRecordExistsInSite(siteId, parsedCustId))) {
            return res.status(400).json({
              error: 'Angegebene customerRecordId existiert nicht in dieser Website.',
            });
          }
          customerRecordId = parsedCustId;
        }
        const canPublish = Boolean(req.body?.canPublish);
        const extraModuleSlugs =
          validatedRole === 'super_admin' || validatedRole === 'customer'
            ? []
            : normalizeModuleSlugList(req.body?.extraModuleSlugs);
        const revokedModuleSlugs =
          validatedRole === 'super_admin' || validatedRole === 'customer'
            ? []
            : normalizeModuleSlugList(req.body?.revokedModuleSlugs);

        const [invite] = await db
          .insert(teamInvites)
          .values({
            siteId,
            email,
            displayName: displayName || email.split('@')[0],
            role: validatedRole,
            customerRecordId,
            canPublish,
            extraModuleSlugs,
            revokedModuleSlugs,
            active: true,
            invitedByUid: req.user!.uid,
          })
          .returning();

        await writeAuditLog({
          siteId,
          actorUid: req.user!.uid,
          actorEmail: access.email,
          action: 'team.create_invite',
          targetType: 'teamInvite',
          targetId: String(invite.id),
          beforeSummary: {},
          afterSummary: {
            email,
            role: validatedRole,
            customerRecordId,
            canPublish,
            extraModuleSlugs,
            revokedModuleSlugs,
          },
        });

        res.status(201).json(invite);
      } catch (error: any) {
        res.status(500).json({ error: error.message || 'Einladung fehlgeschlagen' });
      }
    }
  );

  app.patch(
    '/api/sites/:siteId/team/invites/:inviteId',
    requireAuth,
    inviteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const inviteId = Number(req.params.inviteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        if (!Number.isInteger(inviteId) || inviteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Einladungs-ID.' });
        }

        const [existing] = await db
          .select()
          .from(teamInvites)
          .where(
            and(eq(teamInvites.id, inviteId), eq(teamInvites.siteId, siteId))
          );
        if (!existing) {
          return res.status(404).json({ error: 'Einladung nicht gefunden.' });
        }

        const updates: Partial<typeof teamInvites.$inferInsert> = {
          updatedAt: new Date(),
        };
        if (typeof req.body?.displayName === 'string') {
          updates.displayName = req.body.displayName.trim().slice(0, 120);
        }
        if (req.body?.role !== undefined) {
          const validatedRole = await isValidAssignableRoleForSite(
            siteId,
            req.body.role,
            { allowCustomer: true }
          );
          if (!validatedRole) {
            return res.status(400).json({
              error: `Unbekannte oder nicht zuweisbare Rolle "${String(req.body.role)}".`,
            });
          }
          updates.role = validatedRole;
        }
        if (Object.prototype.hasOwnProperty.call(req.body ?? {}, 'customerRecordId')) {
          if (req.body.customerRecordId === null || req.body.customerRecordId === '') {
            updates.customerRecordId = null;
          } else {
            const parsedCustId = Number(req.body.customerRecordId);
            if (!Number.isInteger(parsedCustId) || parsedCustId <= 0) {
              return res
                .status(400)
                .json({ error: 'Ungültige customerRecordId.' });
            }
            if (!(await customerRecordExistsInSite(siteId, parsedCustId))) {
              return res.status(400).json({
                error: 'Angegebene customerRecordId existiert nicht in dieser Website.',
              });
            }
            updates.customerRecordId = parsedCustId;
          }
        }
        if (typeof req.body?.canPublish === 'boolean') {
          updates.canPublish = req.body.canPublish;
        }
        if (typeof req.body?.active === 'boolean') {
          updates.active = req.body.active;
        }
        if (req.body?.extraModuleSlugs !== undefined) {
          updates.extraModuleSlugs = normalizeModuleSlugList(
            req.body.extraModuleSlugs
          );
        }
        if (req.body?.revokedModuleSlugs !== undefined) {
          updates.revokedModuleSlugs = normalizeModuleSlugList(
            req.body.revokedModuleSlugs
          );
        }

        const [updated] = await db
          .update(teamInvites)
          .set(updates)
          .where(
            and(eq(teamInvites.id, inviteId), eq(teamInvites.siteId, siteId))
          )
          .returning();

        await writeAuditLog({
          siteId,
          actorUid: req.user!.uid,
          actorEmail: adminAccess.email,
          action: 'team.update_invite',
          targetType: 'teamInvite',
          targetId: String(updated.id),
          beforeSummary: {
            email: existing.email,
            role: existing.role,
            canPublish: existing.canPublish,
            active: existing.active,
            extraModuleSlugs: existing.extraModuleSlugs,
            revokedModuleSlugs: existing.revokedModuleSlugs,
          },
          afterSummary: {
            email: updated.email,
            role: updated.role,
            canPublish: updated.canPublish,
            active: updated.active,
            extraModuleSlugs: updated.extraModuleSlugs,
            revokedModuleSlugs: updated.revokedModuleSlugs,
          },
        });

        res.json(updated);
      } catch (error: any) {
        res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Einladung konnte nicht aktualisiert werden.'
          ),
        });
      }
    }
  );

  async function handleUpdateTeamMembership(
    req: AuthRequest,
    res: express.Response
  ) {
    try {
      const siteId = Number(req.params.siteId);
      const memberId = Number(req.params.memberId);
      const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
      if (!adminAccess) return;
      if (!Number.isInteger(memberId) || memberId <= 0) {
        return res.status(400).json({ error: 'Ungültige Mitglieds-ID.' });
      }

      const [existing] = await db
        .select()
        .from(siteMemberships)
        .where(
          and(
            eq(siteMemberships.id, memberId),
            eq(siteMemberships.siteId, siteId)
          )
        );
      if (!existing) {
        return res.status(404).json({ error: 'Team-Mitglied nicht gefunden.' });
      }

      // Never allow downgrading or deactivating the Site-Owner, a Primary Owner, or oneself
      const isTargetSiteOwner = existing.userId === adminAccess.site.ownerId;
      const isTargetSelf = existing.userId === req.dbUserId;
      const isTargetPrimaryOwner = getPrimaryOwnerEmails().has(
        normalizeEmail(existing.email)
      );
      if (isTargetSiteOwner || isTargetSelf || isTargetPrimaryOwner) {
        if (
          (req.body?.role !== undefined &&
            String(req.body.role).trim().toLowerCase() !== 'super_admin') ||
          req.body?.active === false
        ) {
          return res.status(403).json({
            error: isTargetSelf
              ? 'Selbstschutz: Du kannst dir deine eigenen super_admin-Rechte oder deinen Zugang nicht selbst entziehen.'
              : 'Die Rolle oder Aktivität des Site-Owners / Primary-Owners (super_admin) kann nicht entzogen werden.',
          });
        }
      }

      const updates: Partial<typeof siteMemberships.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (typeof req.body?.displayName === 'string') {
        updates.displayName = req.body.displayName.trim().slice(0, 120);
      }
      if (req.body?.role !== undefined) {
        const validatedRole = await isValidAssignableRoleForSite(
          siteId,
          req.body.role,
          { allowCustomer: true }
        );
        if (!validatedRole) {
          return res.status(400).json({
            error: `Unbekannte oder nicht zuweisbare Rolle "${String(req.body.role)}".`,
          });
        }
        updates.role = validatedRole;
      }
      if (typeof req.body?.canPublish === 'boolean') {
        updates.canPublish = req.body.canPublish;
      }
      if (typeof req.body?.active === 'boolean') {
        updates.active = req.body.active;
      }
      if (Object.prototype.hasOwnProperty.call(req.body ?? {}, 'customerRecordId')) {
        if (req.body.customerRecordId === null || req.body.customerRecordId === '') {
          updates.customerRecordId = null;
        } else {
          const parsedCustId = Number(req.body.customerRecordId);
          if (!Number.isInteger(parsedCustId) || parsedCustId <= 0) {
            return res
              .status(400)
              .json({ error: 'Ungültige customerRecordId.' });
          }
          if (!(await customerRecordExistsInSite(siteId, parsedCustId))) {
            return res.status(400).json({
              error: 'Angegebene customerRecordId existiert nicht in dieser Website.',
            });
          }
          updates.customerRecordId = parsedCustId;
        }
      }
      if (req.body?.extraModuleSlugs !== undefined) {
        updates.extraModuleSlugs = normalizeModuleSlugList(
          req.body.extraModuleSlugs
        );
      }
      if (req.body?.revokedModuleSlugs !== undefined) {
        updates.revokedModuleSlugs = normalizeModuleSlugList(
          req.body.revokedModuleSlugs
        );
      }

      const [updated] = await db
        .update(siteMemberships)
        .set(updates)
        .where(
          and(
            eq(siteMemberships.id, memberId),
            eq(siteMemberships.siteId, siteId)
          )
        )
        .returning();

      await writeAuditLog({
        siteId,
        actorUid: req.user!.uid,
        actorEmail: adminAccess.email,
        action: 'team.update_member',
        targetType: 'siteMembership',
        targetId: String(updated.id),
        beforeSummary: {
          email: existing.email,
          role: existing.role,
          canPublish: existing.canPublish,
          active: existing.active,
          extraModuleSlugs: existing.extraModuleSlugs,
          revokedModuleSlugs: existing.revokedModuleSlugs,
        },
        afterSummary: {
          email: updated.email,
          role: updated.role,
          canPublish: updated.canPublish,
          active: updated.active,
          extraModuleSlugs: updated.extraModuleSlugs,
          revokedModuleSlugs: updated.revokedModuleSlugs,
        },
      });

      res.json(updated);
    } catch (error: any) {
      res.status(500).json({
        error: redactSecretPatterns(
          error?.message || 'Mitgliedschaft konnte nicht aktualisiert werden.'
        ),
      });
    }
  }

  app.patch(
    '/api/sites/:siteId/team/members/:memberId',
    requireAuth,
    inviteRateLimiter,
    handleUpdateTeamMembership
  );
  app.patch(
    '/api/sites/:siteId/team/memberships/:memberId',
    requireAuth,
    inviteRateLimiter,
    handleUpdateTeamMembership
  );

  app.get(
    '/api/sites/:siteId/audit-logs',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Site-ID.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access || !canViewAuditLogs(access)) {
          return res.status(403).json({
            error:
              'Kein Zugriff auf Audit-Logs. Nur Site-Owner und super_admin erlaubt.',
          });
        }

        const conditions: SQL[] = [eq(auditLogs.siteId, siteId)];

        const q =
          typeof req.query?.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
        if (q) {
          const escaped = q.replace(/[%_\\]/g, '\\$&');
          const pattern = `%${escaped}%`;
          const searchCond = or(
            ilike(auditLogs.actorEmail, pattern),
            ilike(auditLogs.action, pattern),
            ilike(auditLogs.targetType, pattern),
            ilike(auditLogs.targetId, pattern),
            ilike(auditLogs.tenantName, pattern),
            ilike(auditLogs.beforeSummary, pattern),
            ilike(auditLogs.afterSummary, pattern)
          );
          if (searchCond) conditions.push(searchCond);
        }

        const actionFilter =
          typeof req.query?.action === 'string'
            ? req.query.action.trim().slice(0, 80)
            : '';
        if (actionFilter) {
          conditions.push(eq(auditLogs.action, actionFilter));
        }

        const targetTypeFilter =
          typeof req.query?.targetType === 'string'
            ? req.query.targetType.trim().slice(0, 80)
            : '';
        if (targetTypeFilter) {
          conditions.push(eq(auditLogs.targetType, targetTypeFilter));
        }

        const logs = await db
          .select()
          .from(auditLogs)
          .where(and(...conditions))
          .orderBy(desc(auditLogs.createdAt))
          .limit(200);
        res.json(logs);
      } catch (error: any) {
        res.status(500).json({ error: error.message || 'Fehler' });
      }
    }
  );

  app.post(
    '/api/sites',
    requireAuth,
    inviteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        let canCreateSite = isPrimaryOwnerEmail(req.user?.email);
        if (!canCreateSite) {
          const [ownedSite, superAdminMembership] = await Promise.all([
            db
              .select({ id: sites.id })
              .from(sites)
              .where(eq(sites.ownerId, req.dbUserId!))
              .limit(1),
            db
              .select({ id: siteMemberships.id })
              .from(siteMemberships)
              .where(
                and(
                  eq(siteMemberships.userId, req.dbUserId!),
                  eq(siteMemberships.role, 'super_admin'),
                  eq(siteMemberships.active, true)
                )
              )
              .limit(1),
          ]);
          canCreateSite =
            ownedSite.length > 0 || superAdminMembership.length > 0;
        }
        if (!canCreateSite) {
          return res.status(403).json({
            error: 'Nur autorisierte Super-Admins dürfen neue Websites anlegen.',
          });
        }

        const name = String(req.body?.name ?? '').trim();
        if (!name) {
          return res.status(400).json({ error: 'Website-Name erforderlich.' });
        }

        let normalizedDomain: string | undefined;
        if (req.body?.domain !== undefined && req.body?.domain !== null) {
          const rawDomain = String(req.body.domain).trim();
          if (rawDomain === '') {
            normalizedDomain = '';
          } else {
            const validHost = normalizePublicHostname(rawDomain);
            if (!validHost) {
              return res.status(400).json({ error: 'Ungültige Domain.' });
            }
            normalizedDomain = validHost;
          }
        }

        const created = await createSiteForUser(req.dbUserId!, {
          name,
          domain: normalizedDomain,
          description: req.body?.description,
        });
        res.status(201).json(created);
      } catch (error: any) {
        if (isPgUniqueViolation(error)) {
          return res.status(409).json({
            error: 'Slug oder Domain wird bereits von einer anderen Website verwendet.',
          });
        }
        res
          .status(500)
          .json({ error: error.message || 'Fehler beim Erstellen' });
      }
    }
  );

  app.get('/api/sites/:siteId', requireAuth, async (req: AuthRequest, res) => {
    try {
      const siteId = Number(req.params.siteId);
      if (!Number.isInteger(siteId) || siteId <= 0) {
        return res.status(400).json({ error: 'Ungültige Site-ID.' });
      }
      const access = await resolveSiteAccess(
        siteId,
        req.dbUserId!,
        req.user?.email ?? ''
      );
      if (!access) {
        return res.status(404).json({ error: 'Website nicht gefunden.' });
      }
      const requestedLimit = req.query.recordsLimit
        ? Number(req.query.recordsLimit)
        : 500;
      let bundle = await getSiteBundle(siteId, req.dbUserId!, true, requestedLimit);
      if (!bundle) {
        return res.status(404).json({ error: 'Website nicht gefunden.' });
      }
      bundle = applyCustomerBundleFiltering(access, bundle);
      bundle = applyEmployeeBundleFiltering(access, bundle);
      const [providers, collectionCounts] = await Promise.all([
        !access.isSuperAdmin
          ? Promise.resolve({
              gemini: false,
              openai: false,
              anthropic: false,
              openrouter: false,
              sources: {
                gemini: 'none' as const,
                openai: 'none' as const,
                anthropic: 'none' as const,
                openrouter: 'none' as const,
              },
            })
          : getProviderAvailability(siteId),
        getSiteCollectionCounts(siteId, access),
      ]);
      res.json({
        ...bundle,
        collectionCounts,
        providers,
        access: {
          role: access.role,
          roleName: access.roleName,
          canWriteRecords: access.canWriteRecords,
          canRunJobs: access.canRunJobs,
          canPublish: access.canPublish,
          isSuperAdmin: access.isSuperAdmin,
          allowedModuleSlugs: access.allowedModuleSlugs,
          extraModuleSlugs: access.extraModuleSlugs,
          revokedModuleSlugs: access.revokedModuleSlugs,
          email: access.email,
          displayName: access.displayName,
          customerRecordId: access.customerRecordId ?? null,
        },
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'Fehler beim Laden' });
    }
  });

  // ==========================================================================
  // SERVER-SIDE PAGINATED COLLECTION RECORDS & SQL MODULE METRICS (Stage 6A)
  // ==========================================================================
  app.get(
    '/api/sites/:siteId/collections/:collectionId/records',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const collectionId = Number(req.params.collectionId);
        if (
          !Number.isInteger(siteId) ||
          siteId <= 0 ||
          !Number.isInteger(collectionId) ||
          collectionId <= 0
        ) {
          return res.status(400).json({ error: 'Ungültige Site- oder Collection-ID.' });
        }

        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }

        let parsedFilters: Record<string, string> | undefined;
        if (typeof req.query.filters === 'string' && req.query.filters.trim()) {
          if (req.query.filters.length > 4000) {
            return res.status(400).json({ error: 'Filter-Parameter zu lang.' });
          }
          try {
            const rawObj = JSON.parse(req.query.filters);
            if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
              return res
                .status(400)
                .json({ error: 'filters-Parameter muss ein JSON-Objekt sein.' });
            }
            const safeMap: Record<string, string> = Object.create(null);
            for (const [k, v] of Object.entries(rawObj)) {
              if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
                continue;
              }
              if (v !== undefined && v !== null && String(v).trim() !== '') {
                safeMap[k] = String(v);
              }
            }
            parsedFilters = safeMap;
          } catch {
            return res
              .status(400)
              .json({ error: 'Ungültiges JSON im filters-Parameter.' });
          }
        }

        const parsedPage = req.query.page !== undefined ? Number(req.query.page) : 1;
        const parsedLimit = req.query.limit !== undefined ? Number(req.query.limit) : 50;

        const result = await queryPaginatedCollectionRecords({
          siteId,
          collectionId,
          access,
          page: Number.isFinite(parsedPage) ? parsedPage : 1,
          limit: Number.isFinite(parsedLimit) ? parsedLimit : 50,
          search:
            typeof req.query.search === 'string' ? req.query.search : undefined,
          sortField:
            typeof req.query.sortField === 'string'
              ? req.query.sortField
              : undefined,
          sortDir:
            typeof req.query.sortDir === 'string'
              ? req.query.sortDir
              : undefined,
          filters: parsedFilters,
        });

        if (!result) {
          return res.status(404).json({ error: 'Collection nicht gefunden.' });
        }

        res.json(result);
      } catch (error: any) {
        if (error instanceof AccessForbiddenError) {
          return res.status(403).json({ error: error.message });
        }
        res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Datensätze konnten nicht geladen werden.'
          ),
        });
      }
    }
  );

  // ==========================================================================
  // SECURED DACH EXCEL / CSV EXPORT & IMPORT (Stage 8C)
  // ==========================================================================
  app.get(
    '/api/sites/:siteId/collections/:collectionId/export.csv',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const collectionId = Number(req.params.collectionId);
        if (
          !Number.isInteger(siteId) ||
          siteId <= 0 ||
          !Number.isInteger(collectionId) ||
          collectionId <= 0
        ) {
          return res
            .status(400)
            .json({ error: 'Ungültige Site- oder Collection-ID.' });
        }

        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }

        let parsedFilters: Record<string, string> | undefined;
        if (typeof req.query.filters === 'string' && req.query.filters.trim()) {
          if (req.query.filters.length > 4000) {
            return res.status(400).json({ error: 'Filter-Parameter zu lang.' });
          }
          try {
            const rawObj = JSON.parse(req.query.filters);
            if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
              return res
                .status(400)
                .json({ error: 'filters-Parameter muss ein JSON-Objekt sein.' });
            }
            const safeMap: Record<string, string> = Object.create(null);
            for (const [k, v] of Object.entries(rawObj)) {
              if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
                continue;
              }
              if (v !== undefined && v !== null && String(v).trim() !== '') {
                safeMap[k] = String(v);
              }
            }
            parsedFilters = safeMap;
          } catch {
            return res
              .status(400)
              .json({ error: 'Ungültiges JSON im filters-Parameter.' });
          }
        }

        const searchStr =
          typeof req.query.search === 'string' ? req.query.search : undefined;
        const sortField =
          typeof req.query.sortField === 'string'
            ? req.query.sortField
            : undefined;
        const sortDir =
          typeof req.query.sortDir === 'string' ? req.query.sortDir : undefined;

        const exportData = await queryCollectionRecordsForExport({
          siteId,
          collectionId,
          access,
          maxRows: CSV_EXPORT_MAX_ROWS,
          search: searchStr,
          sortField,
          sortDir,
          filters: parsedFilters,
        });

        if (!exportData) {
          return res.status(404).json({ error: 'Collection nicht gefunden.' });
        }

        const csvContent = buildCollectionCsvExport({
          schema: exportData.collection.schemaJson ?? [],
          items: exportData.items,
          refLabels: exportData.refLabels,
        });

        const filename = buildSafeExportFilename(exportData.collection.name);

        await writeAuditLog({
          siteId,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
          tenantId: String(exportData.collection.id),
          tenantName: exportData.collection.name,
          action: 'collection.export_csv',
          targetType: 'siteCollection',
          targetId: String(exportData.collection.id),
          beforeSummary: {},
          afterSummary: {
            exportedCount: exportData.items.length,
            truncated: exportData.truncated,
            hasSearch: Boolean(searchStr?.trim()),
            filterCount: parsedFilters ? Object.keys(parsedFilters).length : 0,
            role: access.role,
          },
        });

        applyPrivateNoStoreHeaders(res);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${filename}"`
        );
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Export-Count', String(exportData.items.length));
        res.setHeader('X-Export-Limit', String(CSV_EXPORT_MAX_ROWS));
        res.setHeader(
          'X-Export-Truncated',
          exportData.truncated ? 'true' : 'false'
        );
        res.setHeader(
          'Access-Control-Expose-Headers',
          'Content-Disposition, X-Export-Count, X-Export-Limit, X-Export-Truncated'
        );
        return res.status(200).send(Buffer.from(csvContent, 'utf8'));
      } catch (error: any) {
        if (error instanceof AccessForbiddenError) {
          return res.status(403).json({ error: error.message });
        }
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'CSV-Export fehlgeschlagen.'
          ),
        });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/collections/:collectionId/import-csv',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const collectionId = Number(req.params.collectionId);
        if (
          !Number.isInteger(siteId) ||
          siteId <= 0 ||
          !Number.isInteger(collectionId) ||
          collectionId <= 0
        ) {
          return res
            .status(400)
            .json({ error: 'Ungültige Site- oder Collection-ID.' });
        }

        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }

        // Strict RBAC: customer and read-only roles (e.g. viewer) are ALWAYS HTTP 403
        if (access.role === 'customer') {
          return res.status(403).json({
            error: 'Kundenportal-Konten dürfen keinen CSV-Import ausführen.',
          });
        }
        if (!canWriteSiteRecords(access)) {
          return res.status(403).json({
            error: `Keine Schreibrechte für Rolle "${access.role}".`,
          });
        }
        let allowedRefCollectionIds: Set<number> | null = null;
        if (!access.isSuperAdmin && access.role !== 'customer') {
          const [allSiteModules, allSiteCollections] = await Promise.all([
            db.select().from(modules).where(eq(modules.siteId, siteId)),
            db
              .select()
              .from(siteCollections)
              .where(eq(siteCollections.siteId, siteId)),
          ]);
          const empScope = buildEmployeeAccessScope(
            access,
            allSiteModules,
            allSiteCollections
          );
          if (!empScope.allowedCollectionIds.has(collectionId)) {
            return res.status(403).json({
              error:
                'Kein Zugriff auf diese Collection (Modul nicht für deine Rolle freigegeben).',
            });
          }
          allowedRefCollectionIds = empScope.allowedCollectionIds;
        }

        const [targetCol] = await db
          .select()
          .from(siteCollections)
          .where(
            and(
              eq(siteCollections.id, collectionId),
              eq(siteCollections.siteId, siteId)
            )
          );
        if (!targetCol) {
          return res.status(404).json({ error: 'Collection nicht gefunden.' });
        }

        const rawDelimiter = req.body?.delimiter;
        const delimiter: ';' | ',' | 'auto' =
          rawDelimiter === ';' || rawDelimiter === ',' ? rawDelimiter : 'auto';

        const result = await importCollectionFromCsv({
          siteId,
          collection: targetCol,
          csvText: req.body?.csvText,
          columnMapping: req.body?.columnMapping,
          delimiter,
          duplicateKeyField:
            typeof req.body?.duplicateKeyField === 'string'
              ? req.body.duplicateKeyField
              : null,
          allowedRefCollectionIds,
        });

        await writeAuditLog({
          siteId,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
          tenantId: String(targetCol.id),
          tenantName: targetCol.name,
          action: 'collection.import_csv',
          targetType: 'siteCollection',
          targetId: String(targetCol.id),
          beforeSummary: {},
          afterSummary: {
            importedCount: result.importedCount,
            skippedDuplicatesCount: result.skippedDuplicatesCount,
            errorCount: result.errorCount,
            totalRows: result.totalRows,
            duplicateKeyField: result.duplicateKeyField,
            role: access.role,
          },
        });

        if (result.importedCount > 0) {
          await invalidateSiteCacheById(siteId);
        }

        return res.status(200).json(result);
      } catch (error: any) {
        if (error instanceof CsvImportBadRequestError) {
          return res.status(400).json({ error: error.message });
        }
        if (error instanceof AccessForbiddenError) {
          return res.status(403).json({ error: error.message });
        }
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'CSV-Import fehlgeschlagen.'
          ),
        });
      }
    }
  );

  async function handleComputeModuleMetrics(
    req: AuthRequest,
    res: express.Response
  ) {
    try {
      const siteId = Number(req.params.siteId);
      const moduleId = Number(req.params.moduleId);
      if (
        !Number.isInteger(siteId) ||
        siteId <= 0 ||
        !Number.isInteger(moduleId) ||
        moduleId <= 0
      ) {
        return res.status(400).json({ error: 'Ungültige Site- oder Modul-ID.' });
      }

      const access = await resolveSiteAccess(
        siteId,
        req.dbUserId!,
        req.user?.email ?? ''
      );
      if (!access) {
        return res.status(404).json({ error: 'Website nicht gefunden.' });
      }

      const [mod] = await db
        .select()
        .from(modules)
        .where(and(eq(modules.id, moduleId), eq(modules.siteId, siteId)));
      if (!mod) {
        return res.status(404).json({ error: 'Modul nicht gefunden.' });
      }
      if (access.role === 'customer' && !mod.frontendVisible) {
        return res.status(403).json({ error: 'Kein Zugriff auf dieses Modul.' });
      }
      if (
        !access.isSuperAdmin &&
        access.role !== 'customer' &&
        !isModuleAllowedForEmployee(access, mod)
      ) {
        return res.status(403).json({ error: 'Kein Zugriff auf dieses Modul.' });
      }

      const result = await computeModuleSqlMetrics({
        siteId,
        moduleId,
        access,
      });
      if (!result) {
        return res.status(404).json({ error: 'Modul nicht gefunden.' });
      }

      res.json(result);
    } catch (error: any) {
      if (error instanceof AccessForbiddenError) {
        return res.status(403).json({ error: error.message });
      }
      res.status(500).json({
        error: redactSecretPatterns(
          error?.message || 'Modul-Kennzahlen konnten nicht berechnet werden.'
        ),
      });
    }
  }

  app.post(
    '/api/sites/:siteId/modules/:moduleId/metrics',
    requireAuth,
    handleComputeModuleMetrics
  );
  app.get(
    '/api/sites/:siteId/modules/:moduleId/metrics',
    requireAuth,
    handleComputeModuleMetrics
  );

  app.patch(
    '/api/sites/:siteId',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const patch: Record<string, unknown> = {};
        if (typeof req.body?.name === 'string') patch.name = req.body.name;
        if (typeof req.body?.domain === 'string') {
          const rawDomain = req.body.domain.trim();
          if (rawDomain === '') {
            patch.domain = '';
          } else {
            const validHost = normalizePublicHostname(rawDomain);
            if (!validHost) {
              return res.status(400).json({ error: 'Ungültige Domain.' });
            }
            patch.domain = validHost;
          }
        }
        if (typeof req.body?.description === 'string')
          patch.description = req.body.description;
        if (typeof req.body?.systemPrompt === 'string')
          patch.systemPrompt = req.body.systemPrompt;
        if (typeof req.body?.gitRepoUrl === 'string') {
          try {
            patch.gitRepoUrl = validateSafeExternalUrl(
              req.body.gitRepoUrl,
              'Git-Repo-URL'
            );
          } catch (urlErr: any) {
            return res
              .status(400)
              .json({ error: urlErr?.message || 'Ungültige Git-Repo-URL.' });
          }
        }
        if (
          typeof req.body?.defaultWindowSize === 'number' &&
          req.body.defaultWindowSize >= 1 &&
          req.body.defaultWindowSize <= 50
        ) {
          patch.defaultWindowSize = Math.floor(req.body.defaultWindowSize);
        }
        if (
          req.body?.providerWindowConfig &&
          typeof req.body.providerWindowConfig === 'object'
        ) {
          patch.providerWindowConfig = sanitizeProviderWindowConfig(
            req.body.providerWindowConfig,
            adminAccess.site.providerWindowConfig
          );
        }
        if (
          req.body?.designTokens &&
          typeof req.body.designTokens === 'object'
        ) {
          patch.designTokens = sanitizeDesignTokens(
            req.body.designTokens,
            adminAccess.site.designTokens
          );
        }

        const previousDomain = adminAccess.site.domain;
        const updated = await updateSiteConfig(siteId, req.dbUserId!, patch, {
          skipOwnerCheck: true,
        });
        if (!updated) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }
        await invalidateSiteCacheById(siteId, {
          slug: updated.slug,
          domain: updated.domain,
          extraDomains: previousDomain ? [previousDomain] : [],
        });
        res.json(updated);
      } catch (error: any) {
        if (isPgUniqueViolation(error)) {
          return res.status(409).json({
            error: 'Slug oder Domain wird bereits von einer anderen Website verwendet.',
          });
        }
        res
          .status(500)
          .json({ error: error.message || 'Fehler beim Aktualisieren' });
      }
    }
  );

  app.delete(
    '/api/sites/:siteId',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const oldSlug = adminAccess.site.slug;
        const oldDomain = adminAccess.site.domain;
        const deleted = await deleteOwnedSite(siteId, req.dbUserId!, {
          skipOwnerCheck: true,
        });
        if (!deleted) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }
        await invalidatePublicSiteCache({
          siteId,
          slug: oldSlug,
          domain: oldDomain,
        });
        res.json({ deleted: true });
      } catch (error: any) {
        res
          .status(500)
          .json({ error: error.message || 'Fehler beim Löschen' });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/modules',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const name = String(req.body?.name ?? '').trim();
        if (!name) {
          return res.status(400).json({ error: 'Modul-Name erforderlich.' });
        }
        let validatedParentId: number | null = null;
        if (
          req.body?.parentId !== undefined &&
          req.body?.parentId !== null &&
          req.body?.parentId !== ''
        ) {
          const siteModules = await db
            .select({ id: modules.id, parentId: modules.parentId })
            .from(modules)
            .where(eq(modules.siteId, siteId));
          const parentCheck = validateModuleParentAssignment({
            parentId: req.body.parentId,
            siteModules,
          });
          if (!parentCheck.ok) {
            return res.status(400).json({ error: parentCheck.error });
          }
          validatedParentId = parentCheck.parentId;
        }
        const created = await createModuleForSite(
          siteId,
          req.dbUserId!,
          {
            parentId: validatedParentId,
            name,
            moduleType: req.body?.moduleType,
            executionLayer: req.body?.executionLayer,
            frontendVisible: req.body?.frontendVisible,
            aiProvider: req.body?.aiProvider,
            aiModel: req.body?.aiModel,
            repoUrl: validateSafeExternalUrl(req.body?.repoUrl, 'Repo-URL'),
            externalAppUrl: validateSafeExternalUrl(
              req.body?.externalAppUrl,
              'Live-Applet-URL'
            ),
            stateJson:
              req.body?.stateJson && typeof req.body.stateJson === 'object'
                ? sanitizeModuleState(req.body.stateJson, name)
                : undefined,
          },
          { skipOwnerCheck: true }
        );
        if (!created) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }
        await invalidateSiteCacheById(siteId);
        res.status(201).json(created);
      } catch (error: any) {
        const status =
          error?.message?.includes('muss mit https://') ||
          error?.message?.includes('keine gültige URL') ||
          error?.message?.includes('ist zu lang')
            ? 400
            : 500;
        res
          .status(status)
          .json({ error: error.message || 'Fehler beim Anlegen' });
      }
    }
  );

  app.patch(
    '/api/sites/:siteId/modules/:moduleId',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const moduleId = Number(req.params.moduleId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        if (!Number.isInteger(moduleId) || moduleId <= 0) {
          return res.status(400).json({ error: 'Ungültige Modul-ID.' });
        }
        const [beforeMod] = await db
          .select()
          .from(modules)
          .where(and(eq(modules.id, moduleId), eq(modules.siteId, siteId)));
        if (!beforeMod) {
          return res.status(404).json({ error: 'Modul nicht gefunden.' });
        }

        const patch: Record<string, unknown> = {};
        if (typeof req.body?.name === 'string') patch.name = req.body.name;
        if (req.body?.parentId !== undefined) {
          const siteModules = await db
            .select({ id: modules.id, parentId: modules.parentId })
            .from(modules)
            .where(eq(modules.siteId, siteId));
          const parentCheck = validateModuleParentAssignment({
            moduleId,
            parentId: req.body.parentId,
            siteModules,
          });
          if (!parentCheck.ok) {
            return res.status(400).json({ error: parentCheck.error });
          }
          patch.parentId = parentCheck.parentId;
        }
        if (typeof req.body?.executionLayer === 'string')
          patch.executionLayer = req.body.executionLayer;
        if (typeof req.body?.frontendVisible === 'boolean')
          patch.frontendVisible = req.body.frontendVisible;
        if (typeof req.body?.aiProvider === 'string')
          patch.aiProvider = req.body.aiProvider;
        if (typeof req.body?.aiModel === 'string')
          patch.aiModel = req.body.aiModel;
        if (typeof req.body?.repoUrl === 'string')
          patch.repoUrl = validateSafeExternalUrl(
            req.body.repoUrl,
            'GitHub-Repo-URL'
          );
        if (typeof req.body?.externalAppUrl === 'string')
          patch.externalAppUrl = validateSafeExternalUrl(
            req.body.externalAppUrl,
            'Live-Applet-URL'
          );
        if (typeof req.body?.submodulePath === 'string')
          patch.submodulePath = req.body.submodulePath;
        if (typeof req.body?.branch === 'string')
          patch.branch = req.body.branch;
        if (typeof req.body?.commitHash === 'string')
          patch.commitHash = req.body.commitHash;
        if (req.body?.stateJson && typeof req.body.stateJson === 'object') {
          patch.stateJson = sanitizeModuleState(
            req.body.stateJson,
            typeof req.body?.name === 'string' && req.body.name.trim()
              ? req.body.name.trim()
              : beforeMod.name
          );
        }
        if (Array.isArray(req.body?.handoffLog))
          patch.handoffLog = req.body.handoffLog;

        if (
          typeof req.body?.latestMetaPrompt === 'string' &&
          patch.stateJson === undefined
        ) {
          const cleanedPrompt = req.body.latestMetaPrompt.trim().slice(0, 24_000);
          patch.stateJson = {
            ...beforeMod.stateJson,
            latestMetaPrompt: cleanedPrompt || undefined,
          };
        }

        const shouldSnapshot =
          patch.stateJson !== undefined ||
          patch.name !== undefined ||
          patch.parentId !== undefined ||
          patch.executionLayer !== undefined ||
          patch.frontendVisible !== undefined ||
          patch.externalAppUrl !== undefined ||
          patch.repoUrl !== undefined ||
          patch.submodulePath !== undefined;

        if (shouldSnapshot) {
          const note =
            patch.stateJson !== undefined
              ? `Blöcke/Inhalte geändert (${beforeMod.stateJson?.headline || beforeMod.name})`
              : patch.name !== undefined
                ? `Struktur geändert (${beforeMod.name})`
                : `Modul-Einstellungen geändert (${beforeMod.name})`;
          await saveModuleSnapshot({
            siteId,
            moduleId,
            stateJson: beforeMod.stateJson,
            latestMetaPrompt: beforeMod.stateJson?.latestMetaPrompt ?? null,
            source: 'Manuell',
            note,
            createdByUserId: req.dbUserId ?? null,
          });
        }

        const updated = await updateModuleForSite(
          siteId,
          moduleId,
          req.dbUserId!,
          patch,
          { skipOwnerCheck: true }
        );
        if (!updated) {
          return res.status(404).json({ error: 'Modul nicht gefunden.' });
        }
        await invalidateSiteCacheById(siteId);
        res.json(updated);
      } catch (error: any) {
        const status =
          error?.message?.includes('muss mit https://') ||
          error?.message?.includes('keine gültige URL') ||
          error?.message?.includes('ist zu lang')
            ? 400
            : 500;
        res
          .status(status)
          .json({ error: error.message || 'Fehler beim Aktualisieren' });
      }
    }
  );

  app.delete(
    '/api/sites/:siteId/modules/:moduleId',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const moduleId = Number(req.params.moduleId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        if (!Number.isInteger(moduleId) || moduleId <= 0) {
          return res.status(400).json({ error: 'Ungültige Modul-ID.' });
        }
        const deleted = await deleteModuleForSite(
          siteId,
          moduleId,
          req.dbUserId!,
          { skipOwnerCheck: true }
        );
        if (!deleted) {
          return res.status(404).json({ error: 'Modul nicht gefunden.' });
        }
        await invalidateSiteCacheById(siteId);
        res.json({ deleted: true });
      } catch (error: any) {
        res
          .status(500)
          .json({ error: error.message || 'Fehler beim Löschen' });
      }
    }
  );

  async function authorizeModuleSnapshotsAccess(
    req: AuthRequest,
    res: express.Response,
    siteId: number,
    moduleId: number
  ) {
    if (!Number.isInteger(siteId) || siteId <= 0) {
      res.status(400).json({ error: 'Ungültige Website-ID.' });
      return null;
    }
    if (!Number.isInteger(moduleId) || moduleId <= 0) {
      res.status(400).json({ error: 'Ungültige Modul-ID.' });
      return null;
    }
    const access = await resolveSiteAccess(
      siteId,
      req.dbUserId!,
      req.user?.email ?? ''
    );
    if (!access) {
      res
        .status(404)
        .json({ error: 'Website nicht gefunden oder kein Zugriff.' });
      return null;
    }
    // SEC-07: Module snapshots (GET, restore, DELETE) are strictly super_admin / owner only
    if (!access.isSuperAdmin) {
      res.status(403).json({
        error:
          'Keine Berechtigung für den Modul-Versionsverlauf (nur Site-Owner und super_admin).',
      });
      return null;
    }
    const [mod] = await db
      .select()
      .from(modules)
      .where(and(eq(modules.id, moduleId), eq(modules.siteId, siteId)));
    if (!mod) {
      res.status(404).json({ error: 'Modul nicht gefunden.' });
      return null;
    }
    return { access, mod };
  }

  app.get(
    '/api/sites/:siteId/modules/:moduleId/snapshots',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const moduleId = Number(req.params.moduleId);
        const ctx = await authorizeModuleSnapshotsAccess(
          req,
          res,
          siteId,
          moduleId
        );
        if (!ctx) return;

        const snapshots = await listModuleSnapshots(siteId, moduleId);
        res.json(snapshots);
      } catch (error: any) {
        console.error(
          '[moduleSnapshots] GET error:',
          redactSecretPatterns(error?.message || String(error))
        );
        res.status(500).json({
          error: 'Fehler beim Laden des Modul-Versionsverlaufs.',
        });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/modules/:moduleId/snapshots/:snapshotId/restore',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const moduleId = Number(req.params.moduleId);
        const snapshotId = Number(req.params.snapshotId);
        const ctx = await authorizeModuleSnapshotsAccess(
          req,
          res,
          siteId,
          moduleId
        );
        if (!ctx) return;
        if (!Number.isInteger(snapshotId) || snapshotId <= 0) {
          return res.status(400).json({ error: 'Ungültige Snapshot-ID.' });
        }

        // Load chosen snapshot FIRST so pruning on safety-backup cannot remove it
        const targetSnapshot = await getModuleSnapshotById(
          siteId,
          moduleId,
          snapshotId
        );
        if (
          !targetSnapshot ||
          targetSnapshot.siteId !== siteId ||
          targetSnapshot.moduleId !== moduleId
        ) {
          return res.status(404).json({ error: 'Snapshot nicht gefunden.' });
        }

        // Save current state as safety snapshot before restoring
        await saveModuleSnapshot({
          siteId,
          moduleId,
          stateJson: ctx.mod.stateJson,
          latestMetaPrompt: ctx.mod.stateJson?.latestMetaPrompt ?? null,
          source: 'Wiederherstellung',
          note: 'Vor Wiederherstellung gesichert',
          createdByUserId: req.dbUserId ?? null,
        });

        const restoredState: ModuleStateTree = {
          ...targetSnapshot.stateJson,
          ...(targetSnapshot.latestMetaPrompt !== null
            ? { latestMetaPrompt: targetSnapshot.latestMetaPrompt }
            : {}),
        };

        const [restoredModule] = await db
          .update(modules)
          .set({
            stateJson: restoredState,
            updatedAt: new Date(),
          })
          .where(and(eq(modules.id, moduleId), eq(modules.siteId, siteId)))
          .returning();

        if (!restoredModule) {
          return res.status(404).json({ error: 'Modul nicht gefunden.' });
        }

        await invalidateSiteCacheById(siteId);

        await writeAuditLog({
          siteId,
          actorUid: req.user?.uid ?? `user-${req.dbUserId}`,
          actorEmail: req.user?.email ?? ctx.access.email ?? '',
          action: 'module.snapshot.restore',
          targetType: 'module',
          targetId: String(moduleId),
          beforeSummary: {
            headline: ctx.mod.stateJson?.headline ?? ctx.mod.name,
            blocksCount: Array.isArray(ctx.mod.stateJson?.blocks)
              ? ctx.mod.stateJson.blocks.length
              : 0,
          },
          afterSummary: {
            restoredSnapshotId: targetSnapshot.id,
            restoredSource: targetSnapshot.source,
            headline: restoredState.headline,
            blocksCount: Array.isArray(restoredState.blocks)
              ? restoredState.blocks.length
              : 0,
          },
        });

        const snapshots = await listModuleSnapshots(siteId, moduleId);
        res.json({ module: restoredModule, snapshots });
      } catch (error: any) {
        console.error(
          '[moduleSnapshots] RESTORE error:',
          redactSecretPatterns(error?.message || String(error))
        );
        res.status(500).json({
          error: 'Fehler beim Wiederherstellen des Modul-Snapshots.',
        });
      }
    }
  );

  app.delete(
    '/api/sites/:siteId/modules/:moduleId/snapshots/:snapshotId',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const moduleId = Number(req.params.moduleId);
        const snapshotId = Number(req.params.snapshotId);
        const ctx = await authorizeModuleSnapshotsAccess(
          req,
          res,
          siteId,
          moduleId
        );
        if (!ctx) return;
        if (!Number.isInteger(snapshotId) || snapshotId <= 0) {
          return res.status(400).json({ error: 'Ungültige Snapshot-ID.' });
        }

        const deleted = await deleteModuleSnapshotById(
          siteId,
          moduleId,
          snapshotId
        );
        if (!deleted) {
          return res.status(404).json({ error: 'Snapshot nicht gefunden.' });
        }

        await writeAuditLog({
          siteId,
          actorUid: req.user?.uid ?? `user-${req.dbUserId}`,
          actorEmail: req.user?.email ?? ctx.access.email ?? '',
          action: 'module.snapshot.delete',
          targetType: 'module_snapshot',
          targetId: String(deleted.id),
          beforeSummary: {
            moduleId,
            source: deleted.source,
            note: deleted.note,
            createdAt: deleted.createdAt,
          },
          afterSummary: { deleted: true },
        });

        const snapshots = await listModuleSnapshots(siteId, moduleId);
        res.json({ deletedId: deleted.id, snapshots });
      } catch (error: any) {
        console.error(
          '[moduleSnapshots] DELETE error:',
          redactSecretPatterns(error?.message || String(error))
        );
        res.status(500).json({
          error: 'Fehler beim Löschen des Modul-Snapshots.',
        });
      }
    }
  );

  // Validated File Upload endpoint to import a module JSON, handoff snapshot, or frozen-core-bundle/v1 module package
  app.post(
    '/api/sites/:siteId/modules/import',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const payload = req.body?.payload;
        const targetModuleId = req.body?.targetModuleId
          ? Number(req.body.targetModuleId)
          : null;

        if (!payload || typeof payload !== 'object') {
          return res
            .status(400)
            .json({ error: 'Ungültiges JSON-Import-Paket.' });
        }

        const pObj = payload as Record<string, unknown>;
        const isUnifiedBundle =
          typeof pObj.schemaVersion === 'string' ||
          Array.isArray(pObj.modules) ||
          Boolean(pObj.module && typeof pObj.module === 'object') ||
          Array.isArray(pObj.collections) ||
          Array.isArray(pObj.requiredCollections) ||
          Boolean(pObj.bundleJson) ||
          Boolean(pObj.collectionsSchemaJson);

        if (!isUnifiedBundle) {
          const rawState = (pObj.stateJson as Record<string, unknown>) ?? pObj;
          if (
            typeof rawState?.headline !== 'string' ||
            !Array.isArray(rawState?.blocks)
          ) {
            return res.status(400).json({
              error:
                'Hochgeladene Datei muss mindestens "headline" und "blocks" im Modul-Schema oder ein frozen-core-bundle/v1 Paket enthalten.',
            });
          }
        }

        const plan = await parseAndPlanBundleImport(
          siteId,
          req.dbUserId!,
          payload,
          { targetModuleId, scope: 'module', skipOwnerCheck: true }
        );

        const applied = await applyBundleImportTransaction(
          siteId,
          req.dbUserId!,
          req.user!.uid,
          req.user?.email ?? '',
          plan,
          { skipOwnerCheck: true }
        );

        const refreshed = await getSiteBundle(siteId, req.dbUserId!, true);
        if (!refreshed) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }

        const resultModId =
          applied.updatedModules[0] ?? applied.createdModules[0] ?? targetModuleId;
        const resultMod = resultModId
          ? refreshed.modules.find((m) => m.id === resultModId)
          : undefined;

        if (!resultMod && targetModuleId) {
          return res.status(404).json({ error: 'Zielmodul nicht gefunden.' });
        }

        await invalidateSiteCacheById(siteId);

        const statusCode = applied.createdModules.length > 0 ? 201 : 200;
        if (resultMod) {
          return res.status(statusCode).json(resultMod);
        }
        return res.status(statusCode).json({ applied });
      } catch (error: any) {
        const msg = error?.message || 'Import fehlgeschlagen';
        const status =
          msg.includes('Ungültig') ||
          msg.includes('muss mit https://') ||
          msg.includes('weder Module')
            ? 400
            : 500;
        res.status(status).json({ error: msg });
      }
    }
  );

  // Central Database Collection, Asset Upload & Record endpoints
  app.post(
    '/api/sites/:siteId/collections',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const name = String(req.body?.name ?? '').trim();
        const schemaJson = Array.isArray(req.body?.schemaJson)
          ? req.body.schemaJson
          : [{ name: 'title', type: 'text', required: true }];
        if (!name) {
          return res
            .status(400)
            .json({ error: 'Collection-Name erforderlich.' });
        }
        const created = await createCollectionForSite(
          siteId,
          req.dbUserId!,
          name,
          schemaJson,
          { skipOwnerCheck: true }
        );
        if (!created) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }
        await invalidateSiteCacheById(siteId);
        res.status(201).json(created);
      } catch (error: any) {
        if (error instanceof RecordValidationError) {
          return res.status(400).json({ error: error.message });
        }
        res.status(500).json({ error: error.message || 'Fehler beim Erstellen' });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/assets/images',
    requireAuth,
    uploadRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Site-ID.' });
        }

        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Upload-Rechte für Rolle "${access.role}".` });
        }
        if (access.role === 'customer') {
          if (
            !Number.isInteger(access.customerRecordId) ||
            (access.customerRecordId ?? 0) <= 0
          ) {
            return res.status(403).json({
              error: 'Kundenkonto ist keinem gültigen Datensatz zugeordnet.',
            });
          }
          const colId = Number(req.body?.collectionId);
          if (!Number.isInteger(colId) || colId <= 0) {
            return res.status(403).json({
              error: 'Kunden-Uploads erfordern eine gültige, schreibbare Collection.',
            });
          }
          const customerAccessError = await checkCustomerRecordAccess(
            siteId,
            access,
            colId,
            undefined,
            undefined,
            'create'
          );
          if (customerAccessError) {
            return res.status(403).json({ error: customerAccessError });
          }
        } else if (!access.isSuperAdmin) {
          const hasCollectionId =
            req.body?.collectionId !== undefined &&
            req.body?.collectionId !== null &&
            req.body?.collectionId !== '';
          const hasModuleId =
            req.body?.moduleId !== undefined &&
            req.body?.moduleId !== null &&
            req.body?.moduleId !== '';
          if (!hasCollectionId && !hasModuleId) {
            return res.status(400).json({
              error: 'collectionId oder moduleId für Bild-Uploads erforderlich.',
            });
          }
          if (hasCollectionId) {
            const colId = Number(req.body.collectionId);
            if (!Number.isInteger(colId) || colId <= 0) {
              return res.status(400).json({ error: 'Ungültige collectionId.' });
            }
            if (!(await checkEmployeeCollectionAccess(siteId, access, colId))) {
              return res.status(403).json({
                error: 'Kein Zugriff auf diese Collection für Bild-Uploads.',
              });
            }
          }
          if (hasModuleId) {
            const modId = Number(req.body.moduleId);
            if (!Number.isInteger(modId) || modId <= 0) {
              return res.status(400).json({ error: 'Ungültige moduleId.' });
            }
            const [mod] = await db
              .select()
              .from(modules)
              .where(and(eq(modules.id, modId), eq(modules.siteId, siteId)));
            if (!mod || !isModuleAllowedForEmployee(access, mod)) {
              return res.status(403).json({
                error: 'Kein Zugriff auf dieses Modul für Bild-Uploads.',
              });
            }
          }
        }

        const rawFileName = String(req.body?.fileName ?? 'image.png')
          .replace(/[^a-zA-Z0-9._-]+/g, '_')
          .slice(0, 120);
        const rawMime = String(req.body?.mimeType ?? '')
          .trim()
          .toLowerCase();
        const rawData = String(req.body?.dataBase64 ?? '').trim();

        const allowedMimes = new Set([
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/gif',
        ]);
        if (!allowedMimes.has(rawMime)) {
          return res.status(400).json({
            error:
              'Nur PNG-, JPEG-, WebP- oder GIF-Bilder sind erlaubt (kein SVG).',
          });
        }

        const base64Clean = rawData.replace(/^data:[^;]+;base64,/i, '');
        if (!base64Clean || !/^[A-Za-z0-9+/=]+$/.test(base64Clean)) {
          return res.status(400).json({ error: 'Ungültige Bilddaten.' });
        }

        const buf = Buffer.from(base64Clean, 'base64');
        if (buf.length === 0 || buf.length > MAX_IMAGE_UPLOAD_BYTES) {
          return res.status(400).json({
            error: 'Bild ist leer oder überschreitet das Limit von 2 MB.',
          });
        }

        // Verify magic bytes match declared MIME type
        const isPng =
          buf.length >= 8 &&
          buf[0] === 0x89 &&
          buf[1] === 0x50 &&
          buf[2] === 0x4e &&
          buf[3] === 0x47;
        const isJpeg =
          buf.length >= 3 &&
          buf[0] === 0xff &&
          buf[1] === 0xd8 &&
          buf[2] === 0xff;
        const isGif =
          buf.length >= 6 &&
          buf.subarray(0, 3).toString('ascii') === 'GIF';
        const isWebp =
          buf.length >= 12 &&
          buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
          buf.subarray(8, 12).toString('ascii') === 'WEBP';

        const magicMatches =
          (rawMime === 'image/png' && isPng) ||
          (rawMime === 'image/jpeg' && isJpeg) ||
          (rawMime === 'image/gif' && isGif) ||
          (rawMime === 'image/webp' && isWebp);

        if (!magicMatches) {
          return res.status(400).json({
            error:
              'Dateiinhalt stimmt nicht mit dem angegebenen Bildformat überein.',
          });
        }

        const isPublicRequested =
          req.body?.isPublic === true ||
          String(req.body?.visibility ?? '').toLowerCase() === 'public';
        // Only super_admin or staff with explicit canPublish permission may publish public assets
        const isPublicAsset =
          isPublicRequested && (access.isSuperAdmin || access.canPublish);

        const stored = await storeValidatedImage({
          siteId,
          buffer: buf,
          mimeType: rawMime,
          isPublic: isPublicAsset,
        });

        const created = await createImageAssetForSite({
          siteId,
          uploadedByUserId: req.dbUserId!,
          fileName: rawFileName || 'bild',
          mimeType: rawMime,
          sizeBytes: buf.length,
          dataBase64: stored.dataBase64,
          storageProvider: stored.provider,
          storageKey: stored.storageKey,
          externalUrl: stored.externalUrl,
        });

        await writeAuditLog({
          siteId,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
          action: 'asset.upload',
          targetType: 'site_asset',
          targetId: created.id,
          afterSummary: {
            mimeType: created.mimeType,
            sizeBytes: created.sizeBytes,
            storageProvider: created.storageProvider,
            isPublic: Boolean(created.externalUrl),
          },
        });

        res.status(201).json({
          id: created.id,
          url: created.externalUrl || `/api/sites/${siteId}/assets/${created.id}`,
          fileName: created.fileName,
          mimeType: created.mimeType,
          sizeBytes: created.sizeBytes,
          storageProvider: created.storageProvider,
          externalUrl: created.externalUrl ?? null,
        });
      } catch (error: any) {
        const statusCode =
          error instanceof StorageAdapterError ? error.statusCode : 500;
        res.status(statusCode).json({
          error: redactSecretPatterns(
            error?.message || 'Bild-Upload fehlgeschlagen.'
          ),
        });
      }
    }
  );

  async function handleServeSiteImageAsset(
    req: AuthRequest,
    res: express.Response
  ) {
    try {
      const siteId = Number(req.params.siteId);
      const assetId = String(req.params.assetId ?? '').trim();
      if (
        !Number.isInteger(siteId) ||
        siteId <= 0 ||
        !/^[a-zA-Z0-9_-]{4,80}$/.test(assetId)
      ) {
        return res.status(400).json({ error: 'Ungültige Asset-Anfrage.' });
      }

      const access = await resolveSiteAccess(
        siteId,
        req.dbUserId!,
        req.user?.email ?? ''
      );
      if (!access) {
        return res.status(404).json({ error: 'Website nicht gefunden.' });
      }

      const asset = await getImageAssetForSite(siteId, assetId);
      if (!asset) {
        return res.status(404).json({ error: 'Bild nicht gefunden.' });
      }

      // SEC-14a: Enforce strict per-asset authorization for customer & non-super_admin roles.
      // Owner & super_admin retain full access to all site assets; uploaders can access their own uploads.
      if (!access.isSuperAdmin && asset.uploadedByUserId !== req.dbUserId) {
        const candidateUrls = [
          `/api/sites/${siteId}/assets/${asset.id}`,
          `/api/sites/${siteId}/assets/images/${asset.id}`,
        ];
        if (asset.externalUrl && asset.externalUrl.trim()) {
          candidateUrls.push(asset.externalUrl.trim());
        }

        const pool = createPool();
        const [allModules, allCollections, refRecordsRes] = await Promise.all([
          db.select().from(modules).where(eq(modules.siteId, siteId)),
          db
            .select()
            .from(siteCollections)
            .where(eq(siteCollections.siteId, siteId)),
          pool.query<{
            id: number;
            collection_id: number;
            data_json: Record<string, unknown> | null;
          }>(
            `SELECT id, collection_id, data_json
             FROM "site_records"
             WHERE site_id = $1
               AND EXISTS (
                 SELECT 1
                 FROM jsonb_each_text(data_json) AS kv
                 WHERE kv.value = ANY($2::text[])
               )
             LIMIT 100`,
            [siteId, candidateUrls]
          ),
        ]);

        let canReadAsset = false;
        if (access.role === 'customer') {
          if (
            access.customerRecordId !== null &&
            access.customerRecordId !== undefined &&
            Number.isInteger(Number(access.customerRecordId)) &&
            Number(access.customerRecordId) > 0
          ) {
            const customerIdNum = Number(access.customerRecordId);
            const customerIdStr = String(customerIdNum);
            const scopeMeta = buildCustomerScopeClassification(
              allModules,
              allCollections
            );
            for (const row of refRecordsRes.rows) {
              const colId = Number(row.collection_id);
              const scopeField = scopeMeta.colScopeMap.get(colId);
              if (scopeField) {
                if (
                  scopeMeta.directVisibleColIds.has(colId) &&
                  String(row.data_json?.[scopeField] ?? '') === customerIdStr
                ) {
                  canReadAsset = true;
                  break;
                }
              } else if (scopeMeta.customerTargetColIds.has(colId)) {
                if (Number(row.id) === customerIdNum) {
                  canReadAsset = true;
                  break;
                }
              } else if (scopeMeta.publicReadColIds.has(colId)) {
                canReadAsset = true;
                break;
              }
            }
          }
        } else {
          const empScope = buildEmployeeAccessScope(
            access,
            allModules,
            allCollections
          );
          for (const row of refRecordsRes.rows) {
            if (empScope.allowedCollectionIds.has(Number(row.collection_id))) {
              canReadAsset = true;
              break;
            }
          }
        }

        if (!canReadAsset) {
          return res.status(403).json({
            error: 'Kein Zugriff auf dieses private Bild-Asset.',
          });
        }
      }

      const buf = await loadImageAssetBuffer({
        siteId,
        storageProvider: asset.storageProvider,
        storageKey: asset.storageKey,
        dataBase64: asset.dataBase64,
      });

      res.setHeader('Content-Type', asset.mimeType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      // Authenticated /api/sites/:siteId/assets/* endpoints always use private caching;
      // explicitly public CDN assets are served via their direct externalUrl.
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.setHeader('Vary', 'Authorization');
      res.send(buf);
    } catch (error: any) {
      const statusCode =
        error instanceof StorageAdapterError ? error.statusCode : 500;
      res.status(statusCode).json({
        error: redactSecretPatterns(
          error?.message || 'Bild konnte nicht geladen werden.'
        ),
      });
    }
  }

  app.get(
    '/api/sites/:siteId/assets/:assetId',
    requireAuth,
    handleServeSiteImageAsset
  );
  app.get(
    '/api/sites/:siteId/assets/images/:assetId',
    requireAuth,
    handleServeSiteImageAsset
  );

  app.post(
    '/api/sites/:siteId/collections/:collectionId/records',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const collectionId = Number(req.params.collectionId);
        if (
          !Number.isInteger(siteId) ||
          siteId <= 0 ||
          !Number.isInteger(collectionId) ||
          collectionId <= 0
        ) {
          return res.status(400).json({ error: 'Ungültige ID.' });
        }

        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Schreibrechte für Rolle "${access.role}".` });
        }
        if (!(await checkEmployeeCollectionAccess(siteId, access, collectionId))) {
          return res.status(403).json({
            error:
              'Kein Zugriff auf diese Collection (Modul nicht für deine Rolle freigegeben).',
          });
        }

        const dataJson = req.body?.dataJson;
        if (!dataJson || typeof dataJson !== 'object' || Array.isArray(dataJson)) {
          return res.status(400).json({ error: 'Datensatz-Objekt fehlt.' });
        }
        const accessErr = await checkCustomerRecordAccess(
          siteId,
          access,
          collectionId,
          dataJson as Record<string, unknown>,
          undefined,
          'create'
        );
        if (accessErr) {
          return res.status(403).json({ error: accessErr });
        }
        const [targetCol] = await db
          .select()
          .from(siteCollections)
          .where(
            and(
              eq(siteCollections.id, collectionId),
              eq(siteCollections.siteId, siteId)
            )
          );
        if (!targetCol) {
          return res
            .status(404)
            .json({ error: 'Collection nicht gefunden.' });
        }

        const siteModulesList = await db
          .select({
            id: modules.id,
            name: modules.name,
            slug: modules.slug,
            stateJson: modules.stateJson,
          })
          .from(modules)
          .where(eq(modules.siteId, siteId));

        const calcResult = applyModuleCalculationsToRecordData({
          collectionName: targetCol.name,
          recordData: dataJson as Record<string, unknown>,
          siteModules: siteModulesList,
        });

        const created = await createRecordForCollection(
          siteId,
          collectionId,
          req.dbUserId!,
          calcResult.mergedData,
          {
            skipOwnerCheck: true,
            customerScope:
              access.role === 'customer'
                ? {
                    isCustomer: true,
                    customerRecordId: access.customerRecordId ?? null,
                  }
                : undefined,
          }
        );
        if (!created) {
          return res
            .status(404)
            .json({ error: 'Collection nicht gefunden.' });
        }

        // Auto-emit standardized Plus/Minus entry into buchungs_journal if module defines journalEmit
        let journalEntryId: number | null = null;
        try {
          const synced = await syncRecordToJournalIfConfigured({
            siteId,
            collectionName: targetCol.name,
            recordId: created.id,
            recordData: (created.dataJson ?? {}) as Record<string, unknown>,
            siteModules: siteModulesList,
            actorEmail: access.email || req.user?.email || '',
          });
          journalEntryId = synced?.id ?? null;
        } catch (journalErr) {
          console.error('Accounting journal auto-sync (create) skipped:', journalErr);
        }

        await writeAuditLog({
          siteId,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
          tenantId: String(targetCol.id),
          tenantName: targetCol.name,
          action: 'record.create',
          targetType: 'siteRecord',
          targetId: String(created.id),
          beforeSummary: {},
          afterSummary: {
            ...created.dataJson,
            ...(journalEntryId ? { _journalEntryId: journalEntryId } : {}),
          },
        });

        await invalidateSiteCacheById(siteId);
        res.status(201).json(created);
      } catch (error: any) {
        if (error instanceof RecordForbiddenError) {
          return res.status(403).json({ error: error.message });
        }
        if (error instanceof RecordValidationError) {
          return res.status(400).json({ error: error.message });
        }
        res
          .status(500)
          .json({ error: error.message || 'Fehler beim Speichern' });
      }
    }
  );

  // Master-KI Full Snapshot Export (no API key required)
  app.get(
    '/api/sites/:siteId/master-snapshot',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const bundle = await getSiteBundle(siteId, req.dbUserId!, true);
        if (!bundle) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }
        const snapshot = buildMasterSnapshotBundle(bundle);
        res.json(snapshot);
      } catch (error: any) {
        res
          .status(500)
          .json({ error: error.message || 'Snapshot fehlgeschlagen' });
      }
    }
  );

  // Unified Bundle Dry-Run & Atomic Import (Master / Module / Design / Database)
  app.post(
    '/api/sites/:siteId/bundles/import',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const payload = req.body?.payload;
        const dryRun = Boolean(req.body?.dryRun);
        const targetModuleId = req.body?.targetModuleId
          ? Number(req.body.targetModuleId)
          : null;
        const scope = ['master', 'module', 'design', 'database'].includes(
          String(req.body?.scope ?? '')
        )
          ? (String(req.body.scope) as
              | 'master'
              | 'module'
              | 'design'
              | 'database')
          : undefined;

        const plan = await parseAndPlanBundleImport(
          siteId,
          req.dbUserId!,
          payload,
          { targetModuleId, scope, skipOwnerCheck: true }
        );

        if (dryRun) {
          return res.json({ dryRun: true, preview: plan.preview });
        }

        const applied = await applyBundleImportTransaction(
          siteId,
          req.dbUserId!,
          req.user!.uid,
          req.user?.email ?? '',
          plan,
          { skipOwnerCheck: true }
        );

        await invalidateSiteCacheById(siteId);

        res.json({
          dryRun: false,
          preview: plan.preview,
          applied,
        });
      } catch (error: any) {
        const msg = error?.message || 'Paket-Import fehlgeschlagen.';
        const status =
          msg.includes('Ungültig') ||
          msg.includes('muss mit https://') ||
          msg.includes('weder Module')
            ? 400
            : 500;
        res.status(status).json({ error: msg });
      }
    }
  );

  // Direct Design-KI Edit
  app.post(
    '/api/sites/:siteId/design/ai-edit',
    requireAuth,
    jobAndAiRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const instruction = String(req.body?.instruction ?? '').trim();
        const interactionMode =
          req.body?.interactionMode === 'plan' ? 'plan' : 'build';
        if (!instruction) {
          return res.status(400).json({ error: 'Anweisung erforderlich.' });
        }
        const bundle = await getSiteBundle(siteId, req.dbUserId!, true);
        if (!bundle) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }

        const result = await runDesignTokensAiEdit({
          siteId,
          siteName: bundle.site.name,
          currentTokens: bundle.site.designTokens,
          instruction,
          interactionMode,
        });

        if (!result.plannedOnly) {
          await updateSiteConfig(
            siteId,
            req.dbUserId!,
            {
              designTokens: result.updatedTokens,
            },
            { skipOwnerCheck: true }
          );
          await addMemoryTurn({
            siteId,
            moduleId: null,
            aiProvider: 'gemini',
            aiModel: 'gemini-4-hydrogen',
            userPrompt: `Design-KI: ${instruction}`,
            assistantSummary: result.assistantSummary,
            stateDiffJson: { action: 'design_ai_edit' },
          });
          await invalidateSiteCacheById(siteId);
        }

        res.json(result);
      } catch (error: any) {
        res
          .status(500)
          .json({ error: error.message || 'Design-KI fehlgeschlagen' });
      }
    }
  );

  // Direct Database-KI Edit (additive only)
  app.post(
    '/api/sites/:siteId/collections/ai-edit',
    requireAuth,
    jobAndAiRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const instruction = String(req.body?.instruction ?? '').trim();
        const interactionMode =
          req.body?.interactionMode === 'plan' ? 'plan' : 'build';
        if (!instruction) {
          return res.status(400).json({ error: 'Anweisung erforderlich.' });
        }
        const bundle = await getSiteBundle(siteId, req.dbUserId!, true);
        if (!bundle) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }

        const result = await runDatabaseSchemaAiEdit({
          siteId,
          siteName: bundle.site.name,
          collections: bundle.collections.map((c) => ({
            name: c.name,
            schemaJson: c.schemaJson,
          })),
          instruction,
          interactionMode,
        });

        let applied: {
          createdCollections: string[];
          extendedCollections: string[];
        } = { createdCollections: [], extendedCollections: [] };

        if (!result.plannedOnly && result.collectionsToApply.length > 0) {
          const plan = await parseAndPlanBundleImport(
            siteId,
            req.dbUserId!,
            {
              schemaVersion: 'frozen-core-bundle/v1',
              bundleType: 'database',
              collections: result.collectionsToApply,
            },
            { scope: 'database', skipOwnerCheck: true }
          );
          const txRes = await applyBundleImportTransaction(
            siteId,
            req.dbUserId!,
            req.user!.uid,
            req.user?.email ?? '',
            plan,
            { skipOwnerCheck: true }
          );
          applied = {
            createdCollections: txRes.createdCollections,
            extendedCollections: txRes.extendedCollections,
          };
          await invalidateSiteCacheById(siteId);
        }

        res.json({
          assistantSummary: result.assistantSummary,
          plannedOnly: result.plannedOnly,
          ...applied,
        });
      } catch (error: any) {
        res
          .status(500)
          .json({ error: error.message || 'Datenbank-KI fehlgeschlagen' });
      }
    }
  );

  app.patch(
    '/api/sites/:siteId/records/:recordId',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const recordId = Number(req.params.recordId);
        if (
          !Number.isInteger(siteId) ||
          siteId <= 0 ||
          !Number.isInteger(recordId) ||
          recordId <= 0
        ) {
          return res.status(400).json({ error: 'Ungültige Site- oder Datensatz-ID.' });
        }

        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Bearbeitungsrechte für Rolle "${access.role}".` });
        }

        const dataJson = req.body?.dataJson;
        if (!dataJson || typeof dataJson !== 'object' || Array.isArray(dataJson)) {
          return res
            .status(400)
            .json({ error: 'Gültiges dataJson-Objekt erforderlich.' });
        }

        const [existingRecord] = await db
          .select()
          .from(siteRecords)
          .where(and(eq(siteRecords.id, recordId), eq(siteRecords.siteId, siteId)));
        if (!existingRecord) {
          return res.status(404).json({ error: 'Datensatz nicht gefunden.' });
        }

        if (
          !(await checkEmployeeCollectionAccess(
            siteId,
            access,
            existingRecord.collectionId
          ))
        ) {
          return res.status(403).json({
            error:
              'Kein Zugriff auf diese Collection (Modul nicht für deine Rolle freigegeben).',
          });
        }

        const accessErr = await checkCustomerRecordAccess(
          siteId,
          access,
          existingRecord.collectionId,
          dataJson as Record<string, unknown>,
          recordId,
          'update'
        );
        if (accessErr) {
          return res.status(403).json({ error: accessErr });
        }
        const [col] = await db
          .select()
          .from(siteCollections)
          .where(
            and(
              eq(siteCollections.id, existingRecord.collectionId),
              eq(siteCollections.siteId, siteId)
            )
          );

        const siteModulesList = col
          ? await db
              .select({
                id: modules.id,
                name: modules.name,
                slug: modules.slug,
                stateJson: modules.stateJson,
              })
              .from(modules)
              .where(eq(modules.siteId, siteId))
          : [];

        const mergedForCalc = {
          ...((existingRecord.dataJson ?? {}) as Record<string, unknown>),
          ...(dataJson as Record<string, unknown>),
        };
        const calcResult = col
          ? applyModuleCalculationsToRecordData({
              collectionName: col.name,
              recordData: mergedForCalc,
              siteModules: siteModulesList,
            })
          : { mergedData: dataJson as Record<string, unknown> };

        const updated = await updateRecordForSite(
          siteId,
          recordId,
          req.dbUserId!,
          calcResult.mergedData,
          {
            skipOwnerCheck: true,
            customerScope:
              access.role === 'customer'
                ? {
                    isCustomer: true,
                    customerRecordId: access.customerRecordId ?? null,
                  }
                : undefined,
          }
        );
        if (!updated) {
          return res.status(404).json({ error: 'Datensatz nicht gefunden.' });
        }

        if (col) {
          try {
            await syncRecordToJournalIfConfigured({
              siteId,
              collectionName: col.name,
              recordId: updated.id,
              recordData: (updated.dataJson ?? {}) as Record<string, unknown>,
              siteModules: siteModulesList,
              actorEmail: access.email || req.user?.email || '',
            });
          } catch (journalErr) {
            console.error('Accounting journal auto-sync (update) skipped:', journalErr);
          }
        }

        await writeAuditLog({
          siteId,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
          tenantId: String(existingRecord.collectionId),
          tenantName: col?.name ?? null,
          action: 'record.update',
          targetType: 'siteRecord',
          targetId: String(updated.id),
          beforeSummary: existingRecord.dataJson,
          afterSummary: updated.dataJson,
        });

        await invalidateSiteCacheById(siteId);
        res.json(updated);
      } catch (error: any) {
        if (error instanceof RecordForbiddenError) {
          return res.status(403).json({ error: error.message });
        }
        if (error instanceof RecordValidationError) {
          return res.status(400).json({ error: error.message });
        }
        res
          .status(500)
          .json({ error: error.message || 'Fehler beim Aktualisieren' });
      }
    }
  );

  app.delete(
    '/api/sites/:siteId/records/:recordId',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const recordId = Number(req.params.recordId);
        if (
          !Number.isInteger(siteId) ||
          siteId <= 0 ||
          !Number.isInteger(recordId) ||
          recordId <= 0
        ) {
          return res.status(400).json({ error: 'Ungültige Site- oder Datensatz-ID.' });
        }

        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Löschrechte für Rolle "${access.role}".` });
        }

        const [existingRecord] = await db
          .select()
          .from(siteRecords)
          .where(and(eq(siteRecords.id, recordId), eq(siteRecords.siteId, siteId)));
        if (!existingRecord) {
          return res.status(404).json({ error: 'Datensatz nicht gefunden.' });
        }

        if (
          !(await checkEmployeeCollectionAccess(
            siteId,
            access,
            existingRecord.collectionId
          ))
        ) {
          return res.status(403).json({
            error:
              'Kein Zugriff auf diese Collection (Modul nicht für deine Rolle freigegeben).',
          });
        }

        const accessErr = await checkCustomerRecordAccess(
          siteId,
          access,
          existingRecord.collectionId,
          undefined,
          recordId,
          'delete'
        );
        if (accessErr) {
          return res.status(403).json({ error: accessErr });
        }
        const [col] = await db
          .select()
          .from(siteCollections)
          .where(
            and(
              eq(siteCollections.id, existingRecord.collectionId),
              eq(siteCollections.siteId, siteId)
            )
          );

        // Append-Only & BAO-Storno guard: block deletion of finalized accounting records or journal rows
        const deleteGuard = evaluateRecordDeleteGuard({
          collectionName: col?.name ?? '',
          recordData: (existingRecord.dataJson ?? {}) as Record<string, unknown>,
        });
        if (!deleteGuard.allowed) {
          return res.status(409).json({
            error: deleteGuard.reason,
            code: 'APPEND_ONLY_STORNO_REQUIRED',
          });
        }

        const deleted = await deleteRecordForSite(
          siteId,
          recordId,
          req.dbUserId!,
          { skipOwnerCheck: true }
        );
        if (!deleted) {
          return res.status(404).json({ error: 'Datensatz nicht gefunden.' });
        }

        await writeAuditLog({
          siteId,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
          tenantId: String(deleted.collectionId),
          tenantName: col?.name ?? null,
          action: 'record.delete',
          targetType: 'siteRecord',
          targetId: String(deleted.id),
          beforeSummary: existingRecord.dataJson,
          afterSummary: {},
        });

        await invalidateSiteCacheById(siteId);
        res.json({ deleted: true });
      } catch (error: any) {
        res.status(500).json({ error: error.message || 'Fehler beim Löschen' });
      }
    }
  );

  // AI Execution on a Module using Sliding Window & Frozen Core
  app.post(
    '/api/sites/:siteId/modules/:moduleId/ai-edit',
    requireAuth,
    jobAndAiRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const moduleId = Number(req.params.moduleId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const instruction = String(req.body?.instruction ?? '').trim();
        const interactionMode =
          req.body?.interactionMode === 'plan' ? 'plan' : 'build';
        const attachments = sanitizeAttachments(req.body?.attachments);

        if (!instruction && attachments.length === 0) {
          return res
            .status(400)
            .json({ error: 'Bitte gib eine Nachricht ein oder hänge eine Datei an.' });
        }

        const effectiveInstruction =
          instruction ||
          'Analysiere die angehängte(n) Datei(en) für dieses Modul.';

        const bundle = await getSiteBundle(siteId, req.dbUserId!, true);
        if (!bundle) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }

        const mod = bundle.modules.find((m) => m.id === moduleId);
        if (!mod) {
          return res.status(404).json({ error: 'Modul nicht gefunden.' });
        }

        const provider = mod.aiProvider as keyof typeof bundle.site.providerWindowConfig;
        const windowSize =
          bundle.site.providerWindowConfig?.[provider] ??
          bundle.site.defaultWindowSize;

        const approvedSummaries = bundle.frozenCoreSummaries
          .filter((s) => s.status === 'approved')
          .map((s) => s.summaryText);

        const modNameMap = new Map(bundle.modules.map((m) => [m.id, m.name]));
        const recentTurns = bundle.memoryTurns
          .slice(0, windowSize)
          .reverse()
          .map((t) => ({
            id: t.id,
            moduleName: t.moduleId
              ? modNameMap.get(t.moduleId) ?? 'Global'
              : 'Global',
            userPrompt: t.userPrompt,
            assistantSummary: t.assistantSummary,
          }));

        const collectionsSummary = formatCollectionSchemaSummary(
          bundle.collections
        );

        const aiResult = await runModuleAiMutation({
          siteId,
          provider,
          model: mod.aiModel,
          interactionMode,
          attachments,
          systemPrompt: bundle.site.systemPrompt,
          moduleContract: bundle.site.designTokens.moduleContract,
          designTokensJson: JSON.stringify(bundle.site.designTokens, null, 2),
          frozenCoreSummaries: approvedSummaries,
          recentTurns,
          activeModule: {
            name: mod.name,
            slug: mod.slug,
            submodulePath: resolveModuleHierarchyPath(mod, bundle.modules),
            moduleType: mod.moduleType,
            executionLayer: mod.executionLayer,
            frontendVisible: mod.frontendVisible,
            stateJson: mod.stateJson,
          },
          collectionsSummary:
            collectionsSummary || 'Noch keine Collections angelegt.',
          userInstruction: effectiveInstruction,
        });

        if (aiResult.plannedOnly) {
          return res.json({
            module: mod,
            turn: null,
            assistantReply: aiResult.assistantSummary,
            plannedOnly: true,
            metaPromptUsed: aiResult.metaPromptUsed,
            windowSizeUsed: windowSize,
          });
        }

        const nextHash = `fc-${Date.now().toString(36).slice(-6)}`;
        const nextLog = [
          {
            id: `hl-${Date.now()}`,
            timestamp: new Date().toISOString(),
            aiProvider: provider,
            aiModel: mod.aiModel,
            summary: aiResult.assistantSummary,
            commitHash: nextHash,
            metaPromptPreview: aiResult.metaPromptUsed.slice(0, 600),
          },
          ...(mod.handoffLog ?? []),
        ].slice(0, 25);

        await saveModuleSnapshot({
          siteId,
          moduleId,
          stateJson: mod.stateJson,
          latestMetaPrompt: mod.stateJson?.latestMetaPrompt ?? null,
          source: 'Sub-KI',
          note: effectiveInstruction,
          createdByUserId: req.dbUserId ?? null,
        });

        const updatedMod = await updateModuleForSite(
          siteId,
          moduleId,
          req.dbUserId!,
          {
            stateJson: aiResult.updatedStateJson,
            commitHash: nextHash,
            handoffLog: nextLog,
          },
          { skipOwnerCheck: true }
        );

        const turn = await addMemoryTurn({
          siteId,
          moduleId,
          aiProvider: provider,
          aiModel: mod.aiModel,
          userPrompt: effectiveInstruction,
          assistantSummary: aiResult.assistantSummary,
          stateDiffJson: {
            headline: aiResult.updatedStateJson.headline,
            blockCount: aiResult.updatedStateJson.blocks.length,
          },
        });

        await invalidateSiteCacheById(siteId);

        res.json({
          module: updatedMod,
          turn,
          assistantReply: aiResult.assistantSummary,
          plannedOnly: false,
          metaPromptUsed: aiResult.metaPromptUsed,
          windowSizeUsed: windowSize,
        });
      } catch (error: any) {
        const cleanErr = redactSecretPatterns(
          error?.message || 'KI-Bearbeitung fehlgeschlagen.'
        );
        console.error('AI edit error:', cleanErr);
        res.status(500).json({ error: cleanErr });
      }
    }
  );

  // Build Meta-Prompt Handoff on demand (no LLM call required)
  app.post(
    '/api/sites/:siteId/modules/:moduleId/handoff-preview',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const moduleId = Number(req.params.moduleId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const instruction = String(
          req.body?.instruction ??
            'Optimiere oder erweitere dieses Untermodul unter strikter Einhaltung des Design-Vertrags.'
        );
        const bundle = await getSiteBundle(siteId, req.dbUserId!, true);
        if (!bundle) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }
        const mod = bundle.modules.find((m) => m.id === moduleId);
        if (!mod) {
          return res.status(404).json({ error: 'Modul nicht gefunden.' });
        }

        const provider = mod.aiProvider as keyof typeof bundle.site.providerWindowConfig;
        const windowSize =
          bundle.site.providerWindowConfig?.[provider] ??
          bundle.site.defaultWindowSize;
        const approvedSummaries = bundle.frozenCoreSummaries
          .filter((s) => s.status === 'approved')
          .map((s) => s.summaryText);
        const modNameMap = new Map(bundle.modules.map((m) => [m.id, m.name]));
        const recentTurns = bundle.memoryTurns
          .slice(0, windowSize)
          .reverse()
          .map((t) => ({
            id: t.id,
            moduleName: t.moduleId
              ? modNameMap.get(t.moduleId) ?? 'Global'
              : 'Global',
            userPrompt: t.userPrompt,
            assistantSummary: t.assistantSummary,
          }));
        const collectionsSummary = formatCollectionSchemaSummary(
          bundle.collections
        );

        const metaPrompt = buildMetaPromptString({
          provider,
          model: mod.aiModel,
          systemPrompt: bundle.site.systemPrompt,
          moduleContract: bundle.site.designTokens.moduleContract,
          designTokensJson: JSON.stringify(bundle.site.designTokens, null, 2),
          frozenCoreSummaries: approvedSummaries,
          recentTurns,
          activeModule: {
            name: mod.name,
            slug: mod.slug,
            submodulePath: resolveModuleHierarchyPath(mod, bundle.modules),
            moduleType: mod.moduleType,
            executionLayer: mod.executionLayer,
            frontendVisible: mod.frontendVisible,
            stateJson: mod.stateJson,
          },
          collectionsSummary:
            collectionsSummary || 'Noch keine Collections angelegt.',
          userInstruction: instruction,
        });

        res.json({ metaPrompt, windowSize });
      } catch (error: any) {
        res
          .status(500)
          .json({ error: error.message || 'Handoff-Erzeugung fehlgeschlagen' });
      }
    }
  );

  // Trigger Aggregation of turns older than Window N into a Pending Frozen Core Candidate
  app.post(
    '/api/sites/:siteId/memory/aggregate',
    requireAuth,
    jobAndAiRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const bundle = await getSiteBundle(siteId, req.dbUserId!, true);
        if (!bundle) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }

        const windowSize = bundle.site.defaultWindowSize;
        // Turns are ordered newest-first in getSiteBundle
        const olderTurns = bundle.memoryTurns
          .slice(windowSize)
          .filter((t) => !t.isDistilled);

        if (olderTurns.length === 0) {
          return res.status(400).json({
            error: `Keine älteren Turns außerhalb des Fensters (N=${windowSize}) zur Destillation vorhanden.`,
          });
        }

        const summaryText = await distillTurnsWithAi(
          bundle.site.name,
          olderTurns,
          siteId
        );
        const draft = await createPendingSummaryDraft(
          siteId,
          summaryText,
          olderTurns.map((t) => t.id)
        );
        res.status(201).json(draft);
      } catch (error: any) {
        res
          .status(500)
          .json({ error: error.message || 'Aggregation fehlgeschlagen' });
      }
    }
  );

  // Human-in-the-Loop approval or rejection of distilled memory
  app.post(
    '/api/sites/:siteId/memory/summaries/:summaryId/review',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const summaryId = Number(req.params.summaryId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const decision = req.body?.decision;
        if (decision !== 'approved' && decision !== 'rejected') {
          return res.status(400).json({ error: 'Ungültige Entscheidung.' });
        }
        const updated = await reviewFrozenSummary(
          siteId,
          summaryId,
          req.dbUserId!,
          req.user!.uid,
          decision,
          typeof req.body?.editedText === 'string'
            ? req.body.editedText
            : undefined,
          { skipOwnerCheck: true }
        );
        if (!updated) {
          return res
            .status(404)
            .json({ error: 'Zusammenfassung nicht gefunden.' });
        }
        res.json(updated);
      } catch (error: any) {
        res
          .status(500)
          .json({ error: error.message || 'Freigabe fehlgeschlagen' });
      }
    }
  );

  async function executeSingleMasterAction(
    siteId: number,
    ownerId: number,
    action: MasterProposedAction
  ) {
    const bundle = await getSiteBundle(siteId, ownerId, true);
    if (!bundle) {
      throw new Error('Website nicht gefunden.');
    }

    if (action.actionType === 'update_design_tokens') {
      let designPatch: Record<string, unknown> = {};
      if (action.designPatchJson) {
        try {
          designPatch = JSON.parse(action.designPatchJson);
        } catch {
          designPatch = {};
        }
      }
      const aiTokensRes =
        Object.keys(designPatch).length > 0
          ? null
          : await runDesignTokensAiEdit({
              siteId,
              siteName: bundle.site.name,
              currentTokens: bundle.site.designTokens,
              instruction: action.instruction,
              interactionMode: 'build',
            });
      const nextTokens = aiTokensRes
        ? sanitizeDesignTokens(
            aiTokensRes.updatedTokens,
            bundle.site.designTokens
          )
        : sanitizeDesignTokens(designPatch, bundle.site.designTokens);

      await updateSiteConfig(
        siteId,
        ownerId,
        { designTokens: nextTokens },
        { skipOwnerCheck: true }
      );
      await addMemoryTurn({
        siteId,
        moduleId: null,
        aiProvider: 'gemini',
        aiModel: 'gemini-4-hydrogen',
        userPrompt: `Master-KI Design-Anpassung: ${action.instruction}`,
        assistantSummary:
          aiTokensRes?.assistantSummary ?? 'Design-Tokens aktualisiert.',
        stateDiffJson: { action: 'update_design_tokens' },
      });
      return {
        type: 'update_design_tokens',
        name: 'Design-System',
        summary: aiTokensRes?.assistantSummary ?? 'Design-Tokens aktualisiert.',
      };
    }

    if (
      action.actionType === 'create_collection' ||
      action.actionType === 'update_collection_schema'
    ) {
      const fieldsRaw =
        action.collectionFieldsRaw || 'title:text, status:text';
      const allowedTypes = new Set([
        'text',
        'number',
        'boolean',
        'date',
        'json',
        'select',
        'textarea',
        'url',
        'email',
        'currency',
        'image',
      ]);
      const schema = fieldsRaw
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => {
          const [rawName, rawTypeSpec = 'text'] = p.split(':').map((s) => s.trim());
          const required = !rawTypeSpec.endsWith('?') && !rawName.endsWith('?');
          const cleanName = rawName.replace(/[?*]+$/, '').trim() || 'title';
          const cleanSpec = rawTypeSpec.replace(/[?*]+$/, '').trim();
          const [typeAndOpts, refPart] = cleanSpec.split('->').map((s) => s.trim());
          const optsMatch = typeAndOpts.match(/^([a-z]+)\[([^\]]+)\]$/i);
          const baseType = (optsMatch ? optsMatch[1] : typeAndOpts).toLowerCase();
          const options = optsMatch
            ? optsMatch[2]
                .split('|')
                .map((o) => o.trim())
                .filter(Boolean)
            : undefined;
          let refCollection: string | undefined;
          let refLabelField: string | undefined;
          if (refPart) {
            const [rCol, rLabel] = refPart.split('.').map((s) => s.trim());
            if (rCol) {
              refCollection = rCol;
              refLabelField = rLabel || 'title';
            }
          }
          return {
            name: cleanName,
            type: (allowedTypes.has(baseType)
              ? baseType
              : 'text') as CollectionFieldType,
            required,
            ...(options && options.length > 0 ? { options } : {}),
            ...(refCollection ? { refCollection, refLabelField } : {}),
          };
        });
      const plan = await parseAndPlanBundleImport(
        siteId,
        ownerId,
        {
          schemaVersion: 'frozen-core-bundle/v1',
          bundleType: 'database',
          collections: [{ name: action.targetModuleName, schemaJson: schema }],
        },
        { scope: 'database', skipOwnerCheck: true }
      );
      const txRes = await applyBundleImportTransaction(
        siteId,
        ownerId,
        'master-ai',
        'master-ai@system',
        plan,
        { skipOwnerCheck: true }
      );
      return {
        type: action.actionType,
        name:
          txRes.createdCollections[0] ??
          txRes.extendedCollections[0] ??
          action.targetModuleName,
      };
    }

    let targetMod = bundle.modules.find(
      (m) => m.name.toLowerCase() === action.targetModuleName.toLowerCase()
    );

    if (action.actionType === 'create_module' && !targetMod) {
      const parentMod = action.parentModuleName
        ? bundle.modules.find(
            (m) =>
              m.name.toLowerCase() === action.parentModuleName!.toLowerCase()
          )
        : undefined;

      targetMod =
        (await createModuleForSite(
          siteId,
          ownerId,
          {
            parentId: parentMod ? parentMod.id : null,
            name: action.targetModuleName,
            moduleType: 'feature',
            executionLayer: action.executionLayer,
            frontendVisible: action.frontendVisible,
            aiProvider: 'gemini',
            aiModel: 'gemini-4-hydrogen',
          },
          { skipOwnerCheck: true }
        )) ?? undefined;
    }

    if (!targetMod) {
      throw new Error(
        `Zielmodul "${action.targetModuleName}" konnte nicht gefunden oder erstellt werden.`
      );
    }

    const updatedBundle = await getSiteBundle(siteId, ownerId, true);
    const windowSize =
      updatedBundle?.site.providerWindowConfig?.gemini ??
      updatedBundle?.site.defaultWindowSize ??
      5;
    const approvedSummaries = (updatedBundle?.frozenCoreSummaries ?? [])
      .filter((s) => s.status === 'approved')
      .map((s) => s.summaryText);
    const modNameMap = new Map(
      (updatedBundle?.modules ?? []).map((m) => [m.id, m.name])
    );
    const recentTurns = (updatedBundle?.memoryTurns ?? [])
      .slice(0, windowSize)
      .reverse()
      .map((t) => ({
        id: t.id,
        moduleName: t.moduleId
          ? modNameMap.get(t.moduleId) ?? 'Global'
          : 'Global',
        userPrompt: t.userPrompt,
        assistantSummary: t.assistantSummary,
      }));
    const collectionsSummary = formatCollectionSchemaSummary(
      updatedBundle?.collections ?? []
    );

    const aiResult = await runModuleAiMutation({
      siteId,
      provider: targetMod.aiProvider,
      model: targetMod.aiModel,
      systemPrompt: updatedBundle!.site.systemPrompt,
      moduleContract: updatedBundle!.site.designTokens.moduleContract,
      designTokensJson: JSON.stringify(
        updatedBundle!.site.designTokens,
        null,
        2
      ),
      frozenCoreSummaries: approvedSummaries,
      recentTurns,
      activeModule: {
        name: targetMod.name,
        slug: targetMod.slug,
        submodulePath: resolveModuleHierarchyPath(
          targetMod,
          updatedBundle?.modules ?? []
        ),
        moduleType: targetMod.moduleType,
        executionLayer: targetMod.executionLayer,
        frontendVisible: targetMod.frontendVisible,
        stateJson: targetMod.stateJson,
      },
      collectionsSummary: collectionsSummary || 'Noch keine Collections.',
      userInstruction: action.instruction,
    });

    const nextHash = `fc-${Date.now().toString(36).slice(-6)}`;
    const nextLog = [
      {
        id: `hl-${Date.now()}`,
        timestamp: new Date().toISOString(),
        aiProvider: targetMod.aiProvider,
        aiModel: targetMod.aiModel,
        summary: aiResult.assistantSummary,
        commitHash: nextHash,
        metaPromptPreview: aiResult.metaPromptUsed.slice(0, 600),
      },
      ...(targetMod.handoffLog ?? []),
    ].slice(0, 25);

    await saveModuleSnapshot({
      siteId,
      moduleId: targetMod.id,
      stateJson: targetMod.stateJson,
      latestMetaPrompt: targetMod.stateJson?.latestMetaPrompt ?? null,
      source: 'Master-KI',
      note: action.instruction,
      createdByUserId: ownerId,
    });

    await updateModuleForSite(
      siteId,
      targetMod.id,
      ownerId,
      {
        stateJson: aiResult.updatedStateJson,
        commitHash: nextHash,
        handoffLog: nextLog,
      },
      { skipOwnerCheck: true }
    );

    await addMemoryTurn({
      siteId,
      moduleId: targetMod.id,
      aiProvider: targetMod.aiProvider,
      aiModel: targetMod.aiModel,
      userPrompt: action.instruction,
      assistantSummary: aiResult.assistantSummary,
      stateDiffJson: { headline: aiResult.updatedStateJson.headline },
    });

    return {
      type: action.actionType,
      moduleId: targetMod.id,
      name: targetMod.name,
      summary: aiResult.assistantSummary,
    };
  }

  // Master-KI Chat & Orchestrierung (Vollmacht vs. Freigabe-Pflicht)
  app.post(
    '/api/sites/:siteId/master-ai',
    requireAuth,
    jobAndAiRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const userMessage = String(req.body?.message ?? '').trim();
        const autonomyMode =
          req.body?.autonomyMode === 'autonomous'
            ? 'autonomous'
            : 'approval_required';
        const interactionMode =
          req.body?.interactionMode === 'plan' ? 'plan' : 'build';
        const attachments = sanitizeAttachments(req.body?.attachments);

        if (!userMessage && attachments.length === 0) {
          return res
            .status(400)
            .json({ error: 'Nachricht oder Datei erforderlich.' });
        }

        const effectiveMessage =
          userMessage ||
          'Bitte analysiere die angehängte(n) Datei(en) und schlage die Struktur vor.';

        const bundle = await getSiteBundle(siteId, req.dbUserId!, true);
        if (!bundle) {
          return res.status(404).json({ error: 'Website nicht gefunden.' });
        }

        const windowSize =
          bundle.site.providerWindowConfig?.gemini ??
          bundle.site.defaultWindowSize;
        const approvedSummaries = bundle.frozenCoreSummaries
          .filter((s) => s.status === 'approved')
          .map((s) => s.summaryText);
        const modNameMap = new Map(bundle.modules.map((m) => [m.id, m.name]));
        const recentTurns = bundle.memoryTurns
          .slice(0, windowSize)
          .reverse()
          .map((t) => ({
            id: t.id,
            moduleName: t.moduleId
              ? modNameMap.get(t.moduleId) ?? 'Global'
              : 'Global',
            userPrompt: t.userPrompt,
            assistantSummary: t.assistantSummary,
          }));

        const orchestration = await runMasterAiOrchestration({
          siteId,
          siteName: bundle.site.name,
          systemPrompt: bundle.site.systemPrompt,
          moduleContract: bundle.site.designTokens.moduleContract,
          autonomyMode,
          interactionMode,
          attachments,
          frozenCoreSummaries: approvedSummaries,
          recentTurns,
          modules: bundle.modules.map((m) => ({
            id: m.id,
            parentId: m.parentId,
            name: m.name,
            slug: m.slug,
            submodulePath: resolveModuleHierarchyPath(m, bundle.modules),
            moduleType: m.moduleType,
            executionLayer: m.executionLayer,
            frontendVisible: m.frontendVisible,
          })),
          collections: bundle.collections.map((c) => ({
            name: c.name,
            schemaSummary: c.schemaJson
              .map(formatCollectionFieldSpec)
              .join(', '),
          })),
          userMessage: effectiveMessage,
        });

        if (
          interactionMode === 'build' &&
          autonomyMode === 'autonomous' &&
          orchestration.proposedActions.length > 0
        ) {
          const results = [];
          for (const action of orchestration.proposedActions) {
            const executed = await executeSingleMasterAction(
              siteId,
              req.dbUserId!,
              action
            );
            results.push(executed);
          }
          await invalidateSiteCacheById(siteId);
          return res.json({
            assistantReply: orchestration.assistantReply,
            proposedActions: orchestration.proposedActions,
            executed: true,
            results,
          });
        }

        res.json({
          assistantReply: orchestration.assistantReply,
          proposedActions:
            interactionMode === 'plan' ? [] : orchestration.proposedActions,
          executed: false,
          results: [],
        });
      } catch (error: any) {
        const cleanErr = redactSecretPatterns(
          error?.message || 'Master-KI fehlgeschlagen.'
        );
        console.error('Master AI error:', cleanErr);
        res.status(500).json({ error: cleanErr });
      }
    }
  );

  // Execute a single approved sub-module prompt from Master-KI
  app.post(
    '/api/sites/:siteId/master-ai/execute-action',
    requireAuth,
    jobAndAiRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const action = req.body?.action as MasterProposedAction | undefined;
        if (!action || !action.targetModuleName || !action.instruction) {
          return res.status(400).json({ error: 'Ungültige Modul-Aktion.' });
        }
        const result = await executeSingleMasterAction(
          siteId,
          req.dbUserId!,
          action
        );
        await invalidateSiteCacheById(siteId);
        res.json(result);
      } catch (error: any) {
        const cleanErr = redactSecretPatterns(
          error?.message || 'Ausführung fehlgeschlagen.'
        );
        console.error('Master AI action execute error:', cleanErr);
        res.status(500).json({ error: cleanErr });
      }
    }
  );

  // Phase 2C: 6-Stage Website Upload Malware Gate, Revisions & Pull
  app.post(
    '/api/sites/:siteId/websites/:websiteRecordId/revisions/upload',
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const websiteRecordId = Number(req.params.websiteRecordId);
        if (!Number.isInteger(websiteRecordId) || websiteRecordId <= 0) {
          return res.status(400).json({ error: 'Ungültige websiteRecordId.' });
        }
        const adminAccess = await requireSiteSuperAdmin(req, res, siteId);
        if (!adminAccess) return;
        const actorEmail = adminAccess.email || req.user?.email || '';
        const outcome = await processWebsiteRevisionUpload({
          siteId,
          websiteRecordId,
          userId: req.dbUserId!,
          actorEmail,
          body: (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>,
        });
        if (outcome.kind === 'not_found') return res.status(404).json({ error: outcome.error });
        if (outcome.kind === 'bad_request') return res.status(400).json({ error: outcome.error });
        if (outcome.kind === 'rejected') {
          return res.status(400).json({ ok: false, status: 'rejected', findings: outcome.findings, scanId: outcome.scanId });
        }
        await writeAuditLog({
          siteId,
          actorUid: req.user!.uid,
          actorEmail,
          action: 'website_revision.upload',
          targetType: 'website_revision',
          targetId: String(outcome.revision.id),
          afterSummary: { websiteRecordId, version: outcome.revision.version, sha256Hash: outcome.sha256Hash },
        });
        return res.status(201).json({
          ok: true,
          status: 'clean',
          revision: outcome.revision,
          sha256Hash: outcome.sha256Hash,
          scanId: outcome.scanId,
          warnings: outcome.warnings,
          assets: outcome.assets,
        });
      } catch (error: any) {
        const statusCode = error instanceof StorageAdapterError ? error.statusCode : 500;
        return res.status(statusCode).json({ error: redactSecretPatterns(error?.message || 'Website-Upload fehlgeschlagen.') });
      }
    }
  );

  app.get(
    '/api/sites/:siteId/websites/:websiteRecordId/revisions',
    requireAuth,
    apiGeneralLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const websiteRecordId = Number(req.params.websiteRecordId);
        if (!Number.isInteger(websiteRecordId) || websiteRecordId <= 0) {
          return res.status(400).json({ error: 'Ungültige websiteRecordId.' });
        }
        if (!(await requireSiteSuperAdmin(req, res, siteId))) return;
        const revisions = await listWebsiteRevisionsForRecord(siteId, websiteRecordId);
        if (!revisions) return res.status(404).json({ error: 'Website-Datensatz nicht gefunden.' });
        return res.json({ revisions });
      } catch (error: any) {
        return res.status(500).json({ error: redactSecretPatterns(error?.message || 'Revisionen konnten nicht geladen werden.') });
      }
    }
  );

  app.get(
    '/api/sites/:siteId/websites/:websiteRecordId/revisions/:revisionId/pull',
    requireAuth,
    apiGeneralLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const websiteRecordId = Number(req.params.websiteRecordId);
        const revisionId = Number(req.params.revisionId);
        if (!Number.isInteger(websiteRecordId) || websiteRecordId <= 0 || !Number.isInteger(revisionId) || revisionId <= 0) {
          return res.status(400).json({ error: 'Ungültige Parameter.' });
        }
        if (!(await requireSiteSuperAdmin(req, res, siteId))) return;
        const bundle = await pullWebsiteRevisionBundle(siteId, websiteRecordId, revisionId);
        if (!bundle) return res.status(404).json({ error: 'Revision nicht gefunden.' });
        return res.json(bundle);
      } catch (error: any) {
        return res.status(500).json({ error: redactSecretPatterns(error?.message || 'Revision konnte nicht geladen werden.') });
      }
    }
  );

  app.get(
    '/api/sites/:siteId/upload-security-scans',
    requireAuth,
    apiGeneralLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!(await requireSiteSuperAdmin(req, res, siteId))) return;
        const scans = await listUploadSecurityScansForSite(siteId, 50);
        return res.json({ scans });
      } catch (error: any) {
        return res.status(500).json({ error: redactSecretPatterns(error?.message || 'Scan-Protokolle konnten nicht geladen werden.') });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/website-briefing/extract',
    requireAuth,
    jobAndAiRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!(await requireSiteSuperAdmin(req, res, siteId))) return;
        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const sourceUrl = typeof body.sourceUrl === 'string' ? body.sourceUrl.trim() : '';
        const localName = typeof body.localName === 'string' ? body.localName.trim().slice(0, 140) : undefined;
        const styleHint = typeof body.styleHint === 'string' ? body.styleHint.trim().slice(0, 300) : undefined;
        const rawDesignId = body.designImportRecordId;
        const designImportRecordId =
          rawDesignId !== null && rawDesignId !== undefined && rawDesignId !== ''
            ? Number(rawDesignId)
            : null;
        if (designImportRecordId !== null && (!Number.isInteger(designImportRecordId) || designImportRecordId <= 0)) {
          return res.status(400).json({ error: 'Ungültige designImportRecordId.' });
        }
        const result = await extractLegacySiteForAiStudio({
          siteId,
          sourceUrl,
          designImportRecordId,
          localName,
          styleHint,
        });
        return res.json(result);
      } catch (error: any) {
        const statusCode =
          error instanceof LegacyExtractorError || error instanceof StorageAdapterError
            ? error.statusCode
            : 500;
        return res.status(statusCode).json({
          error: redactSecretPatterns(error?.message || 'Website-Briefing konnte nicht erstellt werden.'),
        });
      }
    }
  );

  // =========================================================================
  // Accounting Core API (Append-Only Plus/Minus Journal, Atomic Sequences,
  // BAO Storno & SuperAdmin Dataflow / JSON Calc Engine Inspector)
  // =========================================================================

  app.get(
    '/api/sites/:siteId/accounting/journal',
    requireAuth,
    apiGeneralLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Mandanten-ID.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Mandant nicht gefunden.' });
        }
        const limit = Number(req.query.limit ?? 200);
        const moduleSlug =
          typeof req.query.moduleSlug === 'string' ? req.query.moduleSlug : undefined;
        const domain =
          typeof req.query.domain === 'string' ? req.query.domain : undefined;

        const data = await listJournalEntries(siteId, {
          limit: Number.isFinite(limit) ? limit : 200,
          moduleSlug,
          domain,
        });
        return res.json(data);
      } catch (error: any) {
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Journal konnte nicht geladen werden.'
          ),
        });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/accounting/journal',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Mandanten-ID.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Mandant nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Buchungsrechte für Rolle "${access.role}".` });
        }

        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const direction =
          String(body.direction ?? 'plus').trim().toLowerCase() === 'minus'
            ? 'minus'
            : 'plus';
        const grossEuros = Math.abs(parseNumericValue(body.grossAmount ?? body.amount));
        if (!Number.isFinite(grossEuros) || grossEuros <= 0) {
          return res
            .status(400)
            .json({ error: 'Bitte gib einen gültigen Bruttobetrag größer als 0 EUR an.' });
        }
        const vatRate = Math.max(
          0,
          Math.min(100, parseNumericValue(body.vatRate ?? 0))
        );
        const vatEuros =
          vatRate > 0
            ? roundMoney(grossEuros - grossEuros / (1 + vatRate / 100), 2)
            : 0;
        const netEuros = roundMoney(Math.max(0, grossEuros - vatEuros), 2);
        const grossCents = eurosToCents(grossEuros);
        const netCents = eurosToCents(netEuros);
        const vatCents = eurosToCents(vatEuros);
        const signedCents = direction === 'plus' ? grossCents : -grossCents;

        const moduleSlug =
          String(body.moduleSlug ?? 'core')
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_-]/g, '')
            .slice(0, 60) || 'core';
        const moduleName =
          String(body.moduleName ?? 'Manuelle Buchung').trim().slice(0, 100) ||
          'Manuelle Buchung';
        const domain =
          String(body.domain ?? moduleSlug)
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_-]/g, '')
            .slice(0, 60) || 'allgemein';
        const rawDate = String(body.bookingDate ?? '').trim();
        const bookingDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
          ? rawDate
          : new Date().toISOString().slice(0, 10);
        const description =
          String(body.description ?? '').trim().slice(0, 400) ||
          `${moduleName} (${direction === 'plus' ? 'Einnahme' : 'Ausgabe'})`;
        const category = String(body.category ?? '').trim().slice(0, 100);
        const taxCode = String(body.taxCode ?? '').trim().slice(0, 40);
        const docNumber = String(body.docNumber ?? '').trim().slice(0, 60);

        const created = await appendJournalEntry(
          siteId,
          {
            moduleSlug,
            moduleName,
            domain,
            sourceCollection: null,
            sourceRecordId: null,
            entryType: 'normal',
            stornoOfId: null,
            direction,
            grossCents,
            netCents,
            vatCents,
            signedCents,
            vatRate,
            currency: 'EUR',
            bookingDate,
            docNumber,
            description,
            category,
            taxCode,
            ruleVersion: 'manual-v1',
            calcTrace: [],
          },
          access.email || req.user?.email || ''
        );

        await writeAuditLog({
          siteId,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
          action: 'accounting.journal.create',
          targetType: 'buchungs_journal',
          targetId: String(created.id),
          beforeSummary: {},
          afterSummary: {
            docNumber: created.docNumber,
            direction: created.direction,
            signedCents: created.signedCents,
            moduleSlug: created.moduleSlug,
          },
        });

        return res.status(201).json(created);
      } catch (error: any) {
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Journal-Eintrag konnte nicht gebucht werden.'
          ),
        });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/accounting/journal/:entryId/storno',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const entryId = Number(req.params.entryId);
        if (
          !Number.isInteger(siteId) ||
          siteId <= 0 ||
          !Number.isInteger(entryId) ||
          entryId <= 0
        ) {
          return res.status(400).json({ error: 'Ungültige Parameter.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Mandant nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Storno-Rechte für Rolle "${access.role}".` });
        }

        const reason =
          typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
        const storno = await createStornoForJournalEntry({
          siteId,
          entryId,
          reason,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
        });
        return res.status(201).json(storno);
      } catch (error: any) {
        if (error instanceof StornoConflictError) {
          return res.status(409).json({ error: error.message });
        }
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Storno-Gegenbuchung fehlgeschlagen.'
          ),
        });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/accounting/sequences/next',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Mandanten-ID.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Mandant nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Berechtigung für Rolle "${access.role}".` });
        }

        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const docType = typeof body.docType === 'string' ? body.docType : 'RE';
        const companyKey =
          typeof body.companyKey === 'string' ? body.companyKey : 'default';
        const prefix = typeof body.prefix === 'string' ? body.prefix : undefined;
        const fiscalYearNum = Number(body.fiscalYear);
        const fiscalYear =
          Number.isInteger(fiscalYearNum) &&
          fiscalYearNum >= 2000 &&
          fiscalYearNum <= 2100
            ? fiscalYearNum
            : undefined;

        const allocated = await allocateNextDocumentNumber({
          siteId,
          companyKey,
          docType,
          fiscalYear,
          prefix,
        });
        return res.status(201).json(allocated);
      } catch (error: any) {
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Belegnummer konnte nicht vergeben werden.'
          ),
        });
      }
    }
  );

  app.get(
    '/api/sites/:siteId/accounting/dataflow',
    requireAuth,
    apiGeneralLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!(await requireSiteSuperAdmin(req, res, siteId))) return;

        const [siteModulesList, siteCollectionsList] = await Promise.all([
          db
            .select({
              id: modules.id,
              name: modules.name,
              slug: modules.slug,
              stateJson: modules.stateJson,
            })
            .from(modules)
            .where(eq(modules.siteId, siteId)),
          db
            .select({
              id: siteCollections.id,
              name: siteCollections.name,
              schemaJson: siteCollections.schemaJson,
            })
            .from(siteCollections)
            .where(eq(siteCollections.siteId, siteId)),
        ]);

        const report = await buildSiteDataflowReport({
          siteId,
          siteModules: siteModulesList,
          siteCollections: siteCollectionsList,
        });
        return res.json(report);
      } catch (error: any) {
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Datenfluss-Bericht konnte nicht erstellt werden.'
          ),
        });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/accounting/evaluate',
    requireAuth,
    apiGeneralLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!(await requireSiteSuperAdmin(req, res, siteId))) return;

        const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
        const sanitizedConfig = sanitizeAccountingConfig(body.accountingConfig);
        if (!sanitizedConfig) {
          return res.status(400).json({
            error: 'Ungültige oder leere accountingConfig im Request.',
          });
        }
        const sampleRecord =
          body.recordData &&
          typeof body.recordData === 'object' &&
          !Array.isArray(body.recordData)
            ? (body.recordData as Record<string, unknown>)
            : {};

        const evalRes = evaluateModuleCalcRules(sampleRecord, sanitizedConfig);
        const journalPreview = buildJournalEntryFromRecord({
          moduleSlug: String(body.moduleSlug ?? sanitizedConfig.domain ?? 'preview'),
          moduleName: String(body.moduleName ?? 'Steuer-Vorschau'),
          collectionName: null,
          recordId: null,
          recordData: sampleRecord,
          config: sanitizedConfig,
        });

        return res.json({
          computedFields: evalRes.computedFields,
          trace: evalRes.trace,
          errors: evalRes.errors,
          journalPreview,
        });
      } catch (error: any) {
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Berechnungs-Vorschau fehlgeschlagen.'
          ),
        });
      }
    }
  );

  // =========================================================================
  // Company / EPU Invoicing API (Additive Bootstrap, Atomic Finalize,
  // BAO Storno & Payment Settlement)
  // =========================================================================

  app.post(
    '/api/sites/:siteId/invoicing/ensure-collections',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Mandanten-ID.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Mandant nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Schreibrechte für Rolle "${access.role}".` });
        }
        await ensureCompanyCollectionsForSite(siteId);
        await invalidateSiteCacheById(siteId);
        return res.json({ ensured: true });
      } catch (error: any) {
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Tabellen konnten nicht initialisiert werden.'
          ),
        });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/invoicing/documents/:recordId/finalize',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const recordId = Number(req.params.recordId);
        if (
          !Number.isInteger(siteId) ||
          siteId <= 0 ||
          !Number.isInteger(recordId) ||
          recordId <= 0
        ) {
          return res.status(400).json({ error: 'Ungültige Parameter.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Mandant nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Schreibrechte für Rolle "${access.role}".` });
        }
        const result = await finalizeInvoiceDocument({
          siteId,
          recordId,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
        });
        await invalidateSiteCacheById(siteId);
        return res.json(result);
      } catch (error: any) {
        if (
          error instanceof InvoicingValidationError ||
          error instanceof InvoicingConflictError
        ) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Beleg konnte nicht finalisiert werden.'
          ),
        });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/invoicing/documents/:recordId/storno',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const recordId = Number(req.params.recordId);
        if (
          !Number.isInteger(siteId) ||
          siteId <= 0 ||
          !Number.isInteger(recordId) ||
          recordId <= 0
        ) {
          return res.status(400).json({ error: 'Ungültige Parameter.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Mandant nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Storno-Rechte für Rolle "${access.role}".` });
        }
        const reason =
          typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
        const result = await stornoInvoiceDocument({
          siteId,
          recordId,
          reason,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
        });
        await invalidateSiteCacheById(siteId);
        return res.status(201).json(result);
      } catch (error: any) {
        if (
          error instanceof InvoicingValidationError ||
          error instanceof InvoicingConflictError ||
          error instanceof StornoConflictError
        ) {
          return res
            .status(error instanceof StornoConflictError ? 409 : error.statusCode)
            .json({ error: error.message });
        }
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Stornorechnung konnte nicht erstellt werden.'
          ),
        });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/invoicing/documents/:recordId/mark-paid',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const recordId = Number(req.params.recordId);
        if (
          !Number.isInteger(siteId) ||
          siteId <= 0 ||
          !Number.isInteger(recordId) ||
          recordId <= 0
        ) {
          return res.status(400).json({ error: 'Ungültige Parameter.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Mandant nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Schreibrechte für Rolle "${access.role}".` });
        }
        const paidAt =
          typeof req.body?.paidAt === 'string' ? req.body.paidAt.trim() : undefined;
        const updated = await markInvoicePaid({
          siteId,
          recordId,
          paidAt,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
        });
        await invalidateSiteCacheById(siteId);
        return res.json({ record: updated });
      } catch (error: any) {
        if (
          error instanceof InvoicingValidationError ||
          error instanceof InvoicingConflictError
        ) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Zahlungsstatus konnte nicht aktualisiert werden.'
          ),
        });
      }
    }
  );

  // =========================================================================
  // Step 5: Business Expenses (Ausgaben + Vorsteuer + BAO Storno),
  // Gemini AI Receipt Scan & Token-Protected Customer Invoice Portal
  // =========================================================================

  app.post(
    '/api/sites/:siteId/expenses',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Mandanten-ID.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Mandant nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Schreibrechte für Rolle "${access.role}".` });
        }
        const result = await createBookedExpense({
          siteId,
          vendor: String(req.body?.vendor ?? ''),
          expenseDate:
            typeof req.body?.expenseDate === 'string'
              ? req.body.expenseDate
              : undefined,
          category:
            typeof req.body?.category === 'string'
              ? req.body.category
              : undefined,
          grossAmount: Number(req.body?.grossAmount),
          vatRate:
            req.body?.vatRate !== undefined ? Number(req.body.vatRate) : undefined,
          deductiblePercent:
            req.body?.deductiblePercent !== undefined
              ? Number(req.body.deductiblePercent)
              : undefined,
          paymentMethod:
            typeof req.body?.paymentMethod === 'string'
              ? req.body.paymentMethod
              : undefined,
          receiptNumber:
            typeof req.body?.receiptNumber === 'string'
              ? req.body.receiptNumber
              : undefined,
          description:
            typeof req.body?.description === 'string'
              ? req.body.description
              : undefined,
          attachmentUrl:
            typeof req.body?.attachmentUrl === 'string'
              ? req.body.attachmentUrl
              : undefined,
          aiExtracted: Boolean(req.body?.aiExtracted),
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
        });
        await invalidateSiteCacheById(siteId);
        return res.status(201).json(result);
      } catch (error: any) {
        if (
          error instanceof InvoicingValidationError ||
          error instanceof InvoicingConflictError
        ) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Ausgabe konnte nicht gebucht werden.'
          ),
        });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/expenses/:recordId/storno',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const recordId = Number(req.params.recordId);
        if (
          !Number.isInteger(siteId) ||
          siteId <= 0 ||
          !Number.isInteger(recordId) ||
          recordId <= 0
        ) {
          return res.status(400).json({ error: 'Ungültige Parameter.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Mandant nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Storno-Rechte für Rolle "${access.role}".` });
        }
        const reason =
          typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
        const result = await stornoBookedExpense({
          siteId,
          recordId,
          reason,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
        });
        await invalidateSiteCacheById(siteId);
        return res.status(201).json(result);
      } catch (error: any) {
        if (
          error instanceof InvoicingValidationError ||
          error instanceof InvoicingConflictError ||
          error instanceof StornoConflictError
        ) {
          return res
            .status(error instanceof StornoConflictError ? 409 : error.statusCode)
            .json({ error: error.message });
        }
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Ausgaben-Storno fehlgeschlagen.'
          ),
        });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/expenses/scan-receipt',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return res.status(400).json({ error: 'Ungültige Mandanten-ID.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Mandant nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Schreibrechte für Rolle "${access.role}".` });
        }
        const extracted = await scanReceiptWithGemini({
          siteId,
          userId: req.dbUserId!,
          fileName: String(req.body?.fileName ?? 'beleg'),
          mimeType: String(req.body?.mimeType ?? ''),
          dataBase64: String(req.body?.dataBase64 ?? ''),
        });
        return res.json({ extracted });
      } catch (error: any) {
        if (error instanceof InvoicingValidationError) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'KI-Belegscan fehlgeschlagen.'
          ),
        });
      }
    }
  );

  app.post(
    '/api/sites/:siteId/invoicing/documents/:recordId/portal-link',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const recordId = Number(req.params.recordId);
        if (
          !Number.isInteger(siteId) ||
          siteId <= 0 ||
          !Number.isInteger(recordId) ||
          recordId <= 0
        ) {
          return res.status(400).json({ error: 'Ungültige Parameter.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Mandant nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Schreibrechte für Rolle "${access.role}".` });
        }
        const expiresInDays =
          req.body?.expiresInDays !== undefined
            ? Number(req.body.expiresInDays)
            : 90;
        const link = await createInvoicePortalLink({
          siteId,
          recordId,
          expiresInDays,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
        });
        return res.status(201).json(link);
      } catch (error: any) {
        if (
          error instanceof InvoicingValidationError ||
          error instanceof InvoicingConflictError
        ) {
          return res.status(error.statusCode).json({ error: error.message });
        }
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Kundenportal-Link konnte nicht erstellt werden.'
          ),
        });
      }
    }
  );

  app.delete(
    '/api/sites/:siteId/invoicing/documents/:recordId/portal-link',
    requireAuth,
    recordWriteRateLimiter,
    async (req: AuthRequest, res) => {
      try {
        const siteId = Number(req.params.siteId);
        const recordId = Number(req.params.recordId);
        if (
          !Number.isInteger(siteId) ||
          siteId <= 0 ||
          !Number.isInteger(recordId) ||
          recordId <= 0
        ) {
          return res.status(400).json({ error: 'Ungültige Parameter.' });
        }
        const access = await resolveSiteAccess(
          siteId,
          req.dbUserId!,
          req.user?.email ?? ''
        );
        if (!access) {
          return res.status(404).json({ error: 'Mandant nicht gefunden.' });
        }
        if (!canWriteSiteRecords(access)) {
          return res
            .status(403)
            .json({ error: `Keine Schreibrechte für Rolle "${access.role}".` });
        }
        const result = await revokeInvoicePortalLinks({
          siteId,
          recordId,
          actorUid: req.user!.uid,
          actorEmail: access.email || req.user?.email || '',
        });
        return res.json(result);
      } catch (error: any) {
        return res.status(500).json({
          error: redactSecretPatterns(
            error?.message || 'Kundenportal-Links konnten nicht widerrufen werden.'
          ),
        });
      }
    }
  );

  // Public rate-limited read-only Customer Invoice Portal endpoint (SHA-256 token-verified)
  app.get('/api/public/portal/invoice/:token', async (req, res) => {
    try {
      const clientIp =
        String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? 'unknown')
          .split(',')[0]
          .trim();
      const allowed = checkAuthRateLimit(`portal:${clientIp}`);
      if (!allowed) {
        return res
          .status(429)
          .json({ error: 'Zu viele Anfragen. Bitte kurz warten.' });
      }
      const token = String(req.params.token ?? '').trim();
      const dto = await resolvePublicInvoicePortalByToken(token);
      if (!dto) {
        return res.status(404).json({
          error:
            'Dieser Rechnungs-Link ist ungültig, abgelaufen oder wurde widerrufen.',
        });
      }
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ invoice: dto });
    } catch (error: any) {
      return res.status(500).json({
        error: redactSecretPatterns(
          error?.message || 'Beleg konnte nicht geladen werden.'
        ),
      });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // SEC-18c: Global Express error handler returning sanitized JSON without stack traces in production
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (res.headersSent) {
        return next(err);
      }
      const errObj =
        err && typeof err === 'object'
          ? (err as { status?: unknown; statusCode?: unknown; message?: unknown })
          : null;
      const rawStatus = Number(errObj?.statusCode ?? errObj?.status ?? 500);
      const statusCode =
        Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600
          ? rawStatus
          : 500;
      const rawMsg =
        typeof errObj?.message === 'string' && errObj.message.trim()
          ? errObj.message
          : 'Interner Serverfehler.';
      const safeMsg = redactSecretPatterns(rawMsg);
      console.error(`Unhandled Express error (${statusCode}):`, safeMsg);
      return res.status(statusCode).json({
        error:
          process.env.NODE_ENV === 'production' && statusCode >= 500
            ? 'Interner Serverfehler.'
            : safeMsg,
      });
    }
  );

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Frozen Core Server running on http://0.0.0.0:${PORT}`);
  });

  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal} — initiating graceful shutdown...`);
    stopJobQueueAndScheduler();

    const forceExitTimer = setTimeout(() => {
      console.error('Graceful shutdown timed out — forcing exit.');
      process.exit(1);
    }, 10_000);
    if (typeof forceExitTimer.unref === 'function') {
      forceExitTimer.unref();
    }

    httpServer.close(async () => {
      try {
        await createPool().end();
      } catch (poolErr) {
        console.warn('Error closing PostgreSQL pool during shutdown:', poolErr);
      } finally {
        clearTimeout(forceExitTimer);
        process.exit(0);
      }
    });
  };

  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
}

startServer();
