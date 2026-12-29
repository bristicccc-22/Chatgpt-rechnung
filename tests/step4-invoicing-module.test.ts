import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCompanyModuleExportBundle,
  buildEpcQrPayload,
  calculateInvoiceTotals,
  DEFAULT_COMPANY_TAX_CONFIG_2026,
  getStatutoryTaxNotice,
  isValidIbanFormat,
  normalizeIban,
  validateUstgInvoiceCompliance,
} from '../src/lib/invoicingEngine.ts';
import { auditBundleAppendOnlyCompliance } from '../src/server/appendOnlyGate.ts';
import { sanitizeModuleState } from '../src/server/bundleSync.ts';

test('calculateInvoiceTotals computes multi-rate Austrian VAT buckets, line discounts, down-payment deduction & Skonto', () => {
  const totals = calculateInvoiceTotals({
    taxRegime: 'standard',
    items: [
      {
        id: '1',
        description: 'Beratung & Architektur',
        quantity: 10,
        unit: 'Std.',
        unitPriceNet: 100,
        vatRate: 20,
        discountPercent: 10, // 900 net + 180 VAT = 1080 gross
      },
      {
        id: '2',
        description: 'Fachbuch / Literatur',
        quantity: 2,
        unit: 'Stk.',
        unitPriceNet: 50,
        vatRate: 10, // 100 net + 10 VAT = 110 gross
      },
    ],
    downPaymentDeductEur: 190,
    skontoPercent: 3,
  });

  assert.equal(totals.subtotalNetCents, 100000); // 1.000,00 EUR
  assert.equal(totals.totalVatCents, 19000); // 190,00 EUR
  assert.equal(totals.totalGrossCents, 119000); // 1.190,00 EUR
  assert.equal(totals.downPaymentDeductCents, 19000);
  assert.equal(totals.payableCents, 100000); // 1.000,00 EUR Zahlbetrag
  assert.equal(totals.skontoAmountCents, 3000); // 30,00 EUR (3% Skonto)
  assert.equal(totals.skontoPayableCents, 97000); // 970,00 EUR
  assert.equal(totals.vatBreakdown.length, 2);
  assert.equal(totals.vatBreakdown[0].vatRate, 20);
  assert.equal(totals.vatBreakdown[0].vatCents, 18000);
  assert.equal(totals.vatBreakdown[1].vatRate, 10);
  assert.equal(totals.vatBreakdown[1].vatCents, 1000);
});

test('calculateInvoiceTotals forces 0% VAT for Kleinunternehmer and Reverse Charge regimes', () => {
  for (const regime of ['kleinunternehmer', 'reverse_charge', 'igl', 'drittland'] as const) {
    const totals = calculateInvoiceTotals({
      taxRegime: regime,
      items: [
        {
          id: '1',
          description: 'Softwareentwicklung',
          quantity: 1,
          unit: 'Pausch.',
          unitPriceNet: 2500,
          vatRate: 20,
        },
      ],
    });
    assert.equal(totals.subtotalNetCents, 250000);
    assert.equal(totals.totalVatCents, 0);
    assert.equal(totals.totalGrossCents, 250000);
    assert.ok(getStatutoryTaxNotice(regime).length > 20);
  }
});

test('validateUstgInvoiceCompliance enforces Austrian § 11 UStG rules incl. 400 EUR Kleinbetrag, 10.000 EUR UID & Reverse Charge', () => {
  const companyFull = {
    companyName: 'Muster EPU',
    street: 'Stephansplatz 1',
    zipCity: '1010 Wien',
    uidNumber: 'ATU12345678',
  };

  // 1) Kleinbetragsrechnung <= 400 EUR is valid without recipient address
  const smallTotals = calculateInvoiceTotals({
    taxRegime: 'standard',
    items: [{ id: '1', description: 'Wartung', quantity: 1, unit: 'Stk.', unitPriceNet: 200, vatRate: 20 }],
  });
  const smallCheck = validateUstgInvoiceCompliance({
    docType: 'rechnung',
    taxRegime: 'standard',
    company: companyFull,
    customerName: 'Privatkunde',
    customerAddress: '',
    issueDate: '2026-04-01',
    servicePeriod: 'April 2026',
    totals: smallTotals,
    taxConfig: DEFAULT_COMPANY_TAX_CONFIG_2026.taxConfig,
  });
  assert.equal(smallCheck.valid, true);
  assert.equal(smallCheck.isSmallInvoice, true);
  assert.equal(smallCheck.issues.some((i) => i.code === 'CUSTOMER_ADDRESS_MISSING'), false);

  // 2) Reverse Charge blocks when issuer or customer UID is missing
  const rcTotals = calculateInvoiceTotals({
    taxRegime: 'reverse_charge',
    items: [{ id: '1', description: 'Consulting DE', quantity: 1, unit: 'Pausch.', unitPriceNet: 3000, vatRate: 20 }],
  });
  const rcBlocked = validateUstgInvoiceCompliance({
    docType: 'rechnung',
    taxRegime: 'reverse_charge',
    company: { ...companyFull, uidNumber: '' },
    customerName: 'Berlin GmbH',
    customerAddress: 'Unter den Linden 5, 10117 Berlin',
    customerUid: '',
    issueDate: '2026-04-01',
    servicePeriod: 'April 2026',
    totals: rcTotals,
    taxConfig: DEFAULT_COMPANY_TAX_CONFIG_2026.taxConfig,
  });
  assert.equal(rcBlocked.valid, false);
  assert.ok(rcBlocked.issues.some((i) => i.code === 'RC_ISSUER_UID_REQUIRED'));
  assert.ok(rcBlocked.issues.some((i) => i.code === 'RC_CUSTOMER_UID_REQUIRED'));

  // 3) > 10.000 EUR standard invoice triggers warning if recipient UID is missing
  const bigTotals = calculateInvoiceTotals({
    taxRegime: 'standard',
    items: [{ id: '1', description: 'Großprojekt', quantity: 1, unit: 'Pausch.', unitPriceNet: 10000, vatRate: 20 }],
  });
  const bigCheck = validateUstgInvoiceCompliance({
    docType: 'rechnung',
    taxRegime: 'standard',
    company: companyFull,
    customerName: 'Großkunde AG',
    customerAddress: 'Ringstraße 10, 1010 Wien',
    customerUid: '',
    issueDate: '2026-04-01',
    servicePeriod: 'Q1 2026',
    totals: bigTotals,
    taxConfig: DEFAULT_COMPANY_TAX_CONFIG_2026.taxConfig,
  });
  assert.equal(bigCheck.valid, true);
  assert.ok(bigCheck.issues.some((i) => i.code === 'HIGH_VALUE_CUSTOMER_UID'));

  // 4) Empty line items block finalization
  const emptyTotals = calculateInvoiceTotals({ taxRegime: 'standard', items: [] });
  const emptyCheck = validateUstgInvoiceCompliance({
    docType: 'rechnung',
    taxRegime: 'standard',
    company: companyFull,
    customerName: 'Kunde',
    issueDate: '2026-04-01',
    totals: emptyTotals,
  });
  assert.equal(emptyCheck.valid, false);
  assert.ok(emptyCheck.issues.some((i) => i.code === 'NO_LINE_ITEMS'));
});

test('buildEpcQrPayload produces valid EPC069-12 BCD 002 SEPA payload and rejects invalid IBAN or zero amounts', () => {
  assert.equal(normalizeIban('AT61 1904 3002 3457 3201'), 'AT611904300234573201');
  assert.equal(isValidIbanFormat('AT61 1904 3002 3457 3201'), true);
  assert.equal(isValidIbanFormat('INVALID'), false);

  const payload = buildEpcQrPayload({
    recipientName: 'Muster EPU',
    iban: 'AT61 1904 3002 3457 3201',
    bic: 'BKAUATWW',
    amountCents: 123456,
    remittanceText: 'RE-2026-0001',
  });
  assert.ok(payload);
  const lines = payload.split('\n');
  assert.equal(lines.length, 12);
  assert.equal(lines[0], 'BCD');
  assert.equal(lines[1], '002');
  assert.equal(lines[2], '1');
  assert.equal(lines[3], 'SCT');
  assert.equal(lines[4], 'BKAUATWW');
  assert.equal(lines[5], 'Muster EPU');
  assert.equal(lines[6], 'AT611904300234573201');
  assert.equal(lines[7], 'EUR1234.56');
  assert.equal(lines[10], 'RE-2026-0001');

  assert.equal(
    buildEpcQrPayload({
      recipientName: 'Muster EPU',
      iban: '123',
      amountCents: 1000,
      remittanceText: 'RE-2026-0001',
    }),
    null
  );
  assert.equal(
    buildEpcQrPayload({
      recipientName: 'Muster EPU',
      iban: 'AT611904300234573201',
      amountCents: 0,
      remittanceText: 'RE-2026-0001',
    }),
    null
  );
});

test('buildCompanyModuleExportBundle passes Append-Only compliance gate and survives sanitizeModuleState roundtrip', () => {
  const bundle = buildCompanyModuleExportBundle();
  assert.equal(bundle.schemaVersion, 'frozen-core-bundle/v1');
  assert.equal(bundle.collections.length, 5);
  assert.ok(bundle.collections.some((c) => c.name === 'ausgaben'));
  assert.equal(bundle.modules.length, 1);

  const audit = auditBundleAppendOnlyCompliance({
    rawPayload: bundle,
    plannedCollections: bundle.collections.map((c) => ({
      name: c.name,
      schemaJson: c.schemaJson,
    })),
    existingCollections: [],
  });
  assert.equal(audit.compliant, true);
  assert.equal(audit.blockedReasons.length, 0);

  const sanitized = sanitizeModuleState(bundle.modules[0].stateJson, 'Unternehmen / EPU');
  assert.equal(sanitized.appComponent, 'accounting_company');
  assert.equal(sanitized.boundCollection, 'rechnungen');
  assert.equal(sanitized.stripeConfig?.enabled, true);
  assert.equal(sanitized.accountingConfig?.domain, 'unternehmen');
  assert.equal(sanitized.accountingConfig?.taxYear, 2026);
  assert.equal(
    sanitized.accountingConfig?.taxConfig?.parameters.kleinbetrag_grenze,
    400
  );
});
