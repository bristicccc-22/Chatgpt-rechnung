import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Printer, X } from 'lucide-react';
import type { CollectionFieldSchema } from '../db/schema.ts';
import type { CollectionDto, RecordDto } from '../lib/api.ts';
import {
  formatCurrencyEuro,
  isSafeHttpUrl,
  isSafeImageSrc,
  resolveRefDisplayValue,
} from '../lib/tableUtils.ts';
import { AuthImage } from './RecordFieldWidgets.tsx';

interface RecordPrintModalProps {
  siteName: string;
  moduleHeadline?: string;
  collection: CollectionDto;
  record: RecordDto;
  collections: CollectionDto[];
  allRecords: RecordDto[];
  onClose: () => void;
}

function isInternalTechnicalKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('_')) return true;
  if (trimmed.toLowerCase().startsWith('stripe_')) return true;
  return false;
}

function renderExtraPrintValue(val: unknown) {
  if (val === null || val === undefined || val === '') {
    return <span className="text-slate-400">—</span>;
  }
  if (typeof val === 'boolean') {
    return <span>{val ? 'Ja' : 'Nein'}</span>;
  }
  if (Array.isArray(val)) {
    const allPrimitive = val.every(
      (item) => item === null || (typeof item !== 'object' && typeof item !== 'function')
    );
    if (allPrimitive) {
      const joined = val
        .filter((item) => item !== null && item !== undefined && String(item).trim() !== '')
        .map((item) => String(item))
        .join(', ');
      return <span>{joined || '—'}</span>;
    }
    return (
      <pre className="text-[11px] font-mono bg-slate-50 border border-slate-200 rounded p-2 whitespace-pre-wrap break-words">
        {JSON.stringify(val, null, 2)}
      </pre>
    );
  }
  if (typeof val === 'object') {
    return (
      <pre className="text-[11px] font-mono bg-slate-50 border border-slate-200 rounded p-2 whitespace-pre-wrap break-words">
        {JSON.stringify(val, null, 2)}
      </pre>
    );
  }
  return <span className="whitespace-pre-wrap break-words">{String(val)}</span>;
}

function formatPrintDate(raw: unknown): string {
  if (raw === null || raw === undefined || raw === '') return '—';
  const s = String(raw).trim();
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (isoMatch) {
    return `${isoMatch[3]}.${isoMatch[2]}.${isoMatch[1]}`;
  }
  const ts = Date.parse(s);
  if (!Number.isNaN(ts)) {
    return new Intl.DateTimeFormat('de-DE', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(new Date(ts));
  }
  return s;
}

function deriveRecordTitle(
  record: RecordDto,
  collection: CollectionDto
): string {
  const d = record.dataJson;
  const candidateKeys = [
    'title',
    'name',
    'titel',
    'rechnungsnummer',
    'invoice_number',
    'nummer',
    'subject',
    'betreff',
    'domain',
  ];
  for (const key of candidateKeys) {
    const val = d?.[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return `${collection.name} #${record.id}`;
}

function renderPrintFieldValue(
  field: CollectionFieldSchema,
  rawVal: unknown,
  collections: CollectionDto[],
  allRecords: RecordDto[]
) {
  if (rawVal === null || rawVal === undefined || rawVal === '') {
    return <span className="text-slate-400">—</span>;
  }

  if (field.refCollection) {
    return (
      <span className="font-medium text-slate-900">
        {resolveRefDisplayValue(field, rawVal, collections, allRecords)}
      </span>
    );
  }

  if (field.type === 'currency') {
    return (
      <span className="font-mono tabular-nums font-medium text-slate-900">
        {formatCurrencyEuro(rawVal)}
      </span>
    );
  }

  if (field.type === 'number') {
    const num = Number(rawVal);
    return (
      <span className="font-mono tabular-nums text-slate-900">
        {Number.isFinite(num)
          ? new Intl.NumberFormat('de-DE', { maximumFractionDigits: 4 }).format(num)
          : String(rawVal)}
      </span>
    );
  }

  if (field.type === 'boolean') {
    const isTrue = rawVal === true || rawVal === 'true' || rawVal === '1';
    return <span>{isTrue ? 'Ja' : 'Nein'}</span>;
  }

  if (field.type === 'date') {
    return (
      <span className="font-mono tabular-nums">{formatPrintDate(rawVal)}</span>
    );
  }

  if (field.type === 'textarea') {
    return (
      <div className="whitespace-pre-wrap leading-relaxed text-slate-900">
        {String(rawVal)}
      </div>
    );
  }

  if (field.type === 'url') {
    const safe = isSafeHttpUrl(String(rawVal));
    return (
      <span className="font-mono text-[11px] break-all text-slate-800">
        {safe ?? String(rawVal)}
      </span>
    );
  }

  if (field.type === 'image') {
    const src = String(rawVal).trim();
    if (!isSafeImageSrc(src)) return <span className="text-slate-400">—</span>;
    return (
      <AuthImage
        src={src}
        alt={field.name}
        className="max-h-48 max-w-full object-contain rounded border border-slate-200 bg-white"
      />
    );
  }

  if (typeof rawVal === 'object') {
    try {
      return (
        <pre className="font-mono text-[11px] whitespace-pre-wrap text-slate-800">
          {JSON.stringify(rawVal, null, 2)}
        </pre>
      );
    } catch {
      return <span>{String(rawVal)}</span>;
    }
  }

  return <span>{String(rawVal)}</span>;
}

export function RecordPrintModal({
  siteName,
  moduleHeadline,
  collection,
  record,
  collections,
  allRecords,
  onClose,
}: RecordPrintModalProps) {
  useEffect(() => {
    document.body.setAttribute('data-fc-printing', 'true');
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.removeAttribute('data-fc-printing');
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  const title = deriveRecordTitle(record, collection);
  const visibleSchemaFields = collection.schemaJson.filter(
    (f) => !isInternalTechnicalKey(f.name)
  );
  const schemaFieldNames = new Set(collection.schemaJson.map((f) => f.name));
  const extraEntries = Object.entries(record.dataJson ?? {}).filter(
    ([k, v]) =>
      !schemaFieldNames.has(k) &&
      !isInternalTechnicalKey(k) &&
      v !== null &&
      v !== undefined &&
      (typeof v === 'object' ? Object.keys(v as object).length > 0 : String(v).trim() !== '')
  );

  // Resolve full target records for any refCollection fields on this record
  const linkedSections: Array<{
    fieldName: string;
    targetCollection: CollectionDto;
    targetRecord: RecordDto;
  }> = [];
  const seenLinked = new Set<string>();

  for (const field of collection.schemaJson) {
    if (!field.refCollection) continue;
    const rawId = record.dataJson?.[field.name];
    if (rawId === null || rawId === undefined || rawId === '') continue;
    const targetCol = collections.find((c) => c.name === field.refCollection);
    if (!targetCol) continue;
    const targetRec = allRecords.find(
      (r) => r.collectionId === targetCol.id && String(r.id) === String(rawId)
    );
    if (!targetRec) continue;
    const dedupKey = `${targetCol.id}:${targetRec.id}`;
    if (seenLinked.has(dedupKey)) continue;
    seenLinked.add(dedupKey);
    linkedSections.push({
      fieldName: field.name,
      targetCollection: targetCol,
      targetRecord: targetRec,
    });
  }

  const content = (
    <div
      className="fc-print-overlay fixed inset-0 z-50 bg-slate-950/75 flex items-center justify-center p-4 overflow-y-auto"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`Druckvorschau Beleg #${record.id}`}
    >
      <div
        className="fc-print-sheet w-full max-w-3xl max-h-[92vh] bg-white text-slate-900 border border-slate-200 rounded-xl shadow-2xl overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Screen-only Action Toolbar */}
        <div className="fc-print-hide px-5 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between gap-3 shrink-0">
          <div className="text-xs font-medium text-slate-600">
            Druck- & PDF-Belegansicht · Helles Drucklayout
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => window.print()}
              className="px-3.5 py-1.5 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Drucken / Als PDF speichern</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs text-slate-700 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
            >
              <X className="w-3.5 h-3.5" />
              <span>Schließen</span>
            </button>
          </div>
        </div>

        {/* Always-light printable A4 body */}
        <div className="p-8 sm:p-10 overflow-y-auto space-y-8 bg-white text-slate-900">
          {/* Document Header */}
          <header className="border-b border-slate-200 pb-6 flex flex-wrap items-start justify-between gap-6">
            <div className="space-y-1">
              <div className="text-xs text-slate-500">
                {siteName}
                {moduleHeadline ? ` · ${moduleHeadline}` : ''}
              </div>
              <h1 className="text-2xl font-bold tracking-tight text-slate-900 font-display">
                {title}
              </h1>
              <div className="text-xs text-slate-500 font-mono">
                Collection: {collection.name}
              </div>
            </div>

            <div className="text-right text-xs text-slate-600 space-y-1 font-mono tabular-nums">
              <div className="font-semibold text-slate-900">
                Beleg-ID #{record.id}
              </div>
              <div>Erstellt: {formatPrintDate(record.createdAt)}</div>
              <div>Aktualisiert: {formatPrintDate(record.updatedAt)}</div>
            </div>
          </header>

          {/* Record Schema Fields */}
          <section className="space-y-2.5">
            <h2 className="text-xs font-semibold text-slate-500 tracking-wide">
              Datensatz-Details
            </h2>
            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <table className="w-full text-left border-collapse text-xs">
                <tbody className="divide-y divide-slate-200">
                  {visibleSchemaFields.map((field) => (
                    <tr key={field.name} className="align-top">
                      <th className="py-2.5 px-4 w-44 sm:w-56 font-medium text-slate-600 bg-slate-50/80 border-r border-slate-200">
                        {field.name}
                        {field.refCollection ? (
                          <span className="block text-[10px] font-normal text-slate-400">
                            Verknüpfung → {field.refCollection}
                          </span>
                        ) : null}
                      </th>
                      <td className="py-2.5 px-4 text-slate-900">
                        {renderPrintFieldValue(
                          field,
                          record.dataJson?.[field.name],
                          collections,
                          allRecords
                        )}
                      </td>
                    </tr>
                  ))}
                  {extraEntries.map(([key, val]) => (
                    <tr key={`extra-${key}`} className="align-top">
                      <th className="py-2.5 px-4 w-44 sm:w-56 font-medium text-slate-600 bg-slate-50/80 border-r border-slate-200">
                        {key}
                      </th>
                      <td className="py-2.5 px-4 text-slate-900">
                        {renderExtraPrintValue(val)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* Linked Records Expanded */}
          {linkedSections.length > 0 && (
            <section className="space-y-4">
              <h2 className="text-xs font-semibold text-slate-500 tracking-wide">
                Verknüpfte Datensätze
              </h2>
              <div className="space-y-4">
                {linkedSections.map((link) => (
                  <div
                    key={`${link.targetCollection.id}-${link.targetRecord.id}`}
                    className="border border-slate-200 rounded-lg overflow-hidden"
                  >
                    <div className="px-4 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs">
                      <span className="font-semibold text-slate-800">
                        {link.targetCollection.name} (über Feld „{link.fieldName}“)
                      </span>
                      <span className="font-mono text-slate-500 tabular-nums">
                        #{link.targetRecord.id}
                      </span>
                    </div>
                    <table className="w-full text-left border-collapse text-xs">
                      <tbody className="divide-y divide-slate-200">
                        {link.targetCollection.schemaJson
                          .filter((subField) => !isInternalTechnicalKey(subField.name))
                          .map((subField) => (
                            <tr key={subField.name} className="align-top">
                              <th className="py-2 px-4 w-44 sm:w-56 font-medium text-slate-600 bg-slate-50/40 border-r border-slate-200">
                                {subField.name}
                              </th>
                              <td className="py-2 px-4 text-slate-900">
                                {renderPrintFieldValue(
                                  subField,
                                  link.targetRecord.dataJson?.[subField.name],
                                  collections,
                                  allRecords
                                )}
                              </td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Subtle Print Footer */}
          <footer className="pt-4 border-t border-slate-200 flex items-center justify-between text-[11px] text-slate-400">
            <span>{siteName}</span>
            <span className="font-mono tabular-nums">
              {collection.name} · #{record.id}
            </span>
          </footer>
        </div>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}
