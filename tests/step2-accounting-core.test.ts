import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildJournalEntryFromRecord,
  buildStornoJournalEntry,
  evaluateModuleCalcRules,
  evaluateProgressiveTax,
  summarizeJournalEntries,
  type ModuleAccountingConfig,
} from '../src/lib/accountingEngine.ts';
import {
  auditBundleAppendOnlyCompliance,
  evaluateRecordDeleteGuard,
} from '../src/server/appendOnlyGate.ts';
import {
  sanitizeAccountingConfig,
  sanitizeModuleState,
} from '../src/server/bundleSync.ts';
import { formatDocumentNumber } from '../src/server/accountingCore.ts';

test('evaluateProgressiveTax calculates Austrian EStG 2026 brackets accurately', () => {
  const brackets = [
    { upTo: 13308, rate: 0 },
    { upTo: 21617, rate: 20 },
    { upTo: 35836, rate: 30 },
    { upTo: 69166, rate: 40 },
    { upTo: 103072, rate: 48 },
    { upTo: null, rate: 50 },
  ];

  // Below Grundfreibetrag -> 0
  assert.equal(evaluateProgressiveTax(12000, brackets), 0);

  // Inside 20% bracket: (20000 - 13308) * 0.20 = 1338.40
  assert.equal(evaluateProgressiveTax(20000, brackets), 1338.4);

  // Inside 30% bracket: (21617 - 13308) * 0.20 + (30000 - 21617) * 0.30
  // = 8309 * 0.2 + 8383 * 0.3 = 1661.80 + 2514.90 = 4176.70
  assert.equal(evaluateProgressiveTax(30000, brackets), 4176.7);
});

test('evaluateModuleCalcRules computes VAT, Basispauschalierung, progressive tax, threshold flag, and blocks __proto__', () => {
  const config: ModuleAccountingConfig = {
    domain: 'honorar',
    ruleVersion: 'AT-2026.1',
    taxYear: 2026,
    taxConfig: {
      year: 2026,
      version: 'AT-2026.1',
      parameters: {
        ust_standard: 20,
        pauschal_satz: 12,
        ku_grenze: 55000,
      },
      brackets: {
        estg_2026: [
          { upTo: 13308, rate: 0 },
          { upTo: 21617, rate: 20 },
          { upTo: 35836, rate: 30 },
          { upTo: null, rate: 40 },
        ],
      },
    },
    calcRules: [
      {
        id: 'ust',
        targetField: 'ust_betrag',
        op: 'percent',
        inputs: ['netto_betrag'],
        rateParam: 'ust_standard',
      },
      {
        id: 'brutto',
        targetField: 'brutto_betrag',
        op: 'add',
        inputs: ['netto_betrag', 'ust_betrag'],
      },
      {
        id: 'pauschale',
        targetField: 'pauschale',
        op: 'percent',
        inputs: ['netto_betrag'],
        rateParam: 'pauschal_satz',
      },
      {
        id: 'gewinn',
        targetField: 'gewinn',
        op: 'subtract',
        inputs: ['netto_betrag', 'pauschale'],
      },
      {
        id: 'est',
        targetField: 'est',
        op: 'progressive_tax',
        inputs: ['gewinn'],
        bracketKey: 'estg_2026',
      },
      {
        id: 'ku_flag',
        targetField: 'ueber_ku',
        op: 'threshold_flag',
        inputs: ['netto_betrag'],
        thresholdParam: 'ku_grenze',
      },
      {
        id: 'bad_proto',
        targetField: '__proto__',
        op: 'copy',
        inputs: ['netto_betrag'],
      },
    ],
  };

  const res = evaluateModuleCalcRules({ netto_betrag: '25.000,00' }, config);
  assert.equal(res.computedFields.ust_betrag, 5000);
  assert.equal(res.computedFields.brutto_betrag, 30000);
  assert.equal(res.computedFields.pauschale, 3000);
  assert.equal(res.computedFields.gewinn, 22000);
  // (21617 - 13308)*0.2 + (22000 - 21617)*0.3 = 1661.80 + 114.90 = 1776.70
  assert.equal(res.computedFields.est, 1776.7);
  assert.equal(res.computedFields.ueber_ku, false);
  assert.equal(res.errors.length, 1);
  assert.match(res.errors[0], /Ungültiges Zielfeld/);
});

test('Plus/Minus journal emission + BAO Storno counter-entry balances to exact 0 cents', () => {
  const cfg: ModuleAccountingConfig = {
    domain: 'fahrzeug',
    ruleVersion: 'AT-2026.1',
    taxConfig: {
      year: 2026,
      version: 'AT-2026.1',
      parameters: { ust: 20 },
    },
    calcRules: [
      {
        id: 'ust',
        targetField: 'ust',
        op: 'percent',
        inputs: ['netto'],
        rateParam: 'ust',
      },
      {
        id: 'brutto',
        targetField: 'brutto',
        op: 'add',
        inputs: ['netto', 'ust'],
      },
    ],
    journalEmit: {
      enabled: true,
      domain: 'fahrzeug',
      direction: 'minus',
      amountField: 'brutto',
      netAmountField: 'netto',
      vatAmountField: 'ust',
      vatRateField: 'ust_satz',
      dateField: 'datum',
      descriptionField: 'beschreibung',
      docNumberField: 'belegnr',
    },
  };

  const original = buildJournalEntryFromRecord({
    moduleSlug: 'fahrzeug',
    moduleName: 'Fahrzeugkosten',
    collectionName: 'fahrzeug_belege',
    recordId: 42,
    recordData: {
      netto: 100,
      ust_satz: 20,
      datum: '2026-04-12',
      beschreibung: 'Diesel Tankbeleg',
      belegnr: 'BE-2026-0001',
    },
    config: cfg,
  });

  assert.ok(original);
  assert.equal(original.direction, 'minus');
  assert.equal(original.grossCents, 12000);
  assert.equal(original.netCents, 10000);
  assert.equal(original.vatCents, 2000);
  assert.equal(original.signedCents, -12000);

  const storno = buildStornoJournalEntry(
    { id: 10, ...original },
    'ST-2026-0001',
    'Fehlbuchung'
  );
  assert.equal(storno.entryType, 'storno');
  assert.equal(storno.stornoOfId, 10);
  assert.equal(storno.signedCents, 12000);

  const summary = summarizeJournalEntries([original, storno]);
  assert.equal(summary.totalPlusCents, 0);
  assert.equal(summary.totalMinusCents, 0);
  assert.equal(summary.netCashflowCents, 0);
  assert.equal(summary.vatCollectedCents, 0);
  assert.equal(summary.vatInputCents, 0);
  assert.equal(summary.vatBalanceCents, 0);
});

test('auditBundleAppendOnlyCompliance allows additive changes and blocks destructive directives & incompatible types', () => {
  const existing = [
    {
      name: 'rechnungen',
      schemaJson: [
        { name: 'titel', type: 'text' as const, required: true },
        { name: 'betrag', type: 'currency' as const, required: true },
      ],
    },
  ];

  // 1. Additive extension passes & preserves omitted fields with warning
  const okReport = auditBundleAppendOnlyCompliance({
    rawPayload: {
      collections: [
        {
          name: 'rechnungen',
          schemaJson: [
            { name: 'betrag', type: 'number', required: true }, // compatible widening
            { name: 'ust_satz', type: 'number', required: false },
          ],
        },
        {
          name: 'honorarnoten',
          schemaJson: [{ name: 'netto', type: 'currency', required: true }],
        },
      ],
    },
    plannedCollections: [
      {
        name: 'rechnungen',
        schemaJson: [
          { name: 'betrag', type: 'number', required: true },
          { name: 'ust_satz', type: 'number', required: false },
        ],
      },
      {
        name: 'honorarnoten',
        schemaJson: [{ name: 'netto', type: 'currency', required: true }],
      },
    ],
    existingCollections: existing,
  });
  assert.equal(okReport.compliant, true);
  assert.equal(okReport.preservedFieldsCount, 2);
  assert.equal(okReport.addedFieldsCount, 2);
  assert.equal(okReport.newCollectionsCount, 1);
  assert.equal(okReport.warnings.length, 1);

  // 2. Destructive directive is hard-blocked
  const destructiveReport = auditBundleAppendOnlyCompliance({
    rawPayload: {
      dropCollections: ['rechnungen'],
      removeFields: ['titel'],
    },
    plannedCollections: [],
    existingCollections: existing,
  });
  assert.equal(destructiveReport.compliant, false);
  assert.equal(destructiveReport.blockedReasons.length, 2);

  // 3. Incompatible column type change is hard-blocked
  const badTypeReport = auditBundleAppendOnlyCompliance({
    rawPayload: { collections: [] },
    plannedCollections: [
      {
        name: 'rechnungen',
        schemaJson: [{ name: 'betrag', type: 'boolean', required: true }],
      },
    ],
    existingCollections: existing,
  });
  assert.equal(badTypeReport.compliant, false);
  assert.match(badTypeReport.blockedReasons[0], /inkompatibel/i);
});

test('evaluateRecordDeleteGuard blocks journal & finalized records but allows drafts', () => {
  const draftCheck = evaluateRecordDeleteGuard({
    collectionName: 'rechnungen',
    recordData: { status: 'entwurf' },
  });
  assert.equal(draftCheck.allowed, true);

  const finalizedCheck = evaluateRecordDeleteGuard({
    collectionName: 'rechnungen',
    recordData: { status: 'finalisiert' },
  });
  assert.equal(finalizedCheck.allowed, false);

  const journalCheck = evaluateRecordDeleteGuard({
    collectionName: 'buchungs_journal',
    recordData: { status: 'entwurf' },
  });
  assert.equal(journalCheck.allowed, false);
});

test('sanitizeModuleState preserves accountingConfig losslessly and strips unsupported calc ops', () => {
  const sanitized = sanitizeModuleState({
    headline: 'Steuermodul',
    subtitle: '2026',
    layoutVariant: 'table',
    boundCollection: 'honorarnoten',
    accountingConfig: {
      domain: 'honorar',
      ruleVersion: 'AT-2026.2',
      taxYear: 2026,
      readsCollections: ['honorarnoten'],
      writesCollections: ['honorarnoten'],
      taxConfig: {
        year: 2026,
        version: 'AT-2026.2',
        parameters: { ust: 20 },
      },
      calcRules: [
        {
          id: 'r1',
          targetField: 'ust_betrag',
          op: 'percent',
          inputs: ['netto'],
          rateParam: 'ust',
        },
        {
          id: 'evil',
          targetField: 'hack',
          op: 'eval_js',
          inputs: ['netto'],
        },
      ],
      journalEmit: {
        enabled: true,
        domain: 'honorar',
        direction: 'plus',
        amountField: 'brutto',
      },
    },
    blocks: [],
  });

  assert.ok(sanitized.accountingConfig);
  assert.equal(sanitized.accountingConfig.ruleVersion, 'AT-2026.2');
  assert.equal(sanitized.accountingConfig.calcRules?.length, 1);
  assert.equal(sanitized.accountingConfig.calcRules?.[0].op, 'percent');
  assert.equal(sanitized.accountingConfig.journalEmit?.direction, 'plus');

  // Verify empty object returns undefined
  assert.equal(sanitizeAccountingConfig({}), undefined);
});

test('formatDocumentNumber pads sequential numbers cleanly', () => {
  assert.equal(formatDocumentNumber('RE', 2026, 1), 'RE-2026-0001');
  assert.equal(formatDocumentNumber('ST', 2026, 42), 'ST-2026-0042');
  assert.equal(formatDocumentNumber('BE', 2026, 10005), 'BE-2026-10005');
});
