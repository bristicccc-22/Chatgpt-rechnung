import type {
  BlockMetricConfig,
  CollectionFieldSchema,
  MetricWhereCondition,
  ModuleRowAction,
} from '../db/schema.ts';
import type { CollectionDto, RecordDto } from './api.ts';

export function resolveAppTimeZone(overrideTimeZone?: string): string {
  const candidate =
    overrideTimeZone?.trim() ||
    (typeof process !== 'undefined' && typeof process.env?.APP_TIMEZONE === 'string'
      ? process.env.APP_TIMEZONE.trim()
      : '') ||
    'Europe/Vienna';
  try {
    // Validate IANA timezone name
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate });
    return candidate;
  } catch {
    return 'Europe/Vienna';
  }
}

export function getTodayIsoDate(
  offsetDays = 0,
  options?: { now?: Date; timeZone?: string }
): string {
  const tz = resolveAppTimeZone(options?.timeZone);
  const baseDate = options?.now ?? new Date();
  const formattedToday = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(baseDate);

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(formattedToday);
  const year = match ? Number(match[1]) : baseDate.getUTCFullYear();
  const month = match ? Number(match[2]) : baseDate.getUTCMonth() + 1;
  const day = match ? Number(match[3]) : baseDate.getUTCDate();

  const shiftedUtc = new Date(Date.UTC(year, month - 1, day + offsetDays));
  const y = shiftedUtc.getUTCFullYear();
  const m = String(shiftedUtc.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shiftedUtc.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function resolveDynamicToken(
  val: unknown,
  options?: { now?: Date; timeZone?: string }
): unknown {
  if (typeof val === 'string') {
    const match = /^\$TODAY(?:\s*([+-])\s*(\d+)\s*d)?$/i.exec(val.trim());
    if (match) {
      if (!match[1] || !match[2]) {
        return getTodayIsoDate(0, options);
      }
      const days = Number(match[2]);
      const signedDays = match[1] === '-' ? -days : days;
      return getTodayIsoDate(signedDays, options);
    }
  }
  return val;
}

/**
 * Shared DACH-safe numeric parser used across runtime metrics, CSV import, and Stripe billing.
 * Examples:
 *  - "1.200,50" -> 1200.5
 *  - "12.500"   -> 12500
 *  - "49,90"    -> 49.9
 *  - "49.90"    -> 49.9
 *  - "0.500"    -> 0.5
 *  - "1,250.50" -> 1250.5
 */
export function parseNumericValue(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? (Object.is(raw, -0) ? 0 : raw) : null;
  }
  if (typeof raw === 'boolean' || raw === null || raw === undefined) {
    return null;
  }
  let s = String(raw)
    .replace(/\u00A0/g, ' ')
    .trim();
  if (!s) return null;

  // Strip common currency symbols/codes & spaces used as thousands separators
  s = s.replace(/(?:€|\$|£|EUR|CHF|USD)/gi, '').trim();
  s = s.replace(/\s+/g, '');
  if (!s) return null;

  let sign = 1;
  if (s.startsWith('-')) {
    sign = -1;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }
  if (!s) return null;

  if (!/^[0-9.,]+$/.test(s)) return null;

  const hasComma = s.includes(',');
  const hasDot = s.includes('.');
  let normalized = s;

  if (hasComma && hasDot) {
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    if (lastComma > lastDot) {
      // DACH format: 1.200,50 -> 1200.50
      const parts = s.split(',');
      if (parts.length !== 2) return null;
      const [intPart, decPart] = parts;
      if (!/^\d{1,3}(?:\.\d{3})*$/.test(intPart) && !/^\d+$/.test(intPart)) {
        return null;
      }
      normalized = `${intPart.replace(/\./g, '')}.${decPart}`;
    } else {
      // US/International format: 1,200.50 -> 1200.50
      const parts = s.split('.');
      if (parts.length !== 2) return null;
      const [intPart, decPart] = parts;
      if (!/^\d{1,3}(?:,\d{3})*$/.test(intPart) && !/^\d+$/.test(intPart)) {
        return null;
      }
      normalized = `${intPart.replace(/,/g, '')}.${decPart}`;
    }
  } else if (hasComma) {
    // Only commas: DACH decimal ("49,90") or US thousands ("1,200,000")
    const parts = s.split(',');
    if (parts.length === 2) {
      normalized = `${parts[0] || '0'}.${parts[1]}`;
    } else if (/^[1-9]\d{0,2}(?:,\d{3})+$/.test(s)) {
      normalized = s.replace(/,/g, '');
    } else {
      return null;
    }
  } else if (hasDot) {
    // Only dots: DACH integer thousands ("12.500", "1.200.000") vs decimal ("49.90", "0.500")
    if (/^[1-9]\d{0,2}(?:\.\d{3})+$/.test(s)) {
      normalized = s.replace(/\./g, '');
    } else {
      const parts = s.split('.');
      if (parts.length === 2) {
        normalized = `${parts[0] || '0'}.${parts[1]}`;
      } else {
        return null;
      }
    }
  }

  if (!/^\d+(?:\.\d+)?$/.test(normalized)) return null;
  const num = Number(normalized) * sign;
  return Number.isFinite(num) ? (Object.is(num, -0) ? 0 : num) : null;
}

function parseStrictNumber(val: unknown): number | null {
  return parseNumericValue(val);
}

function parseDateTimestamp(val: unknown): number | null {
  if (typeof val !== 'string') return null;
  const s = val.trim();
  if (!s) return null;
  // Treat YYYY-MM-DD as date-only midnight UTC to avoid timezone drift between strings
  const isoDateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (isoDateMatch) {
    return Date.UTC(
      Number(isoDateMatch[1]),
      Number(isoDateMatch[2]) - 1,
      Number(isoDateMatch[3])
    );
  }
  // Avoid treating plain numbers as dates
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return null;
  const ts = Date.parse(s);
  return Number.isNaN(ts) ? null : ts;
}

function parseBooleanLike(val: unknown): boolean | null {
  if (typeof val === 'boolean') return val;
  if (val === 'true' || val === '1' || val === 1) return true;
  if (val === 'false' || val === '0' || val === 0) return false;
  return null;
}

export function evaluateWhereCondition(
  dataJson: Record<string, unknown>,
  cond: MetricWhereCondition
): boolean {
  const raw = dataJson?.[cond.field];
  const target = resolveDynamicToken(cond.value);
  const op = cond.op || 'eq';

  if (op === 'eq' || op === 'neq') {
    let isEqual = false;
    const boolTarget = typeof target === 'boolean' ? target : null;
    const boolRaw = parseBooleanLike(raw);
    if (boolTarget !== null && boolRaw !== null) {
      isEqual = boolRaw === boolTarget;
    } else if (
      typeof raw === 'boolean' &&
      parseBooleanLike(target) !== null
    ) {
      isEqual = raw === parseBooleanLike(target);
    } else {
      const numRaw = parseStrictNumber(raw);
      const numTarget = parseStrictNumber(target);
      if (numRaw !== null && numTarget !== null) {
        isEqual = numRaw === numTarget;
      } else {
        isEqual =
          String(raw ?? '').trim().toLowerCase() ===
          String(target ?? '').trim().toLowerCase();
      }
    }
    return op === 'eq' ? isEqual : !isEqual;
  }

  // Relational comparisons: lt, lte, gt, gte
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return false;
  }
  if (target === null || target === undefined || String(target).trim() === '') {
    return false;
  }

  const numRaw = parseStrictNumber(raw);
  const numTarget = parseStrictNumber(target);
  let cmp: number;
  if (numRaw !== null && numTarget !== null) {
    cmp = numRaw - numTarget;
  } else {
    const dateRaw = parseDateTimestamp(String(raw));
    const dateTarget = parseDateTimestamp(String(target));
    if (dateRaw !== null && dateTarget !== null) {
      cmp = dateRaw - dateTarget;
    } else {
      cmp = String(raw).trim().localeCompare(String(target).trim(), 'de');
    }
  }

  if (op === 'lt') return cmp < 0;
  if (op === 'lte') return cmp <= 0;
  if (op === 'gt') return cmp > 0;
  if (op === 'gte') return cmp >= 0;
  return false;
}

export function computeBlockMetricValue(
  config: BlockMetricConfig,
  fallbackCollectionName: string | undefined,
  collections: CollectionDto[],
  allRecords: RecordDto[]
): string {
  const targetColName = config.collection || fallbackCollectionName;
  const targetCol = targetColName
    ? collections.find((c) => c.name === targetColName)
    : undefined;

  let result = 0;
  if (targetCol) {
    const matching = allRecords.filter((rec) => {
      if (rec.collectionId !== targetCol.id) return false;
      if (!config.where || config.where.length === 0) return true;
      return config.where.every((cond) =>
        evaluateWhereCondition(rec.dataJson, cond)
      );
    });

    if (config.operation === 'count') {
      result = matching.length;
    } else if (config.operation === 'sum' && config.field) {
      let sum = 0;
      for (const rec of matching) {
        const n = parseStrictNumber(rec.dataJson?.[config.field]);
        if (n !== null) {
          sum += n;
        }
      }
      result = Math.round(sum * 100) / 100;
    }
  }

  if (config.format === 'currency') {
    return new Intl.NumberFormat('de-DE', {
      style: 'currency',
      currency: 'EUR',
    }).format(result);
  }

  return new Intl.NumberFormat('de-DE', {
    maximumFractionDigits: 2,
  }).format(result);
}

export function shouldShowRowAction(
  action: ModuleRowAction,
  dataJson: Record<string, unknown>
): boolean {
  if (!action.showIf) return true;
  return evaluateWhereCondition(dataJson, {
    field: action.showIf.field,
    op: action.showIf.op === 'neq' ? 'neq' : 'eq',
    value: action.showIf.value,
  });
}

export function buildRowActionPatch(
  patch: Record<string, unknown>
): Record<string, unknown> {
  const unsafeKeys = new Set(['__proto__', 'constructor', 'prototype']);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (unsafeKeys.has(k)) continue;
    out[k] = resolveDynamicToken(v);
  }
  return out;
}

export function matchesTableFilterValue(
  rawVal: unknown,
  filterVal: string,
  field?: CollectionFieldSchema
): boolean {
  if (field?.type === 'boolean' && !field.refCollection) {
    const boolStr =
      rawVal === true || rawVal === 'true' || rawVal === '1'
        ? 'true'
        : 'false';
    return boolStr === filterVal;
  }

  const trimmed = filterVal.trim();
  const opMatch = /^(<=|>=|!=|<|>)(.+)$/.exec(trimmed);
  if (opMatch) {
    const opToken = opMatch[1];
    const rhs = opMatch[2].trim();
    const opMap: Record<string, MetricWhereCondition['op']> = {
      '<=': 'lte',
      '>=': 'gte',
      '!=': 'neq',
      '<': 'lt',
      '>': 'gt',
    };
    const key = field?.name ?? '__val';
    return evaluateWhereCondition(
      { [key]: rawVal },
      { field: key, op: opMap[opToken], value: rhs }
    );
  }

  const resolved = resolveDynamicToken(trimmed);
  return (
    String(rawVal ?? '').trim().toLowerCase() ===
    String(resolved ?? '').trim().toLowerCase()
  );
}
