import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { siteCollections, siteRecords } from '../db/schema.ts';
import {
  calculateExpenseAmounts,
  EXPENSE_CATEGORIES,
  EXPENSE_CATEGORY_MAP,
  normalizeExpenseCategory,
  normalizePaymentMethod,
  sanitizeReceiptScanResult,
  type ReceiptScanExtraction,
} from '../lib/expensesAndEInvoice.ts';
import {
  buildEpcQrPayload,
  calculateInvoiceTotals,
  DOC_TYPE_META,
  getStatutoryTaxNotice,
  normalizeDocType,
  normalizeTaxRegime,
  type CompanyProfileData,
  type InvoiceDocType,
  type InvoiceLineItem,
  type InvoiceTaxRegime,
} from '../lib/invoicingEngine.ts';
import { parseNumericValue, roundMoney } from '../lib/accountingEngine.ts';
import {
  allocateNextDocumentNumber,
  appendJournalEntry,
  createStornoForJournalEntry,
  type JournalEntryDto,
} from './accountingCore.ts';
import {
  ensureCompanyCollectionsForSite,
  InvoicingConflictError,
  InvoicingValidationError,
} from './invoicingCore.ts';
import { resolveProviderKeyInfo } from './keyManager.ts';
import { writeAuditLog } from './rbac.ts';

const ALLOWED_RECEIPT_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
]);
const MAX_RECEIPT_BYTES = 10 * 1024 * 1024; // 10 MB

let portalTableReadyPromise: Promise<void> | null = null;

export function ensureInvoicePortalTable(): Promise<void> {
  if (!portalTableReadyPromise) {
    portalTableReadyPromise = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS invoice_portal_tokens (
          id SERIAL PRIMARY KEY,
          site_id INTEGER NOT NULL,
          record_id INTEGER NOT NULL,
          token_hash VARCHAR(64) NOT NULL UNIQUE,
          created_by_email VARCHAR(255) NOT NULL DEFAULT '',
          expires_at TIMESTAMPTZ NOT NULL,
          revoked_at TIMESTAMPTZ,
          view_count INTEGER NOT NULL DEFAULT 0,
          last_viewed_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await db.execute(sql`
        CREATE INDEX IF NOT EXISTS idx_invoice_portal_site_record
        ON invoice_portal_tokens (site_id, record_id)
      `);
    })().catch((err) => {
      portalTableReadyPromise = null;
      throw err;
    });
  }
  return portalTableReadyPromise;
}

export function hashPortalToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function isValidPortalTokenFormat(raw: string): boolean {
  return /^[A-Za-z0-9_-]{32,128}$/.test(raw);
}

function parseLineItems(raw: unknown): InvoiceLineItem[] {
  let list: unknown = raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      list = JSON.parse(raw);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((item): item is Record<string, unknown> =>
      Boolean(item && typeof item === 'object' && !Array.isArray(item))
    )
    .slice(0, 100)
    .map((obj, idx) => ({
      id: String(obj.id ?? `pos-${idx + 1}`).slice(0, 60),
      description: String(obj.description ?? '').trim().slice(0, 400),
      quantity: parseNumericValue(obj.quantity ?? 1),
      unit: String(obj.unit ?? 'Stk.').trim().slice(0, 30) || 'Stk.',
      unitPriceNet: parseNumericValue(obj.unitPriceNet ?? obj.unit_price_net ?? 0),
      vatRate: parseNumericValue(obj.vatRate ?? obj.vat_rate ?? 20),
      discountPercent: parseNumericValue(
        obj.discountPercent ?? obj.discount_percent ?? 0
      ),
    }));
}

async function loadSiteCompanyProfile(siteId: number): Promise<CompanyProfileData> {
  const [col] = await db
    .select()
    .from(siteCollections)
    .where(
      and(
        eq(siteCollections.siteId, siteId),
        eq(siteCollections.name, 'firma_profil')
      )
    );
  if (!col) return { companyName: '' };
  const rows = await db
    .select()
    .from(siteRecords)
    .where(
      and(
        eq(siteRecords.siteId, siteId),
        eq(siteRecords.collectionId, col.id)
      )
    )
    .limit(1);
  const d = (rows[0]?.dataJson ?? {}) as Record<string, unknown>;
  return {
    companyName: String(d.company_name ?? '').trim(),
    legalForm: String(d.legal_form ?? '').trim(),
    street: String(d.street ?? '').trim(),
    zipCity: String(d.zip_city ?? '').trim(),
    country: String(d.country ?? 'Österreich').trim(),
    uidNumber: String(d.uid_number ?? '').trim(),
    taxNumber: String(d.tax_number ?? '').trim(),
    iban: String(d.iban ?? '').trim(),
    bic: String(d.bic ?? '').trim(),
    bankName: String(d.bank_name ?? '').trim(),
    email: String(d.email ?? '').trim(),
    phone: String(d.phone ?? '').trim(),
    kleinunternehmer: Boolean(d.kleinunternehmer),
    defaultPaymentDays: parseNumericValue(d.default_payment_days ?? 14) || 14,
    footerNote: String(d.footer_note ?? '').trim(),
  };
}

/**
 * Books a new business expense (Ausgabe / Eingangsbeleg):
 * - Server-recomputed net, Vorsteuer & deductible share
 * - Atomic gapless EA-YYYY-XXXX document number
 * - Standardized Minus entry in `buchungs_journal`
 * - Immutable record in `ausgaben` collection + Audit Log
 */
export async function createBookedExpense(params: {
  siteId: number;
  vendor: string;
  expenseDate?: string;
  category?: string;
  grossAmount: number;
  vatRate?: number;
  deductiblePercent?: number;
  paymentMethod?: string;
  receiptNumber?: string;
  description?: string;
  attachmentUrl?: string;
  aiExtracted?: boolean;
  actorUid: string;
  actorEmail: string;
}): Promise<{
  record: typeof siteRecords.$inferSelect;
  docNumber: string;
  journalEntry: JournalEntryDto;
}> {
  const vendor = String(params.vendor ?? '').trim().slice(0, 160);
  if (!vendor) {
    throw new InvoicingValidationError(
      'Lieferant / Aussteller darf nicht leer sein.'
    );
  }
  const grossNum = parseNumericValue(params.grossAmount);
  if (!Number.isFinite(grossNum) || grossNum <= 0) {
    throw new InvoicingValidationError(
      'Bruttobetrag muss größer als 0,00 € sein.'
    );
  }

  await ensureCompanyCollectionsForSite(params.siteId);
  const [ausgabenCol] = await db
    .select()
    .from(siteCollections)
    .where(
      and(
        eq(siteCollections.siteId, params.siteId),
        eq(siteCollections.name, 'ausgaben')
      )
    );
  if (!ausgabenCol) {
    throw new InvoicingValidationError(
      'Collection „ausgaben“ konnte nicht initialisiert werden.'
    );
  }

  const company = await loadSiteCompanyProfile(params.siteId);
  const category = normalizeExpenseCategory(params.category);
  const catMeta = EXPENSE_CATEGORY_MAP.get(category);
  const paymentMethod = normalizePaymentMethod(params.paymentMethod);

  const rawDate = String(params.expenseDate ?? '').trim();
  const expenseDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
    ? rawDate
    : new Date().toISOString().slice(0, 10);
  const fiscalYear = Number(expenseDate.slice(0, 4)) || new Date().getFullYear();

  const vatRate =
    params.vatRate !== undefined
      ? parseNumericValue(params.vatRate)
      : (catMeta?.defaultVatRate ?? 20);
  const deductiblePercent =
    params.deductiblePercent !== undefined
      ? parseNumericValue(params.deductiblePercent)
      : (catMeta?.defaultDeductiblePercent ?? 100);

  const calc = calculateExpenseAmounts({
    grossAmountEur: grossNum,
    vatRate,
    deductiblePercent,
    kleinunternehmer: Boolean(company.kleinunternehmer),
  });

  const seq = await allocateNextDocumentNumber({
    siteId: params.siteId,
    docType: 'EA',
    fiscalYear,
  });

  const cleanReceiptNo =
    String(params.receiptNumber ?? '').trim().slice(0, 80) || seq.docNumber;
  const cleanDescription =
    String(params.description ?? '').trim().slice(0, 400) ||
    `${vendor} · ${catMeta?.label ?? 'Betriebsausgabe'}`;

  let safeAttachmentUrl = '';
  const rawAtt = String(params.attachmentUrl ?? '').trim().slice(0, 600);
  if (rawAtt) {
    const internalPattern = new RegExp(
      `^/api/sites/${params.siteId}/assets/[a-zA-Z0-9_-]+$`
    );
    if (internalPattern.test(rawAtt)) {
      safeAttachmentUrl = rawAtt;
    }
  }

  const journalNetCents = Math.max(
    0,
    calc.grossCents - calc.effectiveVorsteuerCents
  );

  const journalEntry = await appendJournalEntry(
    params.siteId,
    {
      moduleSlug: 'unternehmen',
      moduleName: 'Unternehmen / EPU',
      domain: 'unternehmen',
      sourceCollection: 'ausgaben',
      sourceRecordId: null,
      entryType: 'normal',
      stornoOfId: null,
      direction: 'minus',
      grossCents: calc.grossCents,
      netCents: journalNetCents,
      vatCents: calc.effectiveVorsteuerCents,
      signedCents: -calc.grossCents,
      vatRate: company.kleinunternehmer ? 0 : calc.vatRate,
      currency: 'EUR',
      bookingDate: expenseDate,
      docNumber: seq.docNumber,
      description: `${vendor} (${cleanReceiptNo}) · ${cleanDescription}`,
      category: catMeta?.label ?? category,
      taxCode: company.kleinunternehmer
        ? 'kleinunternehmer'
        : `vst_${calc.vatRate}`,
      ruleVersion: 'AT-2026.1',
      calcTrace: [
        {
          ruleId: 'e1a_deductible_net',
          label: `${catMeta?.e1aKennzahl ?? 'KZ 9230'} · Absetzbar ${calc.deductiblePercent}%`,
          op: 'percent',
          targetField: 'deductible_net',
          result: roundMoney(calc.deductibleNetCents / 100, 2),
        },
      ],
    },
    params.actorEmail
  );

  const [record] = await db
    .insert(siteRecords)
    .values({
      siteId: params.siteId,
      collectionId: ausgabenCol.id,
      dataJson: {
        receipt_number: cleanReceiptNo,
        vendor,
        expense_date: expenseDate,
        category,
        gross_amount: roundMoney(calc.grossCents / 100, 2),
        vat_rate: calc.vatRate,
        net_amount: roundMoney(calc.netCents / 100, 2),
        vat_amount: roundMoney(calc.effectiveVorsteuerCents / 100, 2),
        deductible_percent: calc.deductiblePercent,
        payment_method: paymentMethod,
        status: 'gebucht',
        description: cleanDescription,
        attachment_url: safeAttachmentUrl,
        journal_entry_id: journalEntry.id,
        ai_extracted: Boolean(params.aiExtracted),
        ea_doc_number: seq.docNumber,
      },
    })
    .returning();

  await writeAuditLog({
    siteId: params.siteId,
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
    action: 'invoicing.expense.create',
    targetType: 'siteRecord',
    targetId: String(record.id),
    beforeSummary: null,
    afterSummary: {
      docNumber: seq.docNumber,
      vendor,
      category,
      grossEur: roundMoney(calc.grossCents / 100, 2),
      vorsteuerEur: roundMoney(calc.effectiveVorsteuerCents / 100, 2),
      journalEntryId: journalEntry.id,
      aiExtracted: Boolean(params.aiExtracted),
    },
  });

  return { record, docNumber: seq.docNumber, journalEntry };
}

/**
 * BAO-compliant expense Storno:
 * Reverses the journal entry (cashflow + Vorsteuer), inserts immutable storno record, marks original `storniert`.
 */
export async function stornoBookedExpense(params: {
  siteId: number;
  recordId: number;
  reason?: string;
  actorUid: string;
  actorEmail: string;
}): Promise<{
  originalRecord: typeof siteRecords.$inferSelect;
  stornoRecord: typeof siteRecords.$inferSelect;
  stornoDocNumber: string;
  stornoJournalEntry: JournalEntryDto | null;
}> {
  const [ausgabenCol] = await db
    .select()
    .from(siteCollections)
    .where(
      and(
        eq(siteCollections.siteId, params.siteId),
        eq(siteCollections.name, 'ausgaben')
      )
    );
  if (!ausgabenCol) {
    throw new InvoicingValidationError('Collection „ausgaben“ nicht gefunden.');
  }

  const [record] = await db
    .select()
    .from(siteRecords)
    .where(
      and(
        eq(siteRecords.id, params.recordId),
        eq(siteRecords.siteId, params.siteId),
        eq(siteRecords.collectionId, ausgabenCol.id)
      )
    );
  if (!record) {
    throw new InvoicingValidationError('Ausgaben-Beleg nicht gefunden.');
  }

  const data = (record.dataJson ?? {}) as Record<string, unknown>;
  const currentStatus = String(data.status ?? '').trim().toLowerCase();
  if (currentStatus !== 'gebucht') {
    throw new InvoicingConflictError(
      `Ausgaben-Beleg im Status „${currentStatus}“ kann nicht storniert werden.`
    );
  }

  const cleanReason =
    String(params.reason ?? '').trim().slice(0, 240) ||
    'BAO-Storno Eingangsbeleg';
  const origDocNo = String(
    data.ea_doc_number ?? data.receipt_number ?? `#${record.id}`
  );
  const journalEntryId = Number(data.journal_entry_id ?? 0);

  let stornoJournalEntry: JournalEntryDto | null = null;
  let stornoDocNumber: string;

  if (Number.isInteger(journalEntryId) && journalEntryId > 0) {
    stornoJournalEntry = await createStornoForJournalEntry({
      siteId: params.siteId,
      entryId: journalEntryId,
      reason: `${origDocNo}: ${cleanReason}`,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
    });
    stornoDocNumber = stornoJournalEntry.docNumber;
  } else {
    const seq = await allocateNextDocumentNumber({
      siteId: params.siteId,
      docType: 'ST',
    });
    stornoDocNumber = seq.docNumber;
  }

  const today = new Date().toISOString().slice(0, 10);
  const negateVal = (v: unknown) => -Math.abs(parseNumericValue(v));

  const [stornoRecord] = await db
    .insert(siteRecords)
    .values({
      siteId: params.siteId,
      collectionId: ausgabenCol.id,
      dataJson: {
        ...data,
        receipt_number: stornoDocNumber,
        ea_doc_number: stornoDocNumber,
        expense_date: today,
        status: 'storno',
        gross_amount: negateVal(data.gross_amount),
        net_amount: negateVal(data.net_amount),
        vat_amount: negateVal(data.vat_amount),
        storno_of_record_id: record.id,
        storno_doc_number: origDocNo,
        journal_entry_id: stornoJournalEntry?.id ?? null,
        description: `Storno zu ${origDocNo} (${String(data.vendor ?? '')}). Grund: ${cleanReason}`,
      },
    })
    .returning();

  const [originalRecord] = await db
    .update(siteRecords)
    .set({
      dataJson: {
        ...data,
        status: 'storniert',
        storno_doc_number: stornoDocNumber,
      },
      updatedAt: new Date(),
    })
    .where(and(eq(siteRecords.id, record.id), eq(siteRecords.siteId, params.siteId)))
    .returning();

  await writeAuditLog({
    siteId: params.siteId,
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
    action: 'invoicing.expense.storno',
    targetType: 'siteRecord',
    targetId: String(stornoRecord.id),
    beforeSummary: { originalRecordId: record.id, origDocNo, status: currentStatus },
    afterSummary: {
      stornoRecordId: stornoRecord.id,
      stornoDocNumber,
      stornoJournalEntryId: stornoJournalEntry?.id ?? null,
    },
  });

  return {
    originalRecord,
    stornoRecord,
    stornoDocNumber,
    stornoJournalEntry,
  };
}

/**
 * Multimodal Gemini AI Receipt Scanner (`gemini-helium` via Interactions API).
 * Reads API key exclusively server-side (`resolveProviderKeyInfo('gemini', ...)` / `process.env.GEMINI_API_KEY`).
 * Never fabricates results if Gemini fails or no key is configured.
 */
export async function scanReceiptWithGemini(params: {
  siteId: number;
  userId: number;
  fileName: string;
  mimeType: string;
  dataBase64: string;
}): Promise<ReceiptScanExtraction> {
  const mimeType = String(params.mimeType ?? '').trim().toLowerCase();
  if (!ALLOWED_RECEIPT_MIMES.has(mimeType)) {
    throw new InvoicingValidationError(
      'Nicht unterstütztes Belegformat. Erlaubt sind JPG, PNG, WebP und PDF.'
    );
  }

  let rawBase64 = String(params.dataBase64 ?? '').trim();
  const dataUriPrefix = rawBase64.match(/^data:[^;]+;base64,(.+)$/i);
  if (dataUriPrefix) {
    rawBase64 = dataUriPrefix[1];
  }
  rawBase64 = rawBase64.replace(/\s+/g, '');
  if (!rawBase64 || !/^[A-Za-z0-9+/=]+$/.test(rawBase64)) {
    throw new InvoicingValidationError('Ungültige Base64-Belegdaten.');
  }
  const approxBytes = Math.floor((rawBase64.length * 3) / 4);
  if (approxBytes > MAX_RECEIPT_BYTES) {
    throw new InvoicingValidationError(
      'Belegdatei überschreitet das Maximum von 10 MB.'
    );
  }

  const keyInfo = await resolveProviderKeyInfo(
    'gemini',
    params.siteId,
    params.userId
  );
  const apiKey = keyInfo.apiKey || process.env.GEMINI_API_KEY || '';
  if (!apiKey.trim()) {
    throw new InvoicingValidationError(
      'Kein Gemini API-Schlüssel konfiguriert. Bitte hinterlege GEMINI_API_KEY in den Secrets oder erfasse den Beleg manuell.'
    );
  }

  const ai = new GoogleGenAI({
    apiKey: apiKey.trim(),
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });

  const allowedCategories = EXPENSE_CATEGORIES.map((c) => c.id);
  const isPdf = mimeType === 'application/pdf';

  const mediaBlock = isPdf
    ? {
        type: 'document' as const,
        mime_type: 'application/pdf' as const,
        data: rawBase64,
      }
    : {
        type: 'image' as const,
        mime_type: mimeType as 'image/jpeg' | 'image/png' | 'image/webp',
        data: rawBase64,
      };

  const interaction = await ai.interactions.create({
    model: 'gemini-helium',
    store: false,
    generation_config: { thinking_level: 'low' },
    system_instruction:
      'Du bist ein österreichischer Buchhaltungs-Extraktor für Eingangsrechnungen und Kassenbons. Extrahiere alle Daten exakt vom Beleg ohne zu raten. Antworte ausschließlich mit dem vorgegebenen JSON-Schema.',
    input: [
      mediaBlock,
      {
        type: 'text',
        text: `Analysiere diesen Beleg (Dateiname: ${String(params.fileName || 'beleg').slice(0, 120)}) und extrahiere Lieferant, Belegdatum (YYYY-MM-DD), Rechnungs-/Belegnummer, Gesamt-Bruttobetrag in EUR, überwiegenden österreichischen USt-Satz (20, 13, 10 oder 0), passende E1a-Kategorie (${allowedCategories.join(', ')}), Zahlungsart (ueberweisung, karte, bar, sepa) und eine kurze Beschreibung.`,
      },
    ],
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: {
        type: 'object',
        properties: {
          vendor: {
            type: 'string',
            description: 'Name des Lieferanten oder Händlers',
          },
          expenseDate: {
            type: 'string',
            description: 'Belegdatum im Format YYYY-MM-DD',
          },
          receiptNumber: {
            type: 'string',
            description: 'Rechnungs- oder Belegnummer (leer wenn nicht vorhanden)',
          },
          grossAmount: {
            type: 'number',
            description: 'Gesamt-Bruttobetrag in EUR als Dezimalzahl',
          },
          vatRate: {
            type: 'number',
            description: 'USt-Satz in Prozent: 20, 13, 10 oder 0',
          },
          category: {
            type: 'string',
            enum: allowedCategories,
            description: 'Passende österreichische Betriebsausgaben-Kategorie',
          },
          paymentMethod: {
            type: 'string',
            enum: ['ueberweisung', 'karte', 'bar', 'sepa'],
            description: 'Erkannte Zahlungsart',
          },
          description: {
            type: 'string',
            description: 'Kurze sachliche Beschreibung des Einkaufs',
          },
          confidence: {
            type: 'number',
            description: 'Erkennungssicherheit zwischen 0 und 1',
          },
          notes: {
            type: 'string',
            description: 'Hinweise z. B. zu gemischten USt-Sätzen oder Bewirtung',
          },
        },
        required: [
          'vendor',
          'expenseDate',
          'grossAmount',
          'vatRate',
          'category',
          'description',
        ],
      },
    },
  });

  const text = interaction.output_text?.trim();
  if (!text) {
    throw new InvoicingValidationError(
      'KI-Belegscan lieferte keine strukturierte Antwort. Bitte Beleg manuell prüfen.'
    );
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new InvoicingValidationError(
      'KI-Antwort konnte nicht als JSON gelesen werden.'
    );
  }

  return sanitizeReceiptScanResult(parsed);
}

/**
 * Generates a secure cryptographically random Customer Portal share link for a finalized invoice.
 * Stores ONLY the SHA-256 hash in `invoice_portal_tokens`.
 */
export async function createInvoicePortalLink(params: {
  siteId: number;
  recordId: number;
  expiresInDays?: number;
  actorUid: string;
  actorEmail: string;
}): Promise<{
  token: string;
  portalPath: string;
  expiresAt: string;
}> {
  await ensureInvoicePortalTable();

  const [rechnungenCol] = await db
    .select()
    .from(siteCollections)
    .where(
      and(
        eq(siteCollections.siteId, params.siteId),
        eq(siteCollections.name, 'rechnungen')
      )
    );
  if (!rechnungenCol) {
    throw new InvoicingValidationError('Collection „rechnungen“ nicht gefunden.');
  }

  const [record] = await db
    .select()
    .from(siteRecords)
    .where(
      and(
        eq(siteRecords.id, params.recordId),
        eq(siteRecords.siteId, params.siteId),
        eq(siteRecords.collectionId, rechnungenCol.id)
      )
    );
  if (!record) {
    throw new InvoicingValidationError('Beleg wurde nicht gefunden.');
  }

  const data = (record.dataJson ?? {}) as Record<string, unknown>;
  const status = String(data.status ?? 'entwurf').trim().toLowerCase();
  if (status === 'entwurf') {
    throw new InvoicingConflictError(
      'Entwürfe können nicht im Kundenportal geteilt werden. Bitte Beleg zuerst finalisieren.'
    );
  }

  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashPortalToken(rawToken);
  const days = Math.max(1, Math.min(365, Math.floor(params.expiresInDays ?? 90)));
  const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);

  await db.execute(sql`
    INSERT INTO invoice_portal_tokens (site_id, record_id, token_hash, created_by_email, expires_at)
    VALUES (${params.siteId}, ${record.id}, ${tokenHash}, ${params.actorEmail}, ${expiresAt})
  `);

  await writeAuditLog({
    siteId: params.siteId,
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
    action: 'invoicing.portal_link.create',
    targetType: 'siteRecord',
    targetId: String(record.id),
    beforeSummary: null,
    afterSummary: {
      docNumber: String(data.doc_number ?? ''),
      expiresAt: expiresAt.toISOString(),
    },
  });

  return {
    token: rawToken,
    portalPath: `/portal/invoice/${rawToken}`,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function revokeInvoicePortalLinks(params: {
  siteId: number;
  recordId: number;
  actorUid: string;
  actorEmail: string;
}): Promise<{ revokedCount: number }> {
  await ensureInvoicePortalTable();
  const res = await db.execute(sql`
    UPDATE invoice_portal_tokens
    SET revoked_at = NOW()
    WHERE site_id = ${params.siteId}
      AND record_id = ${params.recordId}
      AND revoked_at IS NULL
    RETURNING id
  `);
  const revokedCount = Array.isArray((res as any)?.rows)
    ? (res as any).rows.length
    : 0;

  await writeAuditLog({
    siteId: params.siteId,
    actorUid: params.actorUid,
    actorEmail: params.actorEmail,
    action: 'invoicing.portal_link.revoke',
    targetType: 'siteRecord',
    targetId: String(params.recordId),
    beforeSummary: null,
    afterSummary: { revokedCount },
  });

  return { revokedCount };
}

export interface PublicInvoicePortalDto {
  docNumber: string;
  docType: InvoiceDocType;
  docTypeLabel: string;
  status: string;
  taxRegime: InvoiceTaxRegime;
  statutoryTaxNotice: string;
  issueDate: string;
  dueDate: string;
  servicePeriod: string;
  paidAt: string;
  stornoDocNumber: string;
  company: {
    companyName: string;
    legalForm: string;
    street: string;
    zipCity: string;
    country: string;
    uidNumber: string;
    taxNumber: string;
    iban: string;
    bic: string;
    bankName: string;
    email: string;
    phone: string;
    footerNote: string;
  };
  customer: {
    name: string;
    address: string;
    uid: string;
  };
  items: InvoiceLineItem[];
  downPaymentDeductEur: number;
  skontoPercent: number;
  skontoDays: number;
  notes: string;
  epcQrPayload: string | null;
  stripeCheckoutUrl: string | null;
  expiresAt: string;
}

/**
 * Resolves a public customer invoice portal token strictly via SHA-256 hash lookup.
 * Returns null if token is invalid, revoked, expired, or record no longer exists.
 * Exposes ONLY safe public invoice fields (zero internal IDs, zero admin emails).
 */
export async function resolvePublicInvoicePortalByToken(
  rawToken: string
): Promise<PublicInvoicePortalDto | null> {
  const token = String(rawToken ?? '').trim();
  if (!isValidPortalTokenFormat(token)) {
    return null;
  }

  await ensureInvoicePortalTable();
  const tokenHash = hashPortalToken(token);

  const tokenRowsRes = await db.execute(sql`
    SELECT id, site_id, record_id, expires_at
    FROM invoice_portal_tokens
    WHERE token_hash = ${tokenHash}
      AND revoked_at IS NULL
      AND expires_at > NOW()
    LIMIT 1
  `);
  const tokenRow = (tokenRowsRes as any)?.rows?.[0];
  if (!tokenRow) {
    return null;
  }

  const siteId = Number(tokenRow.site_id);
  const recordId = Number(tokenRow.record_id);

  const [rechnungenCol] = await db
    .select()
    .from(siteCollections)
    .where(
      and(
        eq(siteCollections.siteId, siteId),
        eq(siteCollections.name, 'rechnungen')
      )
    );
  if (!rechnungenCol) return null;

  const [record] = await db
    .select()
    .from(siteRecords)
    .where(
      and(
        eq(siteRecords.id, recordId),
        eq(siteRecords.siteId, siteId),
        eq(siteRecords.collectionId, rechnungenCol.id)
      )
    );
  if (!record) return null;

  await db.execute(sql`
    UPDATE invoice_portal_tokens
    SET view_count = view_count + 1, last_viewed_at = NOW()
    WHERE id = ${Number(tokenRow.id)}
  `);

  const data = (record.dataJson ?? {}) as Record<string, unknown>;
  const docType = normalizeDocType(data.doc_type);
  const taxRegime = normalizeTaxRegime(data.tax_regime);
  const items = parseLineItems(data.items_json);
  const downPaymentDeductEur = parseNumericValue(data.down_payment_deduct ?? 0);
  const skontoPercent = parseNumericValue(data.skonto_percent ?? 0);
  const skontoDays = parseNumericValue(data.skonto_days ?? 0);
  const totals = calculateInvoiceTotals({
    items,
    taxRegime,
    downPaymentDeductEur,
    skontoPercent,
    skontoDays,
  });

  const company = await loadSiteCompanyProfile(siteId);
  const docNumber = String(data.doc_number ?? '').trim();
  const status = String(data.status ?? 'finalisiert').trim().toLowerCase();

  const epcQrPayload =
    docType !== 'angebot' &&
    docType !== 'gutschrift' &&
    docType !== 'storno' &&
    status !== 'storniert' &&
    status !== 'bezahlt'
      ? buildEpcQrPayload({
          recipientName: company.companyName || 'Mein Unternehmen',
          iban: company.iban ?? '',
          bic: company.bic ?? '',
          amountCents: totals.payableCents,
          remittanceText: docNumber || 'Rechnung',
        })
      : null;

  let stripeCheckoutUrl: string | null = null;
  const rawStripeUrl = String(data.stripe_checkout_url ?? '').trim();
  if (rawStripeUrl && status === 'finalisiert') {
    try {
      const parsed = new URL(rawStripeUrl);
      if (parsed.protocol === 'https:') {
        stripeCheckoutUrl = parsed.toString();
      }
    } catch {
      stripeCheckoutUrl = null;
    }
  }

  return {
    docNumber,
    docType,
    docTypeLabel: DOC_TYPE_META[docType]?.label ?? 'Rechnung',
    status,
    taxRegime,
    statutoryTaxNotice: getStatutoryTaxNotice(taxRegime),
    issueDate: String(data.issue_date ?? ''),
    dueDate: String(data.due_date ?? ''),
    servicePeriod: String(data.service_period ?? ''),
    paidAt: String(data.paid_at ?? ''),
    stornoDocNumber: String(data.storno_doc_number ?? ''),
    company: {
      companyName: company.companyName || 'Mein Unternehmen',
      legalForm: company.legalForm ?? '',
      street: company.street ?? '',
      zipCity: company.zipCity ?? '',
      country: company.country ?? 'Österreich',
      uidNumber: company.uidNumber ?? '',
      taxNumber: company.taxNumber ?? '',
      iban: company.iban ?? '',
      bic: company.bic ?? '',
      bankName: company.bankName ?? '',
      email: company.email ?? '',
      phone: company.phone ?? '',
      footerNote: company.footerNote ?? '',
    },
    customer: {
      name: String(data.customer_name ?? ''),
      address: String(data.customer_address ?? ''),
      uid: String(data.customer_uid ?? ''),
    },
    items,
    downPaymentDeductEur,
    skontoPercent,
    skontoDays,
    notes: String(data.notes ?? ''),
    epcQrPayload,
    stripeCheckoutUrl,
    expiresAt: new Date(tokenRow.expires_at).toISOString(),
  };
}
