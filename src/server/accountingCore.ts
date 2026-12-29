import { createPool } from '../db/index.ts';
import type { CollectionFieldSchema, ModuleStateTree } from '../db/schema.ts';
import {
  buildJournalEntryFromRecord,
  buildStornoJournalEntry,
  evaluateModuleCalcRules,
  isRecordStatusFinalized,
  summarizeJournalEntries,
  type CalcTraceStep,
  type JournalEntryPayload,
  type JournalSummary,
  type ModuleAccountingConfig,
} from '../lib/accountingEngine.ts';
import { writeAuditLog } from './rbac.ts';

export interface JournalEntryDto {
  id: number;
  siteId: number;
  moduleSlug: string;
  moduleName: string;
  domain: string;
  sourceCollection: string | null;
  sourceRecordId: number | null;
  entryType: 'normal' | 'storno';
  stornoOfId: number | null;
  reversedByStornoId: number | null;
  direction: 'plus' | 'minus';
  grossCents: number;
  netCents: number;
  vatCents: number;
  signedCents: number;
  vatRate: number;
  currency: string;
  bookingDate: string;
  docNumber: string;
  description: string;
  category: string;
  taxCode: string;
  ruleVersion: string;
  calcTrace: CalcTraceStep[];
  actorEmail: string;
  createdAt: string;
}

export interface DocumentSequenceDto {
  id: number;
  siteId: number;
  companyKey: string;
  docType: string;
  fiscalYear: number;
  prefix: string;
  currentNumber: number;
  lastFormatted: string;
  updatedAt: string;
}

export interface ModuleDataflowNodeDto {
  moduleId: number;
  moduleName: string;
  moduleSlug: string;
  boundCollection: string | null;
  domain: string;
  ruleVersion: string;
  taxYear: number | null;
  legalBasis: string | null;
  hasAccountingConfig: boolean;
  journalEmitEnabled: boolean;
  journalDirection: 'plus' | 'minus' | 'from_field' | null;
  calcRulesCount: number;
  taxParametersCount: number;
  readsCollections: string[];
  writesCollections: string[];
  plusCents: number;
  minusCents: number;
  netCents: number;
  entryCount: number;
}

export interface SiteDataflowReportDto {
  appendOnlyProtected: boolean;
  journalTable: string;
  sequenceTable: string;
  collectionsCount: number;
  collections: Array<{
    id: number;
    name: string;
    fieldCount: number;
  }>;
  modules: ModuleDataflowNodeDto[];
  journalSummary: JournalSummary;
  sequences: DocumentSequenceDto[];
}

const DEFAULT_DOC_PREFIXES: Record<string, string> = {
  RE: 'RE',
  AN: 'AN',
  GS: 'GS',
  ST: 'ST',
  BE: 'BE',
  KA: 'KA',
  HO: 'HO',
};

let accountingTablesInitPromise: Promise<void> | null = null;

export async function ensureAccountingCoreTables(): Promise<void> {
  if (!accountingTablesInitPromise) {
    accountingTablesInitPromise = (async () => {
      const pool = createPool();
      await pool.query(`
        CREATE TABLE IF NOT EXISTS buchungs_journal (
          id SERIAL PRIMARY KEY,
          site_id INTEGER NOT NULL,
          module_slug TEXT NOT NULL,
          module_name TEXT NOT NULL,
          domain TEXT NOT NULL,
          source_collection TEXT,
          source_record_id INTEGER,
          entry_type TEXT NOT NULL DEFAULT 'normal',
          storno_of_id INTEGER REFERENCES buchungs_journal(id),
          direction TEXT NOT NULL,
          gross_cents INTEGER NOT NULL,
          net_cents INTEGER NOT NULL,
          vat_cents INTEGER NOT NULL,
          signed_cents INTEGER NOT NULL,
          vat_rate DOUBLE PRECISION NOT NULL DEFAULT 0,
          currency TEXT NOT NULL DEFAULT 'EUR',
          booking_date TEXT NOT NULL,
          doc_number TEXT NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          category TEXT NOT NULL DEFAULT '',
          tax_code TEXT NOT NULL DEFAULT '',
          rule_version TEXT NOT NULL DEFAULT 'v1',
          calc_trace_json JSONB NOT NULL DEFAULT '[]'::jsonb,
          actor_email TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_buchungs_journal_site_date
          ON buchungs_journal (site_id, booking_date DESC, id DESC);
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_buchungs_journal_site_module
          ON buchungs_journal (site_id, module_slug);
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_buchungs_journal_storno_of
          ON buchungs_journal (site_id, storno_of_id)
          WHERE storno_of_id IS NOT NULL;
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS document_sequences (
          id SERIAL PRIMARY KEY,
          site_id INTEGER NOT NULL,
          company_key TEXT NOT NULL DEFAULT 'default',
          doc_type TEXT NOT NULL,
          fiscal_year INTEGER NOT NULL,
          prefix TEXT NOT NULL,
          current_number INTEGER NOT NULL DEFAULT 0,
          updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
          UNIQUE (site_id, company_key, doc_type, fiscal_year)
        );
      `);
    })().catch((err) => {
      accountingTablesInitPromise = null;
      throw err;
    });
  }
  return accountingTablesInitPromise;
}

function sanitizeDocType(raw: unknown): string {
  const cleaned = String(raw ?? 'BE')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 12);
  return cleaned || 'BE';
}

function sanitizeCompanyKey(raw: unknown): string {
  const cleaned = String(raw ?? 'default')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 40);
  return cleaned || 'default';
}

export function formatDocumentNumber(
  prefix: string,
  fiscalYear: number,
  seqNumber: number
): string {
  return `${prefix}-${fiscalYear}-${String(Math.max(0, seqNumber)).padStart(4, '0')}`;
}

export async function allocateNextDocumentNumber(params: {
  siteId: number;
  companyKey?: string;
  docType: string;
  fiscalYear?: number;
  prefix?: string;
}): Promise<{
  docNumber: string;
  sequenceNumber: number;
  docType: string;
  fiscalYear: number;
  prefix: string;
  companyKey: string;
}> {
  await ensureAccountingCoreTables();
  const pool = createPool();
  const docType = sanitizeDocType(params.docType);
  const companyKey = sanitizeCompanyKey(params.companyKey);
  const fiscalYear =
    typeof params.fiscalYear === 'number' &&
    Number.isInteger(params.fiscalYear) &&
    params.fiscalYear >= 2000 &&
    params.fiscalYear <= 2100
      ? params.fiscalYear
      : new Date().getFullYear();
  const prefix = sanitizeDocType(
    params.prefix || DEFAULT_DOC_PREFIXES[docType] || docType
  );

  const result = await pool.query<{ current_number: number; prefix: string }>(
    `
      INSERT INTO document_sequences (
        site_id, company_key, doc_type, fiscal_year, prefix, current_number, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, 1, NOW())
      ON CONFLICT (site_id, company_key, doc_type, fiscal_year)
      DO UPDATE SET
        current_number = document_sequences.current_number + 1,
        updated_at = NOW()
      RETURNING current_number, prefix;
    `,
    [params.siteId, companyKey, docType, fiscalYear, prefix]
  );

  const row = result.rows[0];
  const sequenceNumber = Number(row?.current_number ?? 1);
  const effectivePrefix = String(row?.prefix || prefix);

  return {
    docNumber: formatDocumentNumber(effectivePrefix, fiscalYear, sequenceNumber),
    sequenceNumber,
    docType,
    fiscalYear,
    prefix: effectivePrefix,
    companyKey,
  };
}

export async function listDocumentSequences(
  siteId: number
): Promise<DocumentSequenceDto[]> {
  await ensureAccountingCoreTables();
  const pool = createPool();
  const res = await pool.query<{
    id: number;
    site_id: number;
    company_key: string;
    doc_type: string;
    fiscal_year: number;
    prefix: string;
    current_number: number;
    updated_at: Date;
  }>(
    `
      SELECT id, site_id, company_key, doc_type, fiscal_year, prefix, current_number, updated_at
      FROM document_sequences
      WHERE site_id = $1
      ORDER BY fiscal_year DESC, doc_type ASC, company_key ASC;
    `,
    [siteId]
  );

  return res.rows.map((r) => ({
    id: Number(r.id),
    siteId: Number(r.site_id),
    companyKey: r.company_key,
    docType: r.doc_type,
    fiscalYear: Number(r.fiscal_year),
    prefix: r.prefix,
    currentNumber: Number(r.current_number),
    lastFormatted: formatDocumentNumber(
      r.prefix,
      Number(r.fiscal_year),
      Number(r.current_number)
    ),
    updatedAt:
      r.updated_at instanceof Date
        ? r.updated_at.toISOString()
        : String(r.updated_at),
  }));
}

interface JournalRow {
  id: number;
  site_id: number;
  module_slug: string;
  module_name: string;
  domain: string;
  source_collection: string | null;
  source_record_id: number | null;
  entry_type: string;
  storno_of_id: number | null;
  reversed_by_storno_id?: number | null;
  direction: string;
  gross_cents: number;
  net_cents: number;
  vat_cents: number;
  signed_cents: number;
  vat_rate: number;
  currency: string;
  booking_date: string;
  doc_number: string;
  description: string;
  category: string;
  tax_code: string;
  rule_version: string;
  calc_trace_json: unknown;
  actor_email: string;
  created_at: Date | string;
}

function mapJournalRow(row: JournalRow): JournalEntryDto {
  const traceRaw = Array.isArray(row.calc_trace_json) ? row.calc_trace_json : [];
  return {
    id: Number(row.id),
    siteId: Number(row.site_id),
    moduleSlug: row.module_slug,
    moduleName: row.module_name,
    domain: row.domain,
    sourceCollection: row.source_collection ?? null,
    sourceRecordId:
      row.source_record_id !== null && row.source_record_id !== undefined
        ? Number(row.source_record_id)
        : null,
    entryType: row.entry_type === 'storno' ? 'storno' : 'normal',
    stornoOfId:
      row.storno_of_id !== null && row.storno_of_id !== undefined
        ? Number(row.storno_of_id)
        : null,
    reversedByStornoId:
      row.reversed_by_storno_id !== null && row.reversed_by_storno_id !== undefined
        ? Number(row.reversed_by_storno_id)
        : null,
    direction: row.direction === 'minus' ? 'minus' : 'plus',
    grossCents: Number(row.gross_cents),
    netCents: Number(row.net_cents),
    vatCents: Number(row.vat_cents),
    signedCents: Number(row.signed_cents),
    vatRate: Number(row.vat_rate ?? 0),
    currency: row.currency || 'EUR',
    bookingDate: row.booking_date,
    docNumber: row.doc_number || '',
    description: row.description || '',
    category: row.category || '',
    taxCode: row.tax_code || '',
    ruleVersion: row.rule_version || 'v1',
    calcTrace: traceRaw as CalcTraceStep[],
    actorEmail: row.actor_email || '',
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
  };
}

export async function appendJournalEntry(
  siteId: number,
  payload: JournalEntryPayload,
  actorEmail: string
): Promise<JournalEntryDto> {
  await ensureAccountingCoreTables();
  const pool = createPool();

  let docNumber = String(payload.docNumber ?? '').trim().slice(0, 60);
  if (!docNumber) {
    const alloc = await allocateNextDocumentNumber({
      siteId,
      docType: payload.entryType === 'storno' ? 'ST' : 'BE',
    });
    docNumber = alloc.docNumber;
  }

  const res = await pool.query<JournalRow>(
    `
      INSERT INTO buchungs_journal (
        site_id,
        module_slug,
        module_name,
        domain,
        source_collection,
        source_record_id,
        entry_type,
        storno_of_id,
        direction,
        gross_cents,
        net_cents,
        vat_cents,
        signed_cents,
        vat_rate,
        currency,
        booking_date,
        doc_number,
        description,
        category,
        tax_code,
        rule_version,
        calc_trace_json,
        actor_email
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9,
        $10, $11, $12, $13, $14, $15, $16, $17,
        $18, $19, $20, $21, $22::jsonb, $23
      )
      RETURNING *;
    `,
    [
      siteId,
      String(payload.moduleSlug || 'core').slice(0, 80),
      String(payload.moduleName || 'Buchhaltung').slice(0, 120),
      String(payload.domain || 'allgemein').slice(0, 80),
      payload.sourceCollection ? String(payload.sourceCollection).slice(0, 80) : null,
      payload.sourceRecordId ?? null,
      payload.entryType === 'storno' ? 'storno' : 'normal',
      payload.stornoOfId ?? null,
      payload.direction === 'minus' ? 'minus' : 'plus',
      Math.trunc(payload.grossCents),
      Math.trunc(payload.netCents),
      Math.trunc(payload.vatCents),
      Math.trunc(payload.signedCents),
      Number.isFinite(payload.vatRate) ? payload.vatRate : 0,
      String(payload.currency || 'EUR').slice(0, 8),
      /^\d{4}-\d{2}-\d{2}$/.test(payload.bookingDate)
        ? payload.bookingDate
        : new Date().toISOString().slice(0, 10),
      docNumber,
      String(payload.description || '').slice(0, 500),
      String(payload.category || '').slice(0, 120),
      String(payload.taxCode || '').slice(0, 60),
      String(payload.ruleVersion || 'v1').slice(0, 40),
      JSON.stringify(Array.isArray(payload.calcTrace) ? payload.calcTrace.slice(0, 60) : []),
      String(actorEmail || '').slice(0, 180),
    ]
  );

  return mapJournalRow(res.rows[0]);
}

export async function listJournalEntries(
  siteId: number,
  options?: {
    limit?: number;
    moduleSlug?: string;
    domain?: string;
  }
): Promise<{ entries: JournalEntryDto[]; summary: JournalSummary }> {
  await ensureAccountingCoreTables();
  const pool = createPool();
  const limit = Math.max(1, Math.min(500, Math.floor(options?.limit ?? 200)));

  const clauses: string[] = ['j.site_id = $1'];
  const values: unknown[] = [siteId];

  if (options?.moduleSlug && options.moduleSlug.trim()) {
    values.push(options.moduleSlug.trim());
    clauses.push(`j.module_slug = $${values.length}`);
  }
  if (options?.domain && options.domain.trim()) {
    values.push(options.domain.trim());
    clauses.push(`j.domain = $${values.length}`);
  }

  values.push(limit);
  const limitPlaceholder = `$${values.length}`;

  const res = await pool.query<JournalRow>(
    `
      SELECT
        j.*,
        (
          SELECT s.id
          FROM buchungs_journal s
          WHERE s.site_id = j.site_id AND s.storno_of_id = j.id
          ORDER BY s.id ASC
          LIMIT 1
        ) AS reversed_by_storno_id
      FROM buchungs_journal j
      WHERE ${clauses.join(' AND ')}
      ORDER BY j.booking_date DESC, j.id DESC
      LIMIT ${limitPlaceholder};
    `,
    values
  );

  const entries = res.rows.map(mapJournalRow);
  const summary = summarizeJournalEntries(entries);
  return { entries, summary };
}

export class StornoConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StornoConflictError';
  }
}

export async function createStornoForJournalEntry(params: {
  siteId: number;
  entryId: number;
  reason?: string;
  actorUid: string;
  actorEmail: string;
}): Promise<JournalEntryDto> {
  await ensureAccountingCoreTables();
  const pool = createPool();
  const client = await pool.connect();

  let stornoEntry: JournalEntryDto;
  let originalDocNumber = '';

  try {
    await client.query('BEGIN');

    const origRes = await client.query<JournalRow>(
      `
        SELECT *
        FROM buchungs_journal
        WHERE id = $1 AND site_id = $2
        FOR UPDATE;
      `,
      [params.entryId, params.siteId]
    );

    const orig = origRes.rows[0];
    if (!orig) {
      throw new StornoConflictError('Journal-Eintrag wurde nicht gefunden.');
    }
    if (orig.entry_type === 'storno') {
      throw new StornoConflictError(
        'Eine Storno-Gegenbuchung kann nicht erneut storniert werden.'
      );
    }

    const existingStorno = await client.query<{ id: number }>(
      `
        SELECT id
        FROM buchungs_journal
        WHERE site_id = $1 AND storno_of_id = $2
        LIMIT 1;
      `,
      [params.siteId, params.entryId]
    );
    if (existingStorno.rows.length > 0) {
      throw new StornoConflictError(
        `Dieser Journal-Eintrag wurde bereits durch Storno #${existingStorno.rows[0].id} storniert.`
      );
    }

    const fiscalYear = new Date().getFullYear();
    const seqRes = await client.query<{ current_number: number; prefix: string }>(
      `
        INSERT INTO document_sequences (
          site_id, company_key, doc_type, fiscal_year, prefix, current_number, updated_at
        )
        VALUES ($1, 'default', 'ST', $2, 'ST', 1, NOW())
        ON CONFLICT (site_id, company_key, doc_type, fiscal_year)
        DO UPDATE SET
          current_number = document_sequences.current_number + 1,
          updated_at = NOW()
        RETURNING current_number, prefix;
      `,
      [params.siteId, fiscalYear]
    );
    const stornoDocNumber = formatDocumentNumber(
      seqRes.rows[0]?.prefix || 'ST',
      fiscalYear,
      Number(seqRes.rows[0]?.current_number ?? 1)
    );

    originalDocNumber = orig.doc_number;
    const cleanReason =
      String(params.reason ?? '').trim().slice(0, 200) ||
      'BAO-Storno-Gegenbuchung';

    const payload = buildStornoJournalEntry(
      {
        id: Number(orig.id),
        moduleSlug: orig.module_slug,
        moduleName: orig.module_name,
        domain: orig.domain,
        sourceCollection: orig.source_collection,
        sourceRecordId: orig.source_record_id ? Number(orig.source_record_id) : null,
        direction: orig.direction === 'minus' ? 'minus' : 'plus',
        grossCents: Number(orig.gross_cents),
        netCents: Number(orig.net_cents),
        vatCents: Number(orig.vat_cents),
        signedCents: Number(orig.signed_cents),
        vatRate: Number(orig.vat_rate ?? 0),
        currency: orig.currency || 'EUR',
        docNumber: orig.doc_number || '',
        description: orig.description || '',
        category: orig.category || '',
        taxCode: orig.tax_code || '',
        ruleVersion: orig.rule_version || 'v1',
      },
      stornoDocNumber,
      cleanReason
    );

    const insertRes = await client.query<JournalRow>(
      `
        INSERT INTO buchungs_journal (
          site_id,
          module_slug,
          module_name,
          domain,
          source_collection,
          source_record_id,
          entry_type,
          storno_of_id,
          direction,
          gross_cents,
          net_cents,
          vat_cents,
          signed_cents,
          vat_rate,
          currency,
          booking_date,
          doc_number,
          description,
          category,
          tax_code,
          rule_version,
          calc_trace_json,
          actor_email
        )
        VALUES (
          $1, $2, $3, $4, $5, $6, 'storno', $7, $8,
          $9, $10, $11, $12, $13, $14, $15, $16,
          $17, $18, $19, $20, '[]'::jsonb, $21
        )
        RETURNING *;
      `,
      [
        params.siteId,
        payload.moduleSlug,
        payload.moduleName,
        payload.domain,
        payload.sourceCollection,
        payload.sourceRecordId,
        payload.stornoOfId,
        payload.direction,
        Math.trunc(payload.grossCents),
        Math.trunc(payload.netCents),
        Math.trunc(payload.vatCents),
        Math.trunc(payload.signedCents),
        payload.vatRate,
        payload.currency,
        payload.bookingDate,
        payload.docNumber,
        payload.description,
        payload.category,
        payload.taxCode,
        payload.ruleVersion,
        String(params.actorEmail || '').slice(0, 180),
      ]
    );

    await client.query('COMMIT');
    stornoEntry = mapJournalRow(insertRes.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  await writeAuditLog({
    siteId: params.siteId,
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
    action: 'accounting.journal.storno',
    targetType: 'buchungs_journal',
    targetId: String(stornoEntry.id),
    beforeSummary: { stornoOfId: params.entryId, originalDocNumber },
    afterSummary: {
      stornoId: stornoEntry.id,
      docNumber: stornoEntry.docNumber,
      signedCents: stornoEntry.signedCents,
    },
  });

  return stornoEntry;
}

export interface SiteModuleLite {
  id: number;
  name: string;
  slug: string;
  stateJson: ModuleStateTree;
}

/**
 * Runs declarative module calcRules (if configured for this collection) prior to saving a record.
 */
export function applyModuleCalculationsToRecordData(params: {
  collectionName: string;
  recordData: Record<string, unknown>;
  siteModules: ReadonlyArray<SiteModuleLite>;
}): {
  mergedData: Record<string, unknown>;
  computedFields: Record<string, number | string | boolean>;
  matchedModule: SiteModuleLite | null;
  trace: CalcTraceStep[];
} {
  const normCol = params.collectionName.trim().toLowerCase();
  const matchedModule =
    params.siteModules.find((m) => {
      const cfg = m.stateJson?.accountingConfig;
      if (!cfg) return false;
      const bound = String(m.stateJson?.boundCollection ?? '').trim().toLowerCase();
      const writes = (cfg.writesCollections ?? []).map((c) => c.trim().toLowerCase());
      return bound === normCol || writes.includes(normCol);
    }) ?? null;

  if (!matchedModule?.stateJson?.accountingConfig) {
    return {
      mergedData: params.recordData,
      computedFields: {},
      matchedModule: null,
      trace: [],
    };
  }

  const evalResult = evaluateModuleCalcRules(
    params.recordData,
    matchedModule.stateJson.accountingConfig
  );

  return {
    mergedData: evalResult.mergedRecord,
    computedFields: evalResult.computedFields,
    matchedModule,
    trace: evalResult.trace,
  };
}

/**
 * Emits a standardized Plus/Minus entry to `buchungs_journal` when a record in a configured
 * module collection is saved in a finalized state (or immediately if no status gate is defined).
 */
export async function syncRecordToJournalIfConfigured(params: {
  siteId: number;
  collectionName: string;
  recordId: number;
  recordData: Record<string, unknown>;
  siteModules: ReadonlyArray<SiteModuleLite>;
  actorEmail: string;
}): Promise<JournalEntryDto | null> {
  const normCol = params.collectionName.trim().toLowerCase();
  const matchedModule = params.siteModules.find((m) => {
    const cfg = m.stateJson?.accountingConfig;
    if (!cfg?.journalEmit?.enabled) return false;
    const bound = String(m.stateJson?.boundCollection ?? '').trim().toLowerCase();
    const writes = (cfg.writesCollections ?? []).map((c) => c.trim().toLowerCase());
    return bound === normCol || writes.includes(normCol);
  });

  const cfg: ModuleAccountingConfig | undefined =
    matchedModule?.stateJson?.accountingConfig;
  if (!matchedModule || !cfg?.journalEmit?.enabled) {
    return null;
  }

  // If finalizedStatuses gate is configured, only book once the record enters a finalized status
  const emit = cfg.journalEmit;
  if (emit.statusField && Array.isArray(emit.finalizedStatuses) && emit.finalizedStatuses.length > 0) {
    if (!isRecordStatusFinalized(params.recordData, emit.statusField, emit.finalizedStatuses)) {
      return null;
    }
  }

  await ensureAccountingCoreTables();
  const pool = createPool();

  // Prevent duplicate active journal bookings for the same source record
  const existingActive = await pool.query<{ id: number }>(
    `
      SELECT j.id
      FROM buchungs_journal j
      WHERE j.site_id = $1
        AND j.source_collection = $2
        AND j.source_record_id = $3
        AND j.entry_type = 'normal'
        AND NOT EXISTS (
          SELECT 1
          FROM buchungs_journal s
          WHERE s.site_id = j.site_id AND s.storno_of_id = j.id
        )
      LIMIT 1;
    `,
    [params.siteId, params.collectionName, params.recordId]
  );
  if (existingActive.rows.length > 0) {
    return null;
  }

  const payload = buildJournalEntryFromRecord({
    moduleSlug: matchedModule.slug,
    moduleName: matchedModule.name,
    collectionName: params.collectionName,
    recordId: params.recordId,
    recordData: params.recordData,
    config: cfg,
  });
  if (!payload || payload.grossCents <= 0) {
    return null;
  }

  return appendJournalEntry(params.siteId, payload, params.actorEmail);
}

export async function buildSiteDataflowReport(params: {
  siteId: number;
  siteModules: ReadonlyArray<SiteModuleLite>;
  siteCollections: ReadonlyArray<{
    id: number;
    name: string;
    schemaJson: CollectionFieldSchema[];
  }>;
}): Promise<SiteDataflowReportDto> {
  const [{ summary }, sequences] = await Promise.all([
    listJournalEntries(params.siteId, { limit: 500 }),
    listDocumentSequences(params.siteId),
  ]);

  const bySlug = new Map(summary.byModule.map((m) => [m.moduleSlug, m]));

  const modules: ModuleDataflowNodeDto[] = params.siteModules.map((mod) => {
    const cfg = mod.stateJson?.accountingConfig;
    const bound = mod.stateJson?.boundCollection || null;
    const reads = Array.from(
      new Set([
        ...(cfg?.readsCollections ?? []),
        ...(bound ? [bound] : []),
      ])
    );
    const writes = Array.from(
      new Set([
        ...(cfg?.writesCollections ?? []),
        ...(bound ? [bound] : []),
      ])
    );
    const stats = bySlug.get(mod.slug);

    return {
      moduleId: mod.id,
      moduleName: mod.name,
      moduleSlug: mod.slug,
      boundCollection: bound,
      domain: cfg?.domain || mod.slug,
      ruleVersion: cfg?.ruleVersion || cfg?.taxConfig?.version || 'v1',
      taxYear: cfg?.taxYear ?? cfg?.taxConfig?.year ?? null,
      legalBasis: cfg?.taxConfig?.legalBasis ?? null,
      hasAccountingConfig: Boolean(cfg),
      journalEmitEnabled: Boolean(cfg?.journalEmit?.enabled),
      journalDirection: cfg?.journalEmit?.direction ?? null,
      calcRulesCount: cfg?.calcRules?.length ?? 0,
      taxParametersCount: cfg?.taxConfig?.parameters
        ? Object.keys(cfg.taxConfig.parameters).length
        : 0,
      readsCollections: reads,
      writesCollections: writes,
      plusCents: stats?.plusCents ?? 0,
      minusCents: stats?.minusCents ?? 0,
      netCents: stats?.netCents ?? 0,
      entryCount: stats?.entryCount ?? 0,
    };
  });

  return {
    appendOnlyProtected: true,
    journalTable: 'buchungs_journal',
    sequenceTable: 'document_sequences',
    collectionsCount: params.siteCollections.length,
    collections: params.siteCollections.map((c) => ({
      id: c.id,
      name: c.name,
      fieldCount: Array.isArray(c.schemaJson) ? c.schemaJson.length : 0,
    })),
    modules,
    journalSummary: summary,
    sequences,
  };
}
