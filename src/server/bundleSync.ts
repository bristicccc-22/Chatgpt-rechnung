import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  auditLogs,
  memoryTurns,
  modules,
  siteCollections,
  siteRecords,
  sites,
  type BlockActionConfig,
  type BlockMetricConfig,
  type CollectionFieldSchema,
  type DesignTokensConfig,
  type MetricWhereCondition,
  type ModuleHandoffEntry,
  type ModuleJobRule,
  type ModuleRowAction,
  type ModuleStateTree,
  type ProviderWindowConfig,
  type StripeModuleConfig,
} from '../db/schema.ts';
import {
  DEFAULT_DESIGN_TOKENS,
  DEFAULT_PROVIDER_WINDOWS,
} from '../lib/defaults.ts';
import { getSiteBundle, validateAndSanitizeRecordData } from '../db/queries.ts';
import { sanitizeFieldIdentifier } from './security.ts';
import {
  ensureModuleSnapshotsTable,
  saveModuleSnapshot,
} from './moduleSnapshots.ts';
import { formatCollectionFieldSpec } from './aiRouter.ts';
import type {
  CalcRuleOperation,
  JournalEmitMapping,
  ModuleAccountingConfig,
  ModuleCalcRule,
  ModuleTaxConfig,
  TaxBracket,
} from '../lib/accountingEngine.ts';
import {
  auditBundleAppendOnlyCompliance,
  type AppendOnlyAuditReport,
} from './appendOnlyGate.ts';

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '') || 'module'
  );
}

function normalizeCollectionName(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/(^_|_$)/g, '') || 'collection'
  );
}

/**
 * Validates external URLs for repoUrl / externalAppUrl.
 * Permits empty string, https:// URLs, and http://localhost / http://127.0.0.1 for local dev.
 * Rejects javascript:, data:, file:, vbscript:, or malformed URLs.
 */
export function validateSafeExternalUrl(raw: unknown, fieldLabel = 'URL'): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = String(raw).trim();
  if (!trimmed) return '';
  if (trimmed.length > 500) {
    throw new Error(`${fieldLabel} ist zu lang (max. 500 Zeichen).`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${fieldLabel} ist keine gültige URL.`);
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (!isHttps && !isLocalHttp) {
    throw new Error(
      `${fieldLabel} muss mit https:// (oder lokal http://localhost) beginnen.`
    );
  }
  return parsed.toString();
}

export function resolveModuleHierarchyPath(
  mod: { id: number; parentId: number | null; slug: string; submodulePath?: string },
  allModules: Array<{ id: number; parentId: number | null; slug: string }>
): string {
  const chain: string[] = [];
  let cur: { id: number; parentId: number | null; slug: string } | undefined = mod;
  let guard = 0;
  while (cur && guard < 10) {
    chain.unshift(cur.slug);
    cur = cur.parentId
      ? allModules.find((m) => m.id === cur!.parentId)
      : undefined;
    guard += 1;
  }
  if (chain.length === 0) return mod.submodulePath || `modules/${mod.slug}`;
  return `modules/${chain[0]}${chain
    .slice(1)
    .map((s) => `/submodules/${s}`)
    .join('')}`;
}

export function validateModuleParentAssignment(params: {
  moduleId?: number;
  parentId: unknown;
  siteModules: Array<{ id: number; parentId: number | null }>;
}): { ok: true; parentId: number | null } | { ok: false; error: string } {
  const { moduleId, parentId, siteModules } = params;
  if (parentId === null || parentId === undefined || parentId === '') {
    return { ok: true, parentId: null };
  }
  const parsedParentId = Number(parentId);
  if (!Number.isInteger(parsedParentId) || parsedParentId <= 0) {
    return { ok: false, error: 'Ungültige parentId.' };
  }
  if (moduleId !== undefined && parsedParentId === moduleId) {
    return {
      ok: false,
      error: 'Ein Modul kann nicht sein eigenes Eltern-Modul sein.',
    };
  }
  const byId = new Map<number, number | null>(
    siteModules.map((m) => [m.id, m.parentId ?? null])
  );
  if (!byId.has(parsedParentId)) {
    return {
      ok: false,
      error: 'Eltern-Modul gehört nicht zu dieser Website.',
    };
  }
  const visited = new Set<number>();
  let cursor: number | null = parsedParentId;
  while (cursor !== null) {
    if (moduleId !== undefined && cursor === moduleId) {
      return {
        ok: false,
        error: 'Zyklische Modul-Hierarchie (parentId) ist nicht zulässig.',
      };
    }
    if (visited.has(cursor)) {
      return {
        ok: false,
        error: 'Zyklische Modul-Hierarchie (parentId) ist nicht zulässig.',
      };
    }
    visited.add(cursor);
    cursor = byId.get(cursor) ?? null;
  }
  return { ok: true, parentId: parsedParentId };
}

export interface BundleCollectionInput {
  name: string;
  schemaJson: CollectionFieldSchema[];
  seedRecords?: Record<string, unknown>[];
}

export interface BundleModuleInput {
  targetModuleId?: number | null;
  name: string;
  slug?: string;
  parentNameOrSlug?: string | null;
  moduleType?: 'design' | 'database' | 'feature';
  executionLayer?: 'frontend' | 'backend' | 'shared';
  frontendVisible?: boolean;
  aiProvider?: 'gemini' | 'openai' | 'anthropic' | 'openrouter';
  aiModel?: string;
  repoUrl?: string;
  externalAppUrl?: string;
  latestMetaPrompt?: string;
  stateJson?: ModuleStateTree;
}

export interface BundleImportPreview {
  detectedFormat: string;
  latestMetaPromptPreview: string | null;
  designChanges: string[];
  collectionsToCreate: Array<{
    name: string;
    fields: CollectionFieldSchema[];
    seedCount: number;
  }>;
  collectionsToExtend: Array<{
    collectionId: number;
    name: string;
    addedFields: CollectionFieldSchema[];
    seedCount: number;
  }>;
  modulesToCreate: Array<{
    name: string;
    slug: string;
    parentNameOrSlug: string | null;
    submodulePath: string;
    executionLayer: string;
    frontendVisible: boolean;
    hasMetaPrompt: boolean;
    hasExternalAppUrl: boolean;
  }>;
  modulesToUpdate: Array<{
    id: number;
    name: string;
    submodulePath: string;
    headline: string;
    hasMetaPrompt: boolean;
    hasExternalAppUrl: boolean;
  }>;
  appendOnlyReport?: AppendOnlyAuditReport;
  warnings: string[];
}

export interface PlannedBundleImport {
  preview: BundleImportPreview;
  designTokensPatch: Partial<DesignTokensConfig> | null;
  collections: BundleCollectionInput[];
  modules: BundleModuleInput[];
  rootMetaPrompt: string | null;
}

function sanitizeFields(raw: unknown): CollectionFieldSchema[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set([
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
  const out: CollectionFieldSchema[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, 40)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const name = normalizeCollectionName(String(obj.name ?? '').slice(0, 60));
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const type = allowed.has(String(obj.type ?? 'text'))
      ? (String(obj.type) as CollectionFieldSchema['type'])
      : 'text';
    const rawOptions = Array.isArray(obj.options)
      ? Array.from(
          new Set(
            obj.options
              .map((o) => String(o ?? '').trim().slice(0, 120))
              .filter(Boolean)
          )
        ).slice(0, 50)
      : undefined;
    const rawRefCol =
      typeof obj.refCollection === 'string' && obj.refCollection.trim()
        ? normalizeCollectionName(obj.refCollection.slice(0, 60))
        : undefined;
    const rawRefLabel =
      typeof obj.refLabelField === 'string' && obj.refLabelField.trim()
        ? normalizeCollectionName(obj.refLabelField.slice(0, 60))
        : undefined;
    out.push({
      name,
      type,
      required: Boolean(obj.required),
      ...(rawOptions && rawOptions.length > 0 ? { options: rawOptions } : {}),
      ...(rawRefCol ? { refCollection: rawRefCol } : {}),
      ...(rawRefLabel ? { refLabelField: rawRefLabel } : {}),
    });
  }
  return out;
}

function sanitizePrimitive(val: unknown): string | number | boolean {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'boolean') return val;
  return String(val ?? '').slice(0, 200);
}

function sanitizeMetricConfig(raw: unknown): BlockMetricConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const operation = obj.operation === 'sum' ? 'sum' : obj.operation === 'count' ? 'count' : null;
  if (!operation) return undefined;
  const allowedOps = new Set(['eq', 'neq', 'lt', 'lte', 'gt', 'gte']);
  const where: MetricWhereCondition[] = Array.isArray(obj.where)
    ? obj.where
        .slice(0, 12)
        .filter((w): w is Record<string, unknown> => Boolean(w && typeof w === 'object'))
        .map((w) => ({
          field: String(w.field ?? '').trim().slice(0, 80),
          op: (allowedOps.has(String(w.op ?? 'eq'))
            ? String(w.op)
            : 'eq') as MetricWhereCondition['op'],
          value: sanitizePrimitive(w.value),
        }))
        .filter((w) => w.field.length > 0)
    : [];

  return {
    operation,
    ...(typeof obj.collection === 'string' && obj.collection.trim()
      ? { collection: normalizeCollectionName(obj.collection.slice(0, 80)) }
      : {}),
    ...(typeof obj.field === 'string' && obj.field.trim()
      ? { field: String(obj.field).trim().slice(0, 80) }
      : {}),
    ...(obj.format === 'currency' || obj.format === 'number'
      ? { format: obj.format }
      : {}),
    ...(where.length > 0 ? { where } : {}),
  };
}

function sanitizeActionConfig(raw: unknown): BlockActionConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const actionType = String(obj.actionType ?? '');
  if (
    actionType !== 'open_create_form' &&
    actionType !== 'apply_filter' &&
    actionType !== 'reset_filters' &&
    actionType !== 'run_job'
  ) {
    return undefined;
  }
  return {
    actionType,
    ...(typeof obj.filterField === 'string' && obj.filterField.trim()
      ? { filterField: obj.filterField.trim().slice(0, 80) }
      : {}),
    ...(obj.filterValue !== undefined && obj.filterValue !== null
      ? { filterValue: String(obj.filterValue).slice(0, 200) }
      : {}),
    ...(typeof obj.jobId === 'string' && obj.jobId.trim()
      ? { jobId: obj.jobId.trim().slice(0, 80) }
      : {}),
  };
}

function sanitizeRowActions(raw: unknown): ModuleRowAction[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype']);
  const list: ModuleRowAction[] = [];
  for (const item of raw.slice(0, 12)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const label = String(obj.label ?? '').trim().slice(0, 80);
    if (!label) continue;

    const actionType =
      obj.actionType === 'stripe_checkout' ? 'stripe_checkout' : 'patch';

    let patch: Record<string, string | number | boolean | null> | undefined;
    if (actionType === 'patch') {
      if (!obj.patch || typeof obj.patch !== 'object' || Array.isArray(obj.patch)) {
        continue;
      }
      patch = {};
      for (const [k, v] of Object.entries(obj.patch as Record<string, unknown>)) {
        if (unsafeKeys.has(k) || !k.trim()) continue;
        if (v === null) {
          patch[k.slice(0, 80)] = null;
        } else {
          patch[k.slice(0, 80)] = sanitizePrimitive(v);
        }
      }
      if (Object.keys(patch).length === 0) continue;
    }

    let showIf: ModuleRowAction['showIf'];
    if (obj.showIf && typeof obj.showIf === 'object') {
      const sObj = obj.showIf as Record<string, unknown>;
      const sField = String(sObj.field ?? '').trim().slice(0, 80);
      if (sField) {
        showIf = {
          field: sField,
          op: sObj.op === 'neq' ? 'neq' : 'eq',
          value: sanitizePrimitive(sObj.value),
        };
      }
    }

    list.push({
      id: String(obj.id ?? `ra-${list.length + 1}`).slice(0, 64),
      label,
      ...(actionType === 'stripe_checkout' ? { actionType } : {}),
      ...(patch ? { patch } : {}),
      ...(showIf ? { showIf } : {}),
    });
  }
  return list.length > 0 ? list : undefined;
}

function sanitizeStripeConfig(raw: unknown): StripeModuleConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const enabled = Boolean(obj.enabled);
  const mode = obj.mode === 'subscription' ? 'subscription' : 'payment';

  const pickField = (v: unknown) => sanitizeFieldIdentifier(v) ?? undefined;
  const amountField = pickField(obj.amountField);
  const titleField = pickField(obj.titleField);
  const customerRefField = pickField(obj.customerRefField);
  const statusField = pickField(obj.statusField);
  const checkoutUrlField = pickField(obj.checkoutUrlField);
  const sessionIdField = pickField(obj.sessionIdField);
  const paymentIntentField = pickField(obj.paymentIntentField);
  const paidAtField = pickField(obj.paidAtField);
  const intervalField = pickField(obj.intervalField);

  let statusMap: StripeModuleConfig['statusMap'];
  if (obj.statusMap && typeof obj.statusMap === 'object' && !Array.isArray(obj.statusMap)) {
    const sm = obj.statusMap as Record<string, unknown>;
    const cleanStr = (v: unknown) =>
      typeof v === 'string' && v.trim() ? v.trim().slice(0, 60) : undefined;
    const processing = cleanStr(sm.processing);
    const paid = cleanStr(sm.paid);
    const failed = cleanStr(sm.failed);
    const disputed = cleanStr(sm.disputed);
    if (processing || paid || failed || disputed) {
      statusMap = {
        ...(processing ? { processing } : {}),
        ...(paid ? { paid } : {}),
        ...(failed ? { failed } : {}),
        ...(disputed ? { disputed } : {}),
      };
    }
  }

  return {
    enabled,
    mode,
    ...(amountField ? { amountField } : {}),
    ...(titleField ? { titleField } : {}),
    ...(customerRefField ? { customerRefField } : {}),
    ...(statusField ? { statusField } : {}),
    ...(checkoutUrlField ? { checkoutUrlField } : {}),
    ...(sessionIdField ? { sessionIdField } : {}),
    ...(paymentIntentField ? { paymentIntentField } : {}),
    ...(paidAtField ? { paidAtField } : {}),
    ...(intervalField ? { intervalField } : {}),
    ...(statusMap ? { statusMap } : {}),
  };
}

const DANGEROUS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeCssTokenValue(raw: unknown, maxLen = 160): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().slice(0, maxLen);
  if (!cleaned) return null;
  // Reject control chars, CSS block breakers, HTML tag breakers, backslashes, url()/expression()/@import
  if (
    /[\u0000-\u001F\u007F;{}<>\\]/.test(cleaned) ||
    /url\s*\(/i.test(cleaned) ||
    /expression\s*\(/i.test(cleaned) ||
    /@import/i.test(cleaned) ||
    /javascript\s*:/i.test(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

function sanitizeCssVarValue(raw: unknown): string | null {
  return sanitizeCssTokenValue(raw, 160);
}

export function sanitizeCustomCssVars(
  raw: unknown
): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 40) break;
    if (DANGEROUS_OBJECT_KEYS.has(key)) continue;
    const trimmedKey = key.trim();
    if (!/^--[a-zA-Z0-9_-]{1,64}$/.test(trimmedKey)) continue;
    const safeVal = sanitizeCssVarValue(val);
    if (!safeVal) continue;
    out[trimmedKey] = safeVal;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

export function scrubDangerousKeysDeep(val: unknown, depth = 0): unknown {
  if (depth > 16 || val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => scrubDangerousKeysDeep(item, depth + 1));
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (DANGEROUS_OBJECT_KEYS.has(k)) continue;
    clean[k] = scrubDangerousKeysDeep(v, depth + 1);
  }
  return clean;
}

export function sanitizeModuleJobs(raw: unknown): ModuleJobRule[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const allowedOps = new Set(['eq', 'neq', 'lt', 'lte', 'gt', 'gte']);
  const allowedJobTypes = new Set<ModuleJobRule['jobType']>([
    'collection_status_sync',
    'dns_verify',
    'cloudflare_ssl_sync',
  ]);
  const out: ModuleJobRule[] = [];
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = String(obj.id ?? '').trim().slice(0, 80);
    const jobType = String(obj.jobType ?? '').trim() as ModuleJobRule['jobType'];
    if (!id || !allowedJobTypes.has(jobType)) {
      continue;
    }
    const scheduleRaw = String(obj.schedule ?? '').trim().toLowerCase();
    const schedule: ModuleJobRule['schedule'] | undefined =
      scheduleRaw === 'hourly' || scheduleRaw === 'daily'
        ? scheduleRaw
        : undefined;

    const where: MetricWhereCondition[] = Array.isArray(obj.where)
      ? obj.where
          .slice(0, 12)
          .filter((w): w is Record<string, unknown> =>
            Boolean(w && typeof w === 'object')
          )
          .map((w) => ({
            field: String(w.field ?? '').trim().slice(0, 80),
            op: (allowedOps.has(String(w.op ?? 'eq'))
              ? String(w.op)
              : 'eq') as MetricWhereCondition['op'],
            value: sanitizePrimitive(w.value),
          }))
          .filter((w) => w.field.length > 0)
      : [];

    const recordIdNum =
      typeof obj.recordId === 'number' && Number.isInteger(obj.recordId) && obj.recordId > 0
        ? obj.recordId
        : undefined;

    out.push({
      id,
      ...(typeof obj.label === 'string' && obj.label.trim()
        ? { label: obj.label.trim().slice(0, 120) }
        : {}),
      jobType,
      ...(schedule ? { schedule } : {}),
      ...(typeof obj.collection === 'string' && obj.collection.trim()
        ? { collection: normalizeCollectionName(obj.collection.slice(0, 80)) }
        : {}),
      ...(typeof obj.targetField === 'string' && obj.targetField.trim()
        ? { targetField: obj.targetField.trim().slice(0, 80) }
        : {}),
      ...(obj.targetValue !== undefined && obj.targetValue !== null
        ? { targetValue: sanitizePrimitive(obj.targetValue) }
        : {}),
      ...(where.length > 0 ? { where } : {}),
      ...(typeof obj.domainField === 'string' && obj.domainField.trim()
        ? { domainField: obj.domainField.trim().slice(0, 80) }
        : {}),
      ...(typeof obj.statusField === 'string' && obj.statusField.trim()
        ? { statusField: obj.statusField.trim().slice(0, 80) }
        : {}),
      ...(typeof obj.sslStatusField === 'string' && obj.sslStatusField.trim()
        ? { sslStatusField: obj.sslStatusField.trim().slice(0, 80) }
        : {}),
      ...(typeof obj.checkedAtField === 'string' && obj.checkedAtField.trim()
        ? { checkedAtField: obj.checkedAtField.trim().slice(0, 80) }
        : {}),
      ...(typeof obj.expectedHost === 'string' && obj.expectedHost.trim()
        ? { expectedHost: obj.expectedHost.trim().slice(0, 253) }
        : {}),
      ...(recordIdNum ? { recordId: recordIdNum } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

const ALLOWED_CALC_OPS = new Set<CalcRuleOperation>([
  'copy',
  'add',
  'subtract',
  'multiply',
  'divide',
  'percent',
  'min',
  'max',
  'clamp',
  'round',
  'progressive_tax',
  'threshold_flag',
  'if_eq',
]);

export function sanitizeAccountingConfig(
  raw: unknown
): ModuleAccountingConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = scrubDangerousKeysDeep(raw) as Record<string, unknown>;

  const domain = String(obj.domain ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 60);
  const ruleVersion = String(obj.ruleVersion ?? 'v1').trim().slice(0, 40) || 'v1';
  const taxYearNum = Number(obj.taxYear);
  const taxYear =
    Number.isInteger(taxYearNum) && taxYearNum >= 2000 && taxYearNum <= 2100
      ? taxYearNum
      : undefined;

  const readsCollections = Array.isArray(obj.readsCollections)
    ? Array.from(
        new Set(
          obj.readsCollections
            .slice(0, 20)
            .map((c) => normalizeCollectionName(String(c ?? '').slice(0, 60)))
            .filter(Boolean)
        )
      )
    : undefined;

  const writesCollections = Array.isArray(obj.writesCollections)
    ? Array.from(
        new Set(
          obj.writesCollections
            .slice(0, 20)
            .map((c) => normalizeCollectionName(String(c ?? '').slice(0, 60)))
            .filter(Boolean)
        )
      )
    : undefined;

  let taxConfig: ModuleTaxConfig | undefined;
  if (obj.taxConfig && typeof obj.taxConfig === 'object' && !Array.isArray(obj.taxConfig)) {
    const tc = obj.taxConfig as Record<string, unknown>;
    const yearNum = Number(tc.year);
    const year =
      Number.isInteger(yearNum) && yearNum >= 2000 && yearNum <= 2100
        ? yearNum
        : taxYear ?? new Date().getFullYear();
    const version = String(tc.version ?? ruleVersion).trim().slice(0, 40) || ruleVersion;
    const legalBasis =
      typeof tc.legalBasis === 'string' && tc.legalBasis.trim()
        ? tc.legalBasis.trim().slice(0, 240)
        : undefined;

    const parameters: Record<string, number | string | boolean> = {};
    if (tc.parameters && typeof tc.parameters === 'object' && !Array.isArray(tc.parameters)) {
      for (const [k, v] of Object.entries(tc.parameters as Record<string, unknown>).slice(0, 80)) {
        const cleanKey = sanitizeFieldIdentifier(k);
        if (!cleanKey) continue;
        if (typeof v === 'number' && Number.isFinite(v)) {
          parameters[cleanKey] = v;
        } else if (typeof v === 'boolean') {
          parameters[cleanKey] = v;
        } else if (typeof v === 'string') {
          parameters[cleanKey] = v.slice(0, 120);
        }
      }
    }

    let brackets: Record<string, TaxBracket[]> | undefined;
    if (tc.brackets && typeof tc.brackets === 'object' && !Array.isArray(tc.brackets)) {
      const bOut: Record<string, TaxBracket[]> = {};
      for (const [bKey, bVal] of Object.entries(tc.brackets as Record<string, unknown>).slice(0, 12)) {
        const cleanKey = sanitizeFieldIdentifier(bKey);
        if (!cleanKey || !Array.isArray(bVal)) continue;
        const parsedBrackets: TaxBracket[] = [];
        for (const item of bVal.slice(0, 20)) {
          if (!item || typeof item !== 'object') continue;
          const bObj = item as Record<string, unknown>;
          const rate = Number(bObj.rate);
          if (!Number.isFinite(rate) || rate < 0 || rate > 100) continue;
          const upTo =
            bObj.upTo === null || bObj.upTo === undefined || bObj.upTo === ''
              ? null
              : Number(bObj.upTo);
          if (upTo !== null && (!Number.isFinite(upTo) || upTo < 0)) continue;
          parsedBrackets.push({
            upTo,
            rate,
            ...(typeof bObj.label === 'string' && bObj.label.trim()
              ? { label: bObj.label.trim().slice(0, 80) }
              : {}),
          });
        }
        if (parsedBrackets.length > 0) {
          bOut[cleanKey] = parsedBrackets;
        }
      }
      if (Object.keys(bOut).length > 0) {
        brackets = bOut;
      }
    }

    taxConfig = {
      year,
      version,
      ...(legalBasis ? { legalBasis } : {}),
      parameters,
      ...(brackets ? { brackets } : {}),
    };
  }

  let calcRules: ModuleCalcRule[] | undefined;
  if (Array.isArray(obj.calcRules)) {
    const out: ModuleCalcRule[] = [];
    for (let i = 0; i < Math.min(obj.calcRules.length, 60); i++) {
      const r = obj.calcRules[i];
      if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
      const rObj = r as Record<string, unknown>;
      const opRaw = String(rObj.op ?? '').trim() as CalcRuleOperation;
      if (!ALLOWED_CALC_OPS.has(opRaw)) continue;
      const targetField = sanitizeFieldIdentifier(rObj.targetField);
      if (!targetField) continue;

      const inputs = Array.isArray(rObj.inputs)
        ? rObj.inputs
            .slice(0, 12)
            .map((inp) => String(inp ?? '').trim().slice(0, 80))
            .filter(
              (inp) =>
                Boolean(inp) &&
                (inp.startsWith('param:')
                  ? Boolean(sanitizeFieldIdentifier(inp.slice('param:'.length)))
                  : Boolean(sanitizeFieldIdentifier(inp)))
            )
        : undefined;

      const constantNum =
        typeof rObj.constant === 'number' && Number.isFinite(rObj.constant)
          ? rObj.constant
          : undefined;
      const decimalsNum =
        typeof rObj.decimals === 'number' && Number.isInteger(rObj.decimals)
          ? Math.max(0, Math.min(6, rObj.decimals))
          : undefined;

      const rateParam = sanitizeFieldIdentifier(rObj.rateParam) ?? undefined;
      const bracketKey = sanitizeFieldIdentifier(rObj.bracketKey) ?? undefined;
      const thresholdParam = sanitizeFieldIdentifier(rObj.thresholdParam) ?? undefined;
      const minParam = sanitizeFieldIdentifier(rObj.minParam) ?? undefined;
      const maxParam = sanitizeFieldIdentifier(rObj.maxParam) ?? undefined;
      const compareField = sanitizeFieldIdentifier(rObj.compareField) ?? undefined;

      const sanitizeRulePrim = (val: unknown): number | string | boolean | undefined => {
        if (typeof val === 'number' && Number.isFinite(val)) return val;
        if (typeof val === 'boolean') return val;
        if (typeof val === 'string') return val.slice(0, 120);
        return undefined;
      };

      const compareValue = sanitizeRulePrim(rObj.compareValue);
      const thenValue = sanitizeRulePrim(rObj.thenValue);
      const elseValue = sanitizeRulePrim(rObj.elseValue);

      out.push({
        id: String(rObj.id ?? `rule-${i + 1}`).trim().slice(0, 60) || `rule-${i + 1}`,
        ...(typeof rObj.label === 'string' && rObj.label.trim()
          ? { label: rObj.label.trim().slice(0, 120) }
          : {}),
        targetField,
        op: opRaw,
        ...(inputs && inputs.length > 0 ? { inputs } : {}),
        ...(constantNum !== undefined ? { constant: constantNum } : {}),
        ...(rateParam ? { rateParam } : {}),
        ...(bracketKey ? { bracketKey } : {}),
        ...(thresholdParam ? { thresholdParam } : {}),
        ...(minParam ? { minParam } : {}),
        ...(maxParam ? { maxParam } : {}),
        ...(compareField ? { compareField } : {}),
        ...(compareValue !== undefined ? { compareValue } : {}),
        ...(thenValue !== undefined ? { thenValue } : {}),
        ...(elseValue !== undefined ? { elseValue } : {}),
        ...(decimalsNum !== undefined ? { decimals: decimalsNum } : {}),
      });
    }
    if (out.length > 0) {
      calcRules = out;
    }
  }

  let journalEmit: JournalEmitMapping | undefined;
  if (obj.journalEmit && typeof obj.journalEmit === 'object' && !Array.isArray(obj.journalEmit)) {
    const je = obj.journalEmit as Record<string, unknown>;
    const amountField = sanitizeFieldIdentifier(je.amountField);
    if (amountField) {
      const dirRaw = String(je.direction ?? 'plus').trim().toLowerCase();
      const direction: JournalEmitMapping['direction'] =
        dirRaw === 'minus' || dirRaw === 'from_field' ? dirRaw : 'plus';
      const emitDomain =
        String(je.domain ?? domain ?? 'allgemein')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]/g, '')
          .slice(0, 60) || 'allgemein';
      const optField = (v: unknown) => sanitizeFieldIdentifier(v) ?? undefined;
      const finalizedStatuses = Array.isArray(je.finalizedStatuses)
        ? je.finalizedStatuses
            .slice(0, 12)
            .map((s) => String(s ?? '').trim().slice(0, 40))
            .filter(Boolean)
        : undefined;

      journalEmit = {
        enabled: je.enabled !== false,
        domain: emitDomain,
        direction,
        ...(optField(je.directionField) ? { directionField: optField(je.directionField) } : {}),
        amountField,
        ...(optField(je.netAmountField) ? { netAmountField: optField(je.netAmountField) } : {}),
        ...(optField(je.vatAmountField) ? { vatAmountField: optField(je.vatAmountField) } : {}),
        ...(optField(je.vatRateField) ? { vatRateField: optField(je.vatRateField) } : {}),
        ...(optField(je.dateField) ? { dateField: optField(je.dateField) } : {}),
        ...(optField(je.descriptionField) ? { descriptionField: optField(je.descriptionField) } : {}),
        ...(optField(je.categoryField) ? { categoryField: optField(je.categoryField) } : {}),
        ...(optField(je.taxCodeField) ? { taxCodeField: optField(je.taxCodeField) } : {}),
        ...(optField(je.docNumberField) ? { docNumberField: optField(je.docNumberField) } : {}),
        ...(optField(je.statusField) ? { statusField: optField(je.statusField) } : {}),
        ...(finalizedStatuses && finalizedStatuses.length > 0 ? { finalizedStatuses } : {}),
        ...(typeof je.stornoStatus === 'string' && je.stornoStatus.trim()
          ? { stornoStatus: je.stornoStatus.trim().slice(0, 40) }
          : {}),
      };
    }
  }

  if (!domain && !taxConfig && !calcRules && !journalEmit) {
    return undefined;
  }

  return {
    domain: domain || journalEmit?.domain || 'allgemein',
    ruleVersion,
    ...(taxYear ? { taxYear } : {}),
    appendOnlyLocked: obj.appendOnlyLocked !== false,
    ...(readsCollections && readsCollections.length > 0 ? { readsCollections } : {}),
    ...(writesCollections && writesCollections.length > 0 ? { writesCollections } : {}),
    ...(taxConfig ? { taxConfig } : {}),
    ...(calcRules ? { calcRules } : {}),
    ...(journalEmit ? { journalEmit } : {}),
  };
}

export function sanitizeModuleState(
  raw: unknown,
  fallbackHeadline = 'Modul'
): ModuleStateTree {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const blocksRaw = Array.isArray(obj.blocks) ? obj.blocks : [];
  const allowedLayouts = new Set(['grid', 'split', 'table', 'form', 'custom']);
  const allowedKinds = new Set(['metric', 'action', 'content', 'data-table', 'form-field']);
  const rowActions = sanitizeRowActions(obj.rowActions);
  const jobs = sanitizeModuleJobs(obj.jobs);
  const stripeConfig = sanitizeStripeConfig(obj.stripeConfig);
  const accountingConfig = sanitizeAccountingConfig(obj.accountingConfig);
  const customCssVars = sanitizeCustomCssVars(obj.customCssVars);
  return {
    headline: String(obj.headline ?? fallbackHeadline).slice(0, 200),
    subtitle: String(obj.subtitle ?? '').slice(0, 600),
    layoutVariant: allowedLayouts.has(String(obj.layoutVariant ?? 'grid'))
      ? (String(obj.layoutVariant) as ModuleStateTree['layoutVariant'])
      : 'grid',
    appComponent:
      typeof obj.appComponent === 'string'
        ? obj.appComponent.slice(0, 120)
        : undefined,
    boundCollection:
      typeof obj.boundCollection === 'string'
        ? normalizeCollectionName(obj.boundCollection.slice(0, 80))
        : undefined,
    ...(sanitizeFieldIdentifier(obj.customerScopeField)
      ? { customerScopeField: sanitizeFieldIdentifier(obj.customerScopeField)! }
      : {}),
    ...(obj.customerPublicRead === true ? { customerPublicRead: true } : {}),
    latestMetaPrompt:
      typeof obj.latestMetaPrompt === 'string'
        ? obj.latestMetaPrompt.slice(0, 24_000)
        : undefined,
    aiNotes:
      typeof obj.aiNotes === 'string' ? obj.aiNotes.slice(0, 4000) : undefined,
    customRules:
      typeof obj.customRules === 'string'
        ? obj.customRules.slice(0, 3000)
        : undefined,
    ...(customCssVars ? { customCssVars } : {}),
    ...(rowActions ? { rowActions } : {}),
    ...(jobs ? { jobs } : {}),
    ...(stripeConfig ? { stripeConfig } : {}),
    ...(accountingConfig ? { accountingConfig } : {}),
    blocks: blocksRaw.slice(0, 40).map((b: unknown, idx: number) => {
      const bObj = b && typeof b === 'object' ? (b as Record<string, unknown>) : {};
      const metricConfig = sanitizeMetricConfig(bObj.metricConfig);
      const actionConfig = sanitizeActionConfig(bObj.actionConfig);
      return {
        id: String(bObj.id ?? `imp-${idx}`).slice(0, 64),
        kind: allowedKinds.has(String(bObj.kind ?? 'content'))
          ? (String(bObj.kind) as ModuleStateTree['blocks'][number]['kind'])
          : 'content',
        label: String(bObj.label ?? 'Block').slice(0, 120),
        value: String(bObj.value ?? '').slice(0, 2000),
        description:
          typeof bObj.description === 'string'
            ? bObj.description.slice(0, 400)
            : undefined,
        ...(metricConfig ? { metricConfig } : {}),
        ...(actionConfig ? { actionConfig } : {}),
      };
    }),
  };
}

function sanitizeDesignPatch(raw: unknown): Partial<DesignTokensConfig> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = scrubDangerousKeysDeep(raw) as Record<string, unknown>;
  const patch: Partial<DesignTokensConfig> = {};
  let hasAny = false;

  if (obj.colors && typeof obj.colors === 'object' && !Array.isArray(obj.colors)) {
    const c = obj.colors as Record<string, unknown>;
    const colors: Record<string, string> = {};
    for (const k of ['background', 'surface', 'border', 'text', 'mutedText', 'primary', 'accent']) {
      const safe = sanitizeCssTokenValue(c[k], 40);
      if (safe) {
        colors[k] = safe;
        hasAny = true;
      }
    }
    if (Object.keys(colors).length > 0) {
      patch.colors = colors as DesignTokensConfig['colors'];
    }
  }
  if (obj.spacing && typeof obj.spacing === 'object' && !Array.isArray(obj.spacing)) {
    const s = obj.spacing as Record<string, unknown>;
    const spacing: Record<string, string> = {};
    for (const k of ['unit', 'containerPadding', 'sectionGap', 'cardPadding']) {
      const safe = sanitizeCssTokenValue(s[k], 40);
      if (safe) {
        spacing[k] = safe;
        hasAny = true;
      }
    }
    if (Object.keys(spacing).length > 0) {
      patch.spacing = spacing as DesignTokensConfig['spacing'];
    }
  }
  if (obj.radii && typeof obj.radii === 'object' && !Array.isArray(obj.radii)) {
    const r = obj.radii as Record<string, unknown>;
    const radii: Record<string, string> = {};
    for (const k of ['sm', 'md', 'lg']) {
      const safe = sanitizeCssTokenValue(r[k], 40);
      if (safe) {
        radii[k] = safe;
        hasAny = true;
      }
    }
    if (Object.keys(radii).length > 0) {
      patch.radii = radii as DesignTokensConfig['radii'];
    }
  }
  if (obj.typography && typeof obj.typography === 'object' && !Array.isArray(obj.typography)) {
    const t = obj.typography as Record<string, unknown>;
    const typography: Record<string, string> = {};
    for (const k of ['displayFont', 'bodyFont', 'monoFont']) {
      const safe = sanitizeCssTokenValue(t[k], 120);
      if (safe) {
        typography[k] = safe;
        hasAny = true;
      }
    }
    if (Object.keys(typography).length > 0) {
      patch.typography = typography as DesignTokensConfig['typography'];
    }
  }
  if (obj.themeMode === 'dark' || obj.themeMode === 'light') {
    patch.themeMode = obj.themeMode;
    hasAny = true;
  }
  if (typeof obj.moduleContract === 'string' && obj.moduleContract.trim()) {
    patch.moduleContract = obj.moduleContract.slice(0, 8000);
    hasAny = true;
  }
  return hasAny ? patch : null;
}

export function sanitizeDesignTokens(
  raw: unknown,
  base: DesignTokensConfig = DEFAULT_DESIGN_TOKENS
): DesignTokensConfig {
  const safeBase: DesignTokensConfig = {
    colors: { ...DEFAULT_DESIGN_TOKENS.colors, ...(base?.colors ?? {}) },
    spacing: { ...DEFAULT_DESIGN_TOKENS.spacing, ...(base?.spacing ?? {}) },
    radii: { ...DEFAULT_DESIGN_TOKENS.radii, ...(base?.radii ?? {}) },
    typography: {
      ...DEFAULT_DESIGN_TOKENS.typography,
      ...(base?.typography ?? {}),
    },
    themeMode: base?.themeMode === 'dark' ? 'dark' : 'light',
    moduleContract:
      typeof base?.moduleContract === 'string'
        ? base.moduleContract
        : DEFAULT_DESIGN_TOKENS.moduleContract,
  };
  const patch = sanitizeDesignPatch(raw);
  if (!patch) return safeBase;
  return {
    colors: { ...safeBase.colors, ...(patch.colors ?? {}) },
    spacing: { ...safeBase.spacing, ...(patch.spacing ?? {}) },
    radii: { ...safeBase.radii, ...(patch.radii ?? {}) },
    typography: { ...safeBase.typography, ...(patch.typography ?? {}) },
    themeMode: patch.themeMode ?? safeBase.themeMode,
    moduleContract: patch.moduleContract ?? safeBase.moduleContract,
  };
}

export function sanitizeProviderWindowConfig(
  raw: unknown,
  base: ProviderWindowConfig = DEFAULT_PROVIDER_WINDOWS
): ProviderWindowConfig {
  const fallback: ProviderWindowConfig = {
    gemini: base?.gemini ?? DEFAULT_PROVIDER_WINDOWS.gemini,
    openai: base?.openai ?? DEFAULT_PROVIDER_WINDOWS.openai,
    anthropic: base?.anthropic ?? DEFAULT_PROVIDER_WINDOWS.anthropic,
    openrouter: base?.openrouter ?? DEFAULT_PROVIDER_WINDOWS.openrouter,
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fallback;
  }
  const scrubbed = scrubDangerousKeysDeep(raw) as Record<string, unknown>;
  const clampWindow = (val: unknown, def: number): number => {
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.max(1, Math.min(50, Math.floor(n)));
  };
  return {
    gemini: clampWindow(scrubbed.gemini, fallback.gemini),
    openai: clampWindow(scrubbed.openai, fallback.openai),
    anthropic: clampWindow(scrubbed.anthropic, fallback.anthropic),
    openrouter: clampWindow(scrubbed.openrouter, fallback.openrouter),
  };
}

export function buildMasterSnapshotBundle(
  bundle: NonNullable<Awaited<ReturnType<typeof getSiteBundle>>>
) {
  const modNameMap = new Map(bundle.modules.map((m) => [m.id, m.name]));
  const windowSize =
    bundle.site.providerWindowConfig?.gemini ?? bundle.site.defaultWindowSize;
  const approvedSummaries = bundle.frozenCoreSummaries
    .filter((s) => s.status === 'approved')
    .map((s) => s.summaryText);
  const recentTurns = bundle.memoryTurns
    .slice(0, windowSize)
    .reverse()
    .map((t) => ({
      id: t.id,
      moduleName: t.moduleId ? modNameMap.get(t.moduleId) ?? 'Global' : 'Global',
      userPrompt: t.userPrompt,
      assistantSummary: t.assistantSummary,
      createdAt: t.createdAt,
    }));

  const sortedModules = bundle.modules.map((m) => {
    const hierarchyPath = resolveModuleHierarchyPath(m, bundle.modules);
    const parentName = m.parentId ? modNameMap.get(m.parentId) ?? null : null;
    return {
      id: m.id,
      parentId: m.parentId,
      parentName,
      name: m.name,
      slug: m.slug,
      moduleType: m.moduleType,
      executionLayer: m.executionLayer,
      frontendVisible: m.frontendVisible,
      aiProvider: m.aiProvider,
      aiModel: m.aiModel,
      repoUrl: m.repoUrl,
      externalAppUrl: m.externalAppUrl,
      submodulePath: hierarchyPath,
      commitHash: m.commitHash,
      latestMetaPrompt: m.stateJson.latestMetaPrompt ?? '',
      stateJson: m.stateJson,
    };
  });

  const gitmodulesLines = sortedModules
    .filter((m) => Boolean(m.repoUrl))
    .map(
      (m) =>
        `[submodule "${m.submodulePath}"]\n\tpath = ${m.submodulePath}\n\turl = ${m.repoUrl}\n\tbranch = main`
    );

  const snapshotJson = {
    schemaVersion: 'frozen-core-bundle/v1',
    bundleType: 'master' as const,
    exportedAt: new Date().toISOString(),
    site: {
      id: bundle.site.id,
      name: bundle.site.name,
      slug: bundle.site.slug,
      domain: bundle.site.domain,
      description: bundle.site.description,
      systemPrompt: bundle.site.systemPrompt,
    },
    designTokens: bundle.site.designTokens,
    collections: bundle.collections.map((c) => ({
      name: c.name,
      schemaJson: c.schemaJson,
    })),
    modules: sortedModules,
    frozenCoreSummaries: approvedSummaries,
    recentTurns,
  };

  const masterPromptMarkdown = `# Master-KI Gesamt-Briefing: ${bundle.site.name}

Dieses Paket gibt dir (der Master-KI in Google AI Studio) den kompletten Kontext über den Frozen Core, alle angelegten Haupt- und Untermodule, das Design-System und alle Datenbank-Collections.

## 1. Frozen Core System-Prompt
${bundle.site.systemPrompt}

## 2. Verbindlicher Design- & Strukturvertrag
- Theme: ${bundle.site.designTokens.themeMode}
- Farben: primary=${bundle.site.designTokens.colors.primary}, accent=${bundle.site.designTokens.colors.accent}, bg=${bundle.site.designTokens.colors.background}, surface=${bundle.site.designTokens.colors.surface}
- Module Contract:
${bundle.site.designTokens.moduleContract}

## 3. Datenbank-Collections (Cloud SQL)
${
  bundle.collections.length === 0
    ? '_Noch keine Collections angelegt._'
    : bundle.collections
        .map(
          (c) =>
            `- **${c.name}**: ${c.schemaJson
              .map(formatCollectionFieldSpec)
              .join(', ')}`
        )
        .join('\n')
}

## 4. Aktuelle Modul- & Untermodul-Hierarchie
${
  sortedModules.length === 0
    ? '_Keine Module vorhanden._'
    : sortedModules
        .map(
          (m) =>
            `### ${m.name} (\`${m.submodulePath}\`)
- Typ: ${m.moduleType} | Layer: ${m.executionLayer} | Sichtbar: ${m.frontendVisible ? 'Ja' : 'Backend'}
- Headline: ${m.stateJson.headline}
- Gebundene Collection: ${m.stateJson.boundCollection || 'keine'}${
              m.repoUrl ? `\n- GitHub Repo: ${m.repoUrl}` : ''
            }${m.externalAppUrl ? `\n- Live Applet URL: ${m.externalAppUrl}` : ''}${
              m.latestMetaPrompt
                ? `\n- Aktueller Meta-Prompt:\n\`\`\`\n${m.latestMetaPrompt.slice(0, 1200)}\n\`\`\``
                : ''
            }`
        )
        .join('\n\n')
}

## 5. Frozen Core Langzeit-Wissen & Letzte Turns
${approvedSummaries.length > 0 ? approvedSummaries.map((s) => `- ${s}`).join('\n') : '_Noch keine freigegebenen Zusammenfassungen._'}

${recentTurns.length > 0 ? recentTurns.map((t) => `- [${t.moduleName}] User: ${t.userPrompt} -> KI: ${t.assistantSummary}`).join('\n') : '_Keine letzten Turns._'}

---

## 6. RÜCKGABE-VERTRAG FÜR EIN-DATEI- / COPY-PASTE-RE-IMPORT (STAND 1A–7C — WICHTIG!)
Wenn ich dich bitte, etwas an Modulen, Untermodulen, der Datenbank oder dem Design zu ergänzen oder neu zu generieren, gib am Ende deiner Antwort **genau einen direkt kopierbaren \`\`\`json ... \`\`\` Code-Block** (Schema \`frozen-core-bundle/v1\`) zurück, den ich direkt per „JSON-Text direkt einfügen“ oder Datei-Upload in den Core übernehmen kann.
Du darfst in **einem Paket gleichzeitig** Design-Tokens, neue/erweiterte Datenbank-Collections UND Module/Untermodule (strikt **max. 2 Ebenen**: Hauptmodul + direkte Untermodule) inklusive aktuellem fachlichem \`latestMetaPrompt\` ausgeben.
- **Erlaubte Feldtypen:** \`text\`, \`number\`, \`boolean\`, \`date\`, \`json\`, \`select\` (mit \`"options": ["..."]\`), \`textarea\`, \`url\`, \`email\`, \`currency\`, \`image\` (Uploads bis max. 2 MB, z. B. Fullpage-Screenshots).
- **Relationen:** \`"refCollection"\` (Ziel-Collection) und \`"refLabelField"\` (Anzeigefeld, z. B. \`kunde_id:number->kunden.name\`).
- **Pflicht bei jeder Collection:** immer \`"seedRecords": []\` angeben (leeres Array, wenn keine Startdaten erzeugt werden).
- **Dynamische Blöcke & Funktionen in \`stateJson\`:**
  - \`metric\`-Blöcke: optionale \`"metricConfig": { "operation": "count" | "sum", "collection"?: string, "field"?: string, "format"?: "number" | "currency", "where"?: [{ "field": string, "op": "eq" | "neq" | "lt" | "lte" | "gt" | "gte", "value": any }] }\` (inkl. \`"$TODAY"\`).
  - \`action\`-Blöcke: optionale \`"actionConfig": { "actionType": "open_create_form" | "apply_filter" | "reset_filters" | "run_job", "filterField"?: string, "filterValue"?: string, "jobId"?: string }\`.
  - \`stateJson.rowActions\`: Schnell-Buttons pro Tabellenzeile \`[{ "id": string, "label": string, "patch": { ... }, "showIf"?: { "field": string, "op"?: "eq" | "neq", "value": any } }]\` (inkl. \`"$TODAY"\`).
  - \`stateJson.jobs\`: Hintergrund-Jobs & Zeitpläne \`[{ "id": string, "label"?: string, "jobType": "collection_status_sync" | "dns_verify" | "cloudflare_ssl_sync", "schedule"?: "hourly" | "daily", "collection"?: string, "targetField"?: string, "targetValue"?: any, "where"?: [{ "field": string, "op": "eq" | "neq" | "lt" | "lte" | "gt" | "gte", "value": any }] }]\`.
  - \`stateJson.customerScopeField\`: optionales Filterfeld für Row-Level-Filterung der Kunden-Rolle (\`customer\`).
  - \`stateJson.stripeConfig\`: optionale SEPA-Konfiguration \`{ "enabled": boolean, "mode": "payment" | "subscription", "amountField"?: string, "titleField"?: string, "customerRefField"?: string, "statusField"?: string, "checkoutUrlField"?: string, "statusMap"?: { "processing"?: string, "paid"?: string, "failed"?: string, "disputed"?: string } }\`.
  - \`latestMetaPrompt\` pro Modul: ausschließlich den fachlichen Kontext/Auftrag für die interne Sub-KI (ohne externen Export-Vertragstext):

\`\`\`json
{
  "schemaVersion": "frozen-core-bundle/v1",
  "bundleType": "master",
  "latestMetaPrompt": "Fachlicher Kontext/Auftrag für die nächste Iteration...",
  "designTokens": {
    "colors": { "primary": "#0F172A" }
  },
  "collections": [
    {
      "name": "kunden",
      "schemaJson": [
        { "name": "name", "type": "text", "required": true },
        { "name": "email", "type": "text", "required": false }
      ],
      "seedRecords": []
    },
    {
      "name": "rechnungen",
      "schemaJson": [
        { "name": "title", "type": "text", "required": true },
        { "name": "kunde_id", "type": "number", "required": true, "refCollection": "kunden", "refLabelField": "name" }
      ],
      "seedRecords": []
    }
  ],
  "modules": [
    {
      "name": "Kunden",
      "parentNameOrSlug": null,
      "executionLayer": "frontend",
      "frontendVisible": true,
      "repoUrl": "",
      "externalAppUrl": "",
      "latestMetaPrompt": "Aktueller Meta-Prompt exakt für dieses Modul...",
      "stateJson": {
        "headline": "Kundenverwaltung",
        "subtitle": "Zentrale Übersicht aller Kunden",
        "layoutVariant": "table",
        "boundCollection": "kunden",
        "blocks": [
          { "id": "b1", "kind": "metric", "label": "Status", "value": "Aktiv" }
        ]
      }
    }
  ]
}
\`\`\`
`;

  return {
    snapshotJson,
    masterPromptMarkdown,
    gitmodulesText: gitmodulesLines.join('\n\n'),
  };
}

export async function parseAndPlanBundleImport(
  siteId: number,
  ownerId: number,
  rawPayload: unknown,
  options?: {
    targetModuleId?: number | null;
    scope?: 'master' | 'module' | 'design' | 'database';
    skipOwnerCheck?: boolean;
  }
): Promise<PlannedBundleImport> {
  const bundle = await getSiteBundle(
    siteId,
    ownerId,
    Boolean(options?.skipOwnerCheck)
  );
  if (!bundle) {
    throw new Error('Website nicht gefunden.');
  }

  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    throw new Error('Ungültiges Import-Paket (JSON-Objekt erwartet).');
  }

  const root = rawPayload as Record<string, unknown>;
  const warnings: string[] = [];

  // Support ZIP-extracted multi-file structure sent by client
  const compositeBundle =
    root.bundleJson && typeof root.bundleJson === 'object'
      ? (root.bundleJson as Record<string, unknown>)
      : root;
  const moduleJsonObj =
    root.moduleJson && typeof root.moduleJson === 'object'
      ? (root.moduleJson as Record<string, unknown>)
      : null;

  let detectedFormat = 'frozen-core-bundle/v1';
  if (typeof compositeBundle.schemaVersion === 'string') {
    detectedFormat = `${compositeBundle.schemaVersion} (${String(compositeBundle.bundleType ?? options?.scope ?? 'auto')})`;
  } else if (moduleJsonObj || (typeof root.headline === 'string' && Array.isArray(root.blocks))) {
    detectedFormat = 'Einzelmodul-JSON (legacy/module.json)';
  } else if (root.designTokensJson || (root.colors && root.spacing)) {
    detectedFormat = 'Design-Tokens-JSON';
  } else if (root.collectionsSchemaJson || Array.isArray(root.collections)) {
    detectedFormat = 'Datenbank-Schema-JSON';
  }

  const rootMetaPrompt =
    typeof root.metaPromptMd === 'string' && root.metaPromptMd.trim()
      ? root.metaPromptMd.slice(0, 24_000)
      : typeof compositeBundle.latestMetaPrompt === 'string' && compositeBundle.latestMetaPrompt.trim()
        ? compositeBundle.latestMetaPrompt.slice(0, 24_000)
        : typeof root.latestMetaPrompt === 'string' && root.latestMetaPrompt.trim()
          ? root.latestMetaPrompt.slice(0, 24_000)
          : null;

  // 1. Design tokens patch
  const designCandidate =
    root.designTokensJson ??
    compositeBundle.designTokens ??
    (compositeBundle.colors && compositeBundle.typography ? compositeBundle : null);
  const designTokensPatch = sanitizeDesignPatch(designCandidate);

  const designChanges: string[] = [];
  if (designTokensPatch) {
    if (designTokensPatch.colors) designChanges.push(`Farben (${Object.keys(designTokensPatch.colors).join(', ')})`);
    if (designTokensPatch.spacing) designChanges.push(`Abstände (${Object.keys(designTokensPatch.spacing).join(', ')})`);
    if (designTokensPatch.radii) designChanges.push(`Radien (${Object.keys(designTokensPatch.radii).join(', ')})`);
    if (designTokensPatch.typography) designChanges.push(`Typografie (${Object.keys(designTokensPatch.typography).join(', ')})`);
    if (designTokensPatch.themeMode) designChanges.push(`Theme-Modus -> ${designTokensPatch.themeMode}`);
    if (designTokensPatch.moduleContract) designChanges.push('Module Contract aktualisiert');
  }

  // 2. Gather Module candidates early so module-scoped collections/requiredCollections are also captured
  const rawModuleItems: Array<Record<string, unknown>> = [];
  if (Array.isArray(compositeBundle.modules)) {
    for (const m of compositeBundle.modules) {
      if (m && typeof m === 'object') rawModuleItems.push(m as Record<string, unknown>);
    }
  } else if (compositeBundle.module && typeof compositeBundle.module === 'object') {
    rawModuleItems.push(compositeBundle.module as Record<string, unknown>);
  } else if (moduleJsonObj) {
    rawModuleItems.push(moduleJsonObj);
  } else if (
    typeof compositeBundle.headline === 'string' ||
    (compositeBundle.stateJson && typeof compositeBundle.stateJson === 'object')
  ) {
    rawModuleItems.push(compositeBundle);
  }

  // 3. Collections (from unified/module bundle, module.json, module items, OR standalone schema JSON)
  const rawCollectionsList: Array<Record<string, unknown>> = [];
  const pushCollectionCandidates = (arr: unknown) => {
    if (!Array.isArray(arr)) return;
    for (const c of arr) {
      if (c && typeof c === 'object') rawCollectionsList.push(c as Record<string, unknown>);
    }
  };
  pushCollectionCandidates(compositeBundle.collections);
  pushCollectionCandidates(compositeBundle.requiredCollections);
  if (compositeBundle !== root) {
    pushCollectionCandidates(root.collections);
    pushCollectionCandidates(root.requiredCollections);
  }
  if (moduleJsonObj) {
    pushCollectionCandidates(moduleJsonObj.collections);
    pushCollectionCandidates(moduleJsonObj.requiredCollections);
  }
  for (const rawMod of rawModuleItems) {
    pushCollectionCandidates(rawMod.collections);
    pushCollectionCandidates(rawMod.requiredCollections);
    if (rawMod.stateJson && typeof rawMod.stateJson === 'object') {
      const st = rawMod.stateJson as Record<string, unknown>;
      pushCollectionCandidates(st.collections);
      pushCollectionCandidates(st.requiredCollections);
    }
  }
  if (Array.isArray(root.collectionsSchemaJson)) {
    pushCollectionCandidates(root.collectionsSchemaJson);
  } else if (root.collectionsSchemaJson && typeof root.collectionsSchemaJson === 'object') {
    const cs = root.collectionsSchemaJson as Record<string, unknown>;
    if (Array.isArray(cs.collections)) {
      pushCollectionCandidates(cs.collections);
    } else if (typeof cs.name === 'string') {
      rawCollectionsList.push(cs);
    }
  }

  const dbSeedMap = new Map<string, Record<string, unknown>[]>();
  if (root.databaseRecordsJson && typeof root.databaseRecordsJson === 'object') {
    const recRoot = root.databaseRecordsJson as Record<string, unknown>;
    if (Array.isArray(recRoot.collections)) {
      for (const item of recRoot.collections) {
        if (item && typeof item === 'object') {
          const itemObj = item as Record<string, unknown>;
          const colName = normalizeCollectionName(String(itemObj.name ?? ''));
          if (colName && Array.isArray(itemObj.records)) {
            dbSeedMap.set(
              colName,
              itemObj.records
                .filter((r) => r && typeof r === 'object')
                .slice(0, 100) as Record<string, unknown>[]
            );
          }
        }
      }
    }
  }

  const collections: BundleCollectionInput[] = [];
  const seenColNames = new Set<string>();
  for (const rawCol of rawCollectionsList.slice(0, 30)) {
    const colName = normalizeCollectionName(String(rawCol.name ?? '').slice(0, 60));
    if (!colName || seenColNames.has(colName)) continue;
    seenColNames.add(colName);
    const fields = sanitizeFields(
      rawCol.schemaJson ?? rawCol.fields ?? rawCol.schema ?? rawCol.columns
    );
    if (fields.length === 0) {
      warnings.push(`Collection "${colName}" hat keine gültigen Felder und wurde übersprungen.`);
      continue;
    }
    const seedRecordsRaw = Array.isArray(rawCol.seedRecords)
      ? rawCol.seedRecords
      : Array.isArray(rawCol.records)
        ? rawCol.records
        : dbSeedMap.get(colName) ?? [];
    const seedRecords = seedRecordsRaw
      .filter((r) => r && typeof r === 'object' && !Array.isArray(r))
      .slice(0, 100)
      .map((r) => scrubDangerousKeysDeep(r) as Record<string, unknown>);
    collections.push({ name: colName, schemaJson: fields, seedRecords });
  }

  const collectionsToCreate: BundleImportPreview['collectionsToCreate'] = [];
  const collectionsToExtend: BundleImportPreview['collectionsToExtend'] = [];
  for (const col of collections) {
    const existing = bundle.collections.find((c) => c.name === col.name);
    if (!existing) {
      collectionsToCreate.push({
        name: col.name,
        fields: col.schemaJson,
        seedCount: col.seedRecords?.length ?? 0,
      });
    } else {
      const existingByName = new Map(existing.schemaJson.map((f) => [f.name, f]));
      const addedFields = col.schemaJson.filter((f) => !existingByName.has(f.name));
      const updatedMetaFields = col.schemaJson.filter((f) => {
        const cur = existingByName.get(f.name);
        if (!cur) return false;
        const refColChanged =
          Boolean(f.refCollection) && f.refCollection !== cur.refCollection;
        const refLabelChanged =
          Boolean(f.refLabelField) && f.refLabelField !== cur.refLabelField;
        const curOpts = new Set(cur.options ?? []);
        const optsChanged =
          Array.isArray(f.options) &&
          f.options.some((opt) => !curOpts.has(opt));
        return refColChanged || refLabelChanged || optsChanged;
      });
      if (
        addedFields.length > 0 ||
        updatedMetaFields.length > 0 ||
        (col.seedRecords?.length ?? 0) > 0
      ) {
        collectionsToExtend.push({
          collectionId: existing.id,
          name: existing.name,
          addedFields: [...addedFields, ...updatedMetaFields],
          seedCount: col.seedRecords?.length ?? 0,
        });
      }
    }
  }

  // 4. Modules
  const parsedModules: BundleModuleInput[] = [];

  for (const rawMod of rawModuleItems.slice(0, 40)) {
    const rawState = rawMod.stateJson && typeof rawMod.stateJson === 'object' ? rawMod.stateJson : rawMod;
    const modName = String(
      rawMod.name ?? (rawState as Record<string, unknown>).headline ?? 'Importiertes Modul'
    )
      .trim()
      .slice(0, 80);
    if (!modName) continue;

    const modMetaPrompt =
      typeof rawMod.latestMetaPrompt === 'string' && rawMod.latestMetaPrompt.trim()
        ? rawMod.latestMetaPrompt.slice(0, 24_000)
        : rawModuleItems.length === 1 && rootMetaPrompt
          ? rootMetaPrompt
          : undefined;

    const repoUrl = validateSafeExternalUrl(rawMod.repoUrl, `Repo-URL (${modName})`);
    const externalAppUrl = validateSafeExternalUrl(
      rawMod.externalAppUrl,
      `Live-Applet-URL (${modName})`
    );

    const stateJson = sanitizeModuleState(rawState, modName);
    if (modMetaPrompt) {
      stateJson.latestMetaPrompt = modMetaPrompt;
    }

    parsedModules.push({
      targetModuleId:
        rawModuleItems.length === 1 && options?.targetModuleId
          ? options.targetModuleId
          : typeof rawMod.id === 'number'
            ? rawMod.id
            : undefined,
      name: modName,
      slug: typeof rawMod.slug === 'string' ? slugify(rawMod.slug) : slugify(modName),
      parentNameOrSlug:
        typeof rawMod.parentNameOrSlug === 'string' && rawMod.parentNameOrSlug.trim()
          ? rawMod.parentNameOrSlug.trim()
          : typeof rawMod.parentName === 'string' && rawMod.parentName.trim()
            ? rawMod.parentName.trim()
            : null,
      moduleType:
        rawMod.moduleType === 'design' || rawMod.moduleType === 'database'
          ? rawMod.moduleType
          : 'feature',
      executionLayer:
        rawMod.executionLayer === 'backend' || rawMod.executionLayer === 'shared'
          ? rawMod.executionLayer
          : 'frontend',
      frontendVisible:
        typeof rawMod.frontendVisible === 'boolean' ? rawMod.frontendVisible : true,
      aiProvider: ['gemini', 'openai', 'anthropic', 'openrouter'].includes(
        String(rawMod.aiProvider ?? '')
      )
        ? (String(rawMod.aiProvider) as BundleModuleInput['aiProvider'])
        : undefined,
      aiModel:
        typeof rawMod.aiModel === 'string' ? rawMod.aiModel.slice(0, 80) : undefined,
      repoUrl,
      externalAppUrl,
      latestMetaPrompt: modMetaPrompt,
      stateJson,
    });
  }

  const modulesToCreate: BundleImportPreview['modulesToCreate'] = [];
  const modulesToUpdate: BundleImportPreview['modulesToUpdate'] = [];

  for (const modIn of parsedModules) {
    const existing =
      (modIn.targetModuleId
        ? bundle.modules.find((m) => m.id === modIn.targetModuleId)
        : undefined) ??
      bundle.modules.find(
        (m) =>
          m.slug === modIn.slug ||
          m.name.toLowerCase() === modIn.name.toLowerCase()
      );

    if (existing) {
      modulesToUpdate.push({
        id: existing.id,
        name: existing.name,
        submodulePath: resolveModuleHierarchyPath(existing, bundle.modules),
        headline: modIn.stateJson?.headline ?? existing.stateJson.headline,
        hasMetaPrompt: Boolean(modIn.latestMetaPrompt),
        hasExternalAppUrl: Boolean(modIn.externalAppUrl),
      });
    } else {
      const slug = modIn.slug || slugify(modIn.name);
      const pathPreview = modIn.parentNameOrSlug
        ? `modules/${slugify(modIn.parentNameOrSlug)}/submodules/${slug}`
        : `modules/${slug}`;
      modulesToCreate.push({
        name: modIn.name,
        slug,
        parentNameOrSlug: modIn.parentNameOrSlug ?? null,
        submodulePath: pathPreview,
        executionLayer: modIn.executionLayer ?? 'frontend',
        frontendVisible: modIn.frontendVisible ?? true,
        hasMetaPrompt: Boolean(modIn.latestMetaPrompt),
        hasExternalAppUrl: Boolean(modIn.externalAppUrl),
      });
    }
  }

  // Hard server-side Append-Only Gate: block destructive directives & incompatible field mutations
  const appendOnlyReport = auditBundleAppendOnlyCompliance({
    rawPayload,
    plannedCollections: collections.map((c) => ({
      name: c.name,
      schemaJson: c.schemaJson,
    })),
    existingCollections: bundle.collections.map((c) => ({
      name: c.name,
      schemaJson: c.schemaJson,
    })),
  });
  if (!appendOnlyReport.compliant) {
    throw new Error(appendOnlyReport.blockedReasons.join(' '));
  }
  for (const w of appendOnlyReport.warnings) {
    if (!warnings.includes(w)) {
      warnings.push(w);
    }
  }

  if (
    !designTokensPatch &&
    collections.length === 0 &&
    parsedModules.length === 0
  ) {
    throw new Error(
      'Im hochgeladenen Paket wurden weder Module noch Datenbank-Collections noch Design-Tokens erkannt.'
    );
  }

  return {
    preview: {
      detectedFormat,
      latestMetaPromptPreview: rootMetaPrompt ? rootMetaPrompt.slice(0, 320) : null,
      designChanges,
      collectionsToCreate,
      collectionsToExtend,
      modulesToCreate,
      modulesToUpdate,
      appendOnlyReport,
      warnings,
    },
    designTokensPatch,
    collections,
    modules: parsedModules,
    rootMetaPrompt,
  };
}

export async function applyBundleImportTransaction(
  siteId: number,
  ownerId: number,
  actorUid: string,
  actorEmail: string,
  plan: PlannedBundleImport,
  options?: { skipOwnerCheck?: boolean }
) {
  const bundle = await getSiteBundle(
    siteId,
    ownerId,
    Boolean(options?.skipOwnerCheck)
  );
  if (!bundle) {
    throw new Error('Website nicht gefunden.');
  }

  await ensureModuleSnapshotsTable();

  return db.transaction(async (tx) => {
    const resultSummary = {
      updatedDesign: false,
      createdCollections: [] as string[],
      extendedCollections: [] as string[],
      insertedRecords: 0,
      createdModules: [] as number[],
      updatedModules: [] as number[],
    };

    // 1. Deep merge DesignTokens if present
    if (plan.designTokensPatch) {
      const cur = bundle.site.designTokens;
      const p = plan.designTokensPatch;
      const merged: DesignTokensConfig = {
        ...cur,
        colors: { ...cur.colors, ...(p.colors ?? {}) },
        spacing: { ...cur.spacing, ...(p.spacing ?? {}) },
        radii: { ...cur.radii, ...(p.radii ?? {}) },
        typography: { ...cur.typography, ...(p.typography ?? {}) },
        themeMode: p.themeMode ?? cur.themeMode,
        moduleContract: p.moduleContract ?? cur.moduleContract,
      };
      await tx
        .update(sites)
        .set({ designTokens: merged, updatedAt: new Date() })
        .where(
          options?.skipOwnerCheck
            ? eq(sites.id, siteId)
            : and(eq(sites.id, siteId), eq(sites.ownerId, ownerId))
        );
      resultSummary.updatedDesign = true;
    }

    // 2. Create or additively extend Collections + optional seed records
    for (const colIn of plan.collections) {
      const existing = bundle.collections.find((c) => c.name === colIn.name);
      let targetCollectionId: number;
      let effectiveSchema: CollectionFieldSchema[] = colIn.schemaJson;
      if (!existing) {
        const [createdCol] = await tx
          .insert(siteCollections)
          .values({
            siteId,
            name: colIn.name,
            schemaJson: colIn.schemaJson,
          })
          .returning();
        targetCollectionId = createdCol.id;
        effectiveSchema = createdCol.schemaJson;
        resultSummary.createdCollections.push(colIn.name);
      } else {
        targetCollectionId = existing.id;
        const incomingByName = new Map(colIn.schemaJson.map((f) => [f.name, f]));
        let schemaChanged = false;
        const mergedExistingFields = existing.schemaJson.map((cur) => {
          const inc = incomingByName.get(cur.name);
          if (!inc) return cur;
          const nextRefCol = inc.refCollection ?? cur.refCollection;
          const nextRefLabel = inc.refLabelField ?? cur.refLabelField;
          const curOpts = Array.isArray(cur.options) ? cur.options : [];
          const incOpts = Array.isArray(inc.options) ? inc.options : [];
          const mergedOpts = Array.from(new Set([...curOpts, ...incOpts]));
          const optsChanged = mergedOpts.length > curOpts.length;
          if (
            nextRefCol !== cur.refCollection ||
            nextRefLabel !== cur.refLabelField ||
            optsChanged
          ) {
            schemaChanged = true;
            return {
              ...cur,
              ...(mergedOpts.length > 0 ? { options: mergedOpts } : {}),
              ...(nextRefCol ? { refCollection: nextRefCol } : {}),
              ...(nextRefLabel ? { refLabelField: nextRefLabel } : {}),
            };
          }
          return cur;
        });
        const existingNames = new Set(existing.schemaJson.map((f) => f.name));
        const newFields = colIn.schemaJson.filter((f) => !existingNames.has(f.name));
        effectiveSchema = [...mergedExistingFields, ...newFields];
        if (newFields.length > 0 || schemaChanged) {
          await tx
            .update(siteCollections)
            .set({ schemaJson: effectiveSchema })
            .where(
              and(
                eq(siteCollections.id, existing.id),
                eq(siteCollections.siteId, siteId)
              )
            );
          resultSummary.extendedCollections.push(colIn.name);
        }
      }

      if (colIn.seedRecords && colIn.seedRecords.length > 0) {
        for (const rec of colIn.seedRecords) {
          const scrubbed = scrubDangerousKeysDeep(rec) as Record<string, unknown>;
          const validated = await validateAndSanitizeRecordData({
            siteId,
            schemaJson: effectiveSchema,
            incomingData: scrubbed,
            isPatch: false,
            dbClient: tx,
          });
          await tx.insert(siteRecords).values({
            siteId,
            collectionId: targetCollectionId,
            dataJson: validated,
          });
          resultSummary.insertedRecords += 1;
        }
      }
    }

    // 3. Create or update Modules (resolve parents including newly created parents in same batch)
    const liveModuleCache = [...bundle.modules];
    // Sort so roots (no parentNameOrSlug) are processed before children
    const orderedModules = [...plan.modules].sort((a, b) => {
      if (!a.parentNameOrSlug && b.parentNameOrSlug) return -1;
      if (a.parentNameOrSlug && !b.parentNameOrSlug) return 1;
      return 0;
    });

    for (const modIn of orderedModules) {
      const slug = modIn.slug || slugify(modIn.name);
      const existing =
        (modIn.targetModuleId
          ? liveModuleCache.find((m) => m.id === modIn.targetModuleId)
          : undefined) ??
        liveModuleCache.find(
          (m) =>
            m.slug === slug || m.name.toLowerCase() === modIn.name.toLowerCase()
        );

      const nextHash = `imp-${Date.now().toString(36).slice(-5)}`;
      const promptPreview = (modIn.latestMetaPrompt ?? plan.rootMetaPrompt ?? '').slice(0, 600);

      if (existing) {
        await saveModuleSnapshot(
          {
            siteId,
            moduleId: existing.id,
            stateJson: existing.stateJson,
            latestMetaPrompt: existing.stateJson.latestMetaPrompt ?? null,
            source: 'JSON-Import',
            note: `Vor Import: ${existing.stateJson.headline || existing.name}`,
            createdByUserId: ownerId,
          },
          tx
        );

        const mergedState: ModuleStateTree = {
          ...(modIn.stateJson ?? existing.stateJson),
          latestMetaPrompt:
            modIn.latestMetaPrompt ??
            modIn.stateJson?.latestMetaPrompt ??
            existing.stateJson.latestMetaPrompt,
        };
        const nextLog: ModuleHandoffEntry[] = [
          {
            id: `hl-${Date.now()}-${existing.id}`,
            timestamp: new Date().toISOString(),
            aiProvider: modIn.aiProvider ?? existing.aiProvider,
            aiModel: modIn.aiModel ?? existing.aiModel,
            summary: `Bundle-/Datei-Import angewendet (${mergedState.headline})`,
            commitHash: nextHash,
            metaPromptPreview: promptPreview || 'Datei-Import ohne separaten Meta-Prompt',
          },
          ...(existing.handoffLog ?? []),
        ].slice(0, 25);

        const [updated] = await tx
          .update(modules)
          .set({
            stateJson: mergedState,
            commitHash: nextHash,
            handoffLog: nextLog,
            ...(modIn.repoUrl !== undefined && modIn.repoUrl !== ''
              ? { repoUrl: modIn.repoUrl }
              : {}),
            ...(modIn.externalAppUrl !== undefined && modIn.externalAppUrl !== ''
              ? { externalAppUrl: modIn.externalAppUrl }
              : {}),
            ...(modIn.executionLayer ? { executionLayer: modIn.executionLayer } : {}),
            ...(typeof modIn.frontendVisible === 'boolean'
              ? { frontendVisible: modIn.frontendVisible }
              : {}),
            updatedAt: new Date(),
          })
          .where(and(eq(modules.id, existing.id), eq(modules.siteId, siteId)))
          .returning();

        resultSummary.updatedModules.push(updated.id);
      } else {
        const parentMod = modIn.parentNameOrSlug
          ? liveModuleCache.find(
              (m) =>
                m.slug === slugify(modIn.parentNameOrSlug!) ||
                m.name.toLowerCase() === modIn.parentNameOrSlug!.toLowerCase()
            )
          : undefined;
        const submodulePath = parentMod
          ? `${parentMod.submodulePath}/submodules/${slug}`
          : `modules/${slug}`;

        const nextLog: ModuleHandoffEntry[] = promptPreview
          ? [
              {
                id: `hl-${Date.now()}`,
                timestamp: new Date().toISOString(),
                aiProvider: modIn.aiProvider ?? 'gemini',
                aiModel: modIn.aiModel ?? 'gemini-4-hydrogen',
                summary: 'Initial durch Paket-Import angelegt',
                commitHash: nextHash,
                metaPromptPreview: promptPreview,
              },
            ]
          : [];

        const [created] = await tx
          .insert(modules)
          .values({
            siteId,
            parentId: parentMod ? parentMod.id : null,
            name: modIn.name,
            slug,
            moduleType: modIn.moduleType ?? 'feature',
            executionLayer: modIn.executionLayer ?? 'frontend',
            frontendVisible: modIn.frontendVisible ?? true,
            sortOrder: 99,
            aiProvider: modIn.aiProvider ?? 'gemini',
            aiModel: modIn.aiModel ?? 'gemini-4-hydrogen',
            repoUrl: modIn.repoUrl ?? '',
            externalAppUrl: modIn.externalAppUrl ?? '',
            submodulePath,
            branch: 'main',
            commitHash: nextHash,
            stateJson: modIn.stateJson ?? {
              headline: modIn.name,
              subtitle: 'Per Paket-Import erstellt.',
              layoutVariant: 'grid',
              latestMetaPrompt: modIn.latestMetaPrompt,
              blocks: [],
            },
            handoffLog: nextLog,
          })
          .returning();

        liveModuleCache.push(created);
        resultSummary.createdModules.push(created.id);
      }
    }

    // 4. Record Memory Turn + Audit Log
    await tx.insert(memoryTurns).values({
      siteId,
      moduleId:
        resultSummary.updatedModules[0] ?? resultSummary.createdModules[0] ?? null,
      aiProvider: 'external-bundle',
      aiModel: plan.preview.detectedFormat,
      userPrompt: `Paket-Import (${plan.preview.detectedFormat})`,
      assistantSummary: `Importiert: ${resultSummary.createdModules.length} neue Module, ${resultSummary.updatedModules.length} aktualisiert, ${resultSummary.createdCollections.length} neue Collections, ${resultSummary.extendedCollections.length} erweitert${resultSummary.updatedDesign ? ', Design-Tokens aktualisiert' : ''}.`,
      stateDiffJson: resultSummary,
      isDistilled: false,
    });

    await tx.insert(auditLogs).values({
      id: `aud-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      siteId,
      actorUid,
      actorEmail,
      action: 'bundle.import',
      targetType: 'site',
      targetId: String(siteId),
      beforeSummary: '{}',
      afterSummary: JSON.stringify(resultSummary).slice(0, 1000),
    });

    return resultSummary;
  });
}
