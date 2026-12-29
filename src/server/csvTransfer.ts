import { and, eq } from 'drizzle-orm';
import { createPool, db } from '../db/index.ts';
import {
  siteCollections,
  siteRecords,
  type CollectionFieldSchema,
} from '../db/schema.ts';
import { sanitizeFieldIdentifier } from './security.ts';
import { AccessForbiddenError } from './dbScale.ts';
import { getTodayIsoDate, parseNumericValue } from '../lib/moduleRuntime.ts';

export const CSV_EXPORT_MAX_ROWS = 5000;
export const CSV_IMPORT_MAX_ROWS = 1000;
export const CSV_IMPORT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CSV_FORMULA_PREFIX_RE = /^[\s\u00A0]*[=+\-@\t\r]/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export class CsvImportBadRequestError extends Error {
  statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'CsvImportBadRequestError';
  }
}

export interface CsvImportRowError {
  row: number;
  field?: string;
  message: string;
}

export interface CsvImportDuplicateEntry {
  row: number;
  keyValue: string;
}

export interface CsvImportResult {
  importedCount: number;
  skippedDuplicatesCount: number;
  errorCount: number;
  totalRows: number;
  duplicateKeyField: string | null;
  errors: CsvImportRowError[];
  truncatedErrors: boolean;
  duplicates: CsvImportDuplicateEntry[];
  truncatedDuplicates: boolean;
}

// ============================================================================
// DACH EXCEL CSV EXPORT SERIALIZATION (UTF-8 BOM, ';', Formula-Injection Safe)
// ============================================================================

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, tab, CR)
 * in non-numeric text cells, even if preceded by whitespace.
 */
export function neutralizeCsvFormula(raw: string): string {
  if (!raw) return '';
  if (CSV_FORMULA_PREFIX_RE.test(raw)) {
    return `'${raw}`;
  }
  return raw;
}

/**
 * Escapes a single CSV cell per RFC-4180 for the given delimiter (default ';').
 */
export function escapeCsvCell(value: string, delimiter = ';'): string {
  if (
    value.includes(delimiter) ||
    value.includes('"') ||
    value.includes('\n') ||
    value.includes('\r')
  ) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Parses numeric input (DACH or international) into a finite JS number.
 * Delegates to the shared DACH-safe parseNumericValue helper.
 */
export function parseDachNumber(raw: unknown): number | null {
  return parseNumericValue(raw);
}

/**
 * Formats valid number/currency values for DACH Excel CSV export:
 * decimal comma, NO thousands separator, NO currency symbol (e.g. 1250,50 or -125,50).
 * Returns null if the raw value is not a valid finite number (caller falls back to formula-safe text).
 */
export function formatDachNumericExport(
  raw: unknown,
  isCurrency: boolean
): string | null {
  const num = parseDachNumber(raw);
  if (num === null) return null;

  const clean = Object.is(num, -0) ? 0 : num;
  if (isCurrency) {
    const fixed = clean.toFixed(2);
    return (fixed === '-0.00' ? '0.00' : fixed).replace('.', ',');
  }

  // Regular number: preserve exact decimals without thousands dot or scientific noise
  const rounded = Number(clean.toFixed(10));
  const str = Object.is(rounded, -0) ? '0' : String(rounded);
  return str.replace('.', ',');
}

function formatImageExport(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  const str = String(raw).trim();
  if (!str) return '';
  if (/^data:/i.test(str)) {
    return '[Bild-Asset]';
  }
  if (
    str.length <= 2048 &&
    (/^https?:\/\//i.test(str) || str.startsWith('/api/'))
  ) {
    return neutralizeCsvFormula(str);
  }
  return '[Bild-Asset]';
}

function formatCellForExport(
  raw: unknown,
  field: CollectionFieldSchema,
  refLabels: Record<string, Record<string, string>>
): string {
  if (raw === null || raw === undefined || raw === '') {
    return '';
  }

  // Reference fields: export resolved display label instead of raw ID
  if (field.refCollection) {
    const idKey = String(raw).trim();
    const resolved = refLabels[field.name]?.[idKey];
    const display = resolved !== undefined ? resolved : idKey;
    return neutralizeCsvFormula(String(display));
  }

  // Image fields: never dump Base64 blobs
  if (field.type === 'image') {
    return formatImageExport(raw);
  }

  // Numeric & Currency fields: DACH decimal comma, no currency symbol, no thousands separator
  if (field.type === 'currency' || field.type === 'number') {
    const formatted = formatDachNumericExport(raw, field.type === 'currency');
    if (formatted !== null) {
      return formatted;
    }
    // Non-numeric legacy string inside numeric field -> neutralize against formula injection
    return neutralizeCsvFormula(String(raw));
  }

  // Boolean fields
  if (field.type === 'boolean') {
    if (typeof raw === 'boolean') {
      return raw ? 'Ja' : 'Nein';
    }
    const lower = String(raw).trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'ja') return 'Ja';
    if (lower === 'false' || lower === '0' || lower === 'nein') return 'Nein';
    return neutralizeCsvFormula(String(raw));
  }

  // JSON fields
  if (field.type === 'json') {
    const serialized =
      typeof raw === 'string' ? raw : JSON.stringify(raw);
    return neutralizeCsvFormula(serialized);
  }

  return neutralizeCsvFormula(String(raw));
}

export function buildSafeExportFilename(collectionName: string): string {
  const slug = String(collectionName || 'export')
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'export';
  const today = getTodayIsoDate(0);
  return `${slug}-${today}.csv`;
}

export function buildCollectionCsvExport(params: {
  schema: CollectionFieldSchema[];
  items: Array<{ id: number; dataJson: Record<string, unknown> }>;
  refLabels: Record<string, Record<string, string>>;
}): string {
  const delimiter = ';';
  const schemaFields = Array.isArray(params.schema) ? params.schema : [];

  const headerCells = [
    'ID',
    ...schemaFields.map((f) => escapeCsvCell(neutralizeCsvFormula(f.name), delimiter)),
  ];
  const lines: string[] = [headerCells.join(delimiter)];

  for (const item of params.items) {
    const data = item.dataJson && typeof item.dataJson === 'object' ? item.dataJson : {};
    const cells: string[] = [String(item.id)];
    for (const field of schemaFields) {
      const formatted = formatCellForExport(data[field.name], field, params.refLabels);
      cells.push(escapeCsvCell(formatted, delimiter));
    }
    lines.push(cells.join(delimiter));
  }

  // UTF-8 BOM + CRLF for seamless DACH Microsoft Excel opening
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

// ============================================================================
// RFC-4180 CSV PARSING & SCHEMA-VALIDATED IMPORT
// ============================================================================

export function detectCsvDelimiter(csvText: string): ';' | ',' {
  const clean = csvText.replace(/^\uFEFF/, '');
  let inQuotes = false;
  let semis = 0;
  let commas = 0;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '"') {
      if (inQuotes && clean[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (!inQuotes) {
      if (ch === '\n' || ch === '\r') {
        if (semis > 0 || commas > 0) break;
        continue;
      }
      if (ch === ';') semis++;
      else if (ch === ',') commas++;
    }
  }

  if (semis > 0 && semis >= commas) return ';';
  if (commas > 0) return ',';
  return ';';
}

export interface ParsedCsvRow {
  rowNumber: number; // 1-based line/row index in CSV (header is 1, first data row is 2)
  values: string[];
}

export interface ParsedCsvTable {
  delimiter: ';' | ',';
  headers: string[];
  rows: ParsedCsvRow[];
}

export function parseCsvText(
  rawText: string,
  requestedDelimiter: ';' | ',' | 'auto' = 'auto'
): ParsedCsvTable {
  const text = rawText.replace(/^\uFEFF/, '');
  const delimiter: ';' | ',' =
    requestedDelimiter === ';' || requestedDelimiter === ','
      ? requestedDelimiter
      : detectCsvDelimiter(text);

  const rawRows: Array<{ rowNumber: number; cells: string[] }> = [];
  let currentCells: string[] = [];
  let currentField = '';
  let inQuotes = false;
  let logicalRowIndex = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentField += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"' && currentField === '') {
      inQuotes = true;
      continue;
    }

    if (ch === delimiter) {
      currentCells.push(currentField);
      currentField = '';
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i++;
      }
      currentCells.push(currentField);
      rawRows.push({ rowNumber: logicalRowIndex, cells: currentCells });
      logicalRowIndex++;
      currentCells = [];
      currentField = '';
      continue;
    }

    currentField += ch;
  }

  if (currentField !== '' || currentCells.length > 0) {
    currentCells.push(currentField);
    rawRows.push({ rowNumber: logicalRowIndex, cells: currentCells });
  }

  // Filter out completely blank rows
  const nonEmpty = rawRows.filter((r) =>
    r.cells.some((c) => c.trim() !== '')
  );

  if (nonEmpty.length === 0) {
    return { delimiter, headers: [], rows: [] };
  }

  const headerRow = nonEmpty[0];
  const headers = headerRow.cells.map((h) => h.trim());
  const dataRows: ParsedCsvRow[] = nonEmpty.slice(1).map((r) => ({
    rowNumber: r.rowNumber,
    values: r.cells,
  }));

  return { delimiter, headers, rows: dataRows };
}

function parseBooleanInput(raw: string): boolean | null {
  const norm = raw.trim().toLowerCase();
  if (
    norm === 'ja' ||
    norm === 'yes' ||
    norm === 'true' ||
    norm === '1' ||
    norm === 'wahr' ||
    norm === 'x' ||
    norm === 'aktiv'
  ) {
    return true;
  }
  if (
    norm === 'nein' ||
    norm === 'no' ||
    norm === 'false' ||
    norm === '0' ||
    norm === 'falsch' ||
    norm === 'inaktiv'
  ) {
    return false;
  }
  return null;
}

function parseDateInput(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;

  let year = 0;
  let month = 0;
  let day = 0;

  // ISO YYYY-MM-DD (optionally followed by T... or space timestamp)
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/.exec(s);
  if (isoMatch) {
    year = Number(isoMatch[1]);
    month = Number(isoMatch[2]);
    day = Number(isoMatch[3]);
  } else {
    // DACH DD.MM.YYYY (accepts 1- or 2-digit day/month)
    const dachMatch = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s);
    if (!dachMatch) return null;
    day = Number(dachMatch[1]);
    month = Number(dachMatch[2]);
    year = Number(dachMatch[3]);
  }

  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const CSV_JSON_FIELD_MAX_BYTES = 50 * 1024; // 50 KB per JSON cell

function scrubJsonDangerousKeys(value: unknown, depth = 0): unknown {
  if (depth > 20 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubJsonDangerousKeys(item, depth + 1));
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    clean[k] = scrubJsonDangerousKeys(v, depth + 1);
  }
  return clean;
}

function isSafeHttpUrlStrict(raw: string): boolean {
  const s = raw.trim();
  if (!s || s.length > 2048) return false;
  try {
    const parsed = new URL(s);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isSafeImageAssetOrHttpUrl(raw: string): boolean {
  const s = raw.trim();
  if (!s || s.length > 2048) return false;
  if (s.startsWith('/api/sites/') && s.includes('/assets/')) {
    return !/\s/.test(s);
  }
  return isSafeHttpUrlStrict(s);
}

/**
 * Normalizes a value for duplicate key comparison.
 * IMPORTANT: Empty / null / undefined / whitespace-only values ALWAYS return null
 * so empty key cells are NEVER skipped as duplicates!
 */
export function normalizeDuplicateKeyValue(
  val: unknown,
  field: CollectionFieldSchema
): string | null {
  if (val === null || val === undefined) return null;

  if (typeof val === 'boolean') {
    return val ? 'true' : 'false';
  }

  if (typeof val === 'number') {
    return Number.isFinite(val) ? String(Object.is(val, -0) ? 0 : val) : null;
  }

  const trimmed = String(val).trim();
  if (!trimmed) return null;

  if ((field.type === 'number' || field.type === 'currency') && !field.refCollection) {
    const num = parseDachNumber(trimmed);
    return num !== null ? String(Object.is(num, -0) ? 0 : num) : trimmed.toLowerCase();
  }

  if (field.type === 'boolean' && !field.refCollection) {
    const b = parseBooleanInput(trimmed);
    return b !== null ? (b ? 'true' : 'false') : trimmed.toLowerCase();
  }

  if (field.type === 'date' && !field.refCollection) {
    const d = parseDateInput(trimmed);
    return d ?? trimmed.toLowerCase();
  }

  return trimmed.toLowerCase();
}

interface RefLookupIndex {
  targetCollectionName: string;
  labelKey: string;
  idSet: Set<number>;
  labelToIds: Map<string, number[]>;
}

/**
 * Validates and imports CSV rows into a site collection with:
 * - Strict schema validation (DACH numbers, booleans, dates, select, email, safe URLs, same-site refCollection)
 * - Partial import (valid rows inserted, invalid rows returned with exact row number & reason)
 * - Optional duplicate skipping via duplicateKeyField (never skips empty/null/whitespace keys!)
 */
export async function importCollectionFromCsv(params: {
  siteId: number;
  collection: typeof siteCollections.$inferSelect;
  csvText: string;
  columnMapping: Record<string, string>;
  delimiter?: ';' | ',' | 'auto';
  duplicateKeyField?: string | null;
  allowedRefCollectionIds?: Set<number> | null;
}): Promise<CsvImportResult> {
  const {
    siteId,
    collection,
    csvText,
    columnMapping,
    delimiter = 'auto',
    allowedRefCollectionIds = null,
  } = params;

  if (typeof csvText !== 'string' || !csvText.trim()) {
    throw new CsvImportBadRequestError('CSV-Inhalt darf nicht leer sein.');
  }
  if (Buffer.byteLength(csvText, 'utf8') > CSV_IMPORT_MAX_BYTES) {
    throw new CsvImportBadRequestError(
      'Die CSV-Datei ist zu groß (maximal 5 MB erlaubt).'
    );
  }
  if (!columnMapping || typeof columnMapping !== 'object' || Array.isArray(columnMapping)) {
    throw new CsvImportBadRequestError('Spalten-Zuordnung (columnMapping) fehlt.');
  }

  const parsed = parseCsvText(csvText, delimiter);
  if (parsed.headers.length === 0) {
    throw new CsvImportBadRequestError('Keine CSV-Kopfzeile erkannt.');
  }
  if (parsed.rows.length === 0) {
    throw new CsvImportBadRequestError('Die CSV-Datei enthält keine Datenzeilen.');
  }
  if (parsed.rows.length > CSV_IMPORT_MAX_ROWS) {
    throw new CsvImportBadRequestError(
      `Maximal ${CSV_IMPORT_MAX_ROWS} Zeilen pro Import erlaubt (gefunden: ${parsed.rows.length}). Bitte teile die Datei auf.`
    );
  }

  const schemaFields = Array.isArray(collection.schemaJson)
    ? collection.schemaJson
    : [];
  const fieldByName = new Map<string, CollectionFieldSchema>();
  for (const f of schemaFields) {
    const safeName = sanitizeFieldIdentifier(f?.name);
    if (safeName) {
      fieldByName.set(safeName, f);
    }
  }

  // Build index-based column mapping: csvColIndex -> targetFieldName
  // Protects against prototype pollution and duplicate target mapping collisions cleanly.
  const colIndexToField = new Map<number, CollectionFieldSchema>();
  const mappedFieldNames = new Set<string>();
  const headerToIndices = new Map<string, number[]>();
  parsed.headers.forEach((h, idx) => {
    const list = headerToIndices.get(h) ?? [];
    list.push(idx);
    headerToIndices.set(h, list);
  });

  for (const [rawCsvCol, rawTargetField] of Object.entries(columnMapping)) {
    if (DANGEROUS_KEYS.has(rawCsvCol) || DANGEROUS_KEYS.has(String(rawTargetField))) {
      continue;
    }
    const targetName = sanitizeFieldIdentifier(rawTargetField);
    if (!targetName) continue;
    const field = fieldByName.get(targetName);
    if (!field) continue;

    // Support mapping by exact CSV header name
    const matchingIndices = headerToIndices.get(rawCsvCol.trim());
    if (matchingIndices && matchingIndices.length > 0) {
      if (mappedFieldNames.has(field.name)) {
        throw new CsvImportBadRequestError(
          `Das Tabellenfeld "${field.name}" wurde mehrfach zugeordnet. Bitte jede Zielspalte nur einmal zuordnen.`
        );
      }
      for (const colIdx of matchingIndices) {
        if (!colIndexToField.has(colIdx)) {
          colIndexToField.set(colIdx, field);
          mappedFieldNames.add(field.name);
          break;
        }
      }
    }
  }

  if (colIndexToField.size === 0) {
    throw new CsvImportBadRequestError(
      'Bitte ordne mindestens eine CSV-Spalte einem gültigen Feld dieser Tabelle zu.'
    );
  }

  // Validate optional duplicateKeyField
  let dupField: CollectionFieldSchema | null = null;
  if (params.duplicateKeyField !== undefined && params.duplicateKeyField !== null && String(params.duplicateKeyField).trim() !== '') {
    const safeDupKey = sanitizeFieldIdentifier(params.duplicateKeyField);
    const foundDup = safeDupKey ? fieldByName.get(safeDupKey) : undefined;
    if (!foundDup) {
      throw new CsvImportBadRequestError(
        `Ungültige Duplikat-Schlüsselspalte "${String(params.duplicateKeyField)}".`
      );
    }
    if (foundDup.type === 'image' || foundDup.type === 'json') {
      throw new CsvImportBadRequestError(
        `Das Feld "${foundDup.name}" (Typ ${foundDup.type}) eignet sich nicht als Duplikat-Schlüsselspalte.`
      );
    }
    dupField = foundDup;
  }

  // Preload same-site reference indexes for all mapped refCollection fields
  const refIndexes = new Map<string, RefLookupIndex>();
  const mappedRefFields = schemaFields.filter(
    (f) => mappedFieldNames.has(f.name) && Boolean(f.refCollection)
  );

  if (mappedRefFields.length > 0) {
    const allSiteCollections = await db
      .select()
      .from(siteCollections)
      .where(eq(siteCollections.siteId, siteId));
    const colByName = new Map(allSiteCollections.map((c) => [c.name, c]));

    for (const rf of mappedRefFields) {
      const targetCol = colByName.get(String(rf.refCollection));
      if (
        allowedRefCollectionIds !== null &&
        (!targetCol || !allowedRefCollectionIds.has(targetCol.id))
      ) {
        throw new AccessForbiddenError(
          `Kein Zugriff auf referenzierte Tabelle "${String(rf.refCollection)}" (Modul nicht für deine Rolle freigegeben).`
        );
      }
      const labelKey = rf.refLabelField || 'title';
      const idSet = new Set<number>();
      const labelToIds = new Map<string, number[]>();

      if (targetCol) {
        // BUG-05b: Targeted batch lookup — only query IDs and normalized labels actually present in the CSV
        const refColIndices: number[] = [];
        for (const [colIdx, mappedField] of colIndexToField.entries()) {
          if (mappedField.name === rf.name) {
            refColIndices.push(colIdx);
          }
        }

        const candidateIds = new Set<number>();
        const candidateLabels = new Set<string>();
        for (const csvRow of parsed.rows) {
          for (const colIdx of refColIndices) {
            const rawCell = (csvRow.values[colIdx] ?? '').trim();
            if (!rawCell) continue;
            const cleanedIdStr = rawCell.startsWith('#') ? rawCell.slice(1).trim() : rawCell;
            if (/^\d+$/.test(cleanedIdStr)) {
              const idNum = Number(cleanedIdStr);
              if (Number.isSafeInteger(idNum) && idNum > 0) {
                candidateIds.add(idNum);
              }
            }
            candidateLabels.add(rawCell.toLowerCase());
          }
        }

        const pool = createPool();
        const safeLabelKey = sanitizeFieldIdentifier(labelKey) || 'title';
        const seenRowIds = new Set<number>();
        const recordRow = (rr: { id: number; data_json: Record<string, unknown> | null }) => {
          if (seenRowIds.has(rr.id)) return;
          seenRowIds.add(rr.id);
          idSet.add(rr.id);
          const dataObj = rr.data_json ?? {};
          const rawLabel =
            dataObj[safeLabelKey] ?? dataObj.title ?? dataObj.name;
          if (
            rawLabel !== undefined &&
            rawLabel !== null &&
            String(rawLabel).trim() !== ''
          ) {
            const normLabel = String(rawLabel).trim().toLowerCase();
            const existing = labelToIds.get(normLabel) ?? [];
            existing.push(rr.id);
            labelToIds.set(normLabel, existing);
          }
        };

        const idList = Array.from(candidateIds);
        for (let i = 0; i < idList.length; i += 200) {
          const chunk = idList.slice(i, i + 200);
          const res = await pool.query<{
            id: number;
            data_json: Record<string, unknown> | null;
          }>(
            `SELECT "id", "data_json"
             FROM "site_records"
             WHERE "site_id" = $1
               AND "collection_id" = $2
               AND "id" = ANY($3::int[])`,
            [siteId, targetCol.id, chunk]
          );
          for (const rr of res.rows) recordRow(rr);
        }

        const labelList = Array.from(candidateLabels);
        for (let i = 0; i < labelList.length; i += 200) {
          const chunk = labelList.slice(i, i + 200);
          const res = await pool.query<{
            id: number;
            data_json: Record<string, unknown> | null;
          }>(
            `SELECT "id", "data_json"
             FROM "site_records"
             WHERE "site_id" = $1
               AND "collection_id" = $2
               AND LOWER(BTRIM(COALESCE(
                 "data_json" ->> $3,
                 "data_json" ->> 'title',
                 "data_json" ->> 'name',
                 ''
               ))) = ANY($4::text[])`,
            [siteId, targetCol.id, safeLabelKey, chunk]
          );
          for (const rr of res.rows) recordRow(rr);
        }
      }

      refIndexes.set(rf.name, {
        targetCollectionName: String(rf.refCollection),
        labelKey,
        idSet,
        labelToIds,
      });
    }
  }

  // Preload existing non-empty duplicate keys from PostgreSQL for this site & collection
  const seenDuplicateKeys = new Set<string>();
  if (dupField) {
    const pool = createPool();
    const existingRes = await pool.query<{ val: string }>(
      `SELECT data_json ->> $3 AS val
       FROM "site_records"
       WHERE "site_id" = $1
         AND "collection_id" = $2
         AND NULLIF(BTRIM(COALESCE(data_json ->> $3, '')), '') IS NOT NULL`,
      [siteId, collection.id, dupField.name]
    );
    for (const r of existingRes.rows) {
      const norm = normalizeDuplicateKeyValue(r.val, dupField);
      if (norm !== null) {
        seenDuplicateKeys.add(norm);
      }
    }
  }

  const MAX_REPORTED_ERRORS = 200;
  const MAX_REPORTED_DUPLICATES = 200;
  const errors: CsvImportRowError[] = [];
  const duplicates: CsvImportDuplicateEntry[] = [];
  let errorRowCount = 0;
  let skippedDuplicatesCount = 0;
  let truncatedErrors = false;
  let truncatedDuplicates = false;

  const validRecordsToInsert: Array<Record<string, unknown>> = [];

  for (const csvRow of parsed.rows) {
    const rowData: Record<string, unknown> = Object.create(null);
    let rowHasError = false;

    const addRowError = (field: string | undefined, message: string) => {
      rowHasError = true;
      if (errors.length < MAX_REPORTED_ERRORS) {
        errors.push({ row: csvRow.rowNumber, field, message });
      } else {
        truncatedErrors = true;
      }
    };

    // Extract raw strings mapped to schema fields
    const rawByField = new Map<string, string>();
    for (const [colIdx, field] of colIndexToField.entries()) {
      const cell = csvRow.values[colIdx] ?? '';
      rawByField.set(field.name, cell);
    }

    for (const field of schemaFields) {
      const rawCell = rawByField.get(field.name) ?? '';
      const trimmed = rawCell.trim();

      if (trimmed === '') {
        if (field.required) {
          addRowError(field.name, `Pflichtfeld "${field.name}" darf nicht leer sein.`);
        } else if (field.type === 'boolean' && !field.refCollection) {
          rowData[field.name] = false;
        } else {
          rowData[field.name] = '';
        }
        continue;
      }

      // Reference collection resolution (same site_id only!)
      if (field.refCollection) {
        const refIdx = refIndexes.get(field.name);
        if (!refIdx) {
          addRowError(
            field.name,
            `Referenz-Tabelle "${field.refCollection}" existiert nicht in dieser Website.`
          );
          continue;
        }

        // 1) Try exact integer ID match if value is purely digits (or "#123")
        const idMatch = /^#?(\d+)$/.exec(trimmed);
        if (idMatch) {
          const parsedId = Number(idMatch[1]);
          if (refIdx.idSet.has(parsedId)) {
            rowData[field.name] = parsedId;
            continue;
          }
        }

        // 2) Try exact case-insensitive match on refLabelField
        const labelHits = refIdx.labelToIds.get(trimmed.toLowerCase());
        if (labelHits && labelHits.length === 1) {
          rowData[field.name] = labelHits[0];
          continue;
        }
        if (labelHits && labelHits.length > 1) {
          addRowError(
            field.name,
            `Referenz "${trimmed}" in "${field.refCollection}" ist mehrdeutig (${labelHits.length} Treffer). Bitte eindeutige ID verwenden.`
          );
          continue;
        }

        addRowError(
          field.name,
          `Referenz "${trimmed}" wurde in "${field.refCollection}" (Feld "${refIdx.labelKey}") nicht gefunden.`
        );
        continue;
      }

      // Type-specific validation & coercion
      if (field.type === 'number' || field.type === 'currency') {
        const num = parseDachNumber(trimmed);
        if (num === null) {
          addRowError(
            field.name,
            `Ungültiger Zahlenwert "${trimmed}" im Feld "${field.name}".`
          );
          continue;
        }
        rowData[field.name] =
          field.type === 'currency' ? Math.round(num * 100) / 100 : num;
        continue;
      }

      if (field.type === 'boolean') {
        const b = parseBooleanInput(trimmed);
        if (b === null) {
          addRowError(
            field.name,
            `Ungültiger Ja/Nein-Wert "${trimmed}" im Feld "${field.name}" (erwartet: Ja/Nein/true/false).`
          );
          continue;
        }
        rowData[field.name] = b;
        continue;
      }

      if (field.type === 'date') {
        const isoDate = parseDateInput(trimmed);
        if (!isoDate) {
          addRowError(
            field.name,
            `Ungültiges Datum "${trimmed}" im Feld "${field.name}" (erwartet: JJJJ-MM-TT oder TT.MM.JJJJ).`
          );
          continue;
        }
        rowData[field.name] = isoDate;
        continue;
      }

      if (field.type === 'email') {
        if (!EMAIL_RE.test(trimmed)) {
          addRowError(
            field.name,
            `Ungültige E-Mail-Adresse "${trimmed}" im Feld "${field.name}".`
          );
          continue;
        }
        rowData[field.name] = trimmed;
        continue;
      }

      if (field.type === 'url') {
        if (!isSafeHttpUrlStrict(trimmed)) {
          addRowError(
            field.name,
            `Ungültige oder unsichere URL "${trimmed}" im Feld "${field.name}" (nur http:// oder https:// erlaubt).`
          );
          continue;
        }
        rowData[field.name] = trimmed;
        continue;
      }

      if (field.type === 'image') {
        if (trimmed === '[Bild-Asset]') {
          // Graceful round-trip: placeholder from CSV export is treated as empty rather than error
          if (field.required) {
            addRowError(
              field.name,
              `Pflicht-Bildfeld "${field.name}" enthält nur den Export-Platzhalter "[Bild-Asset]".`
            );
          } else {
            rowData[field.name] = '';
          }
          continue;
        }
        if (!isSafeImageAssetOrHttpUrl(trimmed)) {
          addRowError(
            field.name,
            `Ungültige oder unsichere Bild-URL "${trimmed}" im Feld "${field.name}" (nur http://, https:// oder /api/sites/.../assets/... erlaubt).`
          );
          continue;
        }
        rowData[field.name] = trimmed;
        continue;
      }

      if (field.type === 'select') {
        const opts = Array.isArray(field.options) ? field.options : [];
        if (opts.length > 0) {
          const exact = opts.find((o) => o === trimmed);
          const ciMatch =
            exact ?? opts.find((o) => o.toLowerCase() === trimmed.toLowerCase());
          if (!ciMatch) {
            addRowError(
              field.name,
              `Ungültige Auswahl "${trimmed}" im Feld "${field.name}" (erlaubt: ${opts.join(', ')}).`
            );
            continue;
          }
          rowData[field.name] = ciMatch;
        } else {
          rowData[field.name] = trimmed;
        }
        continue;
      }

      if (field.type === 'json') {
        if (Buffer.byteLength(trimmed, 'utf8') > CSV_JSON_FIELD_MAX_BYTES) {
          addRowError(
            field.name,
            `JSON-Wert im Feld "${field.name}" überschreitet das Limit von 50 KB.`
          );
          continue;
        }
        try {
          const parsedJson = JSON.parse(trimmed);
          rowData[field.name] = scrubJsonDangerousKeys(parsedJson);
        } catch {
          addRowError(
            field.name,
            `Ungültiges JSON im Feld "${field.name}".`
          );
        }
        continue;
      }

      // text / textarea
      rowData[field.name] = rawCell.trim();
    }

    if (rowHasError) {
      errorRowCount++;
      continue;
    }

    // Optional duplicate check (ONLY for non-empty key values!)
    if (dupField) {
      const rawKeyVal = rowData[dupField.name];
      const normKey = normalizeDuplicateKeyValue(rawKeyVal, dupField);
      if (normKey !== null) {
        if (seenDuplicateKeys.has(normKey)) {
          skippedDuplicatesCount++;
          if (duplicates.length < MAX_REPORTED_DUPLICATES) {
            duplicates.push({
              row: csvRow.rowNumber,
              keyValue: String(rawKeyVal),
            });
          } else {
            truncatedDuplicates = true;
          }
          continue;
        }
        seenDuplicateKeys.add(normKey);
      }
    }

    // Copy into clean plain object for Drizzle JSONB insert
    const plainRecord: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rowData)) {
      if (!DANGEROUS_KEYS.has(k)) {
        plainRecord[k] = v;
      }
    }
    validRecordsToInsert.push(plainRecord);
  }

  // Batch insert valid rows into site_records
  const INSERT_CHUNK_SIZE = 200;
  for (let i = 0; i < validRecordsToInsert.length; i += INSERT_CHUNK_SIZE) {
    const chunk = validRecordsToInsert.slice(i, i + INSERT_CHUNK_SIZE);
    await db.insert(siteRecords).values(
      chunk.map((dataJson) => ({
        siteId,
        collectionId: collection.id,
        dataJson,
      }))
    );
  }

  return {
    importedCount: validRecordsToInsert.length,
    skippedDuplicatesCount,
    errorCount: errorRowCount,
    totalRows: parsed.rows.length,
    duplicateKeyField: dupField ? dupField.name : null,
    errors,
    truncatedErrors,
    duplicates,
    truncatedDuplicates,
  };
}
