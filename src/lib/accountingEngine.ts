export interface TaxBracket {
  upTo: number | null;
  rate: number;
  label?: string;
}

export interface ModuleTaxConfig {
  year: number;
  version: string;
  legalBasis?: string;
  parameters: Record<string, number | string | boolean>;
  brackets?: Record<string, TaxBracket[]>;
}

export type CalcRuleOperation =
  | 'copy'
  | 'add'
  | 'subtract'
  | 'multiply'
  | 'divide'
  | 'percent'
  | 'min'
  | 'max'
  | 'clamp'
  | 'round'
  | 'progressive_tax'
  | 'threshold_flag'
  | 'if_eq';

export interface ModuleCalcRule {
  id: string;
  label?: string;
  targetField: string;
  op: CalcRuleOperation;
  inputs?: string[];
  constant?: number;
  rateParam?: string;
  bracketKey?: string;
  thresholdParam?: string;
  minParam?: string;
  maxParam?: string;
  compareField?: string;
  compareValue?: string | number | boolean;
  thenValue?: number | string | boolean;
  elseValue?: number | string | boolean;
  decimals?: number;
}

export interface JournalEmitMapping {
  enabled: boolean;
  domain: string;
  direction: 'plus' | 'minus' | 'from_field';
  directionField?: string;
  amountField: string;
  netAmountField?: string;
  vatAmountField?: string;
  vatRateField?: string;
  dateField?: string;
  descriptionField?: string;
  categoryField?: string;
  taxCodeField?: string;
  docNumberField?: string;
  statusField?: string;
  finalizedStatuses?: string[];
  stornoStatus?: string;
}

export interface ModuleAccountingConfig {
  domain: string;
  ruleVersion: string;
  taxYear?: number;
  appendOnlyLocked?: boolean;
  readsCollections?: string[];
  writesCollections?: string[];
  taxConfig?: ModuleTaxConfig;
  calcRules?: ModuleCalcRule[];
  journalEmit?: JournalEmitMapping;
}

export interface CalcTraceStep {
  ruleId: string;
  label: string;
  op: CalcRuleOperation;
  targetField: string;
  result: number | string | boolean;
}

export interface CalcEvaluationResult {
  computedFields: Record<string, number | string | boolean>;
  mergedRecord: Record<string, unknown>;
  trace: CalcTraceStep[];
  errors: string[];
}

export interface JournalEntryPayload {
  moduleSlug: string;
  moduleName: string;
  domain: string;
  sourceCollection: string | null;
  sourceRecordId: number | null;
  entryType: 'normal' | 'storno';
  stornoOfId: number | null;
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
}

export interface JournalSummaryByModule {
  moduleSlug: string;
  moduleName: string;
  domain: string;
  plusCents: number;
  minusCents: number;
  netCents: number;
  vatCollectedCents: number;
  vatInputCents: number;
  entryCount: number;
}

export interface JournalSummary {
  totalPlusCents: number;
  totalMinusCents: number;
  netCashflowCents: number;
  vatCollectedCents: number;
  vatInputCents: number;
  vatBalanceCents: number;
  entryCount: number;
  byModule: JournalSummaryByModule[];
}

export function roundMoney(value: number, decimals = 2): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** Math.max(0, Math.min(6, Math.floor(decimals)));
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function eurosToCents(euros: number): number {
  if (!Number.isFinite(euros)) return 0;
  return Math.round(euros * 100);
}

export function parseNumericValue(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === 'boolean') return raw ? 1 : 0;
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/\s+/g, '');
    if (!cleaned) return 0;
    // Support DACH decimal comma ("1.234,56" -> "1234.56")
    const normalized =
      cleaned.includes(',') && cleaned.includes('.')
        ? cleaned.replace(/\./g, '').replace(',', '.')
        : cleaned.includes(',')
          ? cleaned.replace(',', '.')
          : cleaned;
    const n = Number(normalized);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/**
 * Resolves a rule operand from the working record or from taxConfig.parameters ("param:<key>").
 */
function resolveNumericOperand(
  ref: string,
  record: Record<string, unknown>,
  params: Record<string, number | string | boolean>
): number {
  if (ref.startsWith('param:')) {
    return parseNumericValue(params[ref.slice('param:'.length)]);
  }
  return parseNumericValue(record[ref]);
}

function resolveParamNumber(
  key: string | undefined,
  params: Record<string, number | string | boolean>,
  fallback: number
): number {
  if (!key) return fallback;
  const raw = params[key];
  if (raw === undefined) return fallback;
  return parseNumericValue(raw);
}

/**
 * Deterministic progressive tax calculator (e.g., Austrian EStG tariff brackets).
 * Brackets must define marginal upper bounds (`upTo: null` for top bracket) and rate (either 0.2 or 20).
 */
export function evaluateProgressiveTax(
  taxableBase: number,
  brackets: readonly TaxBracket[]
): number {
  if (!Number.isFinite(taxableBase) || taxableBase <= 0 || brackets.length === 0) {
    return 0;
  }
  const ordered = [...brackets].sort((a, b) => {
    if (a.upTo === null) return 1;
    if (b.upTo === null) return -1;
    return a.upTo - b.upTo;
  });

  let tax = 0;
  let lowerBound = 0;

  for (const bracket of ordered) {
    if (taxableBase <= lowerBound) break;
    const upper = bracket.upTo === null ? taxableBase : Math.min(taxableBase, bracket.upTo);
    const slice = Math.max(0, upper - lowerBound);
    const rate = bracket.rate > 1 ? bracket.rate / 100 : bracket.rate;
    if (slice > 0 && Number.isFinite(rate) && rate >= 0) {
      tax += slice * rate;
    }
    if (bracket.upTo !== null) {
      lowerBound = Math.max(lowerBound, bracket.upTo);
    } else {
      break;
    }
  }

  return roundMoney(tax, 2);
}

/**
 * Safe, purely declarative JSON calculation engine (zero eval / zero dynamic code execution).
 * Evaluates a module's calcRules in order against input record fields and taxConfig parameters.
 */
export function evaluateModuleCalcRules(
  inputRecord: Record<string, unknown>,
  config: ModuleAccountingConfig | null | undefined
): CalcEvaluationResult {
  const working: Record<string, unknown> = { ...inputRecord };
  const computedFields: Record<string, number | string | boolean> = {};
  const trace: CalcTraceStep[] = [];
  const errors: string[] = [];

  if (!config || !Array.isArray(config.calcRules) || config.calcRules.length === 0) {
    return { computedFields, mergedRecord: working, trace, errors };
  }

  const params = config.taxConfig?.parameters ?? {};
  const bracketsMap = config.taxConfig?.brackets ?? {};

  for (const rule of config.calcRules.slice(0, 60)) {
    const target = String(rule.targetField ?? '').trim();
    if (!target || target === '__proto__' || target === 'constructor' || target === 'prototype') {
      errors.push(`Ungültiges Zielfeld in Regel "${rule.id}".`);
      continue;
    }

    const inputs = Array.isArray(rule.inputs) ? rule.inputs : [];
    const nums = inputs.map((ref) => resolveNumericOperand(ref, working, params));
    const decimals = rule.decimals ?? 2;
    let result: number | string | boolean = 0;

    switch (rule.op) {
      case 'copy': {
        const ref = inputs[0];
        const raw = ref
          ? ref.startsWith('param:')
            ? params[ref.slice('param:'.length)]
            : working[ref]
          : rule.constant ?? 0;
        result =
          typeof raw === 'string' || typeof raw === 'boolean'
            ? raw
            : parseNumericValue(raw);
        break;
      }
      case 'add': {
        const sum = nums.reduce((acc, v) => acc + v, 0) + (rule.constant ?? 0);
        result = roundMoney(sum, decimals);
        break;
      }
      case 'subtract': {
        const base = nums[0] ?? 0;
        const rest = nums.slice(1).reduce((acc, v) => acc + v, 0) + (rule.constant ?? 0);
        result = roundMoney(base - rest, decimals);
        break;
      }
      case 'multiply': {
        const base = nums.length > 0 ? nums.reduce((acc, v) => acc * v, 1) : 0;
        const mult =
          rule.rateParam !== undefined
            ? resolveParamNumber(rule.rateParam, params, 1)
            : rule.constant ?? 1;
        result = roundMoney(base * mult, decimals);
        break;
      }
      case 'divide': {
        const numerator = nums[0] ?? 0;
        const denominator =
          nums[1] ??
          (rule.rateParam !== undefined
            ? resolveParamNumber(rule.rateParam, params, 1)
            : rule.constant ?? 1);
        result = denominator === 0 ? 0 : roundMoney(numerator / denominator, decimals);
        break;
      }
      case 'percent': {
        const base = nums[0] ?? 0;
        const rawRate =
          nums[1] !== undefined
            ? nums[1]
            : resolveParamNumber(rule.rateParam, params, rule.constant ?? 0);
        const factor = rawRate > 1 ? rawRate / 100 : rawRate;
        result = roundMoney(base * factor, decimals);
        break;
      }
      case 'min': {
        const values = [...nums];
        if (rule.constant !== undefined) values.push(rule.constant);
        if (rule.maxParam) values.push(resolveParamNumber(rule.maxParam, params, 0));
        result = values.length > 0 ? roundMoney(Math.min(...values), decimals) : 0;
        break;
      }
      case 'max': {
        const values = [...nums];
        if (rule.constant !== undefined) values.push(rule.constant);
        if (rule.minParam) values.push(resolveParamNumber(rule.minParam, params, 0));
        result = values.length > 0 ? roundMoney(Math.max(...values), decimals) : 0;
        break;
      }
      case 'clamp': {
        const base = nums[0] ?? 0;
        const minVal = rule.minParam
          ? resolveParamNumber(rule.minParam, params, 0)
          : 0;
        const maxVal = rule.maxParam
          ? resolveParamNumber(rule.maxParam, params, Number.POSITIVE_INFINITY)
          : rule.constant ?? Number.POSITIVE_INFINITY;
        result = roundMoney(Math.min(maxVal, Math.max(minVal, base)), decimals);
        break;
      }
      case 'round': {
        result = roundMoney(nums[0] ?? 0, decimals);
        break;
      }
      case 'progressive_tax': {
        const base = nums[0] ?? 0;
        const brackets = rule.bracketKey ? bracketsMap[rule.bracketKey] ?? [] : [];
        result = evaluateProgressiveTax(base, brackets);
        break;
      }
      case 'threshold_flag': {
        const base = nums[0] ?? 0;
        const limit = resolveParamNumber(
          rule.thresholdParam,
          params,
          rule.constant ?? 0
        );
        result = base > limit;
        break;
      }
      case 'if_eq': {
        const actual = rule.compareField ? working[rule.compareField] : undefined;
        const matches =
          String(actual ?? '').trim().toLowerCase() ===
          String(rule.compareValue ?? '').trim().toLowerCase();
        result = matches
          ? (rule.thenValue ?? true)
          : (rule.elseValue ?? false);
        break;
      }
      default: {
        errors.push(`Unbekannte Rechenoperation in Regel "${rule.id}".`);
        continue;
      }
    }

    working[target] = result;
    computedFields[target] = result;
    trace.push({
      ruleId: rule.id,
      label: rule.label || target,
      op: rule.op,
      targetField: target,
      result,
    });
  }

  return {
    computedFields,
    mergedRecord: working,
    trace,
    errors,
  };
}

const DEFAULT_FINALIZED_STATUSES = [
  'finalisiert',
  'gebucht',
  'bezahlt',
  'abgeschlossen',
  'freigegeben',
];

export function isRecordStatusFinalized(
  recordData: Record<string, unknown>,
  statusField = 'status',
  finalizedStatuses = DEFAULT_FINALIZED_STATUSES
): boolean {
  const raw = String(recordData[statusField] ?? '').trim().toLowerCase();
  if (!raw) return false;
  const set = new Set([
    ...finalizedStatuses.map((s) => s.trim().toLowerCase()),
    'storniert',
    'storno',
  ]);
  return set.has(raw);
}

/**
 * Converts a module record + its declarative accountingConfig into a standardized
 * Plus/Minus Journal entry for the shared `buchungs_journal`.
 */
export function buildJournalEntryFromRecord(params: {
  moduleSlug: string;
  moduleName: string;
  collectionName: string | null;
  recordId: number | null;
  recordData: Record<string, unknown>;
  config: ModuleAccountingConfig;
}): JournalEntryPayload | null {
  const emit = params.config.journalEmit;
  if (!emit || !emit.enabled) return null;

  const evalRes = evaluateModuleCalcRules(params.recordData, params.config);
  const merged = evalRes.mergedRecord;

  let direction: 'plus' | 'minus' = 'plus';
  if (emit.direction === 'minus') {
    direction = 'minus';
  } else if (emit.direction === 'from_field' && emit.directionField) {
    const rawDir = String(merged[emit.directionField] ?? '').trim().toLowerCase();
    direction =
      rawDir === 'minus' || rawDir === 'ausgabe' || rawDir === 'expense' || rawDir === 'out'
        ? 'minus'
        : 'plus';
  }

  const grossEuros = Math.abs(parseNumericValue(merged[emit.amountField]));
  const vatRate = emit.vatRateField
    ? parseNumericValue(merged[emit.vatRateField])
    : 0;
  const vatEuros = emit.vatAmountField
    ? Math.abs(parseNumericValue(merged[emit.vatAmountField]))
    : vatRate > 0
      ? roundMoney(grossEuros - grossEuros / (1 + (vatRate > 1 ? vatRate / 100 : vatRate)), 2)
      : 0;
  const netEuros = emit.netAmountField
    ? Math.abs(parseNumericValue(merged[emit.netAmountField]))
    : roundMoney(Math.max(0, grossEuros - vatEuros), 2);

  const grossCents = eurosToCents(grossEuros);
  const netCents = eurosToCents(netEuros);
  const vatCents = eurosToCents(vatEuros);
  const signedCents = direction === 'plus' ? grossCents : -grossCents;

  const rawDate = emit.dateField ? String(merged[emit.dateField] ?? '').trim() : '';
  const bookingDate = /^\d{4}-\d{2}-\d{2}/.test(rawDate)
    ? rawDate.slice(0, 10)
    : new Date().toISOString().slice(0, 10);

  const description = emit.descriptionField
    ? String(merged[emit.descriptionField] ?? '').trim()
    : '';
  const category = emit.categoryField
    ? String(merged[emit.categoryField] ?? '').trim()
    : '';
  const taxCode = emit.taxCodeField
    ? String(merged[emit.taxCodeField] ?? '').trim()
    : '';
  const docNumber = emit.docNumberField
    ? String(merged[emit.docNumberField] ?? '').trim()
    : '';

  return {
    moduleSlug: params.moduleSlug,
    moduleName: params.moduleName,
    domain: emit.domain || params.config.domain || params.moduleSlug,
    sourceCollection: params.collectionName,
    sourceRecordId: params.recordId,
    entryType: 'normal',
    stornoOfId: null,
    direction,
    grossCents,
    netCents,
    vatCents,
    signedCents,
    vatRate: roundMoney(vatRate, 2),
    currency: 'EUR',
    bookingDate,
    docNumber,
    description: description || `${params.moduleName} Buchung`,
    category,
    taxCode,
    ruleVersion: params.config.ruleVersion || params.config.taxConfig?.version || 'v1',
    calcTrace: evalRes.trace,
  };
}

/**
 * Generates an immutable BAO-compliant Storno counter-entry inverting the original journal entry.
 */
export function buildStornoJournalEntry(
  original: {
    id: number;
    moduleSlug: string;
    moduleName: string;
    domain: string;
    sourceCollection: string | null;
    sourceRecordId: number | null;
    direction: 'plus' | 'minus';
    grossCents: number;
    netCents: number;
    vatCents: number;
    signedCents: number;
    vatRate: number;
    currency: string;
    docNumber: string;
    description: string;
    category: string;
    taxCode: string;
    ruleVersion: string;
  },
  stornoDocNumber: string,
  reason = 'Storno-Gegenbuchung'
): JournalEntryPayload {
  return {
    moduleSlug: original.moduleSlug,
    moduleName: original.moduleName,
    domain: original.domain,
    sourceCollection: original.sourceCollection,
    sourceRecordId: original.sourceRecordId,
    entryType: 'storno',
    stornoOfId: original.id,
    direction: original.direction === 'plus' ? 'minus' : 'plus',
    grossCents: -Math.abs(original.grossCents),
    netCents: -Math.abs(original.netCents),
    vatCents: -Math.abs(original.vatCents),
    signedCents: -original.signedCents,
    vatRate: original.vatRate,
    currency: original.currency || 'EUR',
    bookingDate: new Date().toISOString().slice(0, 10),
    docNumber: stornoDocNumber,
    description: `STORNO ${original.docNumber || `#${original.id}`}: ${reason} (${original.description})`,
    category: original.category,
    taxCode: original.taxCode,
    ruleVersion: original.ruleVersion,
    calcTrace: [],
  };
}

/**
 * Aggregates Plus/Minus totals across all entries in the shared journal.
 */
export function summarizeJournalEntries(
  entries: ReadonlyArray<{
    moduleSlug: string;
    moduleName: string;
    domain: string;
    entryType: string;
    direction: string;
    signedCents: number;
    vatCents: number;
  }>
): JournalSummary {
  let totalPlusCents = 0;
  let totalMinusCents = 0;
  let vatCollectedCents = 0;
  let vatInputCents = 0;

  const byModMap = new Map<string, JournalSummaryByModule>();

  for (const e of entries) {
    const key = e.moduleSlug || e.domain || 'unbekannt';
    let agg = byModMap.get(key);
    if (!agg) {
      agg = {
        moduleSlug: e.moduleSlug || key,
        moduleName: e.moduleName || key,
        domain: e.domain || key,
        plusCents: 0,
        minusCents: 0,
        netCents: 0,
        vatCollectedCents: 0,
        vatInputCents: 0,
        entryCount: 0,
      };
      byModMap.set(key, agg);
    }

    const signed = Number(e.signedCents) || 0;
    const vat = Number(e.vatCents) || 0;

    // Normal plus adds to plusCents; storno of a plus subtracts from plusCents
    if (e.entryType === 'storno') {
      if (signed < 0) {
        // Storno reversing an original plus entry
        totalPlusCents += signed;
        agg.plusCents += signed;
        vatCollectedCents -= Math.abs(vat);
        agg.vatCollectedCents -= Math.abs(vat);
      } else {
        // Storno reversing an original minus entry
        totalMinusCents -= signed;
        agg.minusCents -= signed;
        vatInputCents -= Math.abs(vat);
        agg.vatInputCents -= Math.abs(vat);
      }
    } else if (signed >= 0) {
      totalPlusCents += signed;
      agg.plusCents += signed;
      vatCollectedCents += Math.abs(vat);
      agg.vatCollectedCents += Math.abs(vat);
    } else {
      totalMinusCents += Math.abs(signed);
      agg.minusCents += Math.abs(signed);
      vatInputCents += Math.abs(vat);
      agg.vatInputCents += Math.abs(vat);
    }

    agg.netCents += signed;
    agg.entryCount += 1;
  }

  return {
    totalPlusCents,
    totalMinusCents,
    netCashflowCents: totalPlusCents - totalMinusCents,
    vatCollectedCents,
    vatInputCents,
    vatBalanceCents: vatCollectedCents - vatInputCents,
    entryCount: entries.length,
    byModule: Array.from(byModMap.values()).sort(
      (a, b) => Math.abs(b.netCents) - Math.abs(a.netCents)
    ),
  };
}
