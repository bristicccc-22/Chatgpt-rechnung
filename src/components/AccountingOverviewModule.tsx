import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Download,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type { ModuleAccountingConfig } from '../lib/accountingEngine.ts';
import {
  api,
  type JournalEntryDto,
  type ModuleDto,
} from '../lib/api.ts';
import {
  buildOverviewModuleExportBundle,
  computeOverviewMetrics,
  DEFAULT_OVERVIEW_PERSONAL_PROFILE,
  type OverviewPersonalProfile,
} from '../lib/overviewTaxEngine.ts';

interface AccountingOverviewModuleProps {
  siteId: number;
  siteName: string;
  activeModule: ModuleDto;
  allModules: ModuleDto[];
  isSuperAdmin: boolean;
  canWrite: boolean;
  getToken: () => Promise<string | null>;
  onNavigateModule: (moduleId: number) => void;
}

function formatEur(cents: number, showPlus = false): string {
  const euros = (Number(cents) || 0) / 100;
  const absFormatted = new Intl.NumberFormat('de-AT', {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(euros));
  if (euros < 0) return `−${absFormatted}`;
  if (showPlus && euros > 0) return `+${absFormatted}`;
  return absFormatted;
}

function formatEurRaw(euros: number): string {
  return new Intl.NumberFormat('de-AT', {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number.isFinite(euros) ? euros : 0);
}

const PROFILE_STORAGE_PREFIX = 'fc_overview_tax_profile_v1_';

function loadStoredProfile(siteId: number): OverviewPersonalProfile {
  try {
    const raw = window.localStorage.getItem(`${PROFILE_STORAGE_PREFIX}${siteId}`);
    if (!raw) return DEFAULT_OVERVIEW_PERSONAL_PROFILE;
    const parsed = JSON.parse(raw) as Partial<OverviewPersonalProfile>;
    return { ...DEFAULT_OVERVIEW_PERSONAL_PROFILE, ...parsed };
  } catch {
    return DEFAULT_OVERVIEW_PERSONAL_PROFILE;
  }
}

export function AccountingOverviewModule({
  siteId,
  siteName,
  activeModule,
  allModules,
  isSuperAdmin,
  canWrite,
  getToken,
  onNavigateModule,
}: AccountingOverviewModuleProps) {
  const accountingConfig: ModuleAccountingConfig | undefined =
    activeModule.stateJson?.accountingConfig;
  const defaultTaxYear =
    accountingConfig?.taxYear ?? accountingConfig?.taxConfig?.year ?? new Date().getFullYear();

  const [selectedYear, setSelectedYear] = useState<number | 'all'>(defaultTaxYear);
  const [entries, setEntries] = useState<JournalEntryDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Interactive personal tax profile (persisted in localStorage as UI preference)
  const [profile, setProfile] = useState<OverviewPersonalProfile>(() =>
    loadStoredProfile(siteId)
  );
  const [profileOpen, setProfileOpen] = useState(false);

  // Domain filter for recent journal rows
  const [domainFilter, setDomainFilter] = useState<string | null>(null);

  // Quick capture drawer/panel (+ Einnahme / - Ausgabe)
  const [quickCaptureDir, setQuickCaptureDir] = useState<'plus' | 'minus' | null>(
    null
  );
  const [quickAmount, setQuickAmount] = useState('');
  const [quickVatRate, setQuickVatRate] = useState('20');
  const [quickModuleSlug, setQuickModuleSlug] = useState('unternehmen');
  const [quickDate, setQuickDate] = useState(() =>
    new Date().toISOString().slice(0, 10)
  );
  const [quickDescription, setQuickDescription] = useState('');
  const [quickSaving, setQuickSaving] = useState(false);
  const [stornoBusyId, setStornoBusyId] = useState<number | null>(null);

  useEffect(() => {
    setProfile(loadStoredProfile(siteId));
  }, [siteId]);

  const updateProfile = useCallback(
    (patch: Partial<OverviewPersonalProfile>) => {
      setProfile((prev) => {
        const next = { ...prev, ...patch };
        try {
          window.localStorage.setItem(
            `${PROFILE_STORAGE_PREFIX}${siteId}`,
            JSON.stringify(next)
          );
        } catch {
          // ignore storage quota
        }
        return next;
      });
    },
    [siteId]
  );

  const loadJournal = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('Sitzung abgelaufen.');
      const res = await api.getAccountingJournal(token, siteId, { limit: 500 });
      setEntries(res.entries);
    } catch (err: any) {
      setError(err?.message || 'Journal-Daten konnten nicht geladen werden.');
    } finally {
      setLoading(false);
    }
  }, [getToken, siteId]);

  useEffect(() => {
    void loadJournal();
  }, [loadJournal]);

  const yearOptions = useMemo(() => {
    const years = new Set<number>([defaultTaxYear, defaultTaxYear - 1]);
    for (const e of entries) {
      const y = Number(String(e.bookingDate ?? '').slice(0, 4));
      if (Number.isInteger(y) && y >= 2020 && y <= 2100) {
        years.add(y);
      }
    }
    return Array.from(years).sort((a, b) => b - a).slice(0, 4);
  }, [entries, defaultTaxYear]);

  const metrics = useMemo(
    () =>
      computeOverviewMetrics({
        entries,
        accountingConfig,
        selectedYear,
        profile,
        siteModules: allModules
          .filter((m) => m.frontendVisible && m.id !== activeModule.id)
          .map((m) => ({ id: m.id, slug: m.slug, name: m.name })),
      }),
    [entries, accountingConfig, selectedYear, profile, allModules, activeModule.id]
  );

  const maxMonthlyBarCents = useMemo(() => {
    let maxVal = 1;
    for (const pt of metrics.monthlySeries) {
      maxVal = Math.max(maxVal, Math.abs(pt.plusCents), Math.abs(pt.minusCents));
    }
    return maxVal;
  }, [metrics.monthlySeries]);

  const visibleRecentEntries = useMemo(() => {
    const byYear =
      selectedYear === 'all'
        ? entries
        : entries.filter((e) =>
            String(e.bookingDate ?? '').startsWith(`${selectedYear}-`)
          );
    const byDomain = domainFilter
      ? byYear.filter((e) => e.domain === domainFilter || e.moduleSlug === domainFilter)
      : byYear;
    return byDomain.slice(0, 12);
  }, [entries, selectedYear, domainFilter]);

  const handleQuickCaptureSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickCaptureDir) return;
    setQuickSaving(true);
    setError(null);
    setNotice(null);
    try {
      const token = await getToken();
      if (!token) throw new Error('Sitzung abgelaufen.');
      const parsedAmount = Number(quickAmount.replace(/\./g, '').replace(',', '.'));
      if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
        throw new Error('Bitte gib einen gültigen Betrag größer als 0 EUR ein.');
      }
      const vatNum = profile.kleinunternehmerAktiv
        ? 0
        : Number(quickVatRate.replace(',', '.')) || 0;

      const matchedMod = allModules.find((m) => m.slug === quickModuleSlug);
      const created = await api.createAccountingJournalEntry(token, siteId, {
        direction: quickCaptureDir,
        grossAmount: parsedAmount,
        vatRate: vatNum,
        moduleSlug: quickModuleSlug,
        moduleName: matchedMod?.name || quickModuleSlug,
        domain: matchedMod?.stateJson?.accountingConfig?.domain || quickModuleSlug,
        bookingDate: quickDate,
        description:
          quickDescription.trim() ||
          `${quickCaptureDir === 'plus' ? 'Einnahme' : 'Ausgabe'} (${matchedMod?.name || quickModuleSlug})`,
      });
      setQuickAmount('');
      setQuickDescription('');
      setQuickCaptureDir(null);
      setNotice(
        `Buchung ${created.docNumber} (${formatEur(created.signedCents, true)}) erfolgreich ins Journal gebucht.`
      );
      await loadJournal();
    } catch (err: any) {
      setError(err?.message || 'Schnell-Erfassung fehlgeschlagen.');
    } finally {
      setQuickSaving(false);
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
        'Storno aus Gesamt-Übersicht'
      );
      setNotice(
        `Storno ${storno.docNumber} für ${entry.docNumber} gebucht. Alle Kennzahlen wurden aktualisiert.`
      );
      await loadJournal();
    } catch (err: any) {
      setError(err?.message || 'Storno-Buchung fehlgeschlagen.');
    } finally {
      setStornoBusyId(null);
    }
  };

  const handleExportTaxYearJson = () => {
    const bundleObj = buildOverviewModuleExportBundle(accountingConfig);
    const jsonText = JSON.stringify(bundleObj, null, 2);
    const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `uebersicht-steuerjahr-${metrics.taxYear}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    setNotice(
      `Steuerjahr-JSON (Regelwerk ${metrics.ruleVersion}) heruntergeladen. Änderungen lassen sich direkt per JSON-Upload wieder einspielen.`
    );
  };

  const quickModuleChoices = useMemo(() => {
    const defaults = [
      { slug: 'unternehmen', label: 'Unternehmen / EPU' },
      { slug: 'honorar', label: 'Honorar' },
      { slug: 'fahrzeug', label: 'Fahrzeug' },
      { slug: 'immobilien', label: 'Immobilien' },
      { slug: 'lohnberuf', label: 'Lohnberuf' },
      { slug: 'pension', label: 'Pension' },
      { slug: 'ams', label: 'AMS' },
    ];
    const seen = new Set(defaults.map((d) => d.slug));
    const extras = allModules
      .filter(
        (m) =>
          m.frontendVisible &&
          m.id !== activeModule.id &&
          !seen.has(m.slug)
      )
      .map((m) => ({ slug: m.slug, label: m.name }));
    return [...defaults, ...extras];
  }, [allModules, activeModule.id]);

  return (
    <div className="flex-1 overflow-y-auto bg-background text-foreground">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-6">
        {/* Header Bar */}
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1 min-w-0">
            <h1 className="text-2xl font-display font-bold tracking-tight text-foreground">
              {activeModule.stateJson?.headline || 'Finanz- & Steuer-Übersicht'}
            </h1>
            <p className="text-xs text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>{siteName}</span>
              <span aria-hidden="true">·</span>
              <span>
                {selectedYear === 'all' ? 'Alle Jahre' : `Steuerjahr ${selectedYear}`}
              </span>
              {isSuperAdmin && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono">{metrics.ruleVersion}</span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span>{metrics.legalBasis}</span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {/* Fiscal year segmented control */}
            <div
              className="flex items-center p-0.5 rounded-lg bg-secondary border border-border text-xs"
              role="group"
              aria-label="Steuerjahr wählen"
            >
              {yearOptions.map((y) => (
                <button
                  key={y}
                  type="button"
                  onClick={() => setSelectedYear(y)}
                  className={`px-2.5 py-1.5 rounded-md font-mono tabular-nums font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    selectedYear === y
                      ? 'bg-card text-foreground shadow-xs'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {y}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setSelectedYear('all')}
                className={`px-2.5 py-1.5 rounded-md font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  selectedYear === 'all'
                    ? 'bg-card text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                Alle
              </button>
            </div>

            {canWrite && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    setQuickCaptureDir((cur) => (cur === 'plus' ? null : 'plus'))
                  }
                  className="h-9 px-3.5 rounded-lg bg-primary text-primary-foreground hover:opacity-95 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-opacity"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Einnahme</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setQuickCaptureDir((cur) => (cur === 'minus' ? null : 'minus'))
                  }
                  className="h-9 px-3.5 rounded-lg border border-accent/40 bg-card text-accent hover:bg-accent/5 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                >
                  <Minus className="w-3.5 h-3.5" />
                  <span>Ausgabe</span>
                </button>
              </>
            )}

            {isSuperAdmin && (
              <button
                type="button"
                onClick={handleExportTaxYearJson}
                className="h-9 px-3 rounded-lg border border-border bg-card hover:bg-secondary text-foreground text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                title="Steuerjahr-Konfiguration (Tarifstufen, Grenzen, Absetzbeträge) als JSON exportieren"
              >
                <Download className="w-3.5 h-3.5 text-primary" />
                <span>Steuer-JSON</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => void loadJournal()}
              disabled={loading}
              aria-label="Übersicht aktualisieren"
              className="h-9 w-9 rounded-lg border border-border bg-card hover:bg-secondary text-muted-foreground hover:text-foreground inline-flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </header>

        {/* Feedback banners */}
        {error && (
          <div className="px-4 py-3 rounded-xl border border-destructive/30 bg-destructive/5 text-destructive text-xs flex items-center justify-between gap-3">
            <span>{error}</span>
            <button
              type="button"
              onClick={() => setError(null)}
              className="underline font-medium whitespace-nowrap cursor-pointer"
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
              className="text-primary underline font-medium whitespace-nowrap cursor-pointer"
            >
              OK
            </button>
          </div>
        )}

        {/* Inline Quick Capture Form (+ Einnahme / - Ausgabe) */}
        {quickCaptureDir && canWrite && (
          <section className="bg-card border border-border rounded-xl p-5 space-y-3.5">
            <div className="flex items-center justify-between gap-3">
              <div className="text-sm font-display font-semibold text-foreground">
                {quickCaptureDir === 'plus'
                  ? 'Schnell-Erfassung: Plus (+) Einnahme buchen'
                  : 'Schnell-Erfassung: Minus (−) Ausgabe buchen'}
              </div>
              <button
                type="button"
                onClick={() => setQuickCaptureDir(null)}
                aria-label="Schnell-Erfassung schließen"
                className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-secondary cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form
              onSubmit={handleQuickCaptureSubmit}
              className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5"
            >
              <input
                type="text"
                inputMode="decimal"
                required
                value={quickAmount}
                onChange={(e) => setQuickAmount(e.target.value)}
                placeholder="Bruttobetrag in EUR"
                aria-label="Bruttobetrag in EUR"
                className="h-9 px-3 rounded-lg border border-border bg-background text-xs font-mono tabular-nums text-foreground"
              />
              <select
                value={profile.kleinunternehmerAktiv ? '0' : quickVatRate}
                disabled={profile.kleinunternehmerAktiv}
                onChange={(e) => setQuickVatRate(e.target.value)}
                aria-label="USt-Satz"
                className="h-9 px-2.5 rounded-lg border border-border bg-background text-xs font-mono text-foreground disabled:opacity-60"
              >
                <option value="20">20 % USt</option>
                <option value="13">13 % USt</option>
                <option value="10">10 % USt</option>
                <option value="0">0 % steuerfrei</option>
              </select>
              <select
                value={quickModuleSlug}
                onChange={(e) => setQuickModuleSlug(e.target.value)}
                aria-label="Buchungsbereich"
                className="h-9 px-2.5 rounded-lg border border-border bg-background text-xs text-foreground"
              >
                {quickModuleChoices.map((c) => (
                  <option key={c.slug} value={c.slug}>
                    {c.label}
                  </option>
                ))}
              </select>
              <input
                type="date"
                value={quickDate}
                onChange={(e) => setQuickDate(e.target.value)}
                aria-label="Buchungsdatum"
                className="h-9 px-2.5 rounded-lg border border-border bg-background text-xs font-mono text-foreground"
              />
              <input
                type="text"
                value={quickDescription}
                onChange={(e) => setQuickDescription(e.target.value)}
                placeholder="Beschreibung (z. B. Kundenrechnung)"
                aria-label="Beschreibung"
                className="h-9 px-3 rounded-lg border border-border bg-background text-xs text-foreground"
              />
              <button
                type="submit"
                disabled={quickSaving}
                className={`h-9 px-4 rounded-lg text-xs font-medium text-white whitespace-nowrap cursor-pointer disabled:opacity-50 ${
                  quickCaptureDir === 'plus'
                    ? 'bg-primary hover:opacity-95'
                    : 'bg-accent hover:opacity-95'
                }`}
              >
                {quickSaving
                  ? 'Buche…'
                  : quickCaptureDir === 'plus'
                    ? '+ Einnahme buchen'
                    : '− Ausgabe buchen'}
              </button>
            </form>
          </section>
        )}

        {/* Loading skeleton */}
        {loading && entries.length === 0 ? (
          <div className="space-y-4">
            <div className="h-32 rounded-xl bg-secondary/70 animate-pulse" />
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className="h-64 rounded-xl bg-secondary/60 animate-pulse" />
              <div className="h-64 rounded-xl bg-secondary/60 animate-pulse" />
            </div>
          </div>
        ) : (
          <>
            {/* Hero Focal Anchor Strip: Frei verfügbar + 4 Kernkennzahlen */}
            <section className="bg-card border border-border rounded-xl overflow-hidden">
              <div className="p-5 sm:p-6 flex flex-col lg:flex-row lg:items-end justify-between gap-6">
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">
                    Frei verfügbar nach Rücklagen (USt, SVS & ESt)
                  </div>
                  <div
                    className={`text-3xl sm:text-4xl font-display font-bold font-mono tabular-nums tracking-tight ${
                      metrics.freeAvailableCents >= 0
                        ? 'text-primary'
                        : 'text-accent'
                    }`}
                  >
                    {formatEur(metrics.freeAvailableCents, true)}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    Netto-Cashflow {formatEur(metrics.netCashflowCents, true)} abzüglich{' '}
                    {formatEur(metrics.totalReservesCents)} geschätzter Abgaben-Rücklagen
                  </div>
                </div>

                {/* 4 KPI columns separated by clean vertical dividers */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 lg:gap-6 pt-4 lg:pt-0 border-t lg:border-t-0 border-border">
                  <div>
                    <div className="text-xs text-muted-foreground">Einnahmen (+)</div>
                    <div className="mt-1 text-lg font-mono tabular-nums font-bold text-primary">
                      {formatEur(metrics.totalPlusCents, true)}
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-muted-foreground">
                      Netto {formatEur(metrics.netRevenueCents)}
                    </div>
                  </div>

                  <div>
                    <div className="text-xs text-muted-foreground">Ausgaben (−)</div>
                    <div className="mt-1 text-lg font-mono tabular-nums font-bold text-accent">
                      {formatEur(-metrics.totalMinusCents)}
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-muted-foreground">
                      Netto {formatEur(metrics.netExpenseCents)}
                    </div>
                  </div>

                  <div>
                    <div className="text-xs text-muted-foreground">Netto-Cashflow</div>
                    <div
                      className={`mt-1 text-lg font-mono tabular-nums font-bold ${
                        metrics.netCashflowCents >= 0
                          ? 'text-foreground'
                          : 'text-accent'
                      }`}
                    >
                      {formatEur(metrics.netCashflowCents, true)}
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-muted-foreground">
                      EÜR {formatEur(metrics.operatingProfitCents, true)}
                    </div>
                  </div>

                  <div>
                    <div className="text-xs text-muted-foreground">Rücklagen gesamt</div>
                    <div className="mt-1 text-lg font-mono tabular-nums font-bold text-accent">
                      {formatEur(metrics.totalReservesCents)}
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-muted-foreground">
                      {metrics.entryCount} Buchungen
                    </div>
                  </div>
                </div>
              </div>
            </section>

            {/* 2-Column Analytical Grid */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-stretch">
              {/* Left Column: Steuer- & SVS-Rücklagen + EStG Tarifstufen (aus JSON) */}
              <section className="bg-card border border-border rounded-xl p-5 flex flex-col justify-between space-y-5">
                <div className="space-y-4">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h2 className="text-sm font-display font-semibold text-foreground">
                        Rücklagen & Steuerprognose ({metrics.taxYear})
                      </h2>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {isSuperAdmin
                          ? `Berechnet aus dem Steuerjahr-JSON (${metrics.ruleVersion})`
                          : `Berechnungsgrundlage: Österreichisches Steuerjahr ${metrics.taxYear}`}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setProfileOpen((v) => !v)}
                      className="h-8 px-2.5 rounded-lg border border-border bg-background hover:bg-secondary text-xs font-medium text-foreground inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                    >
                      <SlidersHorizontal className="w-3.5 h-3.5 text-primary" />
                      <span>Steuer-Profil</span>
                      {profileOpen ? (
                        <ChevronUp className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>

                  {/* Collapsible Personal Tax Deductions Panel */}
                  {profileOpen && (
                    <div className="p-3.5 rounded-lg bg-secondary/45 border border-border space-y-3 text-xs">
                      <div className="flex flex-wrap gap-4">
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={profile.kleinunternehmerAktiv}
                            onChange={(e) =>
                              updateProfile({
                                kleinunternehmerAktiv: e.target.checked,
                              })
                            }
                            className="rounded border-border"
                          />
                          <span>Kleinunternehmer (unecht USt-befreit)</span>
                        </label>
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={profile.hatLohnbezug}
                            onChange={(e) =>
                              updateProfile({ hatLohnbezug: e.target.checked })
                            }
                            className="rounded border-border"
                          />
                          <span>Lohnbezug (730 € Freibetrag + VAB)</span>
                        </label>
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={profile.alleinverdiener}
                            onChange={(e) =>
                              updateProfile({ alleinverdiener: e.target.checked })
                            }
                            className="rounded border-border"
                          />
                          <span>AVAB / AEAB</span>
                        </label>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                        <label className="space-y-1">
                          <span className="text-[11px] text-muted-foreground block">
                            Kinder &lt; 18
                          </span>
                          <input
                            type="number"
                            min={0}
                            max={12}
                            value={profile.kinderUnter18}
                            onChange={(e) =>
                              updateProfile({
                                kinderUnter18: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                            className="w-full h-8 px-2 rounded-md border border-border bg-card font-mono tabular-nums text-xs"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-muted-foreground block">
                            Kinder ≥ 18
                          </span>
                          <input
                            type="number"
                            min={0}
                            max={12}
                            value={profile.kinderUeber18}
                            onChange={(e) =>
                              updateProfile({
                                kinderUeber18: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                            className="w-full h-8 px-2 rounded-md border border-border bg-card font-mono tabular-nums text-xs"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-muted-foreground block">
                            Kirchenbeitrag €
                          </span>
                          <input
                            type="number"
                            min={0}
                            max={600}
                            value={profile.kirchenbeitragEuro}
                            onChange={(e) =>
                              updateProfile({
                                kirchenbeitragEuro: Math.max(
                                  0,
                                  Number(e.target.value) || 0
                                ),
                              })
                            }
                            className="w-full h-8 px-2 rounded-md border border-border bg-card font-mono tabular-nums text-xs"
                          />
                        </label>
                        <label className="space-y-1">
                          <span className="text-[11px] text-muted-foreground block">
                            Pendler-km
                          </span>
                          <input
                            type="number"
                            min={0}
                            max={250}
                            value={profile.pendlerKm}
                            onChange={(e) =>
                              updateProfile({
                                pendlerKm: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                            className="w-full h-8 px-2 rounded-md border border-border bg-card font-mono tabular-nums text-xs"
                          />
                        </label>
                      </div>
                    </div>
                  )}

                  {/* Reserve rows separated by hairlines */}
                  <div className="divide-y divide-border text-xs">
                    <div className="py-2.5 flex items-center justify-between gap-3">
                      <div>
                        <div className="font-medium text-foreground">
                          USt-Zahllast / Vorsteuer
                        </div>
                        <div className="text-[11px] text-muted-foreground font-mono tabular-nums">
                          {profile.kleinunternehmerAktiv
                            ? 'Kleinunternehmer-Befreiung aktiv (0,00 €)'
                            : `USt ${formatEur(metrics.vatCollectedCents)} · VSt ${formatEur(metrics.vatInputCents)}`}
                        </div>
                      </div>
                      <div className="text-right font-mono tabular-nums font-semibold">
                        {metrics.vatCreditCents > 0 ? (
                          <span className="text-primary">
                            Guthaben {formatEur(metrics.vatCreditCents)}
                          </span>
                        ) : (
                          <span className="text-accent">
                            {formatEur(metrics.vatReserveCents)}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="py-2.5 flex items-center justify-between gap-3">
                      <div>
                        <div className="font-medium text-foreground">
                          SVS-Rücklage (PV / KV / UV)
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          {metrics.svsReserveCents === 0
                            ? 'Unterhalb der SVS-Versicherungsgrenze'
                            : 'GSVG-Beiträge inkl. Unfallversicherung'}
                        </div>
                      </div>
                      <div className="font-mono tabular-nums font-semibold text-accent">
                        {formatEur(metrics.svsReserveCents)}
                      </div>
                    </div>

                    <div className="py-2.5 flex items-center justify-between gap-3">
                      <div>
                        <div className="font-medium text-foreground">
                          Einkommensteuer-Rücklage (EStG)
                        </div>
                        <div className="text-[11px] text-muted-foreground font-mono tabular-nums">
                          Basis {formatEur(metrics.taxableIncomeCents)} · Grenzsteuersatz{' '}
                          {metrics.marginalTaxRatePercent} % · Effektiv{' '}
                          {metrics.effectiveTaxRatePercent} %
                        </div>
                      </div>
                      <div className="font-mono tabular-nums font-semibold text-accent">
                        {formatEur(metrics.estReserveCents)}
                      </div>
                    </div>

                    <div className="py-2.5 flex items-center justify-between gap-3 text-[11px] text-muted-foreground">
                      <span>
                        Abgezogen: Grundfreibetrag {formatEur(metrics.gewinnfreibetragCents)}
                        {metrics.sonderausgabenCents > 0
                          ? ` · Sonderausgaben ${formatEur(metrics.sonderausgabenCents)}`
                          : ''}
                        {metrics.absetzbetraegeCents > 0
                          ? ` · Absetzbeträge ${formatEur(metrics.absetzbetraegeCents)}`
                          : ''}
                      </span>
                    </div>
                  </div>
                </div>

                {/* EStG Tariff Brackets from JSON */}
                <div className="pt-3 border-t border-border space-y-2">
                  <div className="text-xs font-semibold text-foreground">
                    {isSuperAdmin
                      ? 'EStG-Tarifstufen im aktiven Steuerjahr-JSON'
                      : `EStG-Tarifstufen ${metrics.taxYear}`}
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-[11px] text-left">
                      <thead className="text-muted-foreground border-b border-border">
                        <tr>
                          <th className="py-1.5 pr-2 font-medium">Stufe</th>
                          <th className="py-1.5 px-2 font-medium text-right">Satz</th>
                          <th className="py-1.5 px-2 font-medium text-right">
                            Anteil Basis
                          </th>
                          <th className="py-1.5 pl-2 font-medium text-right">Steuer</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {metrics.bracketBreakdown.map((b) => (
                          <tr
                            key={`${b.lowerEur}-${b.ratePercent}`}
                            className={
                              b.sliceEur > 0
                                ? 'text-foreground font-medium'
                                : 'text-muted-foreground'
                            }
                          >
                            <td className="py-1.5 pr-2 truncate max-w-[180px]">
                              {b.label}
                            </td>
                            <td className="py-1.5 px-2 text-right font-mono tabular-nums">
                              {b.ratePercent} %
                            </td>
                            <td className="py-1.5 px-2 text-right font-mono tabular-nums">
                              {formatEurRaw(b.sliceEur)}
                            </td>
                            <td className="py-1.5 pl-2 text-right font-mono tabular-nums">
                              {formatEurRaw(b.taxEur)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </section>

              {/* Right Column: Personen-Grenzen-Ampeln & Monatsverlauf */}
              <section className="bg-card border border-border rounded-xl p-5 flex flex-col justify-between space-y-6">
                <div className="space-y-4">
                  <div>
                    <h2 className="text-sm font-display font-semibold text-foreground">
                      Gesetzliche Grenzen & Ampeln
                    </h2>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {isSuperAdmin
                        ? 'Automatische Überwachung anhand der Jahreswerte aus dem Steuer-JSON'
                        : `Automatische Überwachung anhand der gesetzlichen Jahreswerte ${metrics.taxYear}`}
                    </p>
                  </div>

                  <div className="space-y-4">
                    {metrics.thresholds.map((th) => {
                      const barWidth = Math.min(100, Math.max(0, th.percent));
                      const barColorClass =
                        th.status === 'exceeded'
                          ? 'bg-destructive'
                          : th.status === 'warn'
                            ? 'bg-accent'
                            : 'bg-primary';
                      const statusTextClass =
                        th.status === 'exceeded'
                          ? 'text-destructive font-semibold'
                          : th.status === 'warn'
                            ? 'text-accent font-semibold'
                            : 'text-primary font-medium';

                      return (
                        <div key={th.id} className="space-y-1.5">
                          <div className="flex items-baseline justify-between gap-2 text-xs">
                            <span className="font-medium text-foreground">
                              {th.label}
                            </span>
                            <span className={`text-[11px] whitespace-nowrap ${statusTextClass}`}>
                              {th.statusLabel} · {th.percent.toFixed(1)} %
                            </span>
                          </div>
                          <div className="h-2 w-full rounded-full bg-secondary overflow-hidden">
                            <div
                              className={`h-full rounded-full transition-all duration-200 ${barColorClass}`}
                              style={{ width: `${barWidth}%` }}
                            />
                          </div>
                          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                            <span>{th.legalNote}</span>
                            <span className="font-mono tabular-nums">
                              {formatEur(th.currentCents)} / {formatEur(th.limitCents)}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* 12-Month Plus/Minus Cashflow Chart */}
                <div className="pt-4 border-t border-border space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-xs font-semibold text-foreground">
                      Monatsverlauf (Plus vs. Minus)
                    </div>
                    <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
                      <span className="inline-flex items-center gap-1">
                        <span className="w-2.5 h-2.5 rounded-xs bg-primary inline-block" />
                        Einnahmen (+)
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span className="w-2.5 h-2.5 rounded-xs bg-accent inline-block" />
                        Ausgaben (−)
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-12 gap-1.5 items-end h-32 pt-2">
                    {metrics.monthlySeries.map((pt) => {
                      const plusH = Math.round(
                        (Math.max(0, pt.plusCents) / maxMonthlyBarCents) * 100
                      );
                      const minusH = Math.round(
                        (Math.max(0, pt.minusCents) / maxMonthlyBarCents) * 100
                      );
                      return (
                        <div
                          key={pt.monthIndex}
                          className="flex flex-col items-center gap-1 h-full justify-end"
                          title={`${pt.monthLabel}: Plus ${formatEur(pt.plusCents)} · Minus ${formatEur(pt.minusCents)} · Netto ${formatEur(pt.netCents, true)}`}
                        >
                          <div className="w-full flex items-end justify-center gap-0.5 h-24">
                            <div
                              className="w-1/2 rounded-t-xs bg-primary/85 transition-all"
                              style={{
                                height: `${pt.plusCents > 0 ? Math.max(4, plusH) : 0}%`,
                              }}
                            />
                            <div
                              className="w-1/2 rounded-t-xs bg-accent/85 transition-all"
                              style={{
                                height: `${pt.minusCents > 0 ? Math.max(4, minusH) : 0}%`,
                              }}
                            />
                          </div>
                          <span className="text-[10px] font-mono text-muted-foreground">
                            {pt.monthLabel}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </section>
            </div>

            {/* Clickable Domain / Module Streams */}
            <section className="bg-card border border-border rounded-xl overflow-hidden">
              <div className="px-5 py-4 border-b border-border flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-display font-semibold text-foreground">
                    Bereiche &amp; Einkommensquellen
                  </h2>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Klicke einen Bereich an, um ihn direkt zu öffnen oder die Buchungen darunter zu filtern.
                  </p>
                </div>
                {domainFilter && (
                  <button
                    type="button"
                    onClick={() => setDomainFilter(null)}
                    className="text-xs text-primary underline font-medium cursor-pointer"
                  >
                    Filter „{domainFilter}“ zurücksetzen
                  </button>
                )}
              </div>

              {metrics.domainStreams.length === 0 ? (
                <div className="p-8 text-center space-y-3">
                  <div className="text-sm font-medium text-foreground">
                    Noch keine Plus/Minus-Buchungen im gewählten Zeitraum
                  </div>
                  <p className="text-xs text-muted-foreground max-w-md mx-auto">
                    Sobald Einnahmen (+) oder Ausgaben (−) über einen Bereich oder die Schnell-Erfassung gebucht werden, erscheinen hier alle Salden und Rücklagen live.
                  </p>
                  {canWrite && (
                    <div className="flex items-center justify-center gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setQuickCaptureDir('plus')}
                        className="h-9 px-4 rounded-lg bg-primary text-primary-foreground text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Erste Einnahme erfassen</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setQuickCaptureDir('minus')}
                        className="h-9 px-4 rounded-lg border border-border bg-card hover:bg-secondary text-foreground text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Minus className="w-3.5 h-3.5" />
                        <span>Erste Ausgabe erfassen</span>
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-secondary/50 text-muted-foreground border-b border-border">
                      <tr>
                        <th className="px-5 py-2.5 font-medium">Bereich</th>
                        <th className="px-4 py-2.5 font-medium text-right">Buchungen</th>
                        <th className="px-4 py-2.5 font-medium text-right">Plus (+)</th>
                        <th className="px-4 py-2.5 font-medium text-right">Minus (−)</th>
                        <th className="px-4 py-2.5 font-medium text-right">Netto-Saldo</th>
                        <th className="px-5 py-2.5 font-medium text-right">Ansicht</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {metrics.domainStreams.map((stream) => {
                        const isFiltered = domainFilter === stream.domain;
                        return (
                          <tr
                            key={stream.moduleSlug}
                            className={`transition-colors ${
                              isFiltered
                                ? 'bg-primary/5'
                                : 'hover:bg-secondary/35'
                            }`}
                          >
                            <td className="px-5 py-3">
                              <button
                                type="button"
                                onClick={() =>
                                  setDomainFilter((cur) =>
                                    cur === stream.domain ? null : stream.domain
                                  )
                                }
                                className="text-left cursor-pointer"
                              >
                                <div className="font-medium text-foreground">
                                  {stream.moduleName}
                                </div>
                                <div className="text-[11px] text-muted-foreground font-mono">
                                  {stream.domain}
                                </div>
                              </button>
                            </td>
                            <td className="px-4 py-3 text-right font-mono tabular-nums text-muted-foreground">
                              {stream.entryCount}
                            </td>
                            <td className="px-4 py-3 text-right font-mono tabular-nums text-primary">
                              {formatEur(stream.plusCents, true)}
                            </td>
                            <td className="px-4 py-3 text-right font-mono tabular-nums text-accent">
                              {formatEur(-stream.minusCents)}
                            </td>
                            <td
                              className={`px-4 py-3 text-right font-mono tabular-nums font-semibold ${
                                stream.netCents >= 0 ? 'text-primary' : 'text-accent'
                              }`}
                            >
                              {formatEur(stream.netCents, true)}
                            </td>
                            <td className="px-5 py-3 text-right whitespace-nowrap">
                              {stream.linkedModuleId ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onNavigateModule(stream.linkedModuleId!)
                                  }
                                  className="text-xs font-medium text-primary hover:underline inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <span>Öffnen</span>
                                  <ChevronRight className="w-3.5 h-3.5" />
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setDomainFilter((cur) =>
                                      cur === stream.domain ? null : stream.domain
                                    )
                                  }
                                  className="text-xs text-muted-foreground hover:text-foreground cursor-pointer"
                                >
                                  {isFiltered ? 'Gefiltert' : 'Filtern'}
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Recent Journal Entries */}
            {visibleRecentEntries.length > 0 && (
              <section className="bg-card border border-border rounded-xl overflow-hidden">
                <div className="px-5 py-4 border-b border-border flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-display font-semibold text-foreground">
                      Letzte Buchungen im gemeinsamen Journal
                    </h2>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      Revisionssicheres Buchungsjournal · Korrekturen erfolgen per BAO-Storno
                    </p>
                  </div>
                  <span className="text-[11px] font-mono tabular-nums text-muted-foreground">
                    {visibleRecentEntries.length} angezeigt
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-secondary/50 text-muted-foreground border-b border-border">
                      <tr>
                        <th className="px-5 py-2.5 font-medium">Belegnr.</th>
                        <th className="px-4 py-2.5 font-medium">Datum</th>
                        <th className="px-4 py-2.5 font-medium">Bereich</th>
                        <th className="px-4 py-2.5 font-medium">Beschreibung</th>
                        <th className="px-4 py-2.5 font-medium text-right">Betrag</th>
                        <th className="px-5 py-2.5 font-medium text-right">Status / Storno</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {visibleRecentEntries.map((entry) => {
                        const isStorno = entry.entryType === 'storno';
                        const isReversed = Boolean(entry.reversedByStornoId);
                        return (
                          <tr
                            key={entry.id}
                            className={
                              isStorno || isReversed
                                ? 'bg-secondary/25 text-muted-foreground'
                                : 'hover:bg-secondary/25'
                            }
                          >
                            <td className="px-5 py-2.5 font-mono text-[11px] whitespace-nowrap text-foreground">
                              {entry.docNumber}
                            </td>
                            <td className="px-4 py-2.5 font-mono tabular-nums whitespace-nowrap">
                              {entry.bookingDate}
                            </td>
                            <td className="px-4 py-2.5 whitespace-nowrap">
                              {entry.moduleName}
                            </td>
                            <td className="px-4 py-2.5 max-w-xs truncate">
                              <span className={isReversed ? 'line-through' : ''}>
                                {entry.description}
                              </span>
                            </td>
                            <td
                              className={`px-4 py-2.5 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                                entry.signedCents >= 0
                                  ? 'text-primary'
                                  : 'text-accent'
                              }`}
                            >
                              <span className="inline-flex items-center gap-0.5">
                                {entry.signedCents >= 0 ? (
                                  <ArrowUpRight className="w-3.5 h-3.5" />
                                ) : (
                                  <ArrowDownRight className="w-3.5 h-3.5" />
                                )}
                                {formatEur(entry.signedCents, true)}
                              </span>
                            </td>
                            <td className="px-5 py-2.5 text-right whitespace-nowrap">
                              {isStorno ? (
                                <span className="text-[11px] font-mono text-muted-foreground">
                                  Storno zu #{entry.stornoOfId}
                                </span>
                              ) : isReversed ? (
                                <span className="text-[11px] font-mono text-muted-foreground">
                                  Storniert (#{entry.reversedByStornoId})
                                </span>
                              ) : canWrite ? (
                                <button
                                  type="button"
                                  onClick={() => void handleStorno(entry)}
                                  disabled={stornoBusyId === entry.id}
                                  className="h-7 px-2.5 rounded-md border border-border hover:border-accent/50 hover:text-accent text-[11px] font-medium inline-flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
                                >
                                  <RotateCcw className="w-3 h-3" />
                                  <span>
                                    {stornoBusyId === entry.id
                                      ? 'Storniere…'
                                      : 'Storno'}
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
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
