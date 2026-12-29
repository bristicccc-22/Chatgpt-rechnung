import React, { useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  FileUp,
  Loader2,
  Plus,
  Receipt,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import { api, type RecordDto } from '../lib/api.ts';
import {
  calculateExpenseAmounts,
  EXPENSE_CATEGORIES,
  EXPENSE_CATEGORY_MAP,
  EXPENSE_PAYMENT_METHOD_LABELS,
  normalizeExpenseCategory,
  normalizePaymentMethod,
  type ExpenseCategory,
  type ExpensePaymentMethod,
} from '../lib/expensesAndEInvoice.ts';
import { parseNumericValue } from '../lib/accountingEngine.ts';

interface CompanyExpensesPanelProps {
  siteId: number;
  expenseRecords: RecordDto[];
  isKleinunternehmer: boolean;
  canWrite: boolean;
  getToken: () => Promise<string | null>;
  onExpensesChanged: () => Promise<void>;
  onNotify: (msg: string) => void;
  onError: (msg: string) => void;
}

function formatEur(val: number): string {
  return new Intl.NumberFormat('de-AT', {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number.isFinite(val) ? val : 0);
}

function formatEurCents(cents: number): string {
  return formatEur((Number(cents) || 0) / 100);
}

export function CompanyExpensesPanel({
  siteId,
  expenseRecords,
  isKleinunternehmer,
  canWrite,
  getToken,
  onExpensesChanged,
  onNotify,
  onError,
}: CompanyExpensesPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [stornoBusyId, setStornoBusyId] = useState<number | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<string>('all');

  // Form fields
  const [vendor, setVendor] = useState('');
  const [expenseDate, setExpenseDate] = useState(() =>
    new Date().toISOString().slice(0, 10)
  );
  const [category, setCategory] = useState<ExpenseCategory>('software_it');
  const [grossAmount, setGrossAmount] = useState('');
  const [vatRate, setVatRate] = useState('20');
  const [deductiblePercent, setDeductiblePercent] = useState('100');
  const [paymentMethod, setPaymentMethod] =
    useState<ExpensePaymentMethod>('ueberweisung');
  const [receiptNumber, setReceiptNumber] = useState('');
  const [description, setDescription] = useState('');
  const [attachmentUrl, setAttachmentUrl] = useState('');
  const [aiMeta, setAiMeta] = useState<{
    confidence: number;
    notes: string;
    fileName: string;
  } | null>(null);

  const liveCalc = useMemo(() => {
    const parsedGross = Number(
      String(grossAmount).replace(/\./g, '').replace(',', '.')
    );
    return calculateExpenseAmounts({
      grossAmountEur: Number.isFinite(parsedGross) ? parsedGross : 0,
      vatRate: Number(vatRate) || 0,
      deductiblePercent: Number(deductiblePercent) || 100,
      kleinunternehmer: isKleinunternehmer,
    });
  }, [grossAmount, vatRate, deductiblePercent, isKleinunternehmer]);

  const kpis = useMemo(() => {
    let totalGross = 0;
    let totalVorsteuer = 0;
    let totalDeductibleNet = 0;
    let activeCount = 0;
    for (const rec of expenseRecords) {
      const d = (rec.dataJson ?? {}) as Record<string, unknown>;
      const status = String(d.status ?? 'gebucht');
      if (status === 'gebucht') {
        activeCount += 1;
        const g = parseNumericValue(d.gross_amount);
        const v = parseNumericValue(d.vat_amount);
        const n = parseNumericValue(d.net_amount);
        const pct = parseNumericValue(d.deductible_percent ?? 100);
        totalGross += g;
        totalVorsteuer += v;
        totalDeductibleNet += n * (pct / 100);
      }
    }
    return { totalGross, totalVorsteuer, totalDeductibleNet, activeCount };
  }, [expenseRecords]);

  const visibleExpenses = useMemo(() => {
    if (categoryFilter === 'all') return expenseRecords;
    return expenseRecords.filter(
      (r) => String((r.dataJson as any)?.category ?? '') === categoryFilter
    );
  }, [expenseRecords, categoryFilter]);

  const resetForm = () => {
    setVendor('');
    setExpenseDate(new Date().toISOString().slice(0, 10));
    setCategory('software_it');
    setGrossAmount('');
    setVatRate('20');
    setDeductiblePercent('100');
    setPaymentMethod('ueberweisung');
    setReceiptNumber('');
    setDescription('');
    setAttachmentUrl('');
    setAiMeta(null);
  };

  const handleCategoryChange = (nextCat: ExpenseCategory) => {
    setCategory(nextCat);
    const meta = EXPENSE_CATEGORY_MAP.get(nextCat);
    if (meta) {
      setVatRate(String(meta.defaultVatRate));
      setDeductiblePercent(String(meta.defaultDeductiblePercent));
    }
  };

  const handleReceiptFileSelected = async (file: File) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
    if (!allowed.includes(file.type)) {
      onError('Bitte wähle ein Bild (JPG, PNG, WebP) oder eine PDF-Rechnung aus.');
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      onError('Die Belegdatei darf maximal 10 MB groß sein.');
      return;
    }

    setScanning(true);
    setFormOpen(true);
    try {
      const token = await getToken();
      if (!token) throw new Error('Sitzung abgelaufen.');

      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () =>
          reject(new Error('Belegdatei konnte nicht gelesen werden.'));
        reader.readAsDataURL(file);
      });

      const scanPromise = api.scanExpenseReceipt(token, siteId, {
        fileName: file.name,
        mimeType: file.type,
        dataBase64: dataUrl,
      });

      // Optionally archive image receipts cleanly in site assets
      const uploadPromise = file.type.startsWith('image/')
        ? api
            .uploadImageAsset(token, siteId, {
              fileName: file.name,
              mimeType: file.type,
              dataBase64: dataUrl,
            })
            .then((u) => u.url)
            .catch(() => '')
        : Promise.resolve('');

      const [scanRes, uploadedUrl] = await Promise.all([
        scanPromise,
        uploadPromise,
      ]);
      const ext = scanRes.extracted;
      const normCat = normalizeExpenseCategory(ext.category);
      const catMeta = EXPENSE_CATEGORY_MAP.get(normCat);

      setVendor(ext.vendor || '');
      setExpenseDate(ext.expenseDate || new Date().toISOString().slice(0, 10));
      setReceiptNumber(ext.receiptNumber || '');
      setGrossAmount(ext.grossAmount > 0 ? String(ext.grossAmount) : '');
      setVatRate(String(ext.vatRate));
      setCategory(normCat);
      setDeductiblePercent(String(catMeta?.defaultDeductiblePercent ?? 100));
      setPaymentMethod(normalizePaymentMethod(ext.paymentMethod));
      setDescription(ext.description || '');
      if (uploadedUrl) setAttachmentUrl(uploadedUrl);
      setAiMeta({
        confidence: ext.confidence,
        notes: ext.notes,
        fileName: file.name,
      });
      onNotify(
        `KI-Belegscan abgeschlossen (${Math.round(ext.confidence * 100)} % Sicherheit). Bitte Werte kurz prüfen und buchen.`
      );
    } catch (err: any) {
      onError(err?.message || 'KI-Belegscan fehlgeschlagen.');
    } finally {
      setScanning(false);
    }
  };

  const handleBookExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const token = await getToken();
      if (!token) throw new Error('Sitzung abgelaufen.');
      const parsedGross = Number(
        String(grossAmount).replace(/\./g, '').replace(',', '.')
      );
      if (!Number.isFinite(parsedGross) || parsedGross <= 0) {
        throw new Error('Bitte gib einen gültigen Bruttobetrag größer als 0 € ein.');
      }

      const res = await api.createBookedExpense(token, siteId, {
        vendor: vendor.trim(),
        expenseDate,
        category,
        grossAmount: parsedGross,
        vatRate: Number(vatRate) || 0,
        deductiblePercent: Number(deductiblePercent) || 100,
        paymentMethod,
        receiptNumber: receiptNumber.trim() || undefined,
        description: description.trim() || undefined,
        attachmentUrl: attachmentUrl || undefined,
        aiExtracted: Boolean(aiMeta),
      });

      resetForm();
      setFormOpen(false);
      onNotify(
        `Ausgabe ${res.docNumber} (−${formatEur(parsedGross)}) inkl. Vorsteuer ins Journal gebucht.`
      );
      await onExpensesChanged();
    } catch (err: any) {
      onError(err?.message || 'Ausgabe konnte nicht gebucht werden.');
    } finally {
      setSaving(false);
    }
  };

  const handleStornoExpense = async (rec: RecordDto) => {
    setStornoBusyId(rec.id);
    try {
      const token = await getToken();
      if (!token) throw new Error('Sitzung abgelaufen.');
      const res = await api.stornoBookedExpense(
        token,
        siteId,
        rec.id,
        'BAO-Storno aus Ausgaben-Verwaltung'
      );
      onNotify(
        `Ausgaben-Storno ${res.stornoDocNumber} gebucht. Cashflow und Vorsteuer wurden automatisch korrigiert.`
      );
      await onExpensesChanged();
    } catch (err: any) {
      onError(err?.message || 'Storno-Buchung fehlgeschlagen.');
    } finally {
      setStornoBusyId(null);
    }
  };

  const activeCategoryMeta = EXPENSE_CATEGORY_MAP.get(category);

  return (
    <div className="space-y-5">
      {/* KPI Strip */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div className="bg-card border border-border rounded-xl p-4">
          <div className="text-xs text-muted-foreground">Betriebsausgaben (−)</div>
          <div className="mt-1 text-xl font-mono tabular-nums font-bold text-accent">
            −{formatEur(kpis.totalGross)}
          </div>
          <div className="text-[11px] text-muted-foreground mt-0.5">
            {kpis.activeCount} aktive Eingangsbelege
          </div>
        </div>
        <div className="bg-card border border-border rounded-xl p-4">
          <div className="text-xs text-muted-foreground">Vorsteuer-Abzug</div>
          <div className="mt-1 text-xl font-mono tabular-nums font-bold text-primary">
            {formatEur(kpis.totalVorsteuer)}
          </div>
          <div className="text-[11px] text-muted-foreground mt-0.5">
            {isKleinunternehmer
              ? 'Kleinunternehmer (0 % VSt)'
              : 'Reduziert deine USt-Zahllast'}
          </div>
        </div>
        <div className="bg-card border border-border rounded-xl p-4">
          <div className="text-xs text-muted-foreground">Absetzbares Netto (E 1a)</div>
          <div className="mt-1 text-xl font-mono tabular-nums font-bold text-foreground">
            {formatEur(kpis.totalDeductibleNet)}
          </div>
          <div className="text-[11px] text-muted-foreground mt-0.5">
            inkl. Bewirtungs-Anteil (50 %)
          </div>
        </div>
        <div className="bg-card border border-border rounded-xl p-4 flex flex-col justify-between gap-2">
          <div className="text-xs text-muted-foreground">Schnell-Aktionen</div>
          {canWrite ? (
            <div className="flex flex-wrap gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp,application/pdf"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleReceiptFileSelected(f);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                disabled={scanning}
                onClick={() => fileInputRef.current?.click()}
                className="h-8 px-3 rounded-lg bg-primary text-primary-foreground hover:opacity-95 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {scanning ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5" />
                )}
                <span>{scanning ? 'Scanne Beleg…' : 'KI-Belegscan'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setFormOpen((v) => !v);
                }}
                className="h-8 px-3 rounded-lg border border-border bg-background hover:bg-secondary text-foreground text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Manuell</span>
              </button>
            </div>
          ) : (
            <div className="text-xs text-muted-foreground">Nur Lesezugriff</div>
          )}
        </div>
      </section>

      {/* Expense Capture & AI Receipt Scan Composer */}
      {formOpen && canWrite && (
        <section className="bg-card border border-border rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-display font-semibold text-foreground flex items-center gap-2">
                <Receipt className="w-4 h-4 text-primary" />
                <span>Eingangsbeleg / Ausgabe buchen (−)</span>
              </h2>
              <p className="text-xs text-muted-foreground mt-0.5">
                Foto oder PDF per KI auslesen lassen oder Werte direkt erfassen. Buchungen fließen sofort als Minus inkl. Vorsteuer in die Übersicht.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={scanning}
                onClick={() => fileInputRef.current?.click()}
                className="h-8 px-3 rounded-lg border border-primary/40 bg-primary/5 text-primary hover:bg-primary/10 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {scanning ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <FileUp className="w-3.5 h-3.5" />
                )}
                <span>Beleg hochladen (JPG/PNG/PDF)</span>
              </button>
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                aria-label="Ausgaben-Formular schließen"
                className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-secondary cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {aiMeta && (
            <div className="px-3.5 py-2.5 rounded-lg border border-primary/25 bg-primary/5 text-xs flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-foreground">
                <CheckCircle2 className="w-4 h-4 text-primary shrink-0" />
                <span>
                  KI-Scan aus <span className="font-mono">{aiMeta.fileName}</span> (
                  {Math.round(aiMeta.confidence * 100)} % Sicherheit)
                  {aiMeta.notes ? ` · ${aiMeta.notes}` : ''}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setAiMeta(null)}
                className="text-muted-foreground hover:text-foreground text-[11px] underline cursor-pointer"
              >
                Hinweis ausblenden
              </button>
            </div>
          )}

          <form onSubmit={handleBookExpense} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground block font-medium">
                  Lieferant / Händler *
                </span>
                <input
                  type="text"
                  required
                  value={vendor}
                  onChange={(e) => setVendor(e.target.value)}
                  placeholder="z. B. A1 Telekom, OMV, Amazon"
                  className="w-full h-9 px-3 rounded-lg border border-border bg-background text-foreground"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground block font-medium">
                  Belegdatum *
                </span>
                <input
                  type="date"
                  required
                  value={expenseDate}
                  onChange={(e) => setExpenseDate(e.target.value)}
                  className="w-full h-9 px-3 rounded-lg border border-border bg-background font-mono text-foreground"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground block font-medium">
                  Bruttobetrag (EUR) *
                </span>
                <input
                  type="text"
                  inputMode="decimal"
                  required
                  value={grossAmount}
                  onChange={(e) => setGrossAmount(e.target.value)}
                  placeholder="z. B. 120,00"
                  className="w-full h-9 px-3 rounded-lg border border-border bg-background font-mono tabular-nums text-foreground"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground block font-medium">
                  USt-Satz (Vorsteuer)
                </span>
                <select
                  value={vatRate}
                  onChange={(e) => setVatRate(e.target.value)}
                  className="w-full h-9 px-2.5 rounded-lg border border-border bg-background font-mono text-foreground"
                >
                  <option value="20">20 % Normalsteuersatz</option>
                  <option value="13">13 % Ermäßigt</option>
                  <option value="10">10 % Ermäßigt (Reise/Lebensmittel)</option>
                  <option value="0">0 % Steuerfrei / Reverse Charge</option>
                </select>
              </label>

              <label className="space-y-1 text-xs sm:col-span-2">
                <span className="text-muted-foreground block font-medium">
                  Betriebsausgaben-Kategorie (E 1a)
                </span>
                <select
                  value={category}
                  onChange={(e) =>
                    handleCategoryChange(e.target.value as ExpenseCategory)
                  }
                  className="w-full h-9 px-2.5 rounded-lg border border-border bg-background text-foreground"
                >
                  {EXPENSE_CATEGORIES.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label} ({c.e1aKennzahl})
                    </option>
                  ))}
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground block font-medium">
                  Zahlungsart
                </span>
                <select
                  value={paymentMethod}
                  onChange={(e) =>
                    setPaymentMethod(e.target.value as ExpensePaymentMethod)
                  }
                  className="w-full h-9 px-2.5 rounded-lg border border-border bg-background text-foreground"
                >
                  {(
                    Object.entries(EXPENSE_PAYMENT_METHOD_LABELS) as Array<
                      [ExpensePaymentMethod, string]
                    >
                  ).map(([val, label]) => (
                    <option key={val} value={val}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground block font-medium">
                  Absetzbarkeit (%)
                </span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={deductiblePercent}
                  onChange={(e) => setDeductiblePercent(e.target.value)}
                  className="w-full h-9 px-3 rounded-lg border border-border bg-background font-mono tabular-nums text-foreground"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground block font-medium">
                  Fremdbeleg-Nr. (optional)
                </span>
                <input
                  type="text"
                  value={receiptNumber}
                  onChange={(e) => setReceiptNumber(e.target.value)}
                  placeholder="z. B. INV-2026-441"
                  className="w-full h-9 px-3 rounded-lg border border-border bg-background font-mono text-foreground"
                />
              </label>

              <label className="space-y-1 text-xs sm:col-span-3">
                <span className="text-muted-foreground block font-medium">
                  Beschreibung / Zweck
                </span>
                <input
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="z. B. Cloud-Hosting April 2026 oder Geschäftsessen mit Kunde"
                  className="w-full h-9 px-3 rounded-lg border border-border bg-background text-foreground"
                />
              </label>
            </div>

            {activeCategoryMeta?.legalNote && (
              <div className="text-[11px] text-accent bg-accent/8 border border-accent/25 rounded-lg px-3 py-2">
                {activeCategoryMeta.legalNote}
              </div>
            )}

            {/* Live Tax Preview + Submit */}
            <div className="pt-3 border-t border-border flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs font-mono tabular-nums">
                <span className="text-muted-foreground">
                  Netto: <strong className="text-foreground">{formatEurCents(liveCalc.netCents)}</strong>
                </span>
                <span className="text-muted-foreground">
                  Vorsteuer:{' '}
                  <strong className="text-primary">
                    {formatEurCents(liveCalc.effectiveVorsteuerCents)}
                  </strong>
                </span>
                <span className="text-muted-foreground">
                  Absetzbar ({liveCalc.deductiblePercent} %):{' '}
                  <strong className="text-foreground">
                    {formatEurCents(liveCalc.deductibleNetCents)}
                  </strong>
                </span>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    resetForm();
                    setFormOpen(false);
                  }}
                  className="h-9 px-3.5 rounded-lg border border-border bg-card hover:bg-secondary text-xs text-foreground cursor-pointer"
                >
                  Abbrechen
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="h-9 px-4 rounded-lg bg-accent text-white hover:opacity-95 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {saving ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  <span>{saving ? 'Buche…' : 'Ausgabe verbindlich buchen (−)'}</span>
                </button>
              </div>
            </div>
          </form>
        </section>
      )}

      {/* Expenses Table */}
      <section className="bg-card border border-border rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-border flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-display font-semibold text-foreground">
              Eingangsbelege &amp; Ausgaben-Journal
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              Jede gebuchte Ausgabe erzeugt automatisch eine Minus-Buchung mit Vorsteuer im Journal · Korrekturen per BAO-Storno
            </p>
          </div>
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            aria-label="Nach Kategorie filtern"
            className="h-8 px-2.5 rounded-lg border border-border bg-background text-xs text-foreground"
          >
            <option value="all">Alle Kategorien ({expenseRecords.length})</option>
            {EXPENSE_CATEGORIES.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-secondary/50 text-muted-foreground border-b border-border">
              <tr>
                <th className="px-5 py-2.5 font-medium">Belegnr.</th>
                <th className="px-4 py-2.5 font-medium">Datum</th>
                <th className="px-4 py-2.5 font-medium">Lieferant &amp; Zweck</th>
                <th className="px-4 py-2.5 font-medium">Kategorie (E 1a)</th>
                <th className="px-4 py-2.5 font-medium text-right">Vorsteuer</th>
                <th className="px-4 py-2.5 font-medium text-right">Brutto</th>
                <th className="px-5 py-2.5 font-medium text-right">Status / Storno</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {visibleExpenses.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-5 py-10 text-center text-muted-foreground"
                  >
                    Noch keine Betriebsausgaben erfasst. Nutze oben den{' '}
                    <span className="font-medium text-foreground">KI-Belegscan</span>{' '}
                    oder erfasse deinen ersten Eingangsbeleg manuell.
                  </td>
                </tr>
              ) : (
                visibleExpenses.map((rec) => {
                  const d = (rec.dataJson ?? {}) as Record<string, unknown>;
                  const status = String(d.status ?? 'gebucht');
                  const isStorno = status === 'storno';
                  const isStorniert = status === 'storniert';
                  const catId = normalizeExpenseCategory(d.category);
                  const catMeta = EXPENSE_CATEGORY_MAP.get(catId);
                  const gross = parseNumericValue(d.gross_amount);
                  const vat = parseNumericValue(d.vat_amount);

                  return (
                    <tr
                      key={rec.id}
                      className={
                        isStorno || isStorniert
                          ? 'bg-secondary/25 text-muted-foreground'
                          : 'hover:bg-secondary/25'
                      }
                    >
                      <td className="px-5 py-3 font-mono text-[11px] whitespace-nowrap text-foreground">
                        <div>{String(d.ea_doc_number ?? d.receipt_number ?? `#${rec.id}`)}</div>
                        {Boolean(d.ai_extracted) && (
                          <div className="text-[10px] text-primary">KI-Scan</div>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono tabular-nums whitespace-nowrap">
                        {String(d.expense_date ?? '—')}
                      </td>
                      <td className="px-4 py-3 max-w-xs">
                        <div className={`font-medium text-foreground truncate ${isStorniert ? 'line-through' : ''}`}>
                          {String(d.vendor ?? '—')}
                        </div>
                        {Boolean(d.description) && (
                          <div className="text-[11px] text-muted-foreground truncate">
                            {String(d.description)}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div>{catMeta?.label ?? catId}</div>
                        <div className="text-[10px] font-mono text-muted-foreground">
                          {catMeta?.e1aKennzahl ?? 'KZ 9230'} ·{' '}
                          {Number(d.deductible_percent ?? 100)} %
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap text-primary">
                        {formatEur(vat)}
                      </td>
                      <td
                        className={`px-4 py-3 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                          isStorno ? 'text-primary' : 'text-accent'
                        }`}
                      >
                        {isStorno ? `+${formatEur(Math.abs(gross))}` : `−${formatEur(Math.abs(gross))}`}
                      </td>
                      <td className="px-5 py-3 text-right whitespace-nowrap">
                        {isStorno ? (
                          <span className="text-[11px] font-mono text-muted-foreground">
                            Storno zu {String(d.storno_doc_number ?? '')}
                          </span>
                        ) : isStorniert ? (
                          <span className="text-[11px] font-mono text-muted-foreground">
                            Storniert ({String(d.storno_doc_number ?? '')})
                          </span>
                        ) : canWrite ? (
                          <button
                            type="button"
                            disabled={stornoBusyId === rec.id}
                            onClick={() => void handleStornoExpense(rec)}
                            className="h-7 px-2.5 rounded-md border border-border hover:border-accent/50 hover:text-accent text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>
                              {stornoBusyId === rec.id ? 'Storniere…' : 'Storno'}
                            </span>
                          </button>
                        ) : (
                          <span className="text-[11px] text-muted-foreground">
                            Gebucht
                          </span>
                        )}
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
  );
}
