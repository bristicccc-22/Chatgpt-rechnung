import {
  evaluateProgressiveTax,
  eurosToCents,
  parseNumericValue,
  roundMoney,
  summarizeJournalEntries,
  type JournalSummaryByModule,
  type ModuleAccountingConfig,
  type TaxBracket,
} from './accountingEngine.ts';

export interface OverviewPersonalProfile {
  kleinunternehmerAktiv: boolean;
  hatLohnbezug: boolean;
  kinderUnter18: number;
  kinderUeber18: number;
  alleinverdiener: boolean;
  kirchenbeitragEuro: number;
  pendlerKm: number;
}

export const DEFAULT_OVERVIEW_PERSONAL_PROFILE: OverviewPersonalProfile = {
  kleinunternehmerAktiv: false,
  hatLohnbezug: false,
  kinderUnter18: 0,
  kinderUeber18: 0,
  alleinverdiener: false,
  kirchenbeitragEuro: 0,
  pendlerKm: 0,
};

export interface OverviewJournalInput {
  id: number;
  moduleSlug: string;
  moduleName: string;
  domain: string;
  entryType: 'normal' | 'storno';
  direction: 'plus' | 'minus';
  grossCents: number;
  netCents: number;
  vatCents: number;
  signedCents: number;
  bookingDate: string;
}

export interface ThresholdAlertItem {
  id: string;
  label: string;
  legalNote: string;
  currentCents: number;
  limitCents: number;
  percent: number;
  status: 'ok' | 'warn' | 'exceeded';
  statusLabel: string;
}

export interface EstBracketBreakdownItem {
  label: string;
  ratePercent: number;
  lowerEur: number;
  upperEur: number | null;
  sliceEur: number;
  taxEur: number;
}

export interface MonthlyCashflowPoint {
  monthIndex: number;
  monthLabel: string;
  plusCents: number;
  minusCents: number;
  netCents: number;
}

export interface OverviewDomainStream extends JournalSummaryByModule {
  linkedModuleId: number | null;
}

export interface OverviewMetricsResult {
  taxYear: number;
  ruleVersion: string;
  legalBasis: string;
  entryCount: number;
  // Cashflow (Brutto)
  totalPlusCents: number;
  totalMinusCents: number;
  netCashflowCents: number;
  // EÜR (Netto)
  netRevenueCents: number;
  netExpenseCents: number;
  operatingProfitCents: number;
  // USt
  vatCollectedCents: number;
  vatInputCents: number;
  vatReserveCents: number;
  vatCreditCents: number;
  // SVS & ESt
  svsReserveCents: number;
  gewinnfreibetragCents: number;
  sonderausgabenCents: number;
  taxableIncomeCents: number;
  estGrossCents: number;
  absetzbetraegeCents: number;
  estReserveCents: number;
  marginalTaxRatePercent: number;
  effectiveTaxRatePercent: number;
  // Summary
  totalReservesCents: number;
  freeAvailableCents: number;
  // Breakdowns
  thresholds: ThresholdAlertItem[];
  bracketBreakdown: EstBracketBreakdownItem[];
  monthlySeries: MonthlyCashflowPoint[];
  domainStreams: OverviewDomainStream[];
}

export const DEFAULT_ESTG_BRACKETS_2026: TaxBracket[] = [
  { upTo: 13308, rate: 0, label: 'Grundfreibetrag (0 %)' },
  { upTo: 21617, rate: 20, label: 'Stufe 1 (20 %)' },
  { upTo: 35836, rate: 30, label: 'Stufe 2 (30 %)' },
  { upTo: 69166, rate: 40, label: 'Stufe 3 (40 %)' },
  { upTo: 103072, rate: 48, label: 'Stufe 4 (48 %)' },
  { upTo: 1000000, rate: 50, label: 'Stufe 5 (50 %)' },
  { upTo: null, rate: 55, label: 'Spitzenstufe (55 %)' },
];

/**
 * Default Austrian 2026 Tax Year JSON configuration embedded in the Übersicht module.
 * Maintainable purely via JSON upload when Austrian tax legislation changes (e.g., 2027+).
 */
export const DEFAULT_OVERVIEW_TAX_CONFIG_2026: ModuleAccountingConfig = {
  domain: 'uebersicht',
  ruleVersion: 'AT-2026.1',
  taxYear: 2026,
  appendOnlyLocked: true,
  readsCollections: ['buchungs_journal'],
  writesCollections: [],
  taxConfig: {
    year: 2026,
    version: 'AT-2026.1',
    legalBasis: 'EStG, UStG & GSVG Österreich — Steuerjahr 2026',
    parameters: {
      kleinunternehmer_grenze: 55000,
      svs_versicherungsgrenze: 6613.2,
      svs_satz_gesamt: 26.83,
      svs_uv_monat: 12.07,
      svs_hoechstbeitragsgrundlage_jahr: 94080,
      geringfuegigkeit_monat: 551.1,
      geringfuegigkeit_jahr: 6613.2,
      veranlagungsfreibetrag: 730,
      gewinnfreibetrag_satz: 15,
      gewinnfreibetrag_max_basis: 33000,
      verkehrsabsetzbetrag: 487,
      pensionistenabsetzbetrag_max: 1002,
      familienbonus_kind_unter18: 2000,
      familienbonus_kind_ueber18: 700,
      avab_basis_1kind: 601,
      avab_zuschlag_weiteres_kind: 213,
      kirchenbeitrag_max: 600,
      pendlereuro_pro_km: 6,
    },
    brackets: {
      estg: DEFAULT_ESTG_BRACKETS_2026,
    },
  },
  calcRules: [],
};

/**
 * Ready-to-import frozen-core-bundle/v1 JSON for the Übersicht module.
 * Can be exported, edited for new tax years (2027+), and re-uploaded via JSON Upload.
 */
export function buildOverviewModuleExportBundle(
  currentConfig?: ModuleAccountingConfig | null
) {
  const effectiveConfig = currentConfig ?? DEFAULT_OVERVIEW_TAX_CONFIG_2026;
  return {
    schemaVersion: 'frozen-core-bundle/v1',
    bundleType: 'module',
    collections: [],
    modules: [
      {
        name: 'Übersicht',
        slug: 'uebersicht',
        parentNameOrSlug: null,
        moduleType: 'feature',
        executionLayer: 'frontend',
        frontendVisible: true,
        stateJson: {
          headline: 'Finanz- & Steuer-Übersicht',
          subtitle:
            'Gesamt-Plus/Minus aller aktiven Module, Rücklagen (USt, SVS, ESt), Frei verfügbar und gesetzliche Grenzen.',
          layoutVariant: 'grid',
          appComponent: 'accounting_overview',
          accountingConfig: effectiveConfig,
          blocks: [],
        },
      },
    ],
  };
}

const MONTH_LABELS_DE = [
  'Jän',
  'Feb',
  'Mär',
  'Apr',
  'Mai',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Okt',
  'Nov',
  'Dez',
];

function getTaxParam(
  params: Record<string, number | string | boolean> | undefined,
  key: string,
  fallback: number
): number {
  if (!params || params[key] === undefined) return fallback;
  const parsed = parseNumericValue(params[key]);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function buildBracketBreakdown(
  taxableEur: number,
  brackets: readonly TaxBracket[]
): {
  breakdown: EstBracketBreakdownItem[];
  marginalRatePercent: number;
} {
  const ordered = [...brackets].sort((a, b) => {
    if (a.upTo === null) return 1;
    if (b.upTo === null) return -1;
    return a.upTo - b.upTo;
  });

  let lowerBound = 0;
  let marginalRatePercent = 0;
  const breakdown: EstBracketBreakdownItem[] = [];

  for (const b of ordered) {
    const ratePercent = b.rate > 1 ? b.rate : roundMoney(b.rate * 100, 2);
    const rateFactor = ratePercent / 100;
    const upper = b.upTo;
    const effectiveUpper =
      upper === null ? taxableEur : Math.min(taxableEur, upper);
    const sliceEur =
      taxableEur > lowerBound ? roundMoney(Math.max(0, effectiveUpper - lowerBound), 2) : 0;
    const taxEur = roundMoney(sliceEur * rateFactor, 2);

    if (sliceEur > 0) {
      marginalRatePercent = ratePercent;
    }

    breakdown.push({
      label: b.label || `${ratePercent} % Tarifstufe`,
      ratePercent,
      lowerEur: lowerBound,
      upperEur: upper,
      sliceEur,
      taxEur,
    });

    if (upper !== null) {
      lowerBound = Math.max(lowerBound, upper);
    } else {
      break;
    }
  }

  return { breakdown, marginalRatePercent };
}

function makeThresholdAlert(params: {
  id: string;
  label: string;
  legalNote: string;
  currentCents: number;
  limitEur: number;
}): ThresholdAlertItem {
  const limitCents = Math.max(1, eurosToCents(params.limitEur));
  const safeCurrent = Math.max(0, params.currentCents);
  const percent = roundMoney((safeCurrent / limitCents) * 100, 1);

  let status: ThresholdAlertItem['status'] = 'ok';
  let statusLabel = 'Im Rahmen';
  if (safeCurrent > limitCents) {
    status = 'exceeded';
    statusLabel = 'Überschritten';
  } else if (percent >= 80) {
    status = 'warn';
    statusLabel = 'Achtung (≥ 80 %)';
  }

  return {
    id: params.id,
    label: params.label,
    legalNote: params.legalNote,
    currentCents: safeCurrent,
    limitCents,
    percent,
    status,
    statusLabel,
  };
}

/**
 * Computes the complete Deniz3 Dashboard financial & Austrian tax overview strictly from:
 * 1. The shared append-only Plus/Minus journal entries, and
 * 2. The module's declarative JSON `accountingConfig.taxConfig` (updateable via JSON upload).
 */
export function computeOverviewMetrics(params: {
  entries: ReadonlyArray<OverviewJournalInput>;
  accountingConfig?: ModuleAccountingConfig | null;
  selectedYear?: number | 'all';
  profile?: Partial<OverviewPersonalProfile>;
  siteModules?: ReadonlyArray<{ id: number; slug: string; name: string }>;
}): OverviewMetricsResult {
  const defaultParams = DEFAULT_OVERVIEW_TAX_CONFIG_2026.taxConfig!.parameters;
  const cfg = params.accountingConfig ?? DEFAULT_OVERVIEW_TAX_CONFIG_2026;
  const taxCfg = cfg.taxConfig ?? DEFAULT_OVERVIEW_TAX_CONFIG_2026.taxConfig!;
  const p = { ...defaultParams, ...(taxCfg.parameters ?? {}) };

  const brackets =
    taxCfg.brackets?.estg && taxCfg.brackets.estg.length > 0
      ? taxCfg.brackets.estg
      : taxCfg.brackets?.estg_2026 && taxCfg.brackets.estg_2026.length > 0
        ? taxCfg.brackets.estg_2026
        : DEFAULT_ESTG_BRACKETS_2026;

  const profile: OverviewPersonalProfile = {
    ...DEFAULT_OVERVIEW_PERSONAL_PROFILE,
    ...(params.profile ?? {}),
  };

  const selectedYear = params.selectedYear ?? taxCfg.year ?? 2026;

  const filteredEntries =
    selectedYear === 'all'
      ? params.entries
      : params.entries.filter((e) =>
          String(e.bookingDate ?? '').startsWith(`${selectedYear}-`)
        );

  const summary = summarizeJournalEntries(filteredEntries);

  // Compute net revenue / net expenses properly respecting Storno entries
  let netRevenueCents = 0;
  let netExpenseCents = 0;

  const monthlyMap = new Map<number, MonthlyCashflowPoint>();
  for (let m = 0; m < 12; m++) {
    monthlyMap.set(m, {
      monthIndex: m,
      monthLabel: MONTH_LABELS_DE[m],
      plusCents: 0,
      minusCents: 0,
      netCents: 0,
    });
  }

  for (const e of filteredEntries) {
    const signed = Number(e.signedCents) || 0;
    const netAbs = Math.abs(Number(e.netCents) || 0);
    const monthNum = Number(String(e.bookingDate ?? '').slice(5, 7));
    const mSlot =
      Number.isInteger(monthNum) && monthNum >= 1 && monthNum <= 12
        ? monthlyMap.get(monthNum - 1)
        : undefined;

    if (e.entryType === 'storno') {
      if (signed < 0) {
        // Storno reversing an original plus entry
        netRevenueCents -= netAbs;
        if (mSlot) mSlot.plusCents += signed;
      } else {
        // Storno reversing an original minus entry
        netExpenseCents -= netAbs;
        if (mSlot) mSlot.minusCents -= signed;
      }
    } else if (signed >= 0) {
      netRevenueCents += netAbs;
      if (mSlot) mSlot.plusCents += signed;
    } else {
      netExpenseCents += netAbs;
      if (mSlot) mSlot.minusCents += Math.abs(signed);
    }

    if (mSlot) {
      mSlot.netCents += signed;
    }
  }

  const operatingProfitCents = netRevenueCents - netExpenseCents;

  // USt reserve (0 if Kleinunternehmer active)
  const vatBalance = summary.vatCollectedCents - summary.vatInputCents;
  const vatReserveCents = profile.kleinunternehmerAktiv
    ? 0
    : Math.max(0, vatBalance);
  const vatCreditCents = profile.kleinunternehmerAktiv
    ? 0
    : Math.max(0, -vatBalance);

  // SVS reserve (GSVG parameters from JSON)
  const svsLimitEur = getTaxParam(p, 'svs_versicherungsgrenze', 6613.2);
  const svsRatePercent = getTaxParam(p, 'svs_satz_gesamt', 26.83);
  const svsUvMonthEur = getTaxParam(p, 'svs_uv_monat', 12.07);
  const svsMaxBaseEur = getTaxParam(
    p,
    'svs_hoechstbeitragsgrundlage_jahr',
    94080
  );

  const profitEur = Math.max(0, operatingProfitCents / 100);
  let svsReserveEur = 0;
  if (profitEur > svsLimitEur) {
    const contribBase = Math.min(profitEur, svsMaxBaseEur);
    svsReserveEur = roundMoney(
      contribBase * (svsRatePercent / 100) + svsUvMonthEur * 12,
      2
    );
  }
  const svsReserveCents = eurosToCents(svsReserveEur);

  // Gewinnfreibetrag (15% Grundfreibetrag up to 33.000 EUR profit after SVS)
  const gfbRate = getTaxParam(p, 'gewinnfreibetrag_satz', 15);
  const gfbMaxBasis = getTaxParam(p, 'gewinnfreibetrag_max_basis', 33000);
  const profitAfterSvsEur = Math.max(0, profitEur - svsReserveEur);
  const gewinnfreibetragEur = roundMoney(
    Math.min(profitAfterSvsEur, gfbMaxBasis) * (gfbRate / 100),
    2
  );
  const gewinnfreibetragCents = eurosToCents(gewinnfreibetragEur);

  // Sonderausgaben (Kirchenbeitrag capped at JSON max) + 730 EUR Veranlagungsfreibetrag if Lohnbezug
  const kirchenMax = getTaxParam(p, 'kirchenbeitrag_max', 600);
  const kirchenEur = Math.min(
    kirchenMax,
    Math.max(0, Number(profile.kirchenbeitragEuro) || 0)
  );
  const veranlagungFrei = profile.hatLohnbezug
    ? Math.min(
        profitAfterSvsEur,
        getTaxParam(p, 'veranlagungsfreibetrag', 730)
      )
    : 0;
  const sonderausgabenEur = roundMoney(kirchenEur + veranlagungFrei, 2);
  const sonderausgabenCents = eurosToCents(sonderausgabenEur);

  const taxableIncomeEur = roundMoney(
    Math.max(0, profitAfterSvsEur - gewinnfreibetragEur - sonderausgabenEur),
    2
  );
  const taxableIncomeCents = eurosToCents(taxableIncomeEur);

  // ESt progressive calculation from JSON tariff brackets
  const estGrossEur = evaluateProgressiveTax(taxableIncomeEur, brackets);
  const estGrossCents = eurosToCents(estGrossEur);
  const { breakdown: bracketBreakdown, marginalRatePercent } =
    buildBracketBreakdown(taxableIncomeEur, brackets);

  // Absetzbeträge (from JSON parameters)
  const famBonusU18 = getTaxParam(p, 'familienbonus_kind_unter18', 2000);
  const famBonusO18 = getTaxParam(p, 'familienbonus_kind_ueber18', 700);
  const avabBase = getTaxParam(p, 'avab_basis_1kind', 601);
  const avabExtra = getTaxParam(p, 'avab_zuschlag_weiteres_kind', 213);
  const pendlerEuroProKm = getTaxParam(p, 'pendlereuro_pro_km', 6);
  const verkehrsAbsetz = getTaxParam(p, 'verkehrsabsetzbetrag', 487);

  const kidsU18 = Math.max(0, Math.floor(Number(profile.kinderUnter18) || 0));
  const kidsO18 = Math.max(0, Math.floor(Number(profile.kinderUeber18) || 0));
  const totalKids = kidsU18 + kidsO18;

  let absetzEur = kidsU18 * famBonusU18 + kidsO18 * famBonusO18;
  if (profile.alleinverdiener && totalKids > 0) {
    absetzEur += avabBase + Math.max(0, totalKids - 1) * avabExtra;
  }
  const pendlerKm = Math.max(0, Number(profile.pendlerKm) || 0);
  if (pendlerKm > 0) {
    absetzEur += pendlerKm * pendlerEuroProKm;
  }
  if (profile.hatLohnbezug) {
    absetzEur += verkehrsAbsetz;
  }
  const absetzbetraegeCents = eurosToCents(roundMoney(absetzEur, 2));

  const estReserveCents = Math.max(0, estGrossCents - absetzbetraegeCents);
  const effectiveTaxRatePercent =
    taxableIncomeCents > 0
      ? roundMoney((estReserveCents / taxableIncomeCents) * 100, 1)
      : 0;

  const totalReservesCents = vatReserveCents + svsReserveCents + estReserveCents;
  const freeAvailableCents = summary.netCashflowCents - totalReservesCents;

  // Threshold monitors (Grenzen-Ampeln from JSON parameters)
  const kuLimitEur = getTaxParam(p, 'kleinunternehmer_grenze', 55000);
  const geringfuegigkeitJahrEur = getTaxParam(
    p,
    'geringfuegigkeit_jahr',
    6613.2
  );

  const thresholds: ThresholdAlertItem[] = [
    makeThresholdAlert({
      id: 'kleinunternehmer',
      label: 'Kleinunternehmergrenze (§ 6 Abs 1 Z 27 UStG)',
      legalNote: `Jahresumsatz-Grenze laut JSON (${kuLimitEur.toLocaleString('de-AT')} €)`,
      currentCents: Math.max(0, summary.totalPlusCents),
      limitEur: kuLimitEur,
    }),
    makeThresholdAlert({
      id: 'svs',
      label: 'SVS-Versicherungsgrenze (GSVG)',
      legalNote: `Jahresgewinn-Grenze (${svsLimitEur.toLocaleString('de-AT', {
        minimumFractionDigits: 2,
      })} €)`,
      currentCents: Math.max(0, operatingProfitCents),
      limitEur: svsLimitEur,
    }),
    makeThresholdAlert({
      id: 'geringfuegigkeit',
      label: 'Geringfügigkeitsgrenze / AMS-Check',
      legalNote: `Jahres-Richtwert (${geringfuegigkeitJahrEur.toLocaleString('de-AT', {
        minimumFractionDigits: 2,
      })} €)`,
      currentCents: Math.max(0, operatingProfitCents),
      limitEur: geringfuegigkeitJahrEur,
    }),
  ];

  // Clickable domain streams linked to site modules
  const modLookup = new Map<string, number>();
  for (const mod of params.siteModules ?? []) {
    modLookup.set(mod.slug.toLowerCase(), mod.id);
    modLookup.set(mod.name.toLowerCase(), mod.id);
  }

  const domainStreams: OverviewDomainStream[] = summary.byModule.map((item) => ({
    ...item,
    linkedModuleId:
      modLookup.get(item.moduleSlug.toLowerCase()) ??
      modLookup.get(item.domain.toLowerCase()) ??
      modLookup.get(item.moduleName.toLowerCase()) ??
      null,
  }));

  return {
    taxYear: typeof selectedYear === 'number' ? selectedYear : taxCfg.year,
    ruleVersion: cfg.ruleVersion || taxCfg.version || 'AT-2026.1',
    legalBasis:
      taxCfg.legalBasis || 'EStG, UStG & GSVG Österreich — Steuerjahr 2026',
    entryCount: filteredEntries.length,
    totalPlusCents: summary.totalPlusCents,
    totalMinusCents: summary.totalMinusCents,
    netCashflowCents: summary.netCashflowCents,
    netRevenueCents,
    netExpenseCents,
    operatingProfitCents,
    vatCollectedCents: summary.vatCollectedCents,
    vatInputCents: summary.vatInputCents,
    vatReserveCents,
    vatCreditCents,
    svsReserveCents,
    gewinnfreibetragCents,
    sonderausgabenCents,
    taxableIncomeCents,
    estGrossCents,
    absetzbetraegeCents,
    estReserveCents,
    marginalTaxRatePercent: marginalRatePercent,
    effectiveTaxRatePercent,
    totalReservesCents,
    freeAvailableCents,
    thresholds,
    bracketBreakdown,
    monthlySeries: Array.from(monthlyMap.values()),
    domainStreams,
  };
}
