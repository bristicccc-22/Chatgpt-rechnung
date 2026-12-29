import React, { useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import {
  AlertCircle,
  CheckCircle2,
  CreditCard,
  Download,
  FileCode2,
  Loader2,
  Printer,
  ShieldCheck,
} from 'lucide-react';
import { api } from '../lib/api.ts';
import {
  calculateInvoiceTotals,
  normalizeDocType,
  normalizeTaxRegime,
} from '../lib/invoicingEngine.ts';
import {
  buildEbInterfaceXml,
  buildUblEn16931Xml,
} from '../lib/expensesAndEInvoice.ts';

interface CustomerInvoicePortalProps {
  portalToken: string;
}

function formatEurCents(cents: number): string {
  return new Intl.NumberFormat('de-AT', {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format((Number(cents) || 0) / 100);
}

function downloadXmlFile(filename: string, xmlContent: string): void {
  const blob = new Blob([xmlContent], { type: 'application/xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function CustomerInvoicePortal({
  portalToken,
}: CustomerInvoicePortalProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [invoice, setInvoice] = useState<
    Awaited<ReturnType<typeof api.getPublicPortalInvoice>>['invoice'] | null
  >(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    api
      .getPublicPortalInvoice(portalToken)
      .then((res) => {
        if (!active) return;
        setInvoice(res.invoice);
      })
      .catch((err: any) => {
        if (!active) return;
        setError(
          err?.message || 'Rechnung konnte über diesen Link nicht geladen werden.'
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [portalToken]);

  useEffect(() => {
    if (!invoice?.epcQrPayload) {
      setQrDataUrl(null);
      return;
    }
    let active = true;
    QRCode.toDataURL(invoice.epcQrPayload, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 176,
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
  }, [invoice?.epcQrPayload]);

  const totals = useMemo(() => {
    if (!invoice) return null;
    return calculateInvoiceTotals({
      items: invoice.items,
      taxRegime: normalizeTaxRegime(invoice.taxRegime),
      downPaymentDeductEur: invoice.downPaymentDeductEur,
      skontoPercent: invoice.skontoPercent,
      skontoDays: invoice.skontoDays,
    });
  }, [invoice]);

  const handleDownloadEbInterface = () => {
    if (!invoice || !totals) return;
    const xml = buildEbInterfaceXml({
      docNumber: invoice.docNumber,
      docType: normalizeDocType(invoice.docType),
      taxRegime: normalizeTaxRegime(invoice.taxRegime),
      issueDate: invoice.issueDate,
      dueDate: invoice.dueDate,
      servicePeriod: invoice.servicePeriod,
      company: invoice.company,
      customerName: invoice.customer.name,
      customerAddress: invoice.customer.address,
      customerUid: invoice.customer.uid,
      items: invoice.items,
      totals,
      notes: invoice.notes,
    });
    const safeName = (invoice.docNumber || 'rechnung').replace(/[^a-zA-Z0-9_-]/g, '_');
    downloadXmlFile(`${safeName}_ebInterface_6p1.xml`, xml);
  };

  const handleDownloadUbl = () => {
    if (!invoice || !totals) return;
    const xml = buildUblEn16931Xml({
      docNumber: invoice.docNumber,
      docType: normalizeDocType(invoice.docType),
      taxRegime: normalizeTaxRegime(invoice.taxRegime),
      issueDate: invoice.issueDate,
      dueDate: invoice.dueDate,
      servicePeriod: invoice.servicePeriod,
      company: invoice.company,
      customerName: invoice.customer.name,
      customerAddress: invoice.customer.address,
      customerUid: invoice.customer.uid,
      items: invoice.items,
      totals,
      notes: invoice.notes,
    });
    const safeName = (invoice.docNumber || 'rechnung').replace(/[^a-zA-Z0-9_-]/g, '_');
    downloadXmlFile(`${safeName}_EN16931_UBL.xml`, xml);
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-background text-foreground flex items-center justify-center p-6">
        <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin text-primary" />
          <span>Lade Belegansicht…</span>
        </div>
      </div>
    );
  }

  if (error || !invoice || !totals) {
    return (
      <div className="min-h-screen bg-background text-foreground flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-card border border-border rounded-xl p-6 text-center space-y-3">
          <div className="w-10 h-10 rounded-full bg-destructive/10 text-destructive flex items-center justify-center mx-auto">
            <AlertCircle className="w-5 h-5" />
          </div>
          <h1 className="text-base font-display font-bold text-foreground">
            Beleg-Link nicht verfügbar
          </h1>
          <p className="text-xs text-muted-foreground leading-relaxed">
            {error ||
              'Dieser Link ist ungültig, abgelaufen oder wurde vom Aussteller widerrufen.'}
          </p>
        </div>
      </div>
    );
  }

  const isPaid = invoice.status === 'bezahlt';
  const isStorno = invoice.docType === 'storno' || invoice.status === 'storno';
  const isStorniert = invoice.status === 'storniert';
  const signFactor = isStorno ? -1 : 1;

  return (
    <div className="min-h-screen bg-background text-foreground print:bg-white">
      {/* Top Action Bar (hidden on print) */}
      <header className="sticky top-0 z-20 border-b border-border bg-card/95 backdrop-blur-xs print:hidden">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <ShieldCheck className="w-4 h-4 text-primary shrink-0" />
            <div className="min-w-0">
              <div className="text-xs font-display font-semibold text-foreground truncate">
                {invoice.company.companyName} · Kundenportal
              </div>
              <div className="text-[11px] text-muted-foreground font-mono">
                {invoice.docTypeLabel} {invoice.docNumber}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {invoice.stripeCheckoutUrl && !isPaid && !isStorniert && !isStorno && (
              <a
                href={invoice.stripeCheckoutUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="h-8 px-3 rounded-lg bg-primary text-primary-foreground hover:opacity-95 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap"
              >
                <CreditCard className="w-3.5 h-3.5" />
                <span>Online bezahlen</span>
              </a>
            )}
            <button
              type="button"
              onClick={handleDownloadEbInterface}
              className="h-8 px-3 rounded-lg border border-border bg-card hover:bg-secondary text-foreground text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <FileCode2 className="w-3.5 h-3.5 text-primary" />
              <span>ebInterface XML</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadUbl}
              className="h-8 px-3 rounded-lg border border-border bg-card hover:bg-secondary text-foreground text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-primary" />
              <span>EN 16931 UBL</span>
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="h-8 px-3.5 rounded-lg bg-foreground text-background hover:opacity-90 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Drucken / PDF</span>
            </button>
          </div>
        </div>
      </header>

      {/* Printable A4 Invoice Document */}
      <main className="max-w-4xl mx-auto px-4 sm:px-6 py-8 print:p-0 print:max-w-none">
        <article className="bg-white text-neutral-900 border border-border rounded-xl p-6 sm:p-10 shadow-xs space-y-8 print:border-0 print:shadow-none print:rounded-none">
          {/* Status Banner */}
          {isPaid && (
            <div className="px-4 py-2.5 rounded-lg bg-[#146B48]/8 border border-[#146B48]/25 text-[#146B48] text-xs font-medium flex items-center gap-2 print:hidden">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>
                Diese Rechnung wurde am {invoice.paidAt || '—'} vollständig bezahlt.
              </span>
            </div>
          )}
          {isStorniert && (
            <div className="px-4 py-2.5 rounded-lg bg-[#C76B35]/10 border border-[#C76B35]/30 text-[#C76B35] text-xs font-medium">
              Dieser Beleg wurde durch {invoice.stornoDocNumber || 'Storno'} storniert.
            </div>
          )}

          {/* Header: Issuer + Document Meta */}
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-6 border-b border-neutral-200 pb-6">
            <div className="space-y-1">
              <div className="text-xl font-display font-bold tracking-tight text-neutral-950">
                {invoice.company.companyName}
              </div>
              {invoice.company.legalForm && (
                <div className="text-xs text-neutral-500">
                  {invoice.company.legalForm}
                </div>
              )}
              <div className="text-xs text-neutral-600 pt-1 space-y-0.5">
                {invoice.company.street && <div>{invoice.company.street}</div>}
                {invoice.company.zipCity && <div>{invoice.company.zipCity}</div>}
                {invoice.company.country && <div>{invoice.company.country}</div>}
                {invoice.company.email && <div>{invoice.company.email}</div>}
                {invoice.company.phone && <div>Tel.: {invoice.company.phone}</div>}
              </div>
            </div>

            <div className="sm:text-right space-y-1">
              <div className="text-2xl font-display font-bold tracking-tight text-[#146B48]">
                {invoice.docTypeLabel}
              </div>
              <div className="font-mono text-sm font-semibold text-neutral-900">
                Nr. {invoice.docNumber}
              </div>
              <div className="text-xs text-neutral-600 pt-1 space-y-0.5 font-mono tabular-nums">
                <div>Datum: {invoice.issueDate || '—'}</div>
                {invoice.servicePeriod && (
                  <div>Leistung: {invoice.servicePeriod}</div>
                )}
                {invoice.dueDate && <div>Fällig am: {invoice.dueDate}</div>}
                {invoice.company.uidNumber && (
                  <div>UID: {invoice.company.uidNumber}</div>
                )}
              </div>
            </div>
          </div>

          {/* Recipient */}
          <div className="space-y-1">
            <div className="text-[10px] uppercase tracking-wider text-neutral-400 font-semibold">
              Rechnungsempfänger
            </div>
            <div className="text-sm font-semibold text-neutral-900">
              {invoice.customer.name}
            </div>
            {invoice.customer.address && (
              <div className="text-xs text-neutral-600 whitespace-pre-line">
                {invoice.customer.address}
              </div>
            )}
            {invoice.customer.uid && (
              <div className="text-xs font-mono text-neutral-600">
                UID-Nr.: {invoice.customer.uid}
              </div>
            )}
          </div>

          {/* Line Items */}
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
                    <td className="py-2.5 px-2 text-neutral-900">
                      <div>{line.description}</div>
                      {line.discountPercent > 0 && (
                        <div className="text-[11px] text-neutral-500">
                          inkl. {line.discountPercent} % Rabatt
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                      {line.quantity} {line.unit}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                      {formatEurCents(line.unitPriceNetCents * signFactor)}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono tabular-nums">
                      {line.effectiveVatRate} %
                    </td>
                    <td className="py-2.5 pl-2 text-right font-mono tabular-nums font-medium">
                      {formatEurCents(line.lineNetCents * signFactor)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Totals & VAT Summary */}
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-6 pt-2">
            <div className="space-y-2 max-w-md text-xs text-neutral-600">
              {invoice.statutoryTaxNotice && (
                <p className="font-medium text-neutral-800">
                  {invoice.statutoryTaxNotice}
                </p>
              )}
              {invoice.skontoPercent > 0 && invoice.skontoDays > 0 && !isStorno && (
                <p>
                  Bei Zahlung innerhalb von {invoice.skontoDays} Tagen gewähren wir{' '}
                  {invoice.skontoPercent} % Skonto (Zahlbetrag:{' '}
                  <span className="font-mono font-semibold text-neutral-900">
                    {formatEurCents(totals.skontoPayableCents)}
                  </span>
                  ).
                </p>
              )}
              {invoice.notes && (
                <p className="whitespace-pre-line">{invoice.notes}</p>
              )}
            </div>

            <div className="w-full sm:w-72 space-y-1.5 text-xs">
              <div className="flex justify-between font-mono tabular-nums">
                <span className="text-neutral-600">Zwischensumme Netto</span>
                <span>{formatEurCents(totals.subtotalNetCents * signFactor)}</span>
              </div>
              {totals.vatBreakdown.map((b) => (
                <div
                  key={b.vatRate}
                  className="flex justify-between font-mono tabular-nums text-neutral-600"
                >
                  <span>USt {b.vatRate} %</span>
                  <span>{formatEurCents(b.vatCents * signFactor)}</span>
                </div>
              ))}
              <div className="flex justify-between font-mono tabular-nums font-semibold border-t border-neutral-300 pt-1.5">
                <span>Gesamtbetrag Brutto</span>
                <span>{formatEurCents(totals.totalGrossCents * signFactor)}</span>
              </div>
              {totals.downPaymentDeductCents > 0 && (
                <div className="flex justify-between font-mono tabular-nums text-neutral-600">
                  <span>Abzgl. Anzahlung</span>
                  <span>−{formatEurCents(totals.downPaymentDeductCents)}</span>
                </div>
              )}
              <div className="flex justify-between font-mono tabular-nums text-sm font-bold border-t-2 border-neutral-900 pt-2 text-[#146B48]">
                <span>Zahlbetrag</span>
                <span>{formatEurCents(totals.payableCents * signFactor)}</span>
              </div>
            </div>
          </div>

          {/* Bank Details + SEPA EPC-QR-Code */}
          {(invoice.company.iban || qrDataUrl) && (
            <div className="border-t border-neutral-200 pt-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-6">
              <div className="space-y-1 text-xs text-neutral-700">
                <div className="font-semibold text-neutral-900">
                  Bankverbindung &amp; Überweisung
                </div>
                {invoice.company.bankName && (
                  <div>Bank: {invoice.company.bankName}</div>
                )}
                {invoice.company.iban && (
                  <div className="font-mono">IBAN: {invoice.company.iban}</div>
                )}
                {invoice.company.bic && (
                  <div className="font-mono">BIC: {invoice.company.bic}</div>
                )}
                <div className="font-mono">
                  Verwendungszweck: {invoice.docNumber}
                </div>
              </div>

              {qrDataUrl && (
                <div className="flex items-center gap-3 p-3 rounded-lg border border-neutral-200 bg-neutral-50">
                  <img
                    src={qrDataUrl}
                    alt={`SEPA EPC-QR-Code für ${invoice.docNumber}`}
                    className="w-24 h-24 rounded-xs bg-white p-1"
                  />
                  <div className="text-[11px] text-neutral-600 max-w-[160px] space-y-0.5">
                    <div className="font-semibold text-neutral-900">
                      Bezahlen mit QR-Code
                    </div>
                    <div>
                      Einfach in deiner Banking-App scannen (SEPA EPC069-12).
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {invoice.company.footerNote && (
            <footer className="border-t border-neutral-200 pt-4 text-[11px] text-neutral-500 whitespace-pre-line">
              {invoice.company.footerNote}
            </footer>
          )}
        </article>
      </main>
    </div>
  );
}
