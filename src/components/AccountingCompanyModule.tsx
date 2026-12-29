import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  Link2,
  Lock,
  Package,
  Pencil,
  Plus,
  Printer,
  Receipt,
  RotateCcw,
  Save,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {
  api,
  type ModuleDto,
  type RecordDto,
  type SiteBundleDto,
  type StripeCheckoutResponseDto,
} from '../lib/api.ts';
import {
  buildCompanyModuleExportBundle,
  calculateInvoiceTotals,
  DOC_TYPE_META,
  normalizeDocType,
  normalizeTaxRegime,
  TAX_REGIME_LABELS,
  validateUstgInvoiceCompliance,
  type CompanyProfileData,
  type InvoiceDocType,
  type InvoiceLineItem,
  type InvoiceTaxRegime,
} from '../lib/invoicingEngine.ts';
import {
  buildEbInterfaceXml,
  buildUblEn16931Xml,
} from '../lib/expensesAndEInvoice.ts';
import { parseNumericValue, roundMoney } from '../lib/accountingEngine.ts';
import { InvoicePrintModal } from './InvoicePrintModal.tsx';
import { CompanyExpensesPanel } from './CompanyExpensesPanel.tsx';

interface AccountingCompanyModuleProps {
  bundle: SiteBundleDto;
  activeModule: ModuleDto;
  isSuperAdmin: boolean;
  canWrite: boolean;
  getToken: () => Promise<string | null>;
  onCreateRecord: (
    collectionId: number,
    dataJson: Record<string, unknown>
  ) => Promise<void>;
  onUpdateRecord: (
    recordId: number,
    dataJson: Record<string, unknown>
  ) => Promise<void>;
  onDeleteRecord: (recordId: number) => Promise<void>;
  onCreateStripeCheckout?: (params: {
    moduleId: number;
    recordId: number;
  }) => Promise<StripeCheckoutResponseDto>;
  onRecordsChanged: () => Promise<void>;
}

type CompanySubTab = 'documents' | 'expenses' | 'customers' | 'articles' | 'company';

function formatEur(eur: number): string {
  return new Intl.NumberFormat('de-AT', {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number.isFinite(eur) ? eur : 0);
}

function formatEurCents(cents: number): string {
  return formatEur((Number(cents) || 0) / 100);
}

function addDaysIso(isoDate: string, days: number): string {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(isoDate)
    ? new Date(`${isoDate}T00:00:00Z`)
    : new Date();
  base.setUTCDate(base.getUTCDate() + Math.max(0, days));
  return base.toISOString().slice(0, 10);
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
    .filter((i): i is Record<string, unknown> => Boolean(i && typeof i === 'object'))
    .map((obj, idx) => ({
      id: String(obj.id ?? `pos-${idx + 1}`),
      description: String(obj.description ?? ''),
      quantity: parseNumericValue(obj.quantity ?? 1),
      unit: String(obj.unit ?? 'Stk.'),
      unitPriceNet: parseNumericValue(obj.unitPriceNet ?? obj.unit_price_net ?? 0),
      vatRate: parseNumericValue(obj.vatRate ?? obj.vat_rate ?? 20),
      discountPercent: parseNumericValue(obj.discountPercent ?? 0),
    }));
}

const STATUS_LABELS: Record<string, string> = {
  entwurf: 'Entwurf',
  finalisiert: 'Finalisiert (Offen)',
  bezahlt: 'Bezahlt',
  storniert: 'Storniert',
  storno: 'Stornorechnung',
};

export function AccountingCompanyModule({
  bundle,
  activeModule,
  isSuperAdmin,
  canWrite,
  getToken,
  onCreateRecord,
  onUpdateRecord,
  onDeleteRecord,
  onCreateStripeCheckout,
  onRecordsChanged,
}: AccountingCompanyModuleProps) {
  const [activeTab, setActiveTab] = useState<CompanySubTab>('documents');
  const [ensuringCols, setEnsuringCols] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Locate the 5 company collections
  const colFirma = useMemo(
    () => bundle.collections.find((c) => c.name === 'firma_profil') ?? null,
    [bundle.collections]
  );
  const colKunden = useMemo(
    () => bundle.collections.find((c) => c.name === 'kunden') ?? null,
    [bundle.collections]
  );
  const colArtikel = useMemo(
    () => bundle.collections.find((c) => c.name === 'artikel') ?? null,
    [bundle.collections]
  );
  const colRechnungen = useMemo(
    () => bundle.collections.find((c) => c.name === 'rechnungen') ?? null,
    [bundle.collections]
  );
  const colAusgaben = useMemo(
    () => bundle.collections.find((c) => c.name === 'ausgaben') ?? null,
    [bundle.collections]
  );

  const missingAnyCol =
    !colFirma || !colKunden || !colArtikel || !colRechnungen || !colAusgaben;

  useEffect(() => {
    if (!missingAnyCol || !canWrite || ensuringCols) return;
    let active = true;
    setEnsuringCols(true);
    (async () => {
      try {
        const tok = await getToken();
        if (!tok) return;
        await api.ensureCompanyCollections(tok, bundle.site.id);
        if (active) await onRecordsChanged();
      } catch (err: any) {
        if (active) {
          setError(err?.message || 'Tabellen konnten nicht angelegt werden.');
        }
      } finally {
        if (active) setEnsuringCols(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [missingAnyCol, canWrite, ensuringCols, getToken, bundle.site.id, onRecordsChanged]);

  // Records per collection
  const firmaRecord = useMemo(
    () =>
      colFirma
        ? bundle.records.find((r) => r.collectionId === colFirma.id) ?? null
        : null,
    [bundle.records, colFirma]
  );
  const customerRecords = useMemo(
    () =>
      colKunden
        ? bundle.records.filter((r) => r.collectionId === colKunden.id)
        : [],
    [bundle.records, colKunden]
  );
  const articleRecords = useMemo(
    () =>
      colArtikel
        ? bundle.records.filter((r) => r.collectionId === colArtikel.id)
        : [],
    [bundle.records, colArtikel]
  );
  const invoiceRecords = useMemo(
    () =>
      colRechnungen
        ? bundle.records
            .filter((r) => r.collectionId === colRechnungen.id)
            .sort((a, b) => b.id - a.id)
        : [],
    [bundle.records, colRechnungen]
  );
  const expenseRecords = useMemo(
    () =>
      colAusgaben
        ? bundle.records
            .filter((r) => r.collectionId === colAusgaben.id)
            .sort((a, b) => b.id - a.id)
        : [],
    [bundle.records, colAusgaben]
  );

  const companyProfile: CompanyProfileData = useMemo(() => {
    const d = (firmaRecord?.dataJson ?? {}) as Record<string, unknown>;
    return {
      companyName: String(d.company_name ?? bundle.site.name ?? '').trim(),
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
  }, [firmaRecord, bundle.site.name]);

  // Summary metrics across documents
  const docMetrics = useMemo(() => {
    let openCents = 0;
    let paidCents = 0;
    let draftCount = 0;
    for (const r of invoiceRecords) {
      const d = (r.dataJson ?? {}) as Record<string, unknown>;
      const status = String(d.status ?? 'entwurf');
      const docType = normalizeDocType(d.doc_type);
      const payableCents = Math.round(
        parseNumericValue(d.payable_total ?? d.gross_total ?? 0) * 100
      );
      if (status === 'entwurf') draftCount += 1;
      if (docType === 'angebot' || docType === 'storno') continue;
      if (status === 'finalisiert') openCents += payableCents;
      if (status === 'bezahlt') paidCents += payableCents;
    }
    return { openCents, paidCents, draftCount };
  }, [invoiceRecords]);

  // Document filter & actions state
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [printRecord, setPrintRecord] = useState<RecordDto | null>(null);
  const [actionBusyId, setActionBusyId] = useState<number | null>(null);
  const [sharedPortalBanner, setSharedPortalBanner] = useState<{
    recordId: number;
    docNumber: string;
    url: string;
    expiresAt: string;
  } | null>(null);
  const [copiedPortal, setCopiedPortal] = useState(false);

  // Document Composer state
  const [composerOpen, setComposerOpen] = useState(false);
  const [editingDocId, setEditingDocId] = useState<number | null>(null);
  const [docType, setDocType] = useState<InvoiceDocType>('rechnung');
  const [taxRegime, setTaxRegime] = useState<InvoiceTaxRegime>('standard');
  const [customerId, setCustomerId] = useState<string>('');
  const [customerName, setCustomerName] = useState('');
  const [customerAddress, setCustomerAddress] = useState('');
  const [customerUid, setCustomerUid] = useState('');
  const [issueDate, setIssueDate] = useState(() =>
    new Date().toISOString().slice(0, 10)
  );
  const [dueDate, setDueDate] = useState(() =>
    addDaysIso(new Date().toISOString().slice(0, 10), 14)
  );
  const [servicePeriod, setServicePeriod] = useState(() =>
    new Date().toISOString().slice(0, 7)
  );
  const [skontoPercent, setSkontoPercent] = useState('0');
  const [skontoDays, setSkontoDays] = useState('7');
  const [downPaymentDeduct, setDownPaymentDeduct] = useState('0');
  const [docNotes, setDocNotes] = useState('');
  const [lineItems, setLineItems] = useState<InvoiceLineItem[]>([
    {
      id: 'pos-1',
      description: '',
      quantity: 1,
      unit: 'Stk.',
      unitPriceNet: 0,
      vatRate: 20,
      discountPercent: 0,
    },
  ]);
  const [docSaving, setDocSaving] = useState(false);

  // Live totals & § 11 UStG check inside composer
  const composerTotals = useMemo(
    () =>
      calculateInvoiceTotals({
        items: lineItems,
        taxRegime,
        skontoPercent: parseNumericValue(skontoPercent),
        skontoDays: parseNumericValue(skontoDays),
        downPaymentDeductEur: parseNumericValue(downPaymentDeduct),
      }),
    [lineItems, taxRegime, skontoPercent, skontoDays, downPaymentDeduct]
  );

  const composerCompliance = useMemo(
    () =>
      validateUstgInvoiceCompliance({
        docType,
        taxRegime,
        issueDate,
        servicePeriod,
        company: companyProfile,
        customerName,
        customerAddress,
        customerUid,
        totals: composerTotals,
        taxConfig: activeModule.stateJson?.accountingConfig?.taxConfig,
      }),
    [
      docType,
      taxRegime,
      issueDate,
      servicePeriod,
      companyProfile,
      customerName,
      customerAddress,
      customerUid,
      composerTotals,
      activeModule.stateJson?.accountingConfig?.taxConfig,
    ]
  );

  const openNewDocument = (defaultType: InvoiceDocType = 'rechnung') => {
    const today = new Date().toISOString().slice(0, 10);
    setEditingDocId(null);
    setDocType(defaultType);
    setTaxRegime(companyProfile.kleinunternehmer ? 'kleinunternehmer' : 'standard');
    setCustomerId('');
    setCustomerName('');
    setCustomerAddress('');
    setCustomerUid('');
    setIssueDate(today);
    setDueDate(addDaysIso(today, companyProfile.defaultPaymentDays || 14));
    setServicePeriod(today.slice(0, 7));
    setSkontoPercent('0');
    setSkontoDays('7');
    setDownPaymentDeduct('0');
    setDocNotes('');
    setLineItems([
      {
        id: `pos-${Date.now()}`,
        description: '',
        quantity: 1,
        unit: 'Std.',
        unitPriceNet: 0,
        vatRate: companyProfile.kleinunternehmer ? 0 : 20,
        discountPercent: 0,
      },
    ]);
    setComposerOpen(true);
    setError(null);
  };

  const openEditDraft = (rec: RecordDto) => {
    const d = (rec.dataJson ?? {}) as Record<string, unknown>;
    setEditingDocId(rec.id);
    setDocType(normalizeDocType(d.doc_type));
    setTaxRegime(normalizeTaxRegime(d.tax_regime));
    setCustomerId(d.customer_id ? String(d.customer_id) : '');
    setCustomerName(String(d.customer_name ?? ''));
    setCustomerAddress(String(d.customer_address ?? ''));
    setCustomerUid(String(d.customer_uid ?? ''));
    setIssueDate(String(d.issue_date ?? new Date().toISOString().slice(0, 10)));
    setDueDate(String(d.due_date ?? ''));
    setServicePeriod(String(d.service_period ?? ''));
    setSkontoPercent(String(d.skonto_percent ?? 0));
    setSkontoDays(String(d.skonto_days ?? 7));
    setDownPaymentDeduct(String(d.down_payment_deduct ?? 0));
    setDocNotes(String(d.notes ?? ''));
    const parsed = parseLineItems(d.items_json);
    setLineItems(
      parsed.length > 0
        ? parsed
        : [
            {
              id: `pos-${Date.now()}`,
              description: '',
              quantity: 1,
              unit: 'Stk.',
              unitPriceNet: 0,
              vatRate: 20,
              discountPercent: 0,
            },
          ]
    );
    setComposerOpen(true);
    setError(null);
  };

  const handleSelectCustomerForDoc = (idStr: string) => {
    setCustomerId(idStr);
    const rec = customerRecords.find((c) => String(c.id) === idStr);
    if (!rec) return;
    const d = (rec.dataJson ?? {}) as Record<string, unknown>;
    const fullName = [String(d.company ?? '').trim(), String(d.name ?? '').trim()]
      .filter(Boolean)
      .join(' · ');
    setCustomerName(fullName || String(d.name ?? ''));
    setCustomerAddress(String(d.address ?? ''));
    setCustomerUid(String(d.uid_number ?? ''));
    const payDays = parseNumericValue(d.payment_days ?? 0);
    if (payDays > 0) {
      setDueDate(addDaysIso(issueDate, payDays));
    }
  };

  const handlePickArticleForLine = (lineIdx: number, articleIdStr: string) => {
    const art = articleRecords.find((a) => String(a.id) === articleIdStr);
    if (!art) return;
    const d = (art.dataJson ?? {}) as Record<string, unknown>;
    setLineItems((prev) =>
      prev.map((item, idx) =>
        idx === lineIdx
          ? {
              ...item,
              description: String(d.title ?? item.description),
              unit: String(d.unit ?? 'Stk.') || 'Stk.',
              unitPriceNet: parseNumericValue(d.unit_price_net ?? 0),
              vatRate:
                taxRegime === 'standard'
                  ? parseNumericValue(d.vat_rate ?? 20)
                  : 0,
            }
          : item
      )
    );
  };

  const handleSaveDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!colRechnungen) return;
    setDocSaving(true);
    setError(null);
    setNotice(null);
    try {
      if (!customerName.trim()) {
        throw new Error('Bitte wähle einen Kunden oder gib einen Kundennamen ein.');
      }
      const cleanItems = lineItems.filter((l) => l.description.trim().length > 0);
      if (cleanItems.length === 0) {
        throw new Error('Bitte gib mindestens eine Position mit Bezeichnung ein.');
      }
      const payload: Record<string, unknown> = {
        doc_number: editingDocId ? undefined : 'ENTWURF',
        doc_type: docType,
        status: 'entwurf',
        tax_regime: taxRegime,
        ...(customerId ? { customer_id: Number(customerId) } : {}),
        customer_name: customerName.trim(),
        customer_address: customerAddress.trim(),
        customer_uid: customerUid.trim(),
        issue_date: issueDate,
        due_date: dueDate,
        service_period: servicePeriod.trim(),
        items_json: cleanItems,
        net_total: roundMoney(composerTotals.subtotalNetCents / 100, 2),
        vat_total: roundMoney(composerTotals.totalVatCents / 100, 2),
        gross_total: roundMoney(composerTotals.totalGrossCents / 100, 2),
        payable_total: roundMoney(composerTotals.payableCents / 100, 2),
        down_payment_deduct: roundMoney(
          composerTotals.downPaymentDeductCents / 100,
          2
        ),
        skonto_percent: composerTotals.skontoPercent,
        skonto_days: composerTotals.skontoDays,
        notes: docNotes.trim(),
      };
      if (editingDocId) {
        await onUpdateRecord(editingDocId, payload);
        setNotice('Beleg-Entwurf aktualisiert.');
      } else {
        await onCreateRecord(colRechnungen.id, payload);
        setNotice(
          'Beleg als Entwurf gespeichert. Prüfe ihn und klicke auf „Finalisieren“, um die fortlaufende Nummer zu vergeben und ihn ins Journal zu buchen.'
        );
      }
      setComposerOpen(false);
    } catch (err: any) {
      setError(err?.message || 'Entwurf konnte nicht gespeichert werden.');
    } finally {
      setDocSaving(false);
    }
  };

  const handleFinalizeDoc = async (rec: RecordDto) => {
    setActionBusyId(rec.id);
    setError(null);
    setNotice(null);
    try {
      const tok = await getToken();
      if (!tok) throw new Error('Sitzung abgelaufen.');
      const res = await api.finalizeInvoiceDocument(tok, bundle.site.id, rec.id);
      setNotice(
        `Beleg ${res.docNumber} finalisiert${
          res.journalEntry
            ? ' und automatisch im Plus/Minus-Journal verbucht (sofort in der Übersicht sichtbar).'
            : ' (Angebot, nicht buchungsrelevant).'
        }`
      );
      await onRecordsChanged();
    } catch (err: any) {
      setError(err?.message || 'Finalisierung fehlgeschlagen.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleStornoDoc = async (rec: RecordDto) => {
    setActionBusyId(rec.id);
    setError(null);
    setNotice(null);
    try {
      const tok = await getToken();
      if (!tok) throw new Error('Sitzung abgelaufen.');
      const res = await api.stornoInvoiceDocument(
        tok,
        bundle.site.id,
        rec.id,
        'Korrektur per BAO-Storno'
      );
      setNotice(
        `Stornorechnung ${res.stornoDocNumber} erstellt. Originalbeleg wurde unveränderlich als „Storniert“ markiert und der Saldo in der Übersicht ausgeglichen.`
      );
      await onRecordsChanged();
    } catch (err: any) {
      setError(err?.message || 'Storno fehlgeschlagen.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleMarkPaid = async (rec: RecordDto) => {
    setActionBusyId(rec.id);
    setError(null);
    setNotice(null);
    try {
      const tok = await getToken();
      if (!tok) throw new Error('Sitzung abgelaufen.');
      await api.markInvoicePaid(tok, bundle.site.id, rec.id);
      setNotice('Beleg als bezahlt markiert.');
      await onRecordsChanged();
    } catch (err: any) {
      setError(err?.message || 'Status-Aktualisierung fehlgeschlagen.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleStripePaymentLink = async (rec: RecordDto) => {
    if (!onCreateStripeCheckout) return;
    setActionBusyId(rec.id);
    setError(null);
    setNotice(null);
    try {
      const res = await onCreateStripeCheckout({
        moduleId: activeModule.id,
        recordId: rec.id,
      });
      setNotice(`Stripe-Zahlungslink erstellt (${res.checkoutUrl}).`);
    } catch (err: any) {
      setError(
        err?.message ||
          'Stripe-Zahlungslink konnte nicht erstellt werden (bitte Stripe-API-Key in den Einstellungen hinterlegen).'
      );
    } finally {
      setActionBusyId(null);
    }
  };

  const handleDeleteDraft = async (rec: RecordDto) => {
    setActionBusyId(rec.id);
    setError(null);
    try {
      await onDeleteRecord(rec.id);
      setNotice('Entwurf gelöscht.');
    } catch (err: any) {
      setError(err?.message || 'Löschen fehlgeschlagen.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleCreatePortalLink = async (rec: RecordDto) => {
    setActionBusyId(rec.id);
    setError(null);
    setNotice(null);
    try {
      const tok = await getToken();
      if (!tok) throw new Error('Sitzung abgelaufen.');
      const res = await api.createInvoicePortalLink(tok, bundle.site.id, rec.id, 90);
      const docNum =
        String((rec.dataJson as Record<string, unknown>)?.doc_number ?? '').trim() ||
        `#${rec.id}`;
      const fullUrl = `${window.location.origin}${res.portalPath}`;
      setSharedPortalBanner({
        recordId: rec.id,
        docNumber: docNum,
        url: fullUrl,
        expiresAt: res.expiresAt,
      });
      setCopiedPortal(false);
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(fullUrl);
          setCopiedPortal(true);
        } catch {
          // Clipboard permission optional
        }
      }
      setNotice(`Kundenportal-Link für ${docNum} erstellt.`);
    } catch (err: any) {
      setError(err?.message || 'Kundenportal-Link konnte nicht erstellt werden.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleRevokePortalLinks = async (recordId: number) => {
    setActionBusyId(recordId);
    setError(null);
    try {
      const tok = await getToken();
      if (!tok) throw new Error('Sitzung abgelaufen.');
      const res = await api.revokeInvoicePortalLinks(tok, bundle.site.id, recordId);
      setSharedPortalBanner((prev) => (prev?.recordId === recordId ? null : prev));
      setNotice(
        res.revokedCount > 0
          ? `${res.revokedCount} aktive(r) Portal-Link(s) widerrufen.`
          : 'Keine aktiven Portal-Links für diesen Beleg vorhanden.'
      );
    } catch (err: any) {
      setError(err?.message || 'Widerruf fehlgeschlagen.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleDownloadEInvoice = (
    rec: RecordDto,
    format: 'ebinterface' | 'ubl'
  ) => {
    const d = (rec.dataJson ?? {}) as Record<string, unknown>;
    const docNum = String(d.doc_number ?? `beleg-${rec.id}`).trim() || `beleg-${rec.id}`;
    const safeDoc = docNum.replace(/[^A-Za-z0-9_-]+/g, '_');
    const dt = normalizeDocType(d.doc_type);
    const regime = normalizeTaxRegime(d.tax_regime);
    const items = parseLineItems(d.items_json);
    const totals = calculateInvoiceTotals({
      items,
      taxRegime: regime,
      skontoPercent: parseNumericValue(d.skonto_percent ?? 0),
      skontoDays: parseNumericValue(d.skonto_days ?? 0),
      downPaymentDeductEur: parseNumericValue(d.down_payment_deduct ?? 0),
    });
    const input = {
      docNumber: docNum,
      docType: dt,
      taxRegime: regime,
      issueDate: String(d.issue_date ?? new Date().toISOString().slice(0, 10)),
      dueDate: String(d.due_date ?? '').trim() || undefined,
      servicePeriod: String(d.service_period ?? '').trim() || undefined,
      company: companyProfile,
      customerName: String(d.customer_name ?? 'Kunde'),
      customerAddress: String(d.customer_address ?? '').trim() || undefined,
      customerUid: String(d.customer_uid ?? '').trim() || undefined,
      items,
      totals,
      notes: String(d.notes ?? '').trim() || undefined,
    };
    const xml =
      format === 'ebinterface'
        ? buildEbInterfaceXml(input)
        : buildUblEn16931Xml(input);
    const blob = new Blob([xml], { type: 'application/xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download =
      format === 'ebinterface'
        ? `${safeDoc}-ebInterface6p1.xml`
        : `${safeDoc}-EN16931-UBL.xml`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  // Customer form state
  const [custName, setCustName] = useState('');
  const [custCompany, setCustCompany] = useState('');
  const [custEmail, setCustEmail] = useState('');
  const [custAddress, setCustAddress] = useState('');
  const [custUid, setCustUid] = useState('');
  const [custPayDays, setCustPayDays] = useState('14');
  const [custSaving, setCustSaving] = useState(false);

  const handleAddCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!colKunden || !custName.trim()) return;
    setCustSaving(true);
    setError(null);
    try {
      await onCreateRecord(colKunden.id, {
        name: custName.trim(),
        company: custCompany.trim(),
        email: custEmail.trim(),
        address: custAddress.trim(),
        uid_number: custUid.trim(),
        payment_days: Number(custPayDays) || 14,
        credit_balance: 0,
      });
      setCustName('');
      setCustCompany('');
      setCustEmail('');
      setCustAddress('');
      setCustUid('');
      setNotice('Kunde gespeichert.');
    } catch (err: any) {
      setError(err?.message || 'Kunde konnte nicht gespeichert werden.');
    } finally {
      setCustSaving(false);
    }
  };

  // Article form state
  const [artTitle, setArtTitle] = useState('');
  const [artUnit, setArtUnit] = useState('Std.');
  const [artPrice, setArtPrice] = useState('');
  const [artVat, setArtVat] = useState('20');
  const [artSaving, setArtSaving] = useState(false);

  const handleAddArticle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!colArtikel || !artTitle.trim()) return;
    setArtSaving(true);
    setError(null);
    try {
      await onCreateRecord(colArtikel.id, {
        title: artTitle.trim(),
        unit: artUnit.trim() || 'Stk.',
        unit_price_net: parseNumericValue(artPrice),
        vat_rate: parseNumericValue(artVat),
      });
      setArtTitle('');
      setArtPrice('');
      setNotice('Artikel / Leistung gespeichert.');
    } catch (err: any) {
      setError(err?.message || 'Artikel konnte nicht gespeichert werden.');
    } finally {
      setArtSaving(false);
    }
  };

  // Company profile form state
  const [profileForm, setProfileForm] = useState<CompanyProfileData>(companyProfile);
  const [profileSaving, setProfileSaving] = useState(false);

  useEffect(() => {
    setProfileForm(companyProfile);
  }, [companyProfile]);

  const handleSaveCompanyProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!colFirma) return;
    setProfileSaving(true);
    setError(null);
    setNotice(null);
    try {
      const payload: Record<string, unknown> = {
        company_name: profileForm.companyName.trim() || bundle.site.name,
        legal_form: profileForm.legalForm?.trim() || '',
        street: profileForm.street?.trim() || '',
        zip_city: profileForm.zipCity?.trim() || '',
        country: profileForm.country?.trim() || 'Österreich',
        uid_number: profileForm.uidNumber?.trim() || '',
        tax_number: profileForm.taxNumber?.trim() || '',
        iban: profileForm.iban?.trim() || '',
        bic: profileForm.bic?.trim() || '',
        bank_name: profileForm.bankName?.trim() || '',
        email: profileForm.email?.trim() || '',
        phone: profileForm.phone?.trim() || '',
        kleinunternehmer: Boolean(profileForm.kleinunternehmer),
        default_payment_days: Number(profileForm.defaultPaymentDays) || 14,
        footer_note: profileForm.footerNote?.trim() || '',
      };
      if (firmaRecord) {
        await onUpdateRecord(firmaRecord.id, payload);
      } else {
        await onCreateRecord(colFirma.id, payload);
      }
      setNotice('Firmendaten & Bankverbindung für A4-PDF und EPC-QR gespeichert.');
    } catch (err: any) {
      setError(err?.message || 'Firmendaten konnten nicht gespeichert werden.');
    } finally {
      setProfileSaving(false);
    }
  };

  const handleExportCompanyJson = () => {
    const obj = buildCompanyModuleExportBundle(
      activeModule.stateJson?.accountingConfig
    );
    const blob = new Blob([JSON.stringify(obj, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'unternehmen-fakturierung-2026.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const filteredInvoices = useMemo(() => {
    if (statusFilter === 'all') return invoiceRecords;
    return invoiceRecords.filter(
      (r) => String((r.dataJson as Record<string, unknown>)?.status ?? '') === statusFilter
    );
  }, [invoiceRecords, statusFilter]);

  return (
    <div className="flex-1 overflow-y-auto bg-background text-foreground">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
        {/* Header */}
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-2xl font-display font-bold tracking-tight text-foreground">
              {activeModule.stateJson?.headline || 'Unternehmen & Fakturierung'}
            </h1>
            <p className="text-xs text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>{companyProfile.companyName || bundle.site.name}</span>
              <span aria-hidden="true">·</span>
              <span>
                {companyProfile.kleinunternehmer
                  ? 'Kleinunternehmer (§ 6 Abs 1 Z 27 UStG)'
                  : 'Regelbesteuerung (UStG AT)'}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                Offen {formatEurCents(docMetrics.openCents)}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums text-primary">
                Bezahlt {formatEurCents(docMetrics.paidCents)}
              </span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canWrite && (
              <button
                type="button"
                onClick={() => {
                  setActiveTab('documents');
                  openNewDocument('rechnung');
                }}
                className="h-9 px-4 rounded-lg bg-primary text-primary-foreground hover:opacity-95 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Neuer Beleg</span>
              </button>
            )}
            {isSuperAdmin && (
              <button
                type="button"
                onClick={handleExportCompanyJson}
                className="h-9 px-3 rounded-lg border border-border bg-card hover:bg-secondary text-foreground text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-primary" />
                <span>Steuer-JSON</span>
              </button>
            )}
          </div>
        </header>

        {/* Sub-Navigation Tabs */}
        <div
          className="flex flex-wrap items-center gap-1 p-1 rounded-lg bg-secondary border border-border w-fit"
          role="tablist"
          aria-label="Unternehmensbereiche"
        >
          {(
            [
              {
                id: 'documents',
                label: `Belege (${invoiceRecords.length})`,
                icon: FileText,
              },
              {
                id: 'expenses',
                label: `Ausgaben (${expenseRecords.length})`,
                icon: Receipt,
              },
              {
                id: 'customers',
                label: `Kunden (${customerRecords.length})`,
                icon: Users,
              },
              {
                id: 'articles',
                label: `Artikel (${articleRecords.length})`,
                icon: Package,
              },
              {
                id: 'company',
                label: 'Firmendaten & Bank',
                icon: Building2,
              },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.id)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer ${
                  active
                    ? 'bg-card text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Icon className="w-3.5 h-3.5 text-primary" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Notices */}
        {error && (
          <div className="px-4 py-3 rounded-xl border border-destructive/30 bg-destructive/5 text-destructive text-xs flex items-center justify-between gap-3">
            <span>{error}</span>
            <button
              type="button"
              onClick={() => setError(null)}
              className="underline font-medium cursor-pointer"
            >
              Schließen
            </button>
          </div>
        )}
        {notice && (
          <div className="px-4 py-3 rounded-xl border border-primary/25 bg-primary/5 text-foreground text-xs flex items-center justify-between gap-3">
            <span>{notice}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="text-primary underline font-medium cursor-pointer"
            >
              OK
            </button>
          </div>
        )}

        {/* TAB 1: BELEGE & RECHNUNGEN */}
        {activeTab === 'documents' && (
          <div className="space-y-5">
            {/* Inline Document Composer */}
            {composerOpen && canWrite && (
              <section className="bg-card border border-border rounded-xl p-5 space-y-5">
                <div className="flex items-center justify-between gap-3 border-b border-border pb-3">
                  <div>
                    <h2 className="text-sm font-display font-semibold text-foreground">
                      {editingDocId
                        ? 'Beleg-Entwurf bearbeiten'
                        : 'Neuen Beleg erstellen (Entwurf)'}
                    </h2>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      Entwürfe sind frei bearbeitbar. Beim Finalisieren wird die fortlaufende Nummer vergeben und ins Journal gebucht.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setComposerOpen(false)}
                    aria-label="Formular schließen"
                    className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-secondary cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <form onSubmit={handleSaveDraft} className="space-y-5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground font-medium block">
                        Belegtyp
                      </span>
                      <select
                        value={docType}
                        onChange={(e) =>
                          setDocType(normalizeDocType(e.target.value))
                        }
                        className="w-full h-9 px-2.5 rounded-lg border border-border bg-background text-xs text-foreground"
                      >
                        <option value="rechnung">Rechnung (RE)</option>
                        <option value="angebot">Angebot (AN)</option>
                        <option value="anzahlung">Anzahlungsrechnung (AZ)</option>
                        <option value="schlussrechnung">Schlussrechnung (SR)</option>
                        <option value="gutschrift">Gutschrift (GS)</option>
                      </select>
                    </label>

                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground font-medium block">
                        Steuerregelung
                      </span>
                      <select
                        value={taxRegime}
                        onChange={(e) =>
                          setTaxRegime(normalizeTaxRegime(e.target.value))
                        }
                        className="w-full h-9 px-2.5 rounded-lg border border-border bg-background text-xs text-foreground"
                      >
                        {Object.entries(TAX_REGIME_LABELS).map(([k, lbl]) => (
                          <option key={k} value={k}>
                            {lbl}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground font-medium block">
                        Ausstellungsdatum
                      </span>
                      <input
                        type="date"
                        required
                        value={issueDate}
                        onChange={(e) => setIssueDate(e.target.value)}
                        className="w-full h-9 px-2.5 rounded-lg border border-border bg-background text-xs font-mono text-foreground"
                      />
                    </label>

                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground font-medium block">
                        Fällig bis
                      </span>
                      <input
                        type="date"
                        value={dueDate}
                        onChange={(e) => setDueDate(e.target.value)}
                        className="w-full h-9 px-2.5 rounded-lg border border-border bg-background text-xs font-mono text-foreground"
                      />
                    </label>
                  </div>

                  {/* Customer block */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    {customerRecords.length > 0 && (
                      <label className="space-y-1 text-xs">
                        <span className="text-muted-foreground font-medium block">
                          Kunde aus Stammdaten
                        </span>
                        <select
                          value={customerId}
                          onChange={(e) => handleSelectCustomerForDoc(e.target.value)}
                          className="w-full h-9 px-2.5 rounded-lg border border-border bg-background text-xs text-foreground"
                        >
                          <option value="">— Manuell eingeben —</option>
                          {customerRecords.map((c) => {
                            const d = (c.dataJson ?? {}) as Record<string, unknown>;
                            return (
                              <option key={c.id} value={String(c.id)}>
                                {String(d.company || d.name || `Kunde #${c.id}`)}
                              </option>
                            );
                          })}
                        </select>
                      </label>
                    )}

                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground font-medium block">
                        Kundenname / Firma *
                      </span>
                      <input
                        type="text"
                        required
                        value={customerName}
                        onChange={(e) => setCustomerName(e.target.value)}
                        placeholder="z. B. Muster GmbH"
                        className="w-full h-9 px-3 rounded-lg border border-border bg-background text-xs text-foreground"
                      />
                    </label>

                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground font-medium block">
                        Kunden-UID (für RC / &gt;10.000 €)
                      </span>
                      <input
                        type="text"
                        value={customerUid}
                        onChange={(e) => setCustomerUid(e.target.value)}
                        placeholder="ATU12345678"
                        className="w-full h-9 px-3 rounded-lg border border-border bg-background text-xs font-mono text-foreground"
                      />
                    </label>

                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground font-medium block">
                        Leistungszeitraum
                      </span>
                      <input
                        type="text"
                        value={servicePeriod}
                        onChange={(e) => setServicePeriod(e.target.value)}
                        placeholder="z. B. März 2026"
                        className="w-full h-9 px-3 rounded-lg border border-border bg-background text-xs text-foreground"
                      />
                    </label>
                  </div>

                  <label className="space-y-1 text-xs block">
                    <span className="text-muted-foreground font-medium block">
                      Empfänger-Anschrift
                    </span>
                    <input
                      type="text"
                      value={customerAddress}
                      onChange={(e) => setCustomerAddress(e.target.value)}
                      placeholder="Straße, PLZ Ort, Land"
                      className="w-full h-9 px-3 rounded-lg border border-border bg-background text-xs text-foreground"
                    />
                  </label>

                  {/* Line items */}
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-foreground">
                        Positionen
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setLineItems((prev) => [
                            ...prev,
                            {
                              id: `pos-${Date.now()}-${prev.length + 1}`,
                              description: '',
                              quantity: 1,
                              unit: 'Stk.',
                              unitPriceNet: 0,
                              vatRate: taxRegime === 'standard' ? 20 : 0,
                              discountPercent: 0,
                            },
                          ])
                        }
                        className="text-xs font-medium text-primary hover:underline inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Position hinzufügen</span>
                      </button>
                    </div>

                    <div className="space-y-2">
                      {lineItems.map((line, idx) => (
                        <div
                          key={line.id}
                          className="grid grid-cols-12 gap-2 items-center"
                        >
                          <div className="col-span-12 sm:col-span-5 flex gap-1.5">
                            {articleRecords.length > 0 && (
                              <select
                                value=""
                                onChange={(e) =>
                                  handlePickArticleForLine(idx, e.target.value)
                                }
                                aria-label="Artikel übernehmen"
                                className="h-9 w-24 px-1.5 rounded-lg border border-border bg-background text-[11px] text-muted-foreground shrink-0"
                              >
                                <option value="">Artikel…</option>
                                {articleRecords.map((a) => {
                                  const d = (a.dataJson ?? {}) as Record<
                                    string,
                                    unknown
                                  >;
                                  return (
                                    <option key={a.id} value={String(a.id)}>
                                      {String(d.title ?? `#${a.id}`)}
                                    </option>
                                  );
                                })}
                              </select>
                            )}
                            <input
                              type="text"
                              required
                              value={line.description}
                              onChange={(e) =>
                                setLineItems((prev) =>
                                  prev.map((it, i) =>
                                    i === idx
                                      ? { ...it, description: e.target.value }
                                      : it
                                  )
                                )
                              }
                              placeholder="Leistung / Produktbeschreibung"
                              className="flex-1 h-9 px-2.5 rounded-lg border border-border bg-background text-xs text-foreground"
                            />
                          </div>

                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            value={line.quantity}
                            onChange={(e) =>
                              setLineItems((prev) =>
                                prev.map((it, i) =>
                                  i === idx
                                    ? {
                                        ...it,
                                        quantity: parseNumericValue(e.target.value),
                                      }
                                    : it
                                )
                              )
                            }
                            aria-label="Menge"
                            className="col-span-3 sm:col-span-1 h-9 px-2 rounded-lg border border-border bg-background text-xs font-mono tabular-nums text-right"
                          />

                          <input
                            type="text"
                            value={line.unit}
                            onChange={(e) =>
                              setLineItems((prev) =>
                                prev.map((it, i) =>
                                  i === idx ? { ...it, unit: e.target.value } : it
                                )
                              )
                            }
                            aria-label="Einheit"
                            className="col-span-3 sm:col-span-1 h-9 px-2 rounded-lg border border-border bg-background text-xs"
                          />

                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            value={line.unitPriceNet}
                            onChange={(e) =>
                              setLineItems((prev) =>
                                prev.map((it, i) =>
                                  i === idx
                                    ? {
                                        ...it,
                                        unitPriceNet: parseNumericValue(
                                          e.target.value
                                        ),
                                      }
                                    : it
                                )
                              )
                            }
                            placeholder="Netto €"
                            aria-label="Einzelpreis Netto"
                            className="col-span-6 sm:col-span-2 h-9 px-2.5 rounded-lg border border-border bg-background text-xs font-mono tabular-nums text-right"
                          />

                          <select
                            value={taxRegime === 'standard' ? line.vatRate : 0}
                            disabled={taxRegime !== 'standard'}
                            onChange={(e) =>
                              setLineItems((prev) =>
                                prev.map((it, i) =>
                                  i === idx
                                    ? {
                                        ...it,
                                        vatRate: parseNumericValue(e.target.value),
                                      }
                                    : it
                                )
                              )
                            }
                            aria-label="USt-Satz"
                            className="col-span-5 sm:col-span-2 h-9 px-2 rounded-lg border border-border bg-background text-xs font-mono disabled:opacity-60"
                          >
                            <option value={20}>20 % USt</option>
                            <option value={13}>13 % USt</option>
                            <option value={10}>10 % USt</option>
                            <option value={0}>0 % USt</option>
                          </select>

                          <div className="col-span-7 sm:col-span-1 flex justify-end">
                            <button
                              type="button"
                              disabled={lineItems.length <= 1}
                              onClick={() =>
                                setLineItems((prev) =>
                                  prev.filter((_, i) => i !== idx)
                                )
                              }
                              aria-label="Position entfernen"
                              className="h-9 w-9 rounded-lg border border-border hover:text-destructive inline-flex items-center justify-center disabled:opacity-30 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Skonto, Down Payment & Totals + § 11 UStG Live Check */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-3 border-t border-border">
                    <div className="space-y-3">
                      <div className="grid grid-cols-3 gap-2.5 text-xs">
                        <label className="space-y-1">
                          <span className="text-muted-foreground block">
                            Skonto %
                          </span>
                          <input
                            type="number"
                            step="0.5"
                            min="0"
                            max="20"
                            value={skontoPercent}
                            onChange={(e) => setSkontoPercent(e.target.value)}
                            className="w-full h-8 px-2 rounded-lg border border-border bg-background font-mono tabular-nums"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-muted-foreground block">
                            Skonto-Tage
                          </span>
                          <input
                            type="number"
                            min="0"
                            max="60"
                            value={skontoDays}
                            onChange={(e) => setSkontoDays(e.target.value)}
                            className="w-full h-8 px-2 rounded-lg border border-border bg-background font-mono tabular-nums"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-muted-foreground block">
                            Anzahlung abziehen €
                          </span>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            value={downPaymentDeduct}
                            onChange={(e) => setDownPaymentDeduct(e.target.value)}
                            className="w-full h-8 px-2 rounded-lg border border-border bg-background font-mono tabular-nums"
                          />
                        </label>
                      </div>

                      <input
                        type="text"
                        value={docNotes}
                        onChange={(e) => setDocNotes(e.target.value)}
                        placeholder="Optionaler Hinweis auf dem Beleg"
                        className="w-full h-9 px-3 rounded-lg border border-border bg-background text-xs"
                      />

                      {/* Live § 11 UStG Compliance Feedback */}
                      <div className="p-3 rounded-lg bg-secondary/45 border border-border text-xs space-y-1">
                        <div className="font-semibold text-foreground flex items-center gap-1.5">
                          {composerCompliance.valid ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-primary" />
                          ) : (
                            <AlertTriangle className="w-3.5 h-3.5 text-accent" />
                          )}
                          <span>
                            § 11 UStG Prüfung{' '}
                            {composerCompliance.isSmallInvoice
                              ? '(Kleinbetragsrechnung ≤ 400 €)'
                              : ''}
                          </span>
                        </div>
                        {composerCompliance.issues.length === 0 ? (
                          <div className="text-[11px] text-primary">
                            Alle Pflichtangaben für Österreich vollständig.
                          </div>
                        ) : (
                          <ul className="space-y-0.5 text-[11px] text-muted-foreground">
                            {composerCompliance.issues.map((iss) => (
                              <li
                                key={iss.code}
                                className={
                                  iss.severity === 'error'
                                    ? 'text-destructive font-medium'
                                    : 'text-accent'
                                }
                              >
                                • {iss.message}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>

                    <div className="space-y-2 text-xs lg:pl-6 flex flex-col justify-between">
                      <div className="space-y-1.5">
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">Netto gesamt</span>
                          <span className="font-mono tabular-nums">
                            {formatEurCents(composerTotals.subtotalNetCents)}
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-muted-foreground">USt gesamt</span>
                          <span className="font-mono tabular-nums">
                            {formatEurCents(composerTotals.totalVatCents)}
                          </span>
                        </div>
                        <div className="flex justify-between pt-1.5 border-t border-border text-sm font-bold text-foreground">
                          <span>Brutto / Zahlbetrag</span>
                          <span className="font-mono tabular-nums text-primary">
                            {formatEurCents(composerTotals.payableCents)}
                          </span>
                        </div>
                        {composerTotals.statutoryNotice && (
                          <div className="text-[11px] text-muted-foreground pt-1">
                            Hinweis: {composerTotals.statutoryNotice}
                          </div>
                        )}
                      </div>

                      <div className="flex items-center justify-end gap-2 pt-3">
                        <button
                          type="button"
                          onClick={() => setComposerOpen(false)}
                          className="h-9 px-4 rounded-lg border border-border bg-card hover:bg-secondary text-xs font-medium cursor-pointer"
                        >
                          Abbrechen
                        </button>
                        <button
                          type="submit"
                          disabled={docSaving}
                          className="h-9 px-4 rounded-lg bg-primary text-primary-foreground hover:opacity-95 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                        >
                          <Save className="w-3.5 h-3.5" />
                          <span>
                            {docSaving ? 'Speichere…' : 'Als Entwurf speichern'}
                          </span>
                        </button>
                      </div>
                    </div>
                  </div>
                </form>
              </section>
            )}

            {/* Customer Portal Share Banner */}
            {sharedPortalBanner && (
              <section className="bg-card border border-primary/30 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                    <Link2 className="w-3.5 h-3.5 text-primary shrink-0" />
                    <span>
                      Kundenportal-Link für {sharedPortalBanner.docNumber} (nur lesend · inkl. PDF, EPC-QR &amp; E-Rechnung XML)
                    </span>
                  </div>
                  <div className="font-mono text-[11px] text-muted-foreground truncate">
                    {sharedPortalBanner.url}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(sharedPortalBanner.url);
                        setCopiedPortal(true);
                      } catch {
                        // ignore clipboard errors
                      }
                    }}
                    className="h-8 px-3 rounded-lg border border-border bg-background hover:bg-secondary text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    {copiedPortal ? (
                      <Check className="w-3.5 h-3.5 text-primary" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>{copiedPortal ? 'Kopiert' : 'Link kopieren'}</span>
                  </button>
                  <a
                    href={sharedPortalBanner.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="h-8 px-3 rounded-lg bg-primary text-primary-foreground hover:opacity-95 text-xs font-medium inline-flex items-center gap-1.5"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Vorschau öffnen</span>
                  </a>
                  <button
                    type="button"
                    disabled={actionBusyId === sharedPortalBanner.recordId}
                    onClick={() =>
                      void handleRevokePortalLinks(sharedPortalBanner.recordId)
                    }
                    className="h-8 px-2.5 rounded-lg border border-border hover:border-accent/50 hover:text-accent text-xs font-medium cursor-pointer disabled:opacity-50"
                  >
                    Widerrufen
                  </button>
                  <button
                    type="button"
                    onClick={() => setSharedPortalBanner(null)}
                    aria-label="Banner schließen"
                    className="h-8 w-8 rounded-lg border border-border hover:bg-secondary inline-flex items-center justify-center cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </section>
            )}

            {/* Filter & Documents List */}
            <section className="bg-card border border-border rounded-xl overflow-hidden">
              <div className="px-5 py-3.5 border-b border-border flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1 text-xs">
                  {(
                    [
                      ['all', 'Alle'],
                      ['entwurf', 'Entwürfe'],
                      ['finalisiert', 'Offen'],
                      ['bezahlt', 'Bezahlt'],
                      ['storniert', 'Storniert'],
                      ['storno', 'Stornos'],
                    ] as const
                  ).map(([val, lbl]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setStatusFilter(val)}
                      className={`px-2.5 py-1 rounded-md font-medium cursor-pointer transition-colors ${
                        statusFilter === val
                          ? 'bg-secondary text-foreground'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <span className="text-[11px] font-mono tabular-nums text-muted-foreground">
                  {filteredInvoices.length} Belege
                </span>
              </div>

              {filteredInvoices.length === 0 ? (
                <div className="p-10 text-center space-y-3">
                  <div className="text-sm font-medium text-foreground">
                    Noch keine Belege in dieser Ansicht
                  </div>
                  <p className="text-xs text-muted-foreground max-w-md mx-auto">
                    Erstelle deine erste Rechnung, ein Angebot oder eine Gutschrift — inklusive § 11 UStG-Prüfung, A4-PDF mit SEPA EPC-QR-Code, BAO-Storno und automatischer Verbuchung in der Übersicht.
                  </p>
                  {canWrite && (
                    <button
                      type="button"
                      onClick={() => openNewDocument('rechnung')}
                      className="h-9 px-4 rounded-lg bg-primary text-primary-foreground text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Erste Rechnung erstellen</span>
                    </button>
                  )}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-secondary/50 text-muted-foreground border-b border-border">
                      <tr>
                        <th className="px-5 py-2.5 font-medium">Belegnr.</th>
                        <th className="px-4 py-2.5 font-medium">Typ</th>
                        <th className="px-4 py-2.5 font-medium">Kunde</th>
                        <th className="px-4 py-2.5 font-medium">Datum</th>
                        <th className="px-4 py-2.5 font-medium">Status</th>
                        <th className="px-4 py-2.5 font-medium text-right">Betrag</th>
                        <th className="px-5 py-2.5 font-medium text-right">Aktionen</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {filteredInvoices.map((rec) => {
                        const d = (rec.dataJson ?? {}) as Record<string, unknown>;
                        const status = String(d.status ?? 'entwurf');
                        const dt = normalizeDocType(d.doc_type);
                        const meta = DOC_TYPE_META[dt];
                        const payableEur = parseNumericValue(
                          d.payable_total ?? d.gross_total ?? 0
                        );
                        const isBusy = actionBusyId === rec.id;
                        const checkoutUrl = String(d.stripe_checkout_url ?? '').trim();

                        return (
                          <tr
                            key={rec.id}
                            className={
                              status === 'storniert' || status === 'storno'
                                ? 'bg-secondary/25 text-muted-foreground'
                                : 'hover:bg-secondary/25'
                            }
                          >
                            <td className="px-5 py-3 font-mono text-[11px] whitespace-nowrap text-foreground font-medium">
                              {String(d.doc_number ?? 'ENTWURF')}
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap">
                              {meta.label}
                            </td>
                            <td className="px-4 py-3 max-w-[200px] truncate text-foreground">
                              {String(d.customer_name ?? '—')}
                            </td>
                            <td className="px-4 py-3 font-mono tabular-nums whitespace-nowrap">
                              {String(d.issue_date ?? '—')}
                            </td>
                            <td className="px-4 py-3 whitespace-nowrap">
                              <span
                                className={
                                  status === 'bezahlt'
                                    ? 'text-primary font-medium'
                                    : status === 'finalisiert'
                                      ? 'text-foreground font-medium'
                                      : status === 'storniert' || status === 'storno'
                                        ? 'text-accent'
                                        : 'text-muted-foreground'
                                }
                              >
                                {STATUS_LABELS[status] || status}
                              </span>
                            </td>
                            <td
                              className={`px-4 py-3 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                                payableEur >= 0 ? 'text-primary' : 'text-accent'
                              }`}
                            >
                              {formatEur(payableEur)}
                            </td>
                            <td className="px-5 py-3 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setPrintRecord(rec)}
                                  title="A4-PDF, EPC-QR & E-Rechnung anzeigen"
                                  className="h-7 px-2 rounded-md border border-border bg-card hover:bg-secondary text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <Printer className="w-3 h-3 text-primary" />
                                  <span>PDF</span>
                                </button>

                                {status !== 'entwurf' && dt !== 'angebot' && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleDownloadEInvoice(rec, 'ebinterface')
                                    }
                                    title="E-Rechnung (ebInterface 6.1 XML) herunterladen"
                                    className="h-7 px-2 rounded-md border border-border bg-card hover:bg-secondary text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                                  >
                                    <FileCode2 className="w-3 h-3 text-primary" />
                                    <span>XML</span>
                                  </button>
                                )}

                                {status !== 'entwurf' && canWrite && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void handleCreatePortalLink(rec)}
                                    title="Sicheren Kundenportal-Link zum Teilen erstellen"
                                    className="h-7 px-2 rounded-md border border-border bg-card hover:bg-secondary text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                  >
                                    <Link2 className="w-3 h-3 text-primary" />
                                    <span>Portal</span>
                                  </button>
                                )}

                                {status === 'entwurf' && canWrite && (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => openEditDraft(rec)}
                                      className="h-7 px-2 rounded-md border border-border bg-card hover:bg-secondary text-[11px] inline-flex items-center gap-1 cursor-pointer"
                                    >
                                      <Pencil className="w-3 h-3" />
                                      <span>Bearbeiten</span>
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void handleFinalizeDoc(rec)}
                                      className="h-7 px-2.5 rounded-md bg-primary text-primary-foreground hover:opacity-95 text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                    >
                                      <Lock className="w-3 h-3" />
                                      <span>
                                        {isBusy ? '…' : 'Finalisieren'}
                                      </span>
                                    </button>
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void handleDeleteDraft(rec)}
                                      aria-label="Entwurf löschen"
                                      className="h-7 w-7 rounded-md border border-border hover:text-destructive inline-flex items-center justify-center cursor-pointer disabled:opacity-50"
                                    >
                                      <Trash2 className="w-3 h-3" />
                                    </button>
                                  </>
                                )}

                                {status === 'finalisiert' && canWrite && (
                                  <>
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void handleMarkPaid(rec)}
                                      className="h-7 px-2.5 rounded-md border border-primary/40 text-primary hover:bg-primary/5 text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                    >
                                      <CheckCircle2 className="w-3 h-3" />
                                      <span>Bezahlt</span>
                                    </button>
                                    {dt !== 'angebot' &&
                                      dt !== 'gutschrift' &&
                                      onCreateStripeCheckout && (
                                        <button
                                          type="button"
                                          disabled={isBusy}
                                          onClick={() =>
                                            void handleStripePaymentLink(rec)
                                          }
                                          title="Stripe-Zahlungslink erstellen"
                                          className="h-7 px-2 rounded-md border border-border bg-card hover:bg-secondary text-[11px] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                        >
                                          <CreditCard className="w-3 h-3 text-primary" />
                                          <span>Stripe</span>
                                        </button>
                                      )}
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => void handleStornoDoc(rec)}
                                      className="h-7 px-2 rounded-md border border-border hover:border-accent/50 hover:text-accent text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                    >
                                      <RotateCcw className="w-3 h-3" />
                                      <span>Storno</span>
                                    </button>
                                  </>
                                )}

                                {status === 'bezahlt' && canWrite && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void handleStornoDoc(rec)}
                                    className="h-7 px-2 rounded-md border border-border hover:border-accent/50 hover:text-accent text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                  >
                                    <RotateCcw className="w-3 h-3" />
                                    <span>Storno</span>
                                  </button>
                                )}

                                {checkoutUrl.startsWith('https://') && (
                                  <a
                                    href={checkoutUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    title="Stripe Checkout öffnen"
                                    className="h-7 px-2 rounded-md border border-border text-primary hover:bg-secondary text-[11px] inline-flex items-center gap-1"
                                  >
                                    <ExternalLink className="w-3 h-3" />
                                  </a>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        )}

        {/* TAB 2: AUSGABEN & KI-BELEGSCAN */}
        {activeTab === 'expenses' && (
          <CompanyExpensesPanel
            siteId={bundle.site.id}
            expenseRecords={expenseRecords}
            isKleinunternehmer={Boolean(companyProfile.kleinunternehmer)}
            canWrite={canWrite}
            getToken={getToken}
            onExpensesChanged={onRecordsChanged}
            onNotify={(msg) => {
              setError(null);
              setNotice(msg);
            }}
            onError={(msg) => {
              setNotice(null);
              setError(msg);
            }}
          />
        )}

        {/* TAB 3: KUNDEN */}
        {activeTab === 'customers' && (
          <div className="space-y-5">
            {canWrite && (
              <section className="bg-card border border-border rounded-xl p-5">
                <h2 className="text-sm font-display font-semibold text-foreground mb-3">
                  Neuen Kunden anlegen
                </h2>
                <form
                  onSubmit={handleAddCustomer}
                  className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5"
                >
                  <input
                    type="text"
                    required
                    value={custName}
                    onChange={(e) => setCustName(e.target.value)}
                    placeholder="Ansprechpartner / Name *"
                    className="h-9 px-3 rounded-lg border border-border bg-background text-xs"
                  />
                  <input
                    type="text"
                    value={custCompany}
                    onChange={(e) => setCustCompany(e.target.value)}
                    placeholder="Firma"
                    className="h-9 px-3 rounded-lg border border-border bg-background text-xs"
                  />
                  <input
                    type="email"
                    value={custEmail}
                    onChange={(e) => setCustEmail(e.target.value)}
                    placeholder="E-Mail"
                    className="h-9 px-3 rounded-lg border border-border bg-background text-xs"
                  />
                  <input
                    type="text"
                    value={custAddress}
                    onChange={(e) => setCustAddress(e.target.value)}
                    placeholder="Adresse (Straße, PLZ Ort)"
                    className="h-9 px-3 rounded-lg border border-border bg-background text-xs"
                  />
                  <input
                    type="text"
                    value={custUid}
                    onChange={(e) => setCustUid(e.target.value)}
                    placeholder="UID-Nummer"
                    className="h-9 px-3 rounded-lg border border-border bg-background text-xs font-mono"
                  />
                  <button
                    type="submit"
                    disabled={custSaving}
                    className="h-9 px-4 rounded-lg bg-primary text-primary-foreground text-xs font-medium cursor-pointer disabled:opacity-50"
                  >
                    {custSaving ? 'Speichere…' : '+ Kunde speichern'}
                  </button>
                </form>
              </section>
            )}

            <section className="bg-card border border-border rounded-xl overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-secondary/50 text-muted-foreground border-b border-border">
                    <tr>
                      <th className="px-5 py-2.5 font-medium">Name / Firma</th>
                      <th className="px-4 py-2.5 font-medium">E-Mail</th>
                      <th className="px-4 py-2.5 font-medium">Adresse</th>
                      <th className="px-4 py-2.5 font-medium">UID-Nr.</th>
                      <th className="px-5 py-2.5 font-medium text-right">Zahlungsziel</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {customerRecords.length === 0 ? (
                      <tr>
                        <td
                          colSpan={5}
                          className="px-5 py-8 text-center text-muted-foreground"
                        >
                          Noch keine Kunden angelegt.
                        </td>
                      </tr>
                    ) : (
                      customerRecords.map((c) => {
                        const d = (c.dataJson ?? {}) as Record<string, unknown>;
                        return (
                          <tr key={c.id} className="hover:bg-secondary/25">
                            <td className="px-5 py-3">
                              <div className="font-medium text-foreground">
                                {String(d.name ?? '—')}
                              </div>
                              {Boolean(d.company) && (
                                <div className="text-[11px] text-muted-foreground">
                                  {String(d.company)}
                                </div>
                              )}
                            </td>
                            <td className="px-4 py-3 text-muted-foreground">
                              {String(d.email ?? '—')}
                            </td>
                            <td className="px-4 py-3 text-muted-foreground">
                              {String(d.address ?? '—')}
                            </td>
                            <td className="px-4 py-3 font-mono text-[11px]">
                              {String(d.uid_number ?? '—')}
                            </td>
                            <td className="px-5 py-3 text-right font-mono tabular-nums">
                              {Number(d.payment_days ?? 14)} Tage
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        )}

        {/* TAB 3: ARTIKEL & LEISTUNGEN */}
        {activeTab === 'articles' && (
          <div className="space-y-5">
            {canWrite && (
              <section className="bg-card border border-border rounded-xl p-5">
                <h2 className="text-sm font-display font-semibold text-foreground mb-3">
                  Neuen Artikel / Leistung anlegen
                </h2>
                <form
                  onSubmit={handleAddArticle}
                  className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5"
                >
                  <input
                    type="text"
                    required
                    value={artTitle}
                    onChange={(e) => setArtTitle(e.target.value)}
                    placeholder="Bezeichnung *"
                    className="h-9 px-3 rounded-lg border border-border bg-background text-xs lg:col-span-2"
                  />
                  <input
                    type="text"
                    value={artUnit}
                    onChange={(e) => setArtUnit(e.target.value)}
                    placeholder="Einheit (Std., Stk.)"
                    className="h-9 px-3 rounded-lg border border-border bg-background text-xs"
                  />
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    required
                    value={artPrice}
                    onChange={(e) => setArtPrice(e.target.value)}
                    placeholder="Netto-Preis EUR *"
                    className="h-9 px-3 rounded-lg border border-border bg-background text-xs font-mono tabular-nums"
                  />
                  <div className="flex gap-2">
                    <select
                      value={artVat}
                      onChange={(e) => setArtVat(e.target.value)}
                      className="h-9 px-2 rounded-lg border border-border bg-background text-xs font-mono"
                    >
                      <option value="20">20 %</option>
                      <option value="13">13 %</option>
                      <option value="10">10 %</option>
                      <option value="0">0 %</option>
                    </select>
                    <button
                      type="submit"
                      disabled={artSaving}
                      className="flex-1 h-9 px-3 rounded-lg bg-primary text-primary-foreground text-xs font-medium cursor-pointer disabled:opacity-50 whitespace-nowrap"
                    >
                      {artSaving ? '…' : '+ Speichern'}
                    </button>
                  </div>
                </form>
              </section>
            )}

            <section className="bg-card border border-border rounded-xl overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-secondary/50 text-muted-foreground border-b border-border">
                    <tr>
                      <th className="px-5 py-2.5 font-medium">Bezeichnung</th>
                      <th className="px-4 py-2.5 font-medium">Einheit</th>
                      <th className="px-4 py-2.5 font-medium text-right">USt-Satz</th>
                      <th className="px-5 py-2.5 font-medium text-right">
                        Einzelpreis Netto
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {articleRecords.length === 0 ? (
                      <tr>
                        <td
                          colSpan={4}
                          className="px-5 py-8 text-center text-muted-foreground"
                        >
                          Noch keine Artikel oder Leistungen hinterlegt.
                        </td>
                      </tr>
                    ) : (
                      articleRecords.map((a) => {
                        const d = (a.dataJson ?? {}) as Record<string, unknown>;
                        return (
                          <tr key={a.id} className="hover:bg-secondary/25">
                            <td className="px-5 py-3 font-medium text-foreground">
                              {String(d.title ?? '—')}
                            </td>
                            <td className="px-4 py-3 text-muted-foreground">
                              {String(d.unit ?? 'Stk.')}
                            </td>
                            <td className="px-4 py-3 text-right font-mono tabular-nums">
                              {parseNumericValue(d.vat_rate ?? 20)} %
                            </td>
                            <td className="px-5 py-3 text-right font-mono tabular-nums font-semibold">
                              {formatEur(parseNumericValue(d.unit_price_net ?? 0))}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        )}

        {/* TAB 4: FIRMENDATEN & BANKVERBINDUNG */}
        {activeTab === 'company' && (
          <section className="bg-card border border-border rounded-xl p-5 sm:p-6">
            <div className="mb-4">
              <h2 className="text-sm font-display font-semibold text-foreground">
                Firmendaten, Steuernummern & Bankverbindung (für A4-PDF & EPC-QR)
              </h2>
              <p className="text-xs text-muted-foreground mt-0.5">
                Diese Angaben erscheinen automatisch im Briefkopf jeder Rechnung und erzeugen den SEPA-Zahlungs-QR-Code.
              </p>
            </div>
            <form onSubmit={handleSaveCompanyProfile} className="space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
                <label className="space-y-1">
                  <span className="text-muted-foreground font-medium block">
                    Firmenname *
                  </span>
                  <input
                    type="text"
                    required
                    value={profileForm.companyName}
                    onChange={(e) =>
                      setProfileForm((p) => ({ ...p, companyName: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-lg border border-border bg-background"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-muted-foreground font-medium block">
                    Rechtsform (z. B. e.U., GmbH)
                  </span>
                  <input
                    type="text"
                    value={profileForm.legalForm ?? ''}
                    onChange={(e) =>
                      setProfileForm((p) => ({ ...p, legalForm: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-lg border border-border bg-background"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-muted-foreground font-medium block">
                    Straße & Hausnummer
                  </span>
                  <input
                    type="text"
                    value={profileForm.street ?? ''}
                    onChange={(e) =>
                      setProfileForm((p) => ({ ...p, street: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-lg border border-border bg-background"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-muted-foreground font-medium block">
                    PLZ & Ort
                  </span>
                  <input
                    type="text"
                    value={profileForm.zipCity ?? ''}
                    onChange={(e) =>
                      setProfileForm((p) => ({ ...p, zipCity: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-lg border border-border bg-background"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-muted-foreground font-medium block">
                    UID-Nummer (z. B. ATU12345678)
                  </span>
                  <input
                    type="text"
                    value={profileForm.uidNumber ?? ''}
                    onChange={(e) =>
                      setProfileForm((p) => ({ ...p, uidNumber: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-lg border border-border bg-background font-mono"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-muted-foreground font-medium block">
                    Steuernummer
                  </span>
                  <input
                    type="text"
                    value={profileForm.taxNumber ?? ''}
                    onChange={(e) =>
                      setProfileForm((p) => ({ ...p, taxNumber: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-lg border border-border bg-background font-mono"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-muted-foreground font-medium block">
                    IBAN (für EPC-QR-Code)
                  </span>
                  <input
                    type="text"
                    value={profileForm.iban ?? ''}
                    onChange={(e) =>
                      setProfileForm((p) => ({ ...p, iban: e.target.value }))
                    }
                    placeholder="AT61 1904 3002 3457 3201"
                    className="w-full h-9 px-3 rounded-lg border border-border bg-background font-mono"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-muted-foreground font-medium block">
                    BIC
                  </span>
                  <input
                    type="text"
                    value={profileForm.bic ?? ''}
                    onChange={(e) =>
                      setProfileForm((p) => ({ ...p, bic: e.target.value }))
                    }
                    placeholder="BKAUATWW"
                    className="w-full h-9 px-3 rounded-lg border border-border bg-background font-mono"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-muted-foreground font-medium block">
                    E-Mail
                  </span>
                  <input
                    type="email"
                    value={profileForm.email ?? ''}
                    onChange={(e) =>
                      setProfileForm((p) => ({ ...p, email: e.target.value }))
                    }
                    className="w-full h-9 px-3 rounded-lg border border-border bg-background"
                  />
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-5 pt-1">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(profileForm.kleinunternehmer)}
                    onChange={(e) =>
                      setProfileForm((p) => ({
                        ...p,
                        kleinunternehmer: e.target.checked,
                      }))
                    }
                  />
                  <span>Kleinunternehmerregelung (§ 6 Abs. 1 Z 27 UStG) als Standard</span>
                </label>
              </div>

              <label className="space-y-1 block">
                <span className="text-muted-foreground font-medium block">
                  Rechnungs-Fußzeile
                </span>
                <textarea
                  rows={2}
                  value={profileForm.footerNote ?? ''}
                  onChange={(e) =>
                    setProfileForm((p) => ({ ...p, footerNote: e.target.value }))
                  }
                  placeholder="Vielen Dank für Ihren Auftrag! Bitte überweisen Sie unter Angabe der Rechnungsnummer."
                  className="w-full p-2.5 rounded-lg border border-border bg-background"
                />
              </label>

              {canWrite && (
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={profileSaving}
                    className="h-9 px-4 rounded-lg bg-primary text-primary-foreground text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>
                      {profileSaving ? 'Speichere…' : 'Firmendaten speichern'}
                    </span>
                  </button>
                </div>
              )}
            </form>
          </section>
        )}
      </div>

      {/* A4 PDF & EPC-QR Modal */}
      {printRecord && (
        <InvoicePrintModal
          recordData={(printRecord.dataJson ?? {}) as Record<string, unknown>}
          company={companyProfile}
          onClose={() => setPrintRecord(null)}
        />
      )}
    </div>
  );
}
