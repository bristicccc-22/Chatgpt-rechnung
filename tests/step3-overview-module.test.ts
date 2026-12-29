import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOverviewModuleExportBundle,
  computeOverviewMetrics,
  DEFAULT_OVERVIEW_TAX_CONFIG_2026,
  type OverviewJournalInput,
} from '../src/lib/overviewTaxEngine.ts';
import { sanitizeModuleState } from '../src/server/bundleSync.ts';

test('computeOverviewMetrics computes Plus/Minus, USt, SVS, Gewinnfreibetrag, ESt & Frei verfügbar for Austrian 2026 rules', () => {
  const entries: OverviewJournalInput[] = [
    {
      id: 1,
      moduleSlug: 'unternehmen',
      moduleName: 'Unternehmen',
      domain: 'unternehmen',
      entryType: 'normal',
      direction: 'plus',
      grossCents: 4800000, // 48.000 EUR brutto
      netCents: 4000000, // 40.000 EUR netto
      vatCents: 800000, // 8.000 EUR USt (20%)
      signedCents: 4800000,
      bookingDate: '2026-03-15',
    },
    {
      id: 2,
      moduleSlug: 'fahrzeug',
      moduleName: 'Fahrzeug',
      domain: 'fahrzeug',
      entryType: 'normal',
      direction: 'minus',
      grossCents: 1200000, // 12.000 EUR brutto
      netCents: 1000000, // 10.000 EUR netto
      vatCents: 200000, // 2.000 EUR VSt (20%)
      signedCents: -1200000,
      bookingDate: '2026-04-10',
    },
  ];

  const res = computeOverviewMetrics({
    entries,
    accountingConfig: DEFAULT_OVERVIEW_TAX_CONFIG_2026,
    selectedYear: 2026,
    siteModules: [{ id: 7, slug: 'fahrzeug', name: 'Fahrzeug' }],
  });

  // Cashflow & EÜR
  assert.equal(res.totalPlusCents, 4800000);
  assert.equal(res.totalMinusCents, 1200000);
  assert.equal(res.netCashflowCents, 3600000);
  assert.equal(res.netRevenueCents, 4000000);
  assert.equal(res.netExpenseCents, 1000000);
  assert.equal(res.operatingProfitCents, 3000000); // 30.000 EUR

  // USt reserve: 8.000 - 2.000 = 6.000 EUR
  assert.equal(res.vatReserveCents, 600000);
  assert.equal(res.vatCreditCents, 0);

  // SVS: 30.000 * 26.83% + 12 * 12.07 = 8049 + 144.84 = 8193.84 EUR
  assert.equal(res.svsReserveCents, 819384);

  // Profit after SVS = 21.806,16 -> 15% Gewinnfreibetrag = 3270.92 EUR
  assert.equal(res.gewinnfreibetragCents, 327092);

  // Taxable income = 21806.16 - 3270.92 = 18535.24 EUR
  assert.equal(res.taxableIncomeCents, 1853524);

  // EStG 2026: (18535.24 - 13308) * 20% = 1045.45 EUR
  assert.equal(res.estReserveCents, 104545);
  assert.equal(res.marginalTaxRatePercent, 20);

  // Total reserves & Frei verfügbar
  assert.equal(res.totalReservesCents, 600000 + 819384 + 104545);
  assert.equal(res.freeAvailableCents, 3600000 - res.totalReservesCents);

  // Threshold alert: Kleinunternehmer 48.000 / 55.000 = 87.3% -> warn!
  const ku = res.thresholds.find((t) => t.id === 'kleinunternehmer');
  assert.ok(ku);
  assert.equal(ku.status, 'warn');

  // Linked module stream resolves cleanly
  const carStream = res.domainStreams.find((s) => s.moduleSlug === 'fahrzeug');
  assert.ok(carStream);
  assert.equal(carStream.linkedModuleId, 7);

  // Monthly series captures March (+48k) and April (-12k)
  assert.equal(res.monthlySeries[2].plusCents, 4800000);
  assert.equal(res.monthlySeries[3].minusCents, 1200000);
});

test('computeOverviewMetrics responds dynamically to updated Tax Year JSON parameters and personal deductions', () => {
  const entries: OverviewJournalInput[] = [
    {
      id: 1,
      moduleSlug: 'honorar',
      moduleName: 'Honorar',
      domain: 'honorar',
      entryType: 'normal',
      direction: 'plus',
      grossCents: 6000000, // 60.000 EUR
      netCents: 5000000,
      vatCents: 1000000,
      signedCents: 6000000,
      bookingDate: '2027-06-01',
    },
  ];

  // Simulate a 2027 Tax Year JSON upload raising Kleinunternehmer limit to 65.000 EUR
  const taxConfig2027 = {
    ...DEFAULT_OVERVIEW_TAX_CONFIG_2026,
    ruleVersion: 'AT-2027.1',
    taxYear: 2027,
    taxConfig: {
      ...DEFAULT_OVERVIEW_TAX_CONFIG_2026.taxConfig!,
      year: 2027,
      version: 'AT-2027.1',
      parameters: {
        ...DEFAULT_OVERVIEW_TAX_CONFIG_2026.taxConfig!.parameters,
        kleinunternehmer_grenze: 65000,
      },
    },
  };

  const resBase = computeOverviewMetrics({
    entries,
    accountingConfig: taxConfig2027,
    selectedYear: 2027,
  });

  // With 65k JSON limit, 60k is 'warn' (not exceeded)
  const ku = resBase.thresholds.find((t) => t.id === 'kleinunternehmer');
  assert.equal(ku?.status, 'warn');
  assert.equal(resBase.ruleVersion, 'AT-2027.1');

  // With Kleinunternehmer active + 1 child < 18 (2.000 EUR Familienbonus) + 400 EUR Kirchenbeitrag
  const resWithDeductions = computeOverviewMetrics({
    entries,
    accountingConfig: taxConfig2027,
    selectedYear: 2027,
    profile: {
      kleinunternehmerAktiv: true,
      kinderUnter18: 1,
      kirchenbeitragEuro: 400,
    },
  });

  assert.equal(resWithDeductions.vatReserveCents, 0);
  assert.equal(resWithDeductions.absetzbetraegeCents, 200000);
  assert.ok(resWithDeductions.estReserveCents < resBase.estReserveCents);
  assert.ok(resWithDeductions.freeAvailableCents > resBase.freeAvailableCents);
});

test('computeOverviewMetrics handles BAO Storno entries so reversed bookings net cleanly to 0', () => {
  const entries: OverviewJournalInput[] = [
    {
      id: 10,
      moduleSlug: 'unternehmen',
      moduleName: 'Unternehmen',
      domain: 'unternehmen',
      entryType: 'normal',
      direction: 'plus',
      grossCents: 120000,
      netCents: 100000,
      vatCents: 20000,
      signedCents: 120000,
      bookingDate: '2026-05-01',
    },
    {
      id: 11,
      moduleSlug: 'unternehmen',
      moduleName: 'Unternehmen',
      domain: 'unternehmen',
      entryType: 'storno',
      direction: 'minus',
      grossCents: -120000,
      netCents: -100000,
      vatCents: -20000,
      signedCents: -120000,
      bookingDate: '2026-05-02',
    },
  ];

  const res = computeOverviewMetrics({
    entries,
    selectedYear: 2026,
  });

  assert.equal(res.totalPlusCents, 0);
  assert.equal(res.netCashflowCents, 0);
  assert.equal(res.netRevenueCents, 0);
  assert.equal(res.operatingProfitCents, 0);
  assert.equal(res.vatReserveCents, 0);
  assert.equal(res.svsReserveCents, 0);
  assert.equal(res.estReserveCents, 0);
  assert.equal(res.freeAvailableCents, 0);
});

test('buildOverviewModuleExportBundle survives sanitizeModuleState losslessly for JSON upload roundtrip', () => {
  const exported = buildOverviewModuleExportBundle();
  assert.equal(exported.schemaVersion, 'frozen-core-bundle/v1');
  assert.equal(exported.modules.length, 1);

  const sanitized = sanitizeModuleState(exported.modules[0].stateJson, 'Übersicht');
  assert.equal(sanitized.appComponent, 'accounting_overview');
  assert.ok(sanitized.accountingConfig);
  assert.equal(sanitized.accountingConfig.taxYear, 2026);
  assert.equal(
    sanitized.accountingConfig.taxConfig?.parameters.kleinunternehmer_grenze,
    55000
  );
  assert.equal(sanitized.accountingConfig.taxConfig?.brackets?.estg?.length, 7);
});
