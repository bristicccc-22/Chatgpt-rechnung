import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Download, FileCode2, Printer, QrCode, X } from 'lucide-react';
import {
  buildEpcQrPayload,
  calculateInvoiceTotals,
  DOC_TYPE_META,
  normalizeDocType,
  normalizeTaxRegime,
  type CompanyProfileData,
  type InvoiceLineItem,
} from '../lib/invoicingEngine.ts';
import {
  buildEbInterfaceXml,
  buildUblEn16931Xml,
} from '../lib/expensesAndEInvoice.ts';
import { parseNumericValue } from '../lib/accountingEngine.ts';

interface InvoicePrintModalProps {
  recordData: Record<string, unknown>;
  company: CompanyProfileData;
  onClose: () => void;
}

function formatEurFromCents(cents: number): string {
  return new Intl.NumberFormat('de-AT', {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format((Number(cents) || 0) / 100);
}

function parseItems(raw: unknown): InvoiceLineItem[] {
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

export function InvoicePrintModal({
  recordData,
  company,
  onClose,
}: InvoicePrintModalProps) {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  const docType = normalizeDocType(recordData.doc_type);
  const taxRegime = normalizeTaxRegime(recordData.tax_regime);
  const meta = DOC_TYPE_META[docType];
  const isStorno = docType === 'storno' || String(recordData.status) === 'storno';
  const signMultiplier = isStorno ? -1 : 1;

  const docNumber = String(recordData.doc_number ?? '').trim() || 'ENTWURF';
  const issueDate = String(recordData.issue_date ?? '').trim();
  const dueDate = String(recordData.due_date ?? '').trim();
  const servicePeriod = String(recordData.service_period ?? '').trim();
  const customerName = String(recordData.customer_name ?? '').trim();
  const customerAddress = String(recordData.customer_address ?? '').trim();
  const customerUid = String(recordData.customer_uid ?? '').trim();
  const notes = String(recordData.notes ?? '').trim();

  const items = parseItems(recordData.items_json);
  const totals = calculateInvoiceTotals({
    items,
    taxRegime,
    skontoPercent: parseNumericValue(recordData.skonto_percent ?? 0),
    skontoDays: parseNumericValue(recordData.skonto_days ?? 0),
    downPaymentDeductEur: parseNumericValue(recordData.down_payment_deduct ?? 0),
  });

  const epcPayload =
    !isStorno && docType !== 'gutschrift' && docType !== 'angebot'
      ? buildEpcQrPayload({
          recipientName: company.companyName || 'Unternehmen',
          iban: company.iban || '',
          bic: company.bic || '',
          amountCents: totals.payableCents,
          remittanceText: `${meta.label} ${docNumber}`,
        })
      : null;

  useEffect(() => {
    let active = true;
    if (!epcPayload) {
      setQrDataUrl(null);
      return;
    }
    QRCode.toDataURL(epcPayload, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 156,
      color: { dark: '#101B18', light: '#FFFFFF' },
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl(null);
      });
    return () => {
      active = false;
    };
  }, [epcPayload]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const triggerXmlDownload = (format: 'ebinterface' | 'ubl') => {
    const safeDoc = docNumber.replace(/[^A-Za-z0-9_-]+/g, '_') || 'beleg';
    const input = {
      docNumber,
      docType,
      taxRegime,
      issueDate: issueDate || new Date().toISOString().slice(0, 10),
      dueDate: dueDate || undefined,
      servicePeriod: servicePeriod || undefined,
      company,
      customerName: customerName || 'Kunde',
      customerAddress: customerAddress || undefined,
      customerUid: customerUid || undefined,
      items,
      totals,
      notes: notes || undefined,
    };
    const xml =
      format === 'ebinterface'
        ? buildEbInterfaceXml(input)
        : buildUblEn16931Xml(input);
    const filename =
      format === 'ebinterface'
        ? `${safeDoc}-ebInterface6p1.xml`
        : `${safeDoc}-EN16931-UBL.xml`;
    const blob = new Blob([xml], { type: 'application/xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/55 overflow-y-auto p-3 sm:p-6 flex items-start justify-center print:static print:bg-white print:p-0"
      role="dialog"
      aria-modal="true"
      aria-label="A4 Belegvorschau"
    >
      <div className="w-full max-w-[210mm] space-y-3 print:max-w-none print:space-y-0">
        {/* Toolbar (hidden in print) */}
        <div className="flex flex-wrap items-center justify-between gap-2 bg-card border border-border rounded-xl px-4 py-3 print:hidden">
          <div className="text-xs text-muted-foreground">
            <span className="font-semibold text-foreground">
              {meta.label} {docNumber}
            </span>
            <span className="mx-1.5">·</span>
            <span>A4-Druck- & PDF-Ansicht {qrDataUrl ? 'inkl. EPC-QR-Code' : ''}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {docType !== 'angebot' && (
              <>
                <button
                  type="button"
                  onClick={() => triggerXmlDownload('ebinterface')}
                  title="Österreichische E-Rechnung (ebInterface 6.1 XML)"
                  className="h-9 px-3 rounded-lg border border-border bg-card hover:bg-secondary text-foreground text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <FileCode2 className="w-3.5 h-3.5 text-primary" />
                  <span>ebInterface XML</span>
                </button>
                <button
                  type="button"
                  onClick={() => triggerXmlDownload('ubl')}
                  title="EU-Norm E-Rechnung (EN 16931 UBL 2.1 XML)"
                  className="h-9 px-3 rounded-lg border border-border bg-card hover:bg-secondary text-foreground text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5 text-primary" />
                  <span>EN 16931 UBL</span>
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => window.print()}
              className="h-9 px-4 rounded-lg bg-primary text-primary-foreground hover:opacity-95 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Als A4-PDF drucken / speichern</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Vorschau schließen"
              className="h-9 w-9 rounded-lg border border-border bg-card hover:bg-secondary text-foreground inline-flex items-center justify-center cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Clean A4 Paper Sheet */}
        <article className="bg-white text-[#101B18] border border-border rounded-xl p-8 sm:p-12 shadow-sm space-y-8 print:border-0 print:rounded-none print:shadow-none print:p-6">
          {/* Letterhead */}
          <div className="flex flex-col sm:flex-row justify-between gap-6 border-b border-neutral-200 pb-6">
            <div className="space-y-1">
              <div className="text-lg font-display font-bold tracking-tight text-[#101B18]">
                {company.companyName || 'Mein Unternehmen'}
                {company.legalForm ? ` ${company.legalForm}` : ''}
              </div>
              <div className="text-xs text-neutral-600 space-y-0.5">
                {company.street && <div>{company.street}</div>}
                {company.zipCity && (
                  <div>
                    {company.zipCity}
                    {company.country ? `, ${company.country}` : ''}
                  </div>
                )}
                <div className="pt-1 flex flex-wrap gap-x-3 gap-y-0.5">
                  {company.email && <span>{company.email}</span>}
                  {company.phone && <span>{company.phone}</span>}
                </div>
              </div>
            </div>

            <div className="text-xs text-neutral-600 sm:text-right space-y-0.5">
              <div className="text-base font-display font-bold text-[#157A6E]">
                {meta.label}
              </div>
              <div className="font-mono font-semibold text-[#101B18]">
                Nr. {docNumber}
              </div>
              {issueDate && (
                <div>
                  Datum: <span className="font-mono tabular-nums">{issueDate}</span>
                </div>
              )}
              {servicePeriod && <div>Leistungszeitraum: {servicePeriod}</div>}
              {dueDate && docType !== 'angebot' && !isStorno && (
                <div>
                  Fällig bis: <span className="font-mono tabular-nums">{dueDate}</span>
                </div>
              )}
            </div>
          </div>

          {/* Recipient & Legal IDs */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 text-xs">
            <div className="space-y-1">
              <div className="text-[11px] text-neutral-500">Empfänger</div>
              <div className="font-semibold text-sm text-[#101B18]">
                {customerName || '—'}
              </div>
              {customerAddress && (
                <div className="whitespace-pre-line text-neutral-700">
                  {customerAddress}
                </div>
              )}
              {customerUid && (
                <div className="font-mono text-[11px] text-neutral-600 pt-1">
                  UID Empfänger: {customerUid}
                </div>
              )}
            </div>

            <div className="sm:text-right space-y-1 text-neutral-600">
              {company.uidNumber && (
                <div className="font-mono text-[11px]">
                  UID-Nr.: {company.uidNumber}
                </div>
              )}
              {company.taxNumber && (
                <div className="font-mono text-[11px]">
                  Steuernummer: {company.taxNumber}
                </div>
              )}
              {String(recordData.status) === 'storniert' && (
                <div className="font-semibold text-[#C76B35] pt-1">
                  STORNIERT durch {String(recordData.storno_doc_number ?? '')}
                </div>
              )}
              {isStorno && Boolean(recordData.storno_doc_number) && (
                <div className="font-semibold text-[#C76B35] pt-1">
                  Storniert Beleg Nr. {String(recordData.storno_doc_number)}
                </div>
              )}
            </div>
          </div>

          {/* Line Items Table */}
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b-2 border-neutral-900 text-neutral-600">
                  <th className="py-2 pr-2 font-semibold">Pos.</th>
                  <th className="py-2 px-2 font-semibold">Bezeichnung</th>
                  <th className="py-2 px-2 font-semibold text-right">Menge</th>
                  <th className="py-2 px-2 font-semibold text-right">Einzelpreis</th>
                  <th className="py-2 px-2 font-semibold text-right">USt</th>
                  <th className="py-2 pl-2 font-semibold text-right">Netto</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-200">
                {totals.lines.map((line, idx) => (
                  <tr key={line.id}>
                    <td className="py-2.5 pr-2 font-mono text-neutral-500">
                      {idx + 1}
                    </td>
                    <td className="py-2.5 px-2 text-[#101B18]">
                      <div>{line.description}</div>
                      {line.discountPercent > 0 && (
                        <div className="text-[11px] text-neutral-500">
                          inkl. {line.discountPercent} % Rabatt
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums whitespace-nowrap">
                      {line.quantity} {line.unit}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums whitespace-nowrap">
                      {formatEurFromCents(line.unitPriceNetCents * signMultiplier)}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums whitespace-nowrap">
                      {line.effectiveVatRate} %
                    </td>
                    <td className="py-2.5 pl-2 text-right font-mono tabular-nums font-medium whitespace-nowrap">
                      {formatEurFromCents(line.lineNetCents * signMultiplier)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Totals & EPC-QR Row */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-8 items-start pt-2 border-t border-neutral-200">
            {/* EPC-QR & Bank Payment Info */}
            <div className="space-y-3 text-xs">
              {totals.statutoryNotice && (
                <div className="p-3 rounded-lg bg-neutral-50 border border-neutral-200 text-neutral-700 leading-relaxed">
                  {totals.statutoryNotice}
                </div>
              )}
              {notes && (
                <div className="text-neutral-700 whitespace-pre-line">{notes}</div>
              )}

              {qrDataUrl && (
                <div className="flex items-center gap-3.5 pt-2">
                  <img
                    src={qrDataUrl}
                    alt={`SEPA EPC-QR-Code für ${docNumber}`}
                    className="w-28 h-28 border border-neutral-200 rounded-md p-1 bg-white shrink-0"
                  />
                  <div className="space-y-1 text-[11px] text-neutral-600">
                    <div className="font-semibold text-[#101B18] flex items-center gap-1">
                      <QrCode className="w-3.5 h-3.5 text-[#157A6E]" />
                      <span>Zahlen mit Code (EPC-QR)</span>
                    </div>
                    <div>Einfach mit deiner Banking-App scannen.</div>
                    {company.iban && (
                      <div className="font-mono text-[#101B18]">
                        IBAN: {company.iban}
                      </div>
                    )}
                    {company.bic && (
                      <div className="font-mono">BIC: {company.bic}</div>
                    )}
                    <div className="font-mono">
                      Verwendungszweck: {meta.label} {docNumber}
                    </div>
                  </div>
                </div>
              )}

              {!qrDataUrl && company.iban && !isStorno && (
                <div className="text-[11px] text-neutral-600 space-y-0.5 pt-1">
                  <div className="font-semibold text-[#101B18]">Bankverbindung</div>
                  <div className="font-mono">IBAN: {company.iban}</div>
                  {company.bic && <div className="font-mono">BIC: {company.bic}</div>}
                </div>
              )}
            </div>

            {/* Numeric Totals */}
            <div className="space-y-2 text-xs">
              <div className="flex justify-between py-1">
                <span className="text-neutral-600">Zwischensumme Netto</span>
                <span className="font-mono tabular-nums font-medium">
                  {formatEurFromCents(totals.subtotalNetCents * signMultiplier)}
                </span>
              </div>
              {totals.vatBreakdown.map((vb) => (
                <div key={vb.vatRate} className="flex justify-between py-1">
                  <span className="text-neutral-600">
                    USt {vb.vatRate} % (aus{' '}
                    {formatEurFromCents(vb.netCents * signMultiplier)})
                  </span>
                  <span className="font-mono tabular-nums">
                    {formatEurFromCents(vb.vatCents * signMultiplier)}
                  </span>
                </div>
              ))}
              <div className="flex justify-between py-2 border-t border-neutral-300 text-sm font-bold text-[#101B18]">
                <span>Gesamtbetrag Brutto</span>
                <span className="font-mono tabular-nums">
                  {formatEurFromCents(totals.totalGrossCents * signMultiplier)}
                </span>
              </div>

              {totals.downPaymentDeductCents > 0 && (
                <>
                  <div className="flex justify-between py-1 text-neutral-600">
                    <span>Abzüglich geleistete Anzahlung</span>
                    <span className="font-mono tabular-nums">
                      −{formatEurFromCents(totals.downPaymentDeductCents)}
                    </span>
                  </div>
                  <div className="flex justify-between py-2 border-t border-neutral-900 text-sm font-bold text-[#157A6E]">
                    <span>Offener Zahlbetrag</span>
                    <span className="font-mono tabular-nums">
                      {formatEurFromCents(totals.payableCents * signMultiplier)}
                    </span>
                  </div>
                </>
              )}

              {totals.skontoPercent > 0 && !isStorno && (
                <div className="pt-2 text-[11px] text-neutral-600 border-t border-neutral-200">
                  Bei Zahlung innerhalb von {totals.skontoDays || 7} Tagen gewähren wir{' '}
                  {totals.skontoPercent} % Skonto (−
                  {formatEurFromCents(totals.skontoAmountCents)} → Zahlbetrag{' '}
                  <span className="font-mono font-semibold text-[#101B18]">
                    {formatEurFromCents(totals.skontoPayableCents)}
                  </span>
                  ).
                </div>
              )}
            </div>
          </div>

          {/* Footer */}
          {company.footerNote && (
            <footer className="pt-4 border-t border-neutral-200 text-[11px] text-neutral-500 whitespace-pre-line">
              {company.footerNote}
            </footer>
          )}
        </article>
      </div>
    </div>
  );
}
