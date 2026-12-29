import {
  eurosToCents,
  parseNumericValue,
  roundMoney,
} from './accountingEngine.ts';
import {
  calculateInvoiceTotals,
  DOC_TYPE_META,
  getStatutoryTaxNotice,
  normalizeIban,
  type CompanyProfileData,
  type InvoiceCalculationResult,
  type InvoiceDocType,
  type InvoiceLineItem,
  type InvoiceTaxRegime,
} from './invoicingEngine.ts';

export type ExpenseCategory =
  | 'wareneinkauf'
  | 'fremdleistungen'
  | 'bueromaterial'
  | 'software_it'
  | 'miete_raum'
  | 'reise_fahrt'
  | 'werbung_marketing'
  | 'versicherung_beitraege'
  | 'bewirtung_50'
  | 'telefon_internet'
  | 'beratung_steuer'
  | 'sonstige_betriebsausgaben';

export type ExpensePaymentMethod = 'ueberweisung' | 'karte' | 'bar' | 'sepa';

export interface ExpenseCategoryMeta {
  id: ExpenseCategory;
  label: string;
  e1aKennzahl: string;
  defaultVatRate: number;
  defaultDeductiblePercent: number;
  legalNote?: string;
}

export const EXPENSE_CATEGORIES: ReadonlyArray<ExpenseCategoryMeta> = [
  {
    id: 'wareneinkauf',
    label: 'Waren- & Materialeinkauf',
    e1aKennzahl: 'KZ 9100',
    defaultVatRate: 20,
    defaultDeductiblePercent: 100,
  },
  {
    id: 'fremdleistungen',
    label: 'Fremdleistungen & Subunternehmer',
    e1aKennzahl: 'KZ 9110',
    defaultVatRate: 20,
    defaultDeductiblePercent: 100,
  },
  {
    id: 'software_it',
    label: 'Software, Cloud & IT-Dienste',
    e1aKennzahl: 'KZ 9230',
    defaultVatRate: 20,
    defaultDeductiblePercent: 100,
  },
  {
    id: 'bueromaterial',
    label: 'Büromaterial & Fachliteratur',
    e1aKennzahl: 'KZ 9230',
    defaultVatRate: 20,
    defaultDeductiblePercent: 100,
  },
  {
    id: 'telefon_internet',
    label: 'Telefon, Internet & Porto',
    e1aKennzahl: 'KZ 9230',
    defaultVatRate: 20,
    defaultDeductiblePercent: 100,
  },
  {
    id: 'miete_raum',
    label: 'Miete, Pacht & Betriebskosten',
    e1aKennzahl: 'KZ 9180',
    defaultVatRate: 20,
    defaultDeductiblePercent: 100,
  },
  {
    id: 'reise_fahrt',
    label: 'Reise- & Fahrtkosten',
    e1aKennzahl: 'KZ 9160',
    defaultVatRate: 10,
    defaultDeductiblePercent: 100,
  },
  {
    id: 'werbung_marketing',
    label: 'Werbung & Marketing',
    e1aKennzahl: 'KZ 9200',
    defaultVatRate: 20,
    defaultDeductiblePercent: 100,
  },
  {
    id: 'bewirtung_50',
    label: 'Geschäftliche Bewirtung (50 % absetzbar)',
    e1aKennzahl: 'KZ 9200',
    defaultVatRate: 10,
    defaultDeductiblePercent: 50,
    legalNote: 'Gemäß § 20 Abs. 1 Z 3 EStG zu 50 % abzugsfähig (Vorsteuer 100 % bei Werbezweck).',
  },
  {
    id: 'beratung_steuer',
    label: 'Steuer-, Rechts- & Unternehmensberatung',
    e1aKennzahl: 'KZ 9230',
    defaultVatRate: 20,
    defaultDeductiblePercent: 100,
  },
  {
    id: 'versicherung_beitraege',
    label: 'Versicherungen & Pflichtbeiträge (WKO)',
    e1aKennzahl: 'KZ 9225',
    defaultVatRate: 0,
    defaultDeductiblePercent: 100,
  },
  {
    id: 'sonstige_betriebsausgaben',
    label: 'Sonstige Betriebsausgaben',
    e1aKennzahl: 'KZ 9230',
    defaultVatRate: 20,
    defaultDeductiblePercent: 100,
  },
];

export const EXPENSE_CATEGORY_MAP = new Map<ExpenseCategory, ExpenseCategoryMeta>(
  EXPENSE_CATEGORIES.map((c) => [c.id, c])
);

export const EXPENSE_PAYMENT_METHOD_LABELS: Record<ExpensePaymentMethod, string> = {
  ueberweisung: 'Überweisung',
  karte: 'Bankomat / Kreditkarte',
  bar: 'Barzahlung',
  sepa: 'SEPA-Lastschrift',
};

export function normalizeExpenseCategory(raw: unknown): ExpenseCategory {
  const s = String(raw ?? 'sonstige_betriebsausgaben').trim().toLowerCase();
  if (EXPENSE_CATEGORY_MAP.has(s as ExpenseCategory)) {
    return s as ExpenseCategory;
  }
  return 'sonstige_betriebsausgaben';
}

export function normalizePaymentMethod(raw: unknown): ExpensePaymentMethod {
  const s = String(raw ?? 'ueberweisung').trim().toLowerCase();
  if (s === 'ueberweisung' || s === 'karte' || s === 'bar' || s === 'sepa') {
    return s;
  }
  return 'ueberweisung';
}

export interface ExpenseCalculationResult {
  grossCents: number;
  netCents: number;
  vatCents: number;
  vatRate: number;
  deductiblePercent: number;
  deductibleNetCents: number;
  deductibleGrossCents: number;
  effectiveVorsteuerCents: number;
}

/**
 * Deterministic Austrian expense & Vorsteuer calculator.
 * - Supports standard 20%, 13%, 10%, 0% VAT rates
 * - Supports Kleinunternehmer (0% Vorsteuer)
 * - Supports partial deductibility (e.g. 50% Bewirtung § 20 Abs. 1 Z 3 EStG)
 */
export function calculateExpenseAmounts(params: {
  grossAmountEur: number;
  vatRate: number;
  deductiblePercent?: number;
  kleinunternehmer?: boolean;
}): ExpenseCalculationResult {
  const grossCents = Math.max(0, eurosToCents(parseNumericValue(params.grossAmountEur)));
  const vatRate = Math.max(0, Math.min(100, parseNumericValue(params.vatRate)));
  const deductiblePercent = Math.max(
    0,
    Math.min(100, parseNumericValue(params.deductiblePercent ?? 100))
  );

  const rawNetEur = vatRate > 0 ? grossCents / 100 / (1 + vatRate / 100) : grossCents / 100;
  const netCents = eurosToCents(roundMoney(rawNetEur, 2));
  const vatCents = Math.max(0, grossCents - netCents);

  const deductibleNetCents = Math.round(netCents * (deductiblePercent / 100));
  const deductibleGrossCents = Math.round(grossCents * (deductiblePercent / 100));
  const effectiveVorsteuerCents = params.kleinunternehmer ? 0 : vatCents;

  return {
    grossCents,
    netCents,
    vatCents,
    vatRate,
    deductiblePercent,
    deductibleNetCents,
    deductibleGrossCents,
    effectiveVorsteuerCents,
  };
}

export interface ReceiptScanExtraction {
  vendor: string;
  expenseDate: string;
  receiptNumber: string;
  grossAmount: number;
  vatRate: number;
  category: ExpenseCategory;
  paymentMethod: ExpensePaymentMethod;
  description: string;
  confidence: number;
  notes: string;
}

export function sanitizeReceiptScanResult(
  raw: Record<string, unknown>
): ReceiptScanExtraction {
  const today = new Date().toISOString().slice(0, 10);
  const rawDate = String(raw.expenseDate ?? raw.date ?? '').trim();
  const expenseDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : today;

  const rawGross = Math.max(0, parseNumericValue(raw.grossAmount ?? raw.gross_amount ?? 0));
  const rawVat = parseNumericValue(raw.vatRate ?? raw.vat_rate ?? 20);
  const allowedVats = [0, 10, 13, 20];
  const vatRate = allowedVats.reduce((best, cur) =>
    Math.abs(cur - rawVat) < Math.abs(best - rawVat) ? cur : best
  );

  const rawConfidence = parseNumericValue(raw.confidence ?? 0.8);
  const confidence = Math.max(0, Math.min(1, rawConfidence > 1 ? rawConfidence / 100 : rawConfidence));

  return {
    vendor: String(raw.vendor ?? '').trim().slice(0, 160),
    expenseDate,
    receiptNumber: String(raw.receiptNumber ?? raw.receipt_number ?? '').trim().slice(0, 80),
    grossAmount: roundMoney(rawGross, 2),
    vatRate,
    category: normalizeExpenseCategory(raw.category),
    paymentMethod: normalizePaymentMethod(raw.paymentMethod ?? raw.payment_method),
    description: String(raw.description ?? '').trim().slice(0, 300),
    confidence: roundMoney(confidence, 2),
    notes: String(raw.notes ?? '').trim().slice(0, 300),
  };
}

/**
 * Strict XML escaping for untrusted text fields to prevent XML injection in ebInterface & UBL exports.
 */
export function escapeXml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatCentsDecimal(cents: number): string {
  return (cents / 100).toFixed(2);
}

function splitStreetZipCity(address: string): {
  street: string;
  zip: string;
  city: string;
} {
  const lines = String(address ?? '')
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter(Boolean);
  const street = lines[0] ?? '';
  const second = lines[1] ?? '';
  const m = second.match(/^(\d{4,5})\s+(.+)$/);
  if (m) {
    return { street, zip: m[1], city: m[2] };
  }
  return { street, zip: '', city: second };
}

export interface EInvoiceExportInput {
  docNumber: string;
  docType: InvoiceDocType;
  taxRegime: InvoiceTaxRegime;
  issueDate: string;
  dueDate?: string;
  servicePeriod?: string;
  company: CompanyProfileData;
  customerName: string;
  customerAddress?: string;
  customerUid?: string;
  items: ReadonlyArray<InvoiceLineItem>;
  totals?: InvoiceCalculationResult;
  downPaymentDeductEur?: number;
  skontoPercent?: number;
  skontoDays?: number;
  notes?: string;
}

function resolveEInvoiceTaxCategoryCode(
  taxRegime: InvoiceTaxRegime,
  vatRate: number
): { code: string; reason: string } {
  if (taxRegime === 'kleinunternehmer') {
    return { code: 'E', reason: getStatutoryTaxNotice('kleinunternehmer') };
  }
  if (taxRegime === 'reverse_charge') {
    return { code: 'AE', reason: getStatutoryTaxNotice('reverse_charge') };
  }
  if (taxRegime === 'igl') {
    return { code: 'K', reason: getStatutoryTaxNotice('igl') };
  }
  if (taxRegime === 'drittland') {
    return { code: 'G', reason: getStatutoryTaxNotice('drittland') };
  }
  if (vatRate <= 0) {
    return { code: 'Z', reason: 'Steuerfrei (0 % USt)' };
  }
  return { code: 'S', reason: '' };
}

/**
 * Generates an Austrian ebInterface 6.1 XML e-invoice (`http://www.ebinterface.at/schema/6p1/`).
 * All user-supplied values are strictly XML-escaped.
 */
export function buildEbInterfaceXml(input: EInvoiceExportInput): string {
  const totals =
    input.totals ??
    calculateInvoiceTotals({
      items: input.items,
      taxRegime: input.taxRegime,
      downPaymentDeductEur: input.downPaymentDeductEur,
      skontoPercent: input.skontoPercent,
      skontoDays: input.skontoDays,
    });

  const docTypeCode =
    input.docType === 'gutschrift'
      ? 'CreditMemo'
      : input.docType === 'storno'
        ? 'InvoiceForPartialDelivery'
        : input.docType === 'schlussrechnung'
          ? 'FinalSettlement'
          : 'Invoice';

  const companyZipMatch = String(input.company.zipCity ?? '')
    .trim()
    .match(/^(\d{4,5})\s+(.+)$/);
  const billerZip = companyZipMatch?.[1] ?? '1010';
  const billerCity = companyZipMatch?.[2] ?? (input.company.zipCity || 'Wien');
  const custAddr = splitStreetZipCity(input.customerAddress ?? '');
  const cleanIban = normalizeIban(input.company.iban);
  const taxNotice = getStatutoryTaxNotice(input.taxRegime);

  const lineItemsXml = totals.lines
    .map((line, idx) => {
      const cat = resolveEInvoiceTaxCategoryCode(
        input.taxRegime,
        line.effectiveVatRate
      );
      return `      <ListLineItem>
        <PositionNumber>${idx + 1}</PositionNumber>
        <Description>${escapeXml(line.description)}</Description>
        <Quantity Unit="${escapeXml(line.unit)}">${line.quantity}</Quantity>
        <UnitPrice>${formatCentsDecimal(line.unitPriceNetCents)}</UnitPrice>
        <TaxItem>
          <TaxableAmount>${formatCentsDecimal(line.lineNetCents)}</TaxableAmount>
          <TaxPercent TaxCategoryCode="${cat.code}">${line.effectiveVatRate.toFixed(2)}</TaxPercent>
          <TaxAmount>${formatCentsDecimal(line.lineVatCents)}</TaxAmount>
        </TaxItem>
        <LineItemAmount>${formatCentsDecimal(line.lineNetCents)}</LineItemAmount>
      </ListLineItem>`;
    })
    .join('\n');

  const taxSummaryXml = totals.vatBreakdown
    .map((bucket) => {
      const cat = resolveEInvoiceTaxCategoryCode(input.taxRegime, bucket.vatRate);
      return `      <TaxItem>
        <TaxableAmount>${formatCentsDecimal(bucket.netCents)}</TaxableAmount>
        <TaxPercent TaxCategoryCode="${cat.code}">${bucket.vatRate.toFixed(2)}</TaxPercent>
        <TaxAmount>${formatCentsDecimal(bucket.vatCents)}</TaxAmount>${
          cat.reason
            ? `\n        <Comment>${escapeXml(cat.reason)}</Comment>`
            : ''
        }
      </TaxItem>`;
    })
    .join('\n');

  const commentText = [taxNotice, input.notes ?? '']
    .map((s) => s.trim())
    .filter(Boolean)
    .join(' | ');

  return `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="http://www.ebinterface.at/schema/6p1/" GeneratingSystem="Buchhaltungs-Core AT" DocumentType="${docTypeCode}" InvoiceCurrency="EUR" Language="ger">
  <InvoiceNumber>${escapeXml(input.docNumber)}</InvoiceNumber>
  <InvoiceDate>${escapeXml(input.issueDate)}</InvoiceDate>
  <Delivery>
    <Date>${escapeXml(input.issueDate)}</Date>${
      input.servicePeriod
        ? `\n    <Description>${escapeXml(input.servicePeriod)}</Description>`
        : ''
    }
  </Delivery>
  <Biller>
    <VATIdentificationNumber>${escapeXml(input.company.uidNumber || 'ATU00000000')}</VATIdentificationNumber>
    <Address>
      <Name>${escapeXml(input.company.companyName || 'Mein Unternehmen')}</Name>
      <Street>${escapeXml(input.company.street || '')}</Street>
      <Town>${escapeXml(billerCity)}</Town>
      <ZIP>${escapeXml(billerZip)}</ZIP>
      <Country CountryCode="AT">${escapeXml(input.company.country || 'Österreich')}</Country>${
        input.company.email
          ? `\n      <Email>${escapeXml(input.company.email)}</Email>`
          : ''
      }
    </Address>
  </Biller>
  <InvoiceRecipient>
    <VATIdentificationNumber>${escapeXml(input.customerUid || 'ATU00000000')}</VATIdentificationNumber>
    <Address>
      <Name>${escapeXml(input.customerName)}</Name>
      <Street>${escapeXml(custAddr.street)}</Street>
      <Town>${escapeXml(custAddr.city)}</Town>
      <ZIP>${escapeXml(custAddr.zip)}</ZIP>
      <Country CountryCode="AT">Österreich</Country>
    </Address>
  </InvoiceRecipient>
  <Details>
    <ItemList>
${lineItemsXml}
    </ItemList>
  </Details>
  <Tax>
${taxSummaryXml}
  </Tax>
  <TotalGrossAmount>${formatCentsDecimal(totals.totalGrossCents)}</TotalGrossAmount>
  <PayableAmount>${formatCentsDecimal(totals.payableCents)}</PayableAmount>${
    cleanIban
      ? `
  <PaymentMethod>
    <UniversalBankTransaction>
      <BeneficiaryAccount>
        <BankName>${escapeXml(input.company.bankName || '')}</BankName>
        <BIC>${escapeXml(input.company.bic || '')}</BIC>
        <IBAN>${escapeXml(cleanIban)}</IBAN>
        <BankAccountOwner>${escapeXml(input.company.companyName || '')}</BankAccountOwner>
      </BeneficiaryAccount>
      <PaymentReference>${escapeXml(input.docNumber)}</PaymentReference>
    </UniversalBankTransaction>
  </PaymentMethod>`
      : ''
  }${
    input.dueDate
      ? `
  <PaymentConditions>
    <DueDate>${escapeXml(input.dueDate)}</DueDate>
  </PaymentConditions>`
      : ''
  }${
    commentText
      ? `
  <Comment>${escapeXml(commentText)}</Comment>`
      : ''
  }
</Invoice>
`;
}

/**
 * Generates an EU EN 16931 / UBL 2.1 XML e-invoice (XRechnung & PEPPOL BIS 3.0 compatible).
 * All user-supplied values are strictly XML-escaped.
 */
export function buildUblEn16931Xml(input: EInvoiceExportInput): string {
  const totals =
    input.totals ??
    calculateInvoiceTotals({
      items: input.items,
      taxRegime: input.taxRegime,
      downPaymentDeductEur: input.downPaymentDeductEur,
      skontoPercent: input.skontoPercent,
      skontoDays: input.skontoDays,
    });

  // UNTDID 1001: 380 = Commercial invoice, 381 = Credit note / Storno
  const typeCode =
    input.docType === 'gutschrift' || input.docType === 'storno' ? '381' : '380';
  const companyZipMatch = String(input.company.zipCity ?? '')
    .trim()
    .match(/^(\d{4,5})\s+(.+)$/);
  const billerZip = companyZipMatch?.[1] ?? '1010';
  const billerCity = companyZipMatch?.[2] ?? (input.company.zipCity || 'Wien');
  const custAddr = splitStreetZipCity(input.customerAddress ?? '');
  const cleanIban = normalizeIban(input.company.iban);
  const taxNotice = getStatutoryTaxNotice(input.taxRegime);
  const docTitle = DOC_TYPE_META[input.docType]?.label ?? 'Rechnung';

  const taxSubtotalsXml = totals.vatBreakdown
    .map((bucket) => {
      const cat = resolveEInvoiceTaxCategoryCode(input.taxRegime, bucket.vatRate);
      return `    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="EUR">${formatCentsDecimal(bucket.netCents)}</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="EUR">${formatCentsDecimal(bucket.vatCents)}</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:ID>${cat.code}</cbc:ID>
        <cbc:Percent>${bucket.vatRate.toFixed(2)}</cbc:Percent>${
          cat.reason
            ? `\n        <cbc:TaxExemptionReason>${escapeXml(cat.reason)}</cbc:TaxExemptionReason>`
            : ''
        }
        <cac:TaxScheme>
          <cbc:ID>VAT</cbc:ID>
        </cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>`;
    })
    .join('\n');

  const linesXml = totals.lines
    .map((line, idx) => {
      const cat = resolveEInvoiceTaxCategoryCode(
        input.taxRegime,
        line.effectiveVatRate
      );
      return `  <cac:InvoiceLine>
    <cbc:ID>${idx + 1}</cbc:ID>
    <cbc:InvoicedQuantity unitCode="C62">${line.quantity}</cbc:InvoicedQuantity>
    <cbc:LineExtensionAmount currencyID="EUR">${formatCentsDecimal(line.lineNetCents)}</cbc:LineExtensionAmount>
    <cac:Item>
      <cbc:Name>${escapeXml(line.description)}</cbc:Name>
      <cac:ClassifiedTaxCategory>
        <cbc:ID>${cat.code}</cbc:ID>
        <cbc:Percent>${line.effectiveVatRate.toFixed(2)}</cbc:Percent>
        <cac:TaxScheme>
          <cbc:ID>VAT</cbc:ID>
        </cac:TaxScheme>
      </cac:ClassifiedTaxCategory>
    </cac:Item>
    <cac:Price>
      <cbc:PriceAmount currencyID="EUR">${formatCentsDecimal(line.unitPriceNetCents)}</cbc:PriceAmount>
    </cac:Price>
  </cac:InvoiceLine>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:CustomizationID>urn:cen.eu:en16931:2017</cbc:CustomizationID>
  <cbc:ID>${escapeXml(input.docNumber)}</cbc:ID>
  <cbc:IssueDate>${escapeXml(input.issueDate)}</cbc:IssueDate>${
    input.dueDate ? `\n  <cbc:DueDate>${escapeXml(input.dueDate)}</cbc:DueDate>` : ''
  }
  <cbc:InvoiceTypeCode>${typeCode}</cbc:InvoiceTypeCode>
  <cbc:Note>${escapeXml([docTitle, taxNotice, input.notes ?? ''].filter(Boolean).join(' · '))}</cbc:Note>
  <cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>
  <cac:AccountingSupplierParty>
    <cac:Party>
      <cac:PostalAddress>
        <cbc:StreetName>${escapeXml(input.company.street || '')}</cbc:StreetName>
        <cbc:CityName>${escapeXml(billerCity)}</cbc:CityName>
        <cbc:PostalZone>${escapeXml(billerZip)}</cbc:PostalZone>
        <cac:Country>
          <cbc:IdentificationCode>AT</cbc:IdentificationCode>
        </cac:Country>
      </cac:PostalAddress>${
        input.company.uidNumber
          ? `
      <cac:PartyTaxScheme>
        <cbc:CompanyID>${escapeXml(input.company.uidNumber)}</cbc:CompanyID>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:PartyTaxScheme>`
          : ''
      }
      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${escapeXml(input.company.companyName || 'Mein Unternehmen')}</cbc:RegistrationName>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty>
    <cac:Party>
      <cac:PostalAddress>
        <cbc:StreetName>${escapeXml(custAddr.street)}</cbc:StreetName>
        <cbc:CityName>${escapeXml(custAddr.city)}</cbc:CityName>
        <cbc:PostalZone>${escapeXml(custAddr.zip)}</cbc:PostalZone>
        <cac:Country>
          <cbc:IdentificationCode>AT</cbc:IdentificationCode>
        </cac:Country>
      </cac:PostalAddress>${
        input.customerUid
          ? `
      <cac:PartyTaxScheme>
        <cbc:CompanyID>${escapeXml(input.customerUid)}</cbc:CompanyID>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:PartyTaxScheme>`
          : ''
      }
      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${escapeXml(input.customerName)}</cbc:RegistrationName>
      </cac:PartyLegalEntity>
    </cac:Party>
  </cac:AccountingCustomerParty>${
    cleanIban
      ? `
  <cac:PaymentMeans>
    <cbc:PaymentMeansCode>30</cbc:PaymentMeansCode>
    <cbc:PaymentID>${escapeXml(input.docNumber)}</cbc:PaymentID>
    <cac:PayeeFinancialAccount>
      <cbc:ID>${escapeXml(cleanIban)}</cbc:ID>${
        input.company.bic
          ? `\n      <cac:FinancialInstitutionBranch><cbc:ID>${escapeXml(input.company.bic)}</cbc:ID></cac:FinancialInstitutionBranch>`
          : ''
      }
    </cac:PayeeFinancialAccount>
  </cac:PaymentMeans>`
      : ''
  }
  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="EUR">${formatCentsDecimal(totals.totalVatCents)}</cbc:TaxAmount>
${taxSubtotalsXml}
  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="EUR">${formatCentsDecimal(totals.subtotalNetCents)}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="EUR">${formatCentsDecimal(totals.subtotalNetCents)}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="EUR">${formatCentsDecimal(totals.totalGrossCents)}</cbc:TaxInclusiveAmount>${
      totals.downPaymentDeductCents > 0
        ? `\n    <cbc:PrepaidAmount currencyID="EUR">${formatCentsDecimal(totals.downPaymentDeductCents)}</cbc:PrepaidAmount>`
        : ''
    }
    <cbc:PayableAmount currencyID="EUR">${formatCentsDecimal(totals.payableCents)}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
${linesXml}
</Invoice>
`;
}
