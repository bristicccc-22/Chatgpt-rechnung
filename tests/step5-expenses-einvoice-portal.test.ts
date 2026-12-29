import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEbInterfaceXml,
  buildUblEn16931Xml,
  calculateExpenseAmounts,
  escapeXml,
  sanitizeReceiptScanResult,
} from '../src/lib/expensesAndEInvoice.ts';
import {
  hashPortalToken,
  isValidPortalTokenFormat,
} from '../src/server/expensesAndPortalCore.ts';

test('calculateExpenseAmounts computes Austrian Vorsteuer, 50% Bewirtung deductibility & Kleinunternehmer 0% Vorsteuer', () => {
  // 1) Standard 20% VAT, 100% deductible
  const std = calculateExpenseAmounts({
    grossAmountEur: 120,
    vatRate: 20,
    deductiblePercent: 100,
    kleinunternehmer: false,
  });
  assert.equal(std.grossCents, 12000);
  assert.equal(std.netCents, 10000);
  assert.equal(std.vatCents, 2000);
  assert.equal(std.effectiveVorsteuerCents, 2000);
  assert.equal(std.deductibleNetCents, 10000);

  // 2) Bewirtung 10% VAT, 50% EStG deductible (§ 20 Abs. 1 Z 3 EStG)
  const bewirtung = calculateExpenseAmounts({
    grossAmountEur: 110,
    vatRate: 10,
    deductiblePercent: 50,
    kleinunternehmer: false,
  });
  assert.equal(bewirtung.grossCents, 11000);
  assert.equal(bewirtung.netCents, 10000);
  assert.equal(bewirtung.vatCents, 1000);
  assert.equal(bewirtung.deductibleNetCents, 5000);
  assert.equal(bewirtung.deductibleGrossCents, 5500);

  // 3) Kleinunternehmer gets 0 EUR effective Vorsteuer
  const ku = calculateExpenseAmounts({
    grossAmountEur: 240,
    vatRate: 20,
    deductiblePercent: 100,
    kleinunternehmer: true,
  });
  assert.equal(ku.grossCents, 24000);
  assert.equal(ku.netCents, 20000);
  assert.equal(ku.vatCents, 4000);
  assert.equal(ku.effectiveVorsteuerCents, 0);
});

test('sanitizeReceiptScanResult clamps confidence, snaps nearest Austrian VAT rate & normalizes invalid fields', () => {
  const cleaned = sanitizeReceiptScanResult({
    vendor: '  Billa AG  ',
    expenseDate: 'not-a-date',
    receiptNumber: 'R-991',
    grossAmount: '45,60',
    vatRate: 19, // should snap to 20%
    category: 'unknown_cat',
    paymentMethod: 'karte',
    description: 'Büromaterial',
    confidence: 92, // > 1 should convert to 0.92
    notes: 'OK',
  });

  assert.equal(cleaned.vendor, 'Billa AG');
  assert.match(cleaned.expenseDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(cleaned.grossAmount, 45.6);
  assert.equal(cleaned.vatRate, 20);
  assert.equal(cleaned.category, 'sonstige_betriebsausgaben');
  assert.equal(cleaned.paymentMethod, 'karte');
  assert.equal(cleaned.confidence, 0.92);
});

test('buildEbInterfaceXml and buildUblEn16931Xml generate standards-compliant XML and escape untrusted XML characters', () => {
  const maliciousName = 'Kunde <script>&"Test\' GmbH';
  const input = {
    docNumber: 'RE-2026-0042',
    docType: 'rechnung' as const,
    taxRegime: 'standard' as const,
    issueDate: '2026-05-15',
    dueDate: '2026-05-29',
    servicePeriod: 'Mai 2026',
    company: {
      companyName: 'Alpen Consulting & Co',
      street: 'Kärntner Straße 12',
      zipCity: '1010 Wien',
      country: 'Österreich',
      uidNumber: 'ATU12345678',
      iban: 'AT61 1904 3002 3457 3201',
      bic: 'BKAUATWW',
      email: 'office@alpen.at',
    },
    customerName: maliciousName,
    customerAddress: 'Ringstraße 5, 1010 Wien',
    customerUid: 'ATU87654321',
    items: [
      {
        id: '1',
        description: 'IT-Beratung <Premium & Audit>',
        quantity: 2,
        unit: 'Std.',
        unitPriceNet: 150,
        vatRate: 20,
      },
    ],
    notes: 'Danke & schöne Grüße',
  };

  assert.equal(
    escapeXml('<tag attr="a" & \'b\'>'),
    '&lt;tag attr=&quot;a&quot; &amp; &apos;b&apos;&gt;'
  );

  const ebXml = buildEbInterfaceXml(input);
  assert.ok(ebXml.includes('http://www.ebinterface.at/schema/6p1/'));
  assert.ok(ebXml.includes('<InvoiceNumber>RE-2026-0042</InvoiceNumber>'));
  assert.ok(ebXml.includes('<TotalGrossAmount>360.00</TotalGrossAmount>'));
  assert.ok(ebXml.includes('AT611904300234573201'));
  assert.ok(ebXml.includes('Kunde &lt;script&gt;&amp;&quot;Test&apos; GmbH'));
  assert.equal(ebXml.includes('<script>'), false);

  const ublXml = buildUblEn16931Xml(input);
  assert.ok(ublXml.includes('urn:cen.eu:en16931:2017'));
  assert.ok(ublXml.includes('<cbc:ID>RE-2026-0042</cbc:ID>'));
  assert.ok(ublXml.includes('<cbc:PayableAmount currencyID="EUR">360.00</cbc:PayableAmount>'));
  assert.ok(ublXml.includes('<cbc:ID>S</cbc:ID>'));
  assert.ok(ublXml.includes('IT-Beratung &lt;Premium &amp; Audit&gt;'));
  assert.equal(ublXml.includes('<script>'), false);

  // Reverse Charge tax category code AE in UBL
  const ublRc = buildUblEn16931Xml({
    ...input,
    taxRegime: 'reverse_charge',
  });
  assert.ok(ublRc.includes('<cbc:ID>AE</cbc:ID>'));
  assert.ok(ublRc.includes('<cbc:PayableAmount currencyID="EUR">300.00</cbc:PayableAmount>'));
});

test('hashPortalToken and isValidPortalTokenFormat enforce strong base64url token format and deterministic SHA-256 hashing', () => {
  const validToken = 'abcdefghijklmnopqrstuvwxyz0123456789_-ABCDE'; // 43 chars
  assert.equal(isValidPortalTokenFormat(validToken), true);
  assert.equal(isValidPortalTokenFormat('short'), false);
  assert.equal(isValidPortalTokenFormat('../etc/passwd-0123456789012345678901234'), false);
  assert.equal(isValidPortalTokenFormat('invalid token with spaces 012345678901234'), false);

  const h1 = hashPortalToken(validToken);
  const h2 = hashPortalToken(validToken);
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.notEqual(h1, validToken);
});
