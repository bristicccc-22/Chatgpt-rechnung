import {
  eurosToCents,
  parseNumericValue,
  roundMoney,
  type ModuleAccountingConfig,
} from './accountingEngine.ts';

export type InvoiceDocType =
  | 'rechnung'
  | 'angebot'
  | 'gutschrift'
  | 'anzahlung'
  | 'schlussrechnung'
  | 'storno';

export type InvoiceTaxRegime =
  | 'standard'
  | 'kleinunternehmer'
  | 'reverse_charge'
  | 'igl'
  | 'drittland';

export type InvoiceStatus =
  | 'entwurf'
  | 'finalisiert'
  | 'bezahlt'
  | 'storniert'
  | 'storno';

export interface InvoiceLineItem {
  id: string;
  description: string;
  quantity: number;
  unit: string;
  unitPriceNet: number; // EUR
  vatRate: number; // e.g., 20, 13, 10, 0
  discountPercent?: number;
}

export interface ComputedInvoiceLine {
  id: string;
  description: string;
  quantity: number;
  unit: string;
  unitPriceNetCents: number;
  effectiveVatRate: number;
  discountPercent: number;
  lineNetCents: number;
  lineVatCents: number;
  lineGrossCents: number;
}

export interface VatSummaryBucket {
  vatRate: number;
  netCents: number;
  vatCents: number;
  grossCents: number;
}

export interface InvoiceCalculationResult {
  lines: ComputedInvoiceLine[];
  vatBreakdown: VatSummaryBucket[];
  subtotalNetCents: number;
  totalVatCents: number;
  totalGrossCents: number;
  downPaymentDeductCents: number;
  payableCents: number;
  skontoPercent: number;
  skontoDays: number;
  skontoAmountCents: number;
  skontoPayableCents: number;
  dominantVatRate: number;
  statutoryNotice: string;
}

export interface CompanyProfileData {
  companyName: string;
  legalForm?: string;
  street?: string;
  zipCity?: string;
  country?: string;
  uidNumber?: string;
  taxNumber?: string;
  iban?: string;
  bic?: string;
  bankName?: string;
  email?: string;
  phone?: string;
  kleinunternehmer?: boolean;
  defaultPaymentDays?: number;
  footerNote?: string;
}

export interface UstgValidationIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export interface UstgValidationResult {
  valid: boolean;
  isSmallInvoice: boolean;
  issues: UstgValidationIssue[];
}

export const DOC_TYPE_META: Record<
  InvoiceDocType,
  { label: string; sequencePrefix: string; postsToJournal: boolean; defaultDirection: 'plus' | 'minus' }
> = {
  rechnung: {
    label: 'Rechnung',
    sequencePrefix: 'RE',
    postsToJournal: true,
    defaultDirection: 'plus',
  },
  angebot: {
    label: 'Angebot',
    sequencePrefix: 'AN',
    postsToJournal: false,
    defaultDirection: 'plus',
  },
  gutschrift: {
    label: 'Gutschrift',
    sequencePrefix: 'GS',
    postsToJournal: true,
    defaultDirection: 'minus',
  },
  anzahlung: {
    label: 'Anzahlungsrechnung',
    sequencePrefix: 'AZ',
    postsToJournal: true,
    defaultDirection: 'plus',
  },
  schlussrechnung: {
    label: 'Schlussrechnung',
    sequencePrefix: 'SR',
    postsToJournal: true,
    defaultDirection: 'plus',
  },
  storno: {
    label: 'Stornorechnung',
    sequencePrefix: 'ST',
    postsToJournal: true,
    defaultDirection: 'minus',
  },
};

export const TAX_REGIME_LABELS: Record<InvoiceTaxRegime, string> = {
  standard: 'Regelbesteuerung (AT USt)',
  kleinunternehmer: 'Kleinunternehmer (§ 6 Abs 1 Z 27 UStG)',
  reverse_charge: 'Reverse Charge (Steuerschuldübergang)',
  igl: 'Innergemeinschaftliche Lieferung (EU)',
  drittland: 'Ausfuhrlieferung (Drittland)',
};

export function getStatutoryTaxNotice(taxRegime: InvoiceTaxRegime): string {
  switch (taxRegime) {
    case 'kleinunternehmer':
      return 'Umsatzsteuerfrei aufgrund der Kleinunternehmerregelung gemäß § 6 Abs. 1 Z 27 UStG.';
    case 'reverse_charge':
      return 'Übergang der Steuerschuld auf den Leistungsempfänger (Reverse Charge gemäß § 19 Abs. 1 UStG / Art. 196 MwStSystRL).';
    case 'igl':
      return 'Steuerfreie innergemeinschaftliche Lieferung gemäß Art. 6 Abs. 1 UStG.';
    case 'drittland':
      return 'Steuerfreie Ausfuhrlieferung gemäß § 7 UStG (Drittland).';
    default:
      return '';
  }
}

export function normalizeDocType(raw: unknown): InvoiceDocType {
  const s = String(raw ?? 'rechnung').trim().toLowerCase();
  if (
    s === 'rechnung' ||
    s === 'angebot' ||
    s === 'gutschrift' ||
    s === 'anzahlung' ||
    s === 'schlussrechnung' ||
    s === 'storno'
  ) {
    return s;
  }
  return 'rechnung';
}

export function normalizeTaxRegime(raw: unknown): InvoiceTaxRegime {
  const s = String(raw ?? 'standard').trim().toLowerCase();
  if (
    s === 'standard' ||
    s === 'kleinunternehmer' ||
    s === 'reverse_charge' ||
    s === 'igl' ||
    s === 'drittland'
  ) {
    return s;
  }
  return 'standard';
}

/**
 * Deterministic invoice line-item, VAT breakdown, down-payment deduction & Skonto calculator.
 */
export function calculateInvoiceTotals(params: {
  items: ReadonlyArray<InvoiceLineItem>;
  taxRegime: InvoiceTaxRegime;
  skontoPercent?: number;
  skontoDays?: number;
  downPaymentDeductEur?: number;
}): InvoiceCalculationResult {
  const isZeroVatRegime = params.taxRegime !== 'standard';
  const lines: ComputedInvoiceLine[] = [];
  const bucketMap = new Map<number, VatSummaryBucket>();

  let subtotalNetCents = 0;
  let totalVatCents = 0;
  let totalGrossCents = 0;

  for (let idx = 0; idx < params.items.length; idx++) {
    const raw = params.items[idx];
    const quantity = Math.max(0, parseNumericValue(raw.quantity));
    const unitPriceNet = Math.max(0, parseNumericValue(raw.unitPriceNet));
    const discountPercent = Math.max(
      0,
      Math.min(100, parseNumericValue(raw.discountPercent ?? 0))
    );
    const effectiveVatRate = isZeroVatRegime
      ? 0
      : Math.max(0, Math.min(100, parseNumericValue(raw.vatRate)));

    const unitPriceNetCents = eurosToCents(unitPriceNet);
    const rawNetEur = quantity * unitPriceNet * (1 - discountPercent / 100);
    const lineNetCents = eurosToCents(roundMoney(rawNetEur, 2));
    const lineVatCents = eurosToCents(
      roundMoney((lineNetCents / 100) * (effectiveVatRate / 100), 2)
    );
    const lineGrossCents = lineNetCents + lineVatCents;

    lines.push({
      id: raw.id || `pos-${idx + 1}`,
      description: String(raw.description ?? '').trim(),
      quantity,
      unit: String(raw.unit ?? 'Stk.').trim() || 'Stk.',
      unitPriceNetCents,
      effectiveVatRate,
      discountPercent,
      lineNetCents,
      lineVatCents,
      lineGrossCents,
    });

    subtotalNetCents += lineNetCents;
    totalVatCents += lineVatCents;
    totalGrossCents += lineGrossCents;

    const existing = bucketMap.get(effectiveVatRate);
    if (existing) {
      existing.netCents += lineNetCents;
      existing.vatCents += lineVatCents;
      existing.grossCents += lineGrossCents;
    } else {
      bucketMap.set(effectiveVatRate, {
        vatRate: effectiveVatRate,
        netCents: lineNetCents,
        vatCents: lineVatCents,
        grossCents: lineGrossCents,
      });
    }
  }

  const vatBreakdown = Array.from(bucketMap.values()).sort(
    (a, b) => b.vatRate - a.vatRate
  );
  const dominantVatRate =
    vatBreakdown.length > 0
      ? vatBreakdown.reduce((best, cur) =>
          cur.netCents > best.netCents ? cur : best
        ).vatRate
      : 0;

  const downPaymentDeductCents = Math.min(
    totalGrossCents,
    Math.max(0, eurosToCents(parseNumericValue(params.downPaymentDeductEur ?? 0)))
  );
  const payableCents = Math.max(0, totalGrossCents - downPaymentDeductCents);

  const skontoPercent = Math.max(
    0,
    Math.min(50, parseNumericValue(params.skontoPercent ?? 0))
  );
  const skontoDays = Math.max(
    0,
    Math.min(90, Math.floor(parseNumericValue(params.skontoDays ?? 0)))
  );
  const skontoAmountCents =
    skontoPercent > 0
      ? eurosToCents(roundMoney((payableCents / 100) * (skontoPercent / 100), 2))
      : 0;
  const skontoPayableCents = Math.max(0, payableCents - skontoAmountCents);

  return {
    lines,
    vatBreakdown,
    subtotalNetCents,
    totalVatCents,
    totalGrossCents,
    downPaymentDeductCents,
    payableCents,
    skontoPercent,
    skontoDays,
    skontoAmountCents,
    skontoPayableCents,
    dominantVatRate,
    statutoryNotice: getStatutoryTaxNotice(params.taxRegime),
  };
}

/**
 * Austrian § 11 UStG invoice compliance validator (respects 400 EUR Kleinbetragsrechnung
 * and 10.000 EUR Empfänger-UID threshold, both configurable via JSON taxConfig).
 */
export function validateUstgInvoiceCompliance(params: {
  docType: InvoiceDocType;
  taxRegime: InvoiceTaxRegime;
  issueDate: string;
  servicePeriod?: string;
  company: CompanyProfileData;
  customerName: string;
  customerAddress?: string;
  customerUid?: string;
  totals: InvoiceCalculationResult;
  taxConfig?: ModuleAccountingConfig['taxConfig'];
}): UstgValidationResult {
  const issues: UstgValidationIssue[] = [];
  const smallLimitEur =
    parseNumericValue(params.taxConfig?.parameters?.kleinbetrag_grenze) || 400;
  const recipientUidLimitEur =
    parseNumericValue(params.taxConfig?.parameters?.empfaenger_uid_grenze) || 10000;

  const grossEur = params.totals.totalGrossCents / 100;
  const isSmallInvoice = grossEur > 0 && grossEur <= smallLimitEur;

  if (!params.company.companyName?.trim()) {
    issues.push({
      severity: 'error',
      code: 'ISSUER_NAME_MISSING',
      message: 'Firmenname des Ausstellers fehlt (§ 11 Abs. 1 Z 1 UStG). Bitte unter „Firmendaten“ ergänzen.',
    });
  }
  if (!params.company.street?.trim() || !params.company.zipCity?.trim()) {
    issues.push({
      severity: 'warning',
      code: 'ISSUER_ADDRESS_INCOMPLETE',
      message: 'Anschrift des Ausstellers ist unvollständig (§ 11 Abs. 1 Z 1 UStG).',
    });
  }

  if (!params.customerName.trim()) {
    issues.push({
      severity: 'error',
      code: 'CUSTOMER_NAME_MISSING',
      message: 'Kundenname fehlt.',
    });
  } else if (!isSmallInvoice && !params.customerAddress?.trim()) {
    issues.push({
      severity: 'warning',
      code: 'CUSTOMER_ADDRESS_MISSING',
      message: `Ab ${smallLimitEur} € Brutto ist die Anschrift des Leistungsempfängers erforderlich (§ 11 Abs. 1 Z 1 UStG).`,
    });
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(params.issueDate ?? '').trim())) {
    issues.push({
      severity: 'error',
      code: 'ISSUE_DATE_INVALID',
      message: 'Gültiges Ausstellungsdatum (JJJJ-MM-TT) erforderlich.',
    });
  }

  if (params.totals.lines.length === 0 || params.totals.totalGrossCents <= 0) {
    issues.push({
      severity: 'error',
      code: 'NO_LINE_ITEMS',
      message: 'Mindestens eine Position mit Betrag größer als 0,00 € erforderlich.',
    });
  } else if (params.totals.lines.some((l) => !l.description.trim())) {
    issues.push({
      severity: 'error',
      code: 'LINE_DESC_MISSING',
      message: 'Jede Rechnungsposition benötigt eine handelsübliche Bezeichnung.',
    });
  }

  if (params.docType !== 'angebot' && !params.servicePeriod?.trim()) {
    issues.push({
      severity: 'warning',
      code: 'SERVICE_PERIOD_MISSING',
      message: 'Leistungsdatum bzw. Leistungszeitraum fehlt (§ 11 Abs. 1 Z 4 UStG).',
    });
  }

  if (
    params.taxRegime === 'standard' &&
    !isSmallInvoice &&
    !params.company.uidNumber?.trim()
  ) {
    issues.push({
      severity: 'warning',
      code: 'ISSUER_UID_MISSING',
      message: `Eigene UID-Nummer empfohlen/erforderlich bei Rechnungen über ${smallLimitEur} € (§ 11 Abs. 1 Z 2 UStG).`,
    });
  }

  if (
    (params.taxRegime === 'reverse_charge' || params.taxRegime === 'igl') &&
    params.docType !== 'angebot'
  ) {
    if (!params.company.uidNumber?.trim()) {
      issues.push({
        severity: 'error',
        code: 'RC_ISSUER_UID_REQUIRED',
        message: 'Bei Reverse Charge / IGL muss deine eigene UID-Nummer angegeben sein.',
      });
    }
    if (!params.customerUid?.trim()) {
      issues.push({
        severity: 'error',
        code: 'RC_CUSTOMER_UID_REQUIRED',
        message: 'Bei Reverse Charge / IGL ist die UID-Nummer des Kunden zwingend erforderlich.',
      });
    }
  }

  if (
    params.taxRegime === 'standard' &&
    grossEur > recipientUidLimitEur &&
    !params.customerUid?.trim()
  ) {
    issues.push({
      severity: 'warning',
      code: 'HIGH_VALUE_CUSTOMER_UID',
      message: `Bei Rechnungen über ${recipientUidLimitEur.toLocaleString('de-AT')} € Brutto muss die UID-Nummer des Empfängers angegeben werden.`,
    });
  }

  return {
    valid: issues.every((i) => i.severity !== 'error'),
    isSmallInvoice,
    issues,
  };
}

export function normalizeIban(raw: unknown): string {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 34);
}

export function isValidIbanFormat(raw: unknown): boolean {
  const iban = normalizeIban(raw);
  if (iban.length < 15 || iban.length > 34) return false;
  return /^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/.test(iban);
}

/**
 * Builds an EPC069-12 (BCD 002) SEPA Credit Transfer QR payload compatible with Austrian/EU banking apps.
 * Returns null if IBAN or recipient name is missing/invalid or payable amount <= 0.
 */
export function buildEpcQrPayload(params: {
  recipientName: string;
  iban: string;
  bic?: string;
  amountCents: number;
  remittanceText: string;
}): string | null {
  const iban = normalizeIban(params.iban);
  const name = String(params.recipientName ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 70);
  if (!name || !isValidIbanFormat(iban)) return null;
  if (!Number.isFinite(params.amountCents) || params.amountCents <= 0) return null;

  const bic = String(params.bic ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 11);
  const eurAmount = (params.amountCents / 100).toFixed(2);
  const info = String(params.remittanceText ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 140);

  return [
    'BCD',
    '002',
    '1',
    'SCT',
    bic,
    name,
    iban,
    `EUR${eurAmount}`,
    '',
    '',
    info,
    '',
  ].join('\n');
}

export const DEFAULT_COMPANY_TAX_CONFIG_2026: ModuleAccountingConfig = {
  domain: 'unternehmen',
  ruleVersion: 'AT-2026.1',
  taxYear: 2026,
  appendOnlyLocked: true,
  readsCollections: ['firma_profil', 'kunden', 'artikel', 'rechnungen', 'ausgaben'],
  writesCollections: ['firma_profil', 'kunden', 'artikel', 'rechnungen', 'ausgaben'],
  taxConfig: {
    year: 2026,
    version: 'AT-2026.1',
    legalBasis: 'UStG § 11 & BAO § 132 Österreich — Fakturierung 2026',
    parameters: {
      ust_standard: 20,
      ust_ermaessigt_13: 13,
      ust_ermaessigt_10: 10,
      kleinbetrag_grenze: 400,
      empfaenger_uid_grenze: 10000,
      standard_zahlungsziel_tage: 14,
      kleinunternehmer_grenze: 55000,
    },
  },
  calcRules: [],
};

export const COMPANY_MODULE_COLLECTIONS_SCHEMA = [
  {
    name: 'firma_profil',
    schemaJson: [
      { name: 'company_name', type: 'text' as const, required: true },
      { name: 'legal_form', type: 'text' as const, required: false },
      { name: 'street', type: 'text' as const, required: false },
      { name: 'zip_city', type: 'text' as const, required: false },
      { name: 'country', type: 'text' as const, required: false },
      { name: 'uid_number', type: 'text' as const, required: false },
      { name: 'tax_number', type: 'text' as const, required: false },
      { name: 'iban', type: 'text' as const, required: false },
      { name: 'bic', type: 'text' as const, required: false },
      { name: 'bank_name', type: 'text' as const, required: false },
      { name: 'email', type: 'email' as const, required: false },
      { name: 'phone', type: 'text' as const, required: false },
      { name: 'kleinunternehmer', type: 'boolean' as const, required: false },
      { name: 'default_payment_days', type: 'number' as const, required: false },
      { name: 'footer_note', type: 'textarea' as const, required: false },
    ],
    seedRecords: [],
  },
  {
    name: 'kunden',
    schemaJson: [
      { name: 'name', type: 'text' as const, required: true },
      { name: 'company', type: 'text' as const, required: false },
      { name: 'email', type: 'email' as const, required: false },
      { name: 'address', type: 'textarea' as const, required: false },
      { name: 'uid_number', type: 'text' as const, required: false },
      { name: 'country', type: 'text' as const, required: false },
      { name: 'payment_days', type: 'number' as const, required: false },
      { name: 'credit_balance', type: 'currency' as const, required: false },
      { name: 'notes', type: 'textarea' as const, required: false },
    ],
    seedRecords: [],
  },
  {
    name: 'artikel',
    schemaJson: [
      { name: 'title', type: 'text' as const, required: true },
      { name: 'sku', type: 'text' as const, required: false },
      { name: 'unit', type: 'text' as const, required: false },
      { name: 'unit_price_net', type: 'currency' as const, required: true },
      { name: 'vat_rate', type: 'number' as const, required: false },
      { name: 'description', type: 'textarea' as const, required: false },
    ],
    seedRecords: [],
  },
  {
    name: 'rechnungen',
    schemaJson: [
      { name: 'doc_number', type: 'text' as const, required: false },
      {
        name: 'doc_type',
        type: 'select' as const,
        required: true,
        options: [
          'rechnung',
          'angebot',
          'gutschrift',
          'anzahlung',
          'schlussrechnung',
          'storno',
        ],
      },
      {
        name: 'status',
        type: 'select' as const,
        required: true,
        options: ['entwurf', 'finalisiert', 'bezahlt', 'storniert', 'storno'],
      },
      {
        name: 'tax_regime',
        type: 'select' as const,
        required: false,
        options: [
          'standard',
          'kleinunternehmer',
          'reverse_charge',
          'igl',
          'drittland',
        ],
      },
      { name: 'customer_id', type: 'number' as const, required: false },
      { name: 'customer_name', type: 'text' as const, required: true },
      { name: 'customer_address', type: 'textarea' as const, required: false },
      { name: 'customer_uid', type: 'text' as const, required: false },
      { name: 'issue_date', type: 'date' as const, required: true },
      { name: 'due_date', type: 'date' as const, required: false },
      { name: 'service_period', type: 'text' as const, required: false },
      { name: 'items_json', type: 'json' as const, required: false },
      { name: 'net_total', type: 'currency' as const, required: false },
      { name: 'vat_total', type: 'currency' as const, required: false },
      { name: 'gross_total', type: 'currency' as const, required: false },
      { name: 'payable_total', type: 'currency' as const, required: false },
      { name: 'down_payment_deduct', type: 'currency' as const, required: false },
      { name: 'skonto_percent', type: 'number' as const, required: false },
      { name: 'skonto_days', type: 'number' as const, required: false },
      { name: 'notes', type: 'textarea' as const, required: false },
      { name: 'journal_entry_id', type: 'number' as const, required: false },
      { name: 'storno_of_record_id', type: 'number' as const, required: false },
      { name: 'storno_doc_number', type: 'text' as const, required: false },
      { name: 'paid_at', type: 'date' as const, required: false },
      { name: 'stripe_checkout_url', type: 'url' as const, required: false },
    ],
    seedRecords: [],
  },
  {
    name: 'ausgaben',
    schemaJson: [
      { name: 'receipt_number', type: 'text' as const, required: false },
      { name: 'vendor', type: 'text' as const, required: true },
      { name: 'expense_date', type: 'date' as const, required: true },
      {
        name: 'category',
        type: 'select' as const,
        required: true,
        options: [
          'wareneinkauf',
          'fremdleistungen',
          'bueromaterial',
          'software_it',
          'miete_raum',
          'reise_fahrt',
          'werbung_marketing',
          'versicherung_beitraege',
          'bewirtung_50',
          'telefon_internet',
          'beratung_steuer',
          'sonstige_betriebsausgaben',
        ],
      },
      { name: 'gross_amount', type: 'currency' as const, required: true },
      { name: 'vat_rate', type: 'number' as const, required: false },
      { name: 'net_amount', type: 'currency' as const, required: false },
      { name: 'vat_amount', type: 'currency' as const, required: false },
      { name: 'deductible_percent', type: 'number' as const, required: false },
      {
        name: 'payment_method',
        type: 'select' as const,
        required: false,
        options: ['ueberweisung', 'karte', 'bar', 'sepa'],
      },
      {
        name: 'status',
        type: 'select' as const,
        required: true,
        options: ['gebucht', 'storniert', 'storno'],
      },
      { name: 'description', type: 'textarea' as const, required: false },
      { name: 'attachment_url', type: 'text' as const, required: false },
      { name: 'journal_entry_id', type: 'number' as const, required: false },
      { name: 'storno_of_record_id', type: 'number' as const, required: false },
      { name: 'storno_doc_number', type: 'text' as const, required: false },
      { name: 'ai_extracted', type: 'boolean' as const, required: false },
    ],
    seedRecords: [],
  },
];

export function buildCompanyModuleExportBundle(
  currentConfig?: ModuleAccountingConfig | null
) {
  const effectiveConfig = currentConfig ?? DEFAULT_COMPANY_TAX_CONFIG_2026;
  return {
    schemaVersion: 'frozen-core-bundle/v1',
    bundleType: 'module',
    collections: COMPANY_MODULE_COLLECTIONS_SCHEMA,
    modules: [
      {
        name: 'Unternehmen / EPU',
        slug: 'unternehmen',
        parentNameOrSlug: null,
        moduleType: 'feature',
        executionLayer: 'frontend',
        frontendVisible: true,
        stateJson: {
          headline: 'Unternehmen & Fakturierung',
          subtitle:
            'Kunden, Artikel, Rechnungen, Angebote, Gutschriften, A4-PDF mit EPC-QR-Code und BAO-Storno.',
          layoutVariant: 'table',
          appComponent: 'accounting_company',
          boundCollection: 'rechnungen',
          accountingConfig: effectiveConfig,
          stripeConfig: {
            enabled: true,
            mode: 'payment',
            amountField: 'payable_total',
            titleField: 'doc_number',
            statusField: 'status',
            checkoutUrlField: 'stripe_checkout_url',
            paidAtField: 'paid_at',
            statusMap: {
              paid: 'bezahlt',
            },
          },
          blocks: [],
        },
      },
    ],
  };
}
