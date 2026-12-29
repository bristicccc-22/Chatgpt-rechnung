import type {
  CollectionFieldSchema,
  CollectionFieldType,
} from '../db/schema.ts';
import type { CollectionDto, RecordDto } from './api.ts';
import {
  matchesTableFilterValue,
  parseNumericValue,
} from './moduleRuntime.ts';

export type SortDirection = 'asc' | 'desc';

export const COLLECTION_FIELD_TYPES: CollectionFieldType[] = [
  'text',
  'number',
  'currency',
  'boolean',
  'date',
  'select',
  'textarea',
  'url',
  'email',
  'image',
  'json',
];

export interface FieldSchemaLike extends CollectionFieldSchema {
  options?: string[];
}

export function isSafeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function isInternalSiteAssetUrl(raw: string): boolean {
  return /^\/api\/sites\/\d+\/assets\/(?:images\/)?[a-zA-Z0-9_-]{4,80}$/.test(
    raw.trim()
  );
}

export function isSafeImageSrc(raw: string): boolean {
  return isInternalSiteAssetUrl(raw) || isSafeHttpUrl(raw) !== null;
}

export function formatCurrencyEuro(rawVal: unknown): string {
  if (rawVal === null || rawVal === undefined || rawVal === '') return '—';
  const num = parseNumericValue(rawVal);
  if (num === null) return String(rawVal);
  return new Intl.NumberFormat('de-DE', {
    style: 'currency',
    currency: 'EUR',
  }).format(num);
}

export function getRefOptions(
  field: CollectionFieldSchema,
  collections: CollectionDto[],
  allRecords: RecordDto[]
): Array<{ id: number; label: string }> {
  if (!field.refCollection) return [];
  const targetCol = collections.find((c) => c.name === field.refCollection);
  if (!targetCol) return [];
  const labelKey = field.refLabelField || 'title';
  return allRecords
    .filter((r) => r.collectionId === targetCol.id)
    .map((r) => {
      const rawLabel =
        r.dataJson[labelKey] ??
        r.dataJson.title ??
        r.dataJson.name ??
        `#${r.id}`;
      return {
        id: r.id,
        label: String(rawLabel),
      };
    });
}

export function resolveRefDisplayValue(
  field: CollectionFieldSchema,
  rawVal: unknown,
  collections: CollectionDto[],
  allRecords: RecordDto[]
): string {
  if (rawVal === null || rawVal === undefined || rawVal === '') return '—';
  if (!field.refCollection) {
    if (typeof rawVal === 'boolean') return rawVal ? 'Ja' : 'Nein';
    if (field.type === 'currency') return formatCurrencyEuro(rawVal);
    if (typeof rawVal === 'object') {
      try {
        return JSON.stringify(rawVal);
      } catch {
        return String(rawVal);
      }
    }
    return String(rawVal);
  }
  const targetCol = collections.find((c) => c.name === field.refCollection);
  if (!targetCol) return String(rawVal);
  const match = allRecords.find(
    (r) => r.collectionId === targetCol.id && String(r.id) === String(rawVal)
  );
  if (!match) return String(rawVal);
  const labelKey = field.refLabelField || 'title';
  const resolved =
    match.dataJson[labelKey] ?? match.dataJson.title ?? match.dataJson.name;
  return resolved !== null && resolved !== undefined && resolved !== ''
    ? String(resolved)
    : String(rawVal);
}

export function recordToFormValues(
  schema: CollectionFieldSchema[],
  dataJson: Record<string, unknown>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of schema) {
    const val = dataJson?.[field.name];
    if (val === null || val === undefined) {
      out[field.name] =
        field.type === 'boolean' && !field.refCollection ? 'false' : '';
      continue;
    }
    if (field.type === 'boolean' && !field.refCollection) {
      out[field.name] =
        val === true || val === 'true' || val === '1' ? 'true' : 'false';
      continue;
    }
    if (typeof val === 'object') {
      try {
        out[field.name] =
          field.type === 'json'
            ? JSON.stringify(val, null, 2)
            : JSON.stringify(val);
      } catch {
        out[field.name] = String(val);
      }
      continue;
    }
    out[field.name] = String(val);
  }
  return out;
}

export function formValuesToPayload(
  schema: CollectionFieldSchema[],
  formValues: Record<string, string>
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const f of schema) {
    const raw = formValues[f.name] ?? '';
    if (f.refCollection) {
      if (raw === '') {
        payload[f.name] = '';
      } else {
        const num = Number(raw);
        payload[f.name] = Number.isFinite(num) ? num : raw;
      }
    } else if (f.type === 'number' || f.type === 'currency') {
      if (raw.trim() === '') {
        payload[f.name] = '';
      } else {
        const num = parseNumericValue(raw);
        payload[f.name] =
          num !== null
            ? f.type === 'currency'
              ? Math.round(num * 100) / 100
              : num
            : raw;
      }
    } else if (f.type === 'boolean') {
      payload[f.name] = raw === 'true' || raw === '1';
    } else if (f.type === 'json') {
      const trimmed = raw.trim();
      if (trimmed === '') {
        payload[f.name] = '';
      } else {
        try {
          payload[f.name] = JSON.parse(trimmed);
        } catch {
          throw new Error(
            `Feld „${f.name}“ enthält ungültiges JSON. Bitte gültiges JSON eingeben (z. B. {"key": "wert"}).`
          );
        }
      }
    } else {
      payload[f.name] = raw;
    }
  }
  return payload;
}

export interface QuickFilterConfig {
  fieldName: string;
  label: string;
  options: Array<{ value: string; label: string }>;
}

export function getQuickFilters(
  schema: CollectionFieldSchema[],
  collections: CollectionDto[],
  allRecords: RecordDto[],
  collectionRecords: RecordDto[]
): QuickFilterConfig[] {
  const filters: QuickFilterConfig[] = [];
  for (const rawField of schema) {
    const field = rawField as FieldSchemaLike;
    if (field.refCollection) {
      const opts = getRefOptions(field, collections, allRecords);
      filters.push({
        fieldName: field.name,
        label: field.name,
        options: opts.map((o) => ({ value: String(o.id), label: o.label })),
      });
    } else if (field.type === 'boolean') {
      filters.push({
        fieldName: field.name,
        label: field.name,
        options: [
          { value: 'true', label: 'Ja' },
          { value: 'false', label: 'Nein' },
        ],
      });
    } else if (
      field.type === 'select' ||
      (Array.isArray(field.options) && field.options.length > 0)
    ) {
      const optSet = new Set<string>(
        Array.isArray(field.options) ? field.options.map(String) : []
      );
      for (const r of collectionRecords) {
        const v = r.dataJson[field.name];
        if (v !== null && v !== undefined && String(v).trim() !== '') {
          optSet.add(String(v));
        }
      }
      filters.push({
        fieldName: field.name,
        label: field.name,
        options: Array.from(optSet).map((v) => ({ value: v, label: v })),
      });
    }
  }
  return filters;
}

export function filterAndSortRecords(params: {
  records: RecordDto[];
  schema: CollectionFieldSchema[];
  collections: CollectionDto[];
  allRecords: RecordDto[];
  searchQuery: string;
  fieldFilters: Record<string, string>;
  sortKey: string | null;
  sortDir: SortDirection;
}): RecordDto[] {
  const {
    records,
    schema,
    collections,
    allRecords,
    searchQuery,
    fieldFilters,
    sortKey,
    sortDir,
  } = params;

  const q = searchQuery.trim().toLowerCase();
  const activeFilterEntries = Object.entries(fieldFilters).filter(
    ([, v]) => v !== ''
  );

  const filtered = records.filter((rec) => {
    for (const [fieldName, filterVal] of activeFilterEntries) {
      const field = schema.find((f) => f.name === fieldName);
      const rawVal = rec.dataJson[fieldName];
      if (!matchesTableFilterValue(rawVal, filterVal, field)) {
        return false;
      }
    }

    if (!q) return true;
    if (`#${rec.id}`.includes(q) || String(rec.id).includes(q)) return true;

    for (const f of schema) {
      const rawVal = rec.dataJson[f.name];
      if (
        rawVal !== null &&
        rawVal !== undefined &&
        String(rawVal).toLowerCase().includes(q)
      ) {
        return true;
      }
      const displayVal = resolveRefDisplayValue(
        f,
        rawVal,
        collections,
        allRecords
      );
      if (displayVal !== '—' && displayVal.toLowerCase().includes(q)) {
        return true;
      }
    }
    return false;
  });

  if (!sortKey) return filtered;

  const sortField = schema.find((f) => f.name === sortKey);
  return [...filtered].sort((a, b) => {
    let cmp = 0;
    if (sortKey === '__id') {
      cmp = a.id - b.id;
    } else if (
      (sortField?.type === 'number' || sortField?.type === 'currency') &&
      !sortField.refCollection
    ) {
      const na = parseNumericValue(a.dataJson[sortKey]);
      const nb = parseNumericValue(b.dataJson[sortKey]);
      cmp = (na ?? 0) - (nb ?? 0);
    } else if (sortField?.type === 'boolean' && !sortField.refCollection) {
      const ba = a.dataJson[sortKey] ? 1 : 0;
      const bb = b.dataJson[sortKey] ? 1 : 0;
      cmp = ba - bb;
    } else {
      const sa = sortField
        ? resolveRefDisplayValue(
            sortField,
            a.dataJson[sortKey],
            collections,
            allRecords
          )
        : String(a.dataJson[sortKey] ?? '');
      const sb = sortField
        ? resolveRefDisplayValue(
            sortField,
            b.dataJson[sortKey],
            collections,
            allRecords
          )
        : String(b.dataJson[sortKey] ?? '');
      cmp = sa.localeCompare(sb, 'de', {
        numeric: true,
        sensitivity: 'base',
      });
    }
    return sortDir === 'asc' ? cmp : -cmp;
  });
}
