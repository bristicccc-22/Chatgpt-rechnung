import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowLeftRight,
  CheckCircle2,
  Database,
  Hash,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import {
  api,
  type AccountingEvalResultDto,
  type BundleImportPreviewDto,
  type JournalEntryDto,
  type JournalSummaryDto,
  type SiteDataflowReportDto,
} from '../lib/api.ts';

interface AccountingDataflowViewProps {
  siteId: number;
  siteName: string;
  getToken: () => Promise<string | null>;
  onBundleMutated: () => Promise<void>;
  onBack: () => void;
}

function formatEurFromCents(cents: number, showSign = false): string {
  const euros = (Number(cents) || 0) / 100;
  const formatted = new Intl.NumberFormat('de-AT', {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(euros));
  if (euros < 0) return `−${formatted}`;
  if (showSign && euros > 0) return `+${formatted}`;
  return formatted;
}

const DEMO_TAX_2026_CONFIG = {
  domain: 'honorar',
  ruleVersion: 'AT-2026.1',
  taxYear: 2026,
  appendOnlyLocked: true,
  readsCollections: ['honorarnoten'],
  writesCollections: ['honorarnoten'],
  taxConfig: {
    year: 2026,
    version: 'AT-2026.1',
    legalBasis: 'EStG § 17 Basispauschalierung & UStG AT 2026',
    parameters: {
      ust_standard: 20,
      basispauschalierung_satz: 12,
      kleinunternehmer_grenze: 55000,
    },
    brackets: {
      estg_2026: [
        { upTo: 13308, rate: 0, label: '0 % Grundfreibetrag' },
        { upTo: 21617, rate: 20, label: '20 % Stufe 1' },
        { upTo: 35836, rate: 30, label: '30 % Stufe 2' },
        { upTo: 69166, rate: 40, label: '40 % Stufe 3' },
        { upTo: 103072, rate: 48, label: '48 % Stufe 4' },
        { upTo: null, rate: 50, label: '50 % Spitzenstufe' },
      ],
    },
  },
  calcRules: [
    {
      id: 'ust_betrag',
      label: 'Umsatzsteuer (20 %)',
      targetField: 'ust_betrag',
      op: 'percent',
      inputs: ['netto_betrag'],
      rateParam: 'ust_standard',
    },
    {
      id: 'brutto_betrag',
      label: 'Bruttobetrag',
      targetField: 'brutto_betrag',
      op: 'add',
      inputs: ['netto_betrag', 'ust_betrag'],
    },
    {
      id: 'pauschale_ausgabe',
      label: 'Basispauschalierung (12 %)',
      targetField: 'pauschale_ausgabe',
      op: 'percent',
      inputs: ['netto_betrag'],
      rateParam: 'basispauschalierung_satz',
    },
    {
      id: 'steuerbasis',
      label: 'Steuerpflichtiger Gewinn',
      targetField: 'steuerbasis',
      op: 'subtract',
      inputs: ['netto_betrag', 'pauschale_ausgabe'],
    },
    {
      id: 'est_schaetzung',
      label: 'Einkommensteuer-Schätzung (EStG 2026)',
      targetField: 'est_schaetzung',
      op: 'progressive_tax',
      inputs: ['steuerbasis'],
      bracketKey: 'estg_2026',
    },
    {
      id: 'ueber_kleinunternehmer',
      label: 'Über Kleinunternehmer-Grenze (55.000 €)',
      targetField: 'ueber_kleinunternehmer',
      op: 'threshold_flag',
      inputs: ['netto_betrag'],
      thresholdParam: 'kleinunternehmer_grenze',
    },
  ],
  journalEmit: {
    enabled: true,
    domain: 'honorar',
    direction: 'plus',
    amountField: 'brutto_betrag',
    netAmountField: 'netto_betrag',
    vatAmountField: 'ust_betrag',
    vatRateField: 'ust_satz',
    dateField: 'datum',
    descriptionField: 'beschreibung',
    statusField: 'status',
    finalizedStatuses: ['gebucht', 'bezahlt', 'finalisiert'],
  },
};

const DEMO_TAX_2026_BUNDLE = {
  schemaVersion: 'frozen-core-bundle/v1',
  bundleType: 'module',
  collections: [
    {
      name: 'honorarnoten',
      schemaJson: [
        { name: 'beschreibung', type: 'text', required: true },
        { name: 'datum', type: 'date', required: false },
        { name: 'netto_betrag', type: 'currency', required: true },
        { name: 'ust_satz', type: 'number', required: false },
        { name: 'ust_betrag', type: 'currency', required: false },
        { name: 'brutto_betrag', type: 'currency', required: false },
        { name: 'pauschale_ausgabe', type: 'currency', required: false },
        { name: 'steuerbasis', type: 'currency', required: false },
        { name: 'est_schaetzung', type: 'currency', required: false },
        {
          name: 'status',
          type: 'select',
          required: false,
          options: ['entwurf', 'gebucht', 'bezahlt', 'storniert'],
        },
      ],
      seedRecords: [],
    },
  ],
  modules: [
    {
      name: 'Honorarnoten (Steuer 2026)',
      slug: 'honorar-steuer-2026',
      executionLayer: 'frontend',
      frontendVisible: true,
      stateJson: {
        headline: 'Honorarnoten & EStG-2026-Regelwerk',
        subtitle:
          'Beispiel-Modul per JSON-Upload mit deklarativer Rechenlogik und automatischer Plus-Buchung ins Journal.',
        layoutVariant: 'table',
        boundCollection: 'honorarnoten',
        accountingConfig: DEMO_TAX_2026_CONFIG,
        blocks: [
          {
            id: 'hon-total',
            kind: 'metric',
            label: 'Honorar-Summe Brutto',
            value: '0,00 €',
            metricConfig: {
              operation: 'sum',
              collection: 'honorarnoten',
              field: 'brutto_betrag',
              format: 'currency',
            },
          },
        ],
      },
    },
  ],
};

export function AccountingDataflowView({
  siteId,
  siteName,
  getToken,
  onBundleMutated,
  onBack,
}: AccountingDataflowViewProps) {
  const [report, setReport] = useState<SiteDataflowReportDto | null>(null);
  const [entries, setEntries] = useState<JournalEntryDto[]>([]);
  const [summary, setSummary] = useState<JournalSummaryDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Manual journal entry form state
  const [direction, setDirection] = useState<'plus' | 'minus'>('plus');
  const [grossAmount, setGrossAmount] = useState('1200');
  const [vatRate, setVatRate] = useState('20');
  const [moduleSlug, setModuleSlug] = useState('unternehmen');
  const [description, setDescription] = useState('');
  const [bookingBusy, setBookingBusy] = useState(false);
  const [stornoBusyId, setStornoBusyId] = useState<number | null>(null);

  // Sequence test state
  const [seqDocType, setSeqDocType] = useState('RE');
  const [seqBusy, setSeqBusy] = useState(false);

  // Interactive JSON tax rule & Append-Only gate tests
  const [taxTestBusy, setTaxTestBusy] = useState(false);
  const [taxTestPreview, setTaxTestPreview] =
    useState<BundleImportPreviewDto | null>(null);
  const [taxEvalResult, setTaxEvalResult] =
    useState<AccountingEvalResultDto | null>(null);
  const [taxImportBusy, setTaxImportBusy] = useState(false);

  const [blockTestBusy, setBlockTestBusy] = useState(false);
  const [blockTestResult, setBlockTestResult] = useState<{
    blocked: boolean;
    message: string;
  } | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('Sitzung abgelaufen.');
      const [df, jrn] = await Promise.all([
        api.getAccountingDataflow(token, siteId),
        api.getAccountingJournal(token, siteId, { limit: 150 }),
      ]);
      setReport(df);
      setEntries(jrn.entries);
      setSummary(jrn.summary);
    } catch (err: any) {
      setError(err?.message || 'Datenfluss & Journal konnten nicht geladen werden.');
    } finally {
      setLoading(false);
    }
  }, [getToken, siteId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleBookJournal = async (e: React.FormEvent) => {
    e.preventDefault();
    setBookingBusy(true);
    setError(null);
    setNotice(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('Sitzung abgelaufen.');
      const amountNum = Number(grossAmount.replace(',', '.'));
      if (!Number.isFinite(amountNum) || amountNum <= 0) {
        throw new Error('Bitte gib einen gültigen Bruttobetrag größer 0 EUR ein.');
      }
      const vatNum = Number(vatRate.replace(',', '.')) || 0;
      const modNode = report?.modules.find((m) => m.moduleSlug === moduleSlug);
      const created = await api.createAccountingJournalEntry(token, siteId, {
        direction,
        grossAmount: amountNum,
        vatRate: vatNum,
        moduleSlug,
        moduleName: modNode?.moduleName || moduleSlug,
        domain: modNode?.domain || moduleSlug,
        description:
          description.trim() ||
          `${direction === 'plus' ? 'Einnahme' : 'Ausgabe'} (${modNode?.moduleName || moduleSlug})`,
      });
      setDescription('');
      setNotice(
        `Buchung ${created.docNumber} (${formatEurFromCents(created.signedCents, true)}) unveränderlich im Journal gespeichert.`
      );
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Buchung fehlgeschlagen.');
    } finally {
      setBookingBusy(false);
    }
  };

  const handleStorno = async (entry: JournalEntryDto) => {
    setStornoBusyId(entry.id);
    setError(null);
    setNotice(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('Sitzung abgelaufen.');
      const storno = await api.stornoAccountingJournalEntry(
        token,
        siteId,
        entry.id,
        'Korrektur per BAO-Storno'
      );
      setNotice(
        `Storno-Gegenbuchung ${storno.docNumber} für ${entry.docNumber} erzeugt (Saldo exakt ausgeglichen).`
      );
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Storno fehlgeschlagen.');
    } finally {
      setStornoBusyId(null);
    }
  };

  const handleAllocateSequence = async () => {
    setSeqBusy(true);
    setError(null);
    setNotice(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('Sitzung abgelaufen.');
      const res = await api.allocateNextDocNumber(token, siteId, {
        docType: seqDocType,
      });
      setNotice(`Atomare Belegnummer vergeben: ${res.docNumber}`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Belegnummer konnte nicht vergeben werden.');
    } finally {
      setSeqBusy(false);
    }
  };

  const handleTestAdditiveTaxJson = async () => {
    setTaxTestBusy(true);
    setError(null);
    setTaxTestPreview(null);
    setTaxEvalResult(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('Sitzung abgelaufen.');
      const [dryRunRes, evalRes] = await Promise.all([
        api.importBundle(token, siteId, DEMO_TAX_2026_BUNDLE, {
          dryRun: true,
          scope: 'module',
        }),
        api.evaluateAccountingConfig(token, siteId, {
          accountingConfig: DEMO_TAX_2026_CONFIG,
          recordData: {
            beschreibung: 'Beratungshonorar Q1',
            datum: new Date().toISOString().slice(0, 10),
            netto_betrag: 28000,
            ust_satz: 20,
            status: 'gebucht',
          },
          moduleSlug: 'honorar-steuer-2026',
          moduleName: 'Honorarnoten (Steuer 2026)',
        }),
      ]);
      setTaxTestPreview(dryRunRes.preview);
      setTaxEvalResult(evalRes);
    } catch (err: any) {
      setError(err?.message || 'Steuer-JSON-Prüfung fehlgeschlagen.');
    } finally {
      setTaxTestBusy(false);
    }
  };

  const handleApplyDemoTaxModule = async () => {
    setTaxImportBusy(true);
    setError(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('Sitzung abgelaufen.');
      await api.importBundle(token, siteId, DEMO_TAX_2026_BUNDLE, {
        dryRun: false,
        scope: 'module',
      });
      setNotice(
        'Demo-Steuermodul „Honorarnoten (Steuer 2026)“ rein additiv importiert. Bestehende Tabellen blieben unverändert.'
      );
      await onBundleMutated();
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Import fehlgeschlagen.');
    } finally {
      setTaxImportBusy(false);
    }
  };

  const handleTestDestructiveBlock = async () => {
    setBlockTestBusy(true);
    setBlockTestResult(null);
    setError(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('Sitzung abgelaufen.');
      await api.importBundle(
        token,
        siteId,
        {
          schemaVersion: 'frozen-core-bundle/v1',
          dropCollections: ['kunden'],
          removeFields: ['name'],
          collections: [],
        },
        { dryRun: true, scope: 'database' }
      );
      setBlockTestResult({
        blocked: false,
        message: 'Unerwartet: Der Löschversuch wurde nicht abgewiesen.',
      });
    } catch (err: any) {
      setBlockTestResult({
        blocked: true,
        message:
          err?.message ||
          'Append-Only-Sperre aktiv: Destruktiver JSON-Upload wurde abgewiesen.',
      });
    } finally {
      setBlockTestBusy(false);
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="h-9 px-3 rounded-lg border border-border bg-card hover:bg-secondary text-foreground text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Zurück</span>
          </button>
          <div className="min-w-0">
            <h1 className="text-lg sm:text-xl font-display font-bold tracking-tight text-foreground truncate">
              Datenfluss, Rechen-Engine & Plus/Minus-Journal
            </h1>
            <p className="text-xs text-muted-foreground mt-0.5 truncate">
              SuperAdmin-Inspektor für {siteName} · Append-Only-Schutz & BAO-Storno aktiv
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void loadAll()}
          disabled={loading}
          className="h-9 px-3 rounded-lg border border-border bg-card hover:bg-secondary text-foreground text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap transition-colors disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Aktualisieren</span>
        </button>
      </div>

      {error && (
        <div className="p-3.5 rounded-xl border border-destructive/30 bg-destructive/5 text-destructive text-xs flex items-center justify-between gap-3">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="underline font-medium whitespace-nowrap"
          >
            Schließen
          </button>
        </div>
      )}

      {notice && (
        <div className="p-3.5 rounded-xl border border-primary/25 bg-primary/5 text-foreground text-xs flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-primary shrink-0" />
            <span>{notice}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="underline text-primary font-medium whitespace-nowrap"
          >
            OK
          </button>
        </div>
      )}

      {/* KPI Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div className="bg-card border border-border rounded-xl p-4">
          <div className="text-xs font-medium text-muted-foreground">
            Gesamt-Plus (Einnahmen)
          </div>
          <div className="mt-1.5 text-xl font-bold font-mono tabular-nums text-primary">
            {formatEurFromCents(summary?.totalPlusCents ?? 0, true)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Aus allen angebundenen Modulen
          </div>
        </div>

        <div className="bg-card border border-border rounded-xl p-4">
          <div className="text-xs font-medium text-muted-foreground">
            Gesamt-Minus (Ausgaben)
          </div>
          <div className="mt-1.5 text-xl font-bold font-mono tabular-nums text-accent">
            {formatEurFromCents(-(summary?.totalMinusCents ?? 0))}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground">
            Inkl. stornobereinigter Gegenbuchungen
          </div>
        </div>

        <div className="bg-card border border-border rounded-xl p-4">
          <div className="text-xs font-medium text-muted-foreground">
            Netto-Saldo (Cashflow)
          </div>
          <div
            className={`mt-1.5 text-xl font-bold font-mono tabular-nums ${
              (summary?.netCashflowCents ?? 0) >= 0 ? 'text-primary' : 'text-accent'
            }`}
          >
            {formatEurFromCents(summary?.netCashflowCents ?? 0, true)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground font-mono tabular-nums">
            {summary?.entryCount ?? 0} Journal-Einträge gesamt
          </div>
        </div>

        <div className="bg-card border border-border rounded-xl p-4">
          <div className="text-xs font-medium text-muted-foreground">
            USt-Saldo (Zahllast / Guthaben)
          </div>
          <div className="mt-1.5 text-xl font-bold font-mono tabular-nums text-foreground">
            {formatEurFromCents(summary?.vatBalanceCents ?? 0, true)}
          </div>
          <div className="mt-1 text-[11px] text-muted-foreground font-mono tabular-nums">
            USt {formatEurFromCents(summary?.vatCollectedCents ?? 0)} · VSt{' '}
            {formatEurFromCents(summary?.vatInputCents ?? 0)}
          </div>
        </div>
      </div>

      {/* SuperAdmin JSON Tax Rule & Append-Only Gate Testbench */}
      <section className="bg-card border border-border rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-display font-semibold text-foreground flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-primary" />
              <span>Steuer-JSON-Engine & Append-Only-Schutz prüfen</span>
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              Teste die deklarative Rechenlogik (ohne eval) und überprüfe, dass destruktive JSON-Uploads serverseitig blockiert werden.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleTestAdditiveTaxJson()}
              disabled={taxTestBusy}
              className="h-9 px-3.5 rounded-lg bg-primary text-primary-foreground hover:opacity-95 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap transition-opacity disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5" />
              <span>
                {taxTestBusy
                  ? 'Prüfe…'
                  : 'Steuer-JSON 2026 testen (additiv)'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => void handleTestDestructiveBlock()}
              disabled={blockTestBusy}
              className="h-9 px-3.5 rounded-lg border border-accent/40 text-accent hover:bg-accent/5 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap transition-colors disabled:opacity-50"
            >
              <ShieldAlert className="w-3.5 h-3.5" />
              <span>
                {blockTestBusy
                  ? 'Teste Sperre…'
                  : 'Löschversuch testen (Append-Only)'}
              </span>
            </button>
          </div>
        </div>

        {blockTestResult && (
          <div
            className={`p-3.5 rounded-lg border text-xs flex items-start gap-2.5 ${
              blockTestResult.blocked
                ? 'border-primary/30 bg-primary/5 text-foreground'
                : 'border-destructive/40 bg-destructive/5 text-destructive'
            }`}
          >
            <ShieldCheck className="w-4 h-4 text-primary shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold">
                {blockTestResult.blocked
                  ? 'Append-Only-Sperre hat destruktiven JSON-Upload erfolgreich blockiert'
                  : 'Warnung: Sperre nicht ausgelöst'}
              </div>
              <div className="text-muted-foreground mt-0.5">
                Server-Antwort: {blockTestResult.message}
              </div>
            </div>
          </div>
        )}

        {taxTestPreview && taxEvalResult && (
          <div className="border-t border-border pt-4 grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="space-y-2.5">
              <div className="text-xs font-semibold text-foreground">
                1. Append-Only-Prüfbericht (Dry-Run für Steuer-JSON 2026)
              </div>
              <div className="text-xs text-muted-foreground font-mono tabular-nums">
                Status: {taxTestPreview.appendOnlyReport?.compliant ? 'KONFORM' : 'BLOCKIERT'} ·{' '}
                {taxTestPreview.appendOnlyReport?.preservedFieldsCount ?? 0} bestehende Felder geschützt · +
                {taxTestPreview.appendOnlyReport?.addedFieldsCount ?? 0} neue Felder
              </div>
              {taxEvalResult.journalPreview && (
                <div className="p-3 rounded-lg bg-secondary/50 border border-border text-xs space-y-1">
                  <div className="font-medium text-foreground">
                    Standardisierte Plus/Minus-Ausgabe ins Journal:
                  </div>
                  <div className="font-mono tabular-nums text-primary font-semibold">
                    {formatEurFromCents(taxEvalResult.journalPreview.signedCents, true)}{' '}
                    (Netto {formatEurFromCents(taxEvalResult.journalPreview.netCents)} · USt{' '}
                    {formatEurFromCents(taxEvalResult.journalPreview.vatCents)})
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    Bereich: {taxEvalResult.journalPreview.domain} · Regelwerk:{' '}
                    {taxEvalResult.journalPreview.ruleVersion}
                  </div>
                </div>
              )}
              <button
                type="button"
                onClick={() => void handleApplyDemoTaxModule()}
                disabled={taxImportBusy}
                className="h-8 px-3 rounded-lg border border-primary/35 text-primary hover:bg-primary/5 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>
                  {taxImportBusy
                    ? 'Importiere…'
                    : 'Demo-Steuermodul „Honorarnoten 2026“ additiv anlegen'}
                </span>
              </button>
            </div>

            <div className="space-y-2">
              <div className="text-xs font-semibold text-foreground">
                2. Deklarative Rechen-Schritte (Beispiel: 28.000 € Netto, 20 % USt)
              </div>
              <div className="overflow-x-auto border border-border rounded-lg">
                <table className="w-full text-xs text-left">
                  <thead className="bg-secondary/60 text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 font-medium">Regel</th>
                      <th className="px-3 py-2 font-medium">Operation</th>
                      <th className="px-3 py-2 font-medium text-right">Ergebnis</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {taxEvalResult.trace.map((step) => (
                      <tr key={step.ruleId}>
                        <td className="px-3 py-1.5 text-foreground">{step.label}</td>
                        <td className="px-3 py-1.5 font-mono text-[11px] text-muted-foreground">
                          {step.op}
                        </td>
                        <td className="px-3 py-1.5 font-mono tabular-nums text-right font-medium text-foreground">
                          {typeof step.result === 'boolean'
                            ? step.result
                              ? 'Ja'
                              : 'Nein'
                            : typeof step.result === 'number'
                              ? `${step.result.toLocaleString('de-AT', {
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                })} €`
                              : String(step.result)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Module Dataflow Matrix */}
      <section className="bg-card border border-border rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-border flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-display font-semibold text-foreground flex items-center gap-2">
              <ArrowLeftRight className="w-4 h-4 text-primary" />
              <span>Modul-Datenfluss → Gemeinsame Datenbank</span>
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              Überblick, welche Tabellen jedes Modul liest/erweitert und welches Plus/Minus-Ergebnis ins Journal fließt.
            </p>
          </div>
          <span className="text-[11px] font-mono text-muted-foreground">
            {report?.collectionsCount ?? 0} Collections · Tabelle: {report?.journalTable ?? 'buchungs_journal'}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-secondary/50 text-muted-foreground border-b border-border">
              <tr>
                <th className="px-4 py-2.5 font-medium">Modul</th>
                <th className="px-4 py-2.5 font-medium">Steuer-Regelwerk</th>
                <th className="px-4 py-2.5 font-medium">Tabellen (Lesen / Schreiben)</th>
                <th className="px-4 py-2.5 font-medium text-right">Plus</th>
                <th className="px-4 py-2.5 font-medium text-right">Minus</th>
                <th className="px-4 py-2.5 font-medium text-right">Netto</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {!report || report.modules.length === 0 ? (
                <tr>
                  <td
                    colSpan={6}
                    className="px-4 py-6 text-center text-muted-foreground"
                  >
                    Noch keine Module vorhanden. Importiere ein Modul per JSON-Upload.
                  </td>
                </tr>
              ) : (
                report.modules.map((mod) => (
                  <tr key={mod.moduleId} className="hover:bg-secondary/30">
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-foreground">{mod.moduleName}</div>
                      <div className="text-[11px] font-mono text-muted-foreground">
                        {mod.domain}
                      </div>
                    </td>
                    <td className="px-4 py-2.5">
                      {mod.hasAccountingConfig ? (
                        <div>
                          <div className="font-mono text-foreground">
                            {mod.ruleVersion}
                            {mod.taxYear ? ` (${mod.taxYear})` : ''}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            {mod.calcRulesCount} Rechenregeln · {mod.taxParametersCount} Parameter
                          </div>
                        </div>
                      ) : (
                        <span className="text-muted-foreground">Standard-Modul (keine Rechenregeln)</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[11px] text-muted-foreground">
                      <div className="flex items-center gap-1.5">
                        <Database className="w-3 h-3 text-primary shrink-0" />
                        <span>
                          {mod.writesCollections.length > 0
                            ? mod.writesCollections.join(', ')
                            : '—'}
                        </span>
                      </div>
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-primary">
                      {formatEurFromCents(mod.plusCents, true)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-accent">
                      {formatEurFromCents(-mod.minusCents)}
                    </td>
                    <td
                      className={`px-4 py-2.5 text-right font-mono tabular-nums font-semibold ${
                        mod.netCents >= 0 ? 'text-primary' : 'text-accent'
                      }`}
                    >
                      {formatEurFromCents(mod.netCents, true)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Shared Append-Only Plus/Minus Journal + BAO Storno */}
      <section className="bg-card border border-border rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-border space-y-3">
          <div>
            <h2 className="text-sm font-display font-semibold text-foreground">
              Gemeinsames Plus/Minus-Journal (Append-Only · BAO-Storno)
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              Einträge werden niemals gelöscht. Korrekturen erzeugen automatisch eine fortlaufende Storno-Gegenbuchung.
            </p>
          </div>

          <form
            onSubmit={handleBookJournal}
            className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5 pt-1"
          >
            <select
              value={direction}
              onChange={(e) =>
                setDirection(e.target.value === 'minus' ? 'minus' : 'plus')
              }
              aria-label="Buchungsrichtung"
              className="h-9 px-2.5 rounded-lg border border-border bg-background text-xs font-medium text-foreground"
            >
              <option value="plus">Plus (+) Einnahme</option>
              <option value="minus">Minus (−) Ausgabe</option>
            </select>

            <input
              type="text"
              value={grossAmount}
              onChange={(e) => setGrossAmount(e.target.value)}
              placeholder="Brutto EUR"
              aria-label="Bruttobetrag in Euro"
              className="h-9 px-3 rounded-lg border border-border bg-background text-xs font-mono tabular-nums text-foreground"
            />

            <select
              value={vatRate}
              onChange={(e) => setVatRate(e.target.value)}
              aria-label="USt-Satz"
              className="h-9 px-2.5 rounded-lg border border-border bg-background text-xs font-mono text-foreground"
            >
              <option value="20">20 % USt</option>
              <option value="13">13 % USt</option>
              <option value="10">10 % USt</option>
              <option value="0">0 % steuerfrei</option>
            </select>

            <select
              value={moduleSlug}
              onChange={(e) => setModuleSlug(e.target.value)}
              aria-label="Modulbereich"
              className="h-9 px-2.5 rounded-lg border border-border bg-background text-xs text-foreground"
            >
              <option value="unternehmen">Unternehmen</option>
              <option value="fahrzeug">Fahrzeug</option>
              <option value="honorar">Honorar</option>
              <option value="pension">Pension</option>
              <option value="ams">AMS</option>
              {(report?.modules ?? [])
                .filter(
                  (m) =>
                    !['unternehmen', 'fahrzeug', 'honorar', 'pension', 'ams'].includes(
                      m.moduleSlug
                    )
                )
                .map((m) => (
                  <option key={m.moduleSlug} value={m.moduleSlug}>
                    {m.moduleName}
                  </option>
                ))}
            </select>

            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Buchungstext (z. B. Tankbeleg)"
              aria-label="Buchungstext"
              className="h-9 px-3 rounded-lg border border-border bg-background text-xs text-foreground"
            />

            <button
              type="submit"
              disabled={bookingBusy}
              className="h-9 px-3.5 rounded-lg bg-primary text-primary-foreground hover:opacity-95 text-xs font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{bookingBusy ? 'Buche…' : 'Ins Journal buchen'}</span>
            </button>
          </form>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-secondary/50 text-muted-foreground border-b border-border">
              <tr>
                <th className="px-4 py-2.5 font-medium">Belegnr.</th>
                <th className="px-4 py-2.5 font-medium">Datum</th>
                <th className="px-4 py-2.5 font-medium">Modul / Bereich</th>
                <th className="px-4 py-2.5 font-medium">Beschreibung</th>
                <th className="px-4 py-2.5 font-medium text-right">Netto / USt</th>
                <th className="px-4 py-2.5 font-medium text-right">Betrag</th>
                <th className="px-4 py-2.5 font-medium text-right">Aktion</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {entries.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-4 py-8 text-center text-muted-foreground"
                  >
                    Das gemeinsame Plus/Minus-Journal enthält noch keine Buchungen.
                  </td>
                </tr>
              ) : (
                entries.map((entry) => {
                  const isStorno = entry.entryType === 'storno';
                  const isReversed = Boolean(entry.reversedByStornoId);
                  return (
                    <tr
                      key={entry.id}
                      className={
                        isStorno || isReversed
                          ? 'bg-secondary/25 text-muted-foreground'
                          : 'hover:bg-secondary/20'
                      }
                    >
                      <td className="px-4 py-2.5 font-mono text-[11px] whitespace-nowrap text-foreground">
                        {entry.docNumber}
                      </td>
                      <td className="px-4 py-2.5 font-mono tabular-nums whitespace-nowrap">
                        {entry.bookingDate}
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        <span className="font-medium text-foreground">
                          {entry.moduleName}
                        </span>
                        <span className="text-[11px] text-muted-foreground ml-1.5">
                          ({entry.domain})
                        </span>
                      </td>
                      <td className="px-4 py-2.5 max-w-xs truncate">
                        <span className={isReversed ? 'line-through' : ''}>
                          {entry.description}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[11px] whitespace-nowrap">
                        {formatEurFromCents(entry.netCents)} /{' '}
                        {formatEurFromCents(entry.vatCents)}
                      </td>
                      <td
                        className={`px-4 py-2.5 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                          entry.signedCents >= 0 ? 'text-primary' : 'text-accent'
                        }`}
                      >
                        {formatEurFromCents(entry.signedCents, true)}
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        {isStorno ? (
                          <span className="text-[11px] font-mono text-muted-foreground">
                            Storno zu #{entry.stornoOfId}
                          </span>
                        ) : isReversed ? (
                          <span className="text-[11px] font-mono text-muted-foreground">
                            Storniert (#{entry.reversedByStornoId})
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void handleStorno(entry)}
                            disabled={stornoBusyId === entry.id}
                            className="h-7 px-2.5 rounded-md border border-border hover:border-accent/50 hover:text-accent text-[11px] font-medium inline-flex items-center gap-1 transition-colors disabled:opacity-50"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>
                              {stornoBusyId === entry.id ? 'Storniere…' : 'Storno'}
                            </span>
                          </button>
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

      {/* Atomic Document Number Sequences */}
      <section className="bg-card border border-border rounded-xl p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-display font-semibold text-foreground flex items-center gap-2">
              <Hash className="w-4 h-4 text-primary" />
              <span>Atomare Belegnummernkreise (lückenlos je Geschäftsjahr)</span>
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              Fortlaufende, transaktionssichere Nummernkreise für Rechnungen (RE), Angebote (AN), Gutschriften (GS), Stornos (ST) und Belege (BE).
            </p>
          </div>
          <div className="flex items-center gap-2">
            <select
              value={seqDocType}
              onChange={(e) => setSeqDocType(e.target.value)}
              aria-label="Belegtyp"
              className="h-8 px-2.5 rounded-lg border border-border bg-background text-xs font-mono text-foreground"
            >
              <option value="RE">RE (Rechnung)</option>
              <option value="AN">AN (Angebot)</option>
              <option value="GS">GS (Gutschrift)</option>
              <option value="ST">ST (Storno)</option>
              <option value="BE">BE (Beleg)</option>
            </select>
            <button
              type="button"
              onClick={() => void handleAllocateSequence()}
              disabled={seqBusy}
              className="h-8 px-3 rounded-lg border border-border bg-card hover:bg-secondary text-xs font-medium text-foreground whitespace-nowrap disabled:opacity-50"
            >
              {seqBusy ? 'Vergebe…' : 'Nächste Nummer testen'}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-2.5">
          {!report || report.sequences.length === 0 ? (
            <span className="text-xs text-muted-foreground">
              Noch keine Belegnummern vergeben — die erste Buchung legt den Nummernkreis automatisch an.
            </span>
          ) : (
            report.sequences.map((seq) => (
              <div
                key={seq.id}
                className="px-3 py-2 rounded-lg border border-border bg-secondary/40 text-xs flex items-center gap-2.5"
              >
                <span className="font-mono font-semibold text-foreground">
                  {seq.lastFormatted}
                </span>
                <span className="text-[11px] text-muted-foreground">
                  Typ {seq.docType} · Stand #{seq.currentNumber}
                </span>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
