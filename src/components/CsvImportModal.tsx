import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  FileSpreadsheet,
  Loader2,
  Upload,
  X,
} from 'lucide-react';
import {
  api,
  type CollectionDto,
  type CsvImportResultDto,
} from '../lib/api.ts';

interface CsvImportModalProps {
  open: boolean;
  siteId: number;
  collection: CollectionDto;
  getToken: () => Promise<string | null>;
  onClose: () => void;
  onImported: (result: CsvImportResultDto) => Promise<void> | void;
}

interface ClientParsedCsv {
  delimiter: ';' | ',';
  headers: string[];
  rows: Array<{ rowNumber: number; values: string[] }>;
}

const MAX_IMPORT_ROWS = 1000;

function detectDelimiterClient(csvText: string): ';' | ',' {
  const clean = csvText.replace(/^\uFEFF/, '');
  let inQuotes = false;
  let semis = 0;
  let commas = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '"') {
      if (inQuotes && clean[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (!inQuotes) {
      if (ch === '\n' || ch === '\r') {
        if (semis > 0 || commas > 0) break;
        continue;
      }
      if (ch === ';') semis++;
      else if (ch === ',') commas++;
    }
  }
  if (semis > 0 && semis >= commas) return ';';
  if (commas > 0) return ',';
  return ';';
}

function parseCsvClient(
  rawText: string,
  requested: ';' | ',' | 'auto'
): ClientParsedCsv {
  const text = rawText.replace(/^\uFEFF/, '');
  const delimiter: ';' | ',' =
    requested === ';' || requested === ','
      ? requested
      : detectDelimiterClient(text);

  const rawRows: Array<{ rowNumber: number; cells: string[] }> = [];
  let currentCells: string[] = [];
  let currentField = '';
  let inQuotes = false;
  let rowIndex = 1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentField += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"' && currentField === '') {
      inQuotes = true;
      continue;
    }
    if (ch === delimiter) {
      currentCells.push(currentField);
      currentField = '';
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      currentCells.push(currentField);
      rawRows.push({ rowNumber: rowIndex, cells: currentCells });
      rowIndex++;
      currentCells = [];
      currentField = '';
      continue;
    }
    currentField += ch;
  }

  if (currentField !== '' || currentCells.length > 0) {
    currentCells.push(currentField);
    rawRows.push({ rowNumber: rowIndex, cells: currentCells });
  }

  const nonEmpty = rawRows.filter((r) => r.cells.some((c) => c.trim() !== ''));
  if (nonEmpty.length === 0) {
    return { delimiter, headers: [], rows: [] };
  }

  const headers = nonEmpty[0].cells.map((h) => h.trim());
  const rows = nonEmpty.slice(1).map((r) => ({
    rowNumber: r.rowNumber,
    values: r.cells,
  }));
  return { delimiter, headers, rows };
}

function normalizeMatchKey(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '');
}

export function CsvImportModal({
  open,
  siteId,
  collection,
  getToken,
  onClose,
  onImported,
}: CsvImportModalProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [csvText, setCsvText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [delimiter, setDelimiter] = useState<'auto' | ';' | ','>('auto');
  const [columnMapping, setColumnMapping] = useState<Record<string, string>>({});
  const [duplicateKeyField, setDuplicateKeyField] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CsvImportResultDto | null>(null);

  const schemaFields = useMemo(
    () => (Array.isArray(collection.schemaJson) ? collection.schemaJson : []),
    [collection.schemaJson]
  );

  const eligibleDuplicateFields = useMemo(
    () =>
      schemaFields.filter((f) => f.type !== 'image' && f.type !== 'json'),
    [schemaFields]
  );

  // Reset modal state when opened or collection changes
  useEffect(() => {
    if (!open) return;
    setCsvText('');
    setFileName(null);
    setDelimiter('auto');
    setColumnMapping({});
    setDuplicateKeyField('');
    setSubmitting(false);
    setError(null);
    setResult(null);
  }, [open, collection.id]);

  const parsed = useMemo(() => {
    if (!csvText.trim()) {
      return { delimiter: ';' as const, headers: [], rows: [] };
    }
    return parseCsvClient(csvText, delimiter);
  }, [csvText, delimiter]);

  const headersSignature = parsed.headers.join('\u0001');

  // Auto-map CSV headers to schema fields whenever headers change
  useEffect(() => {
    if (parsed.headers.length === 0) {
      setColumnMapping({});
      return;
    }
    const nextMap: Record<string, string> = {};
    const usedFields = new Set<string>();
    const fieldLookup = new Map<string, string>();
    for (const f of schemaFields) {
      fieldLookup.set(f.name.toLowerCase(), f.name);
      fieldLookup.set(normalizeMatchKey(f.name), f.name);
    }

    for (const header of parsed.headers) {
      if (!header || header.toLowerCase() === 'id') continue;
      const direct = fieldLookup.get(header.toLowerCase());
      const fuzzy = fieldLookup.get(normalizeMatchKey(header));
      const matched = direct ?? fuzzy;
      if (matched && !usedFields.has(matched)) {
        nextMap[header] = matched;
        usedFields.add(matched);
      }
    }
    setColumnMapping(nextMap);
  }, [headersSignature, schemaFields]);

  const mappedPairs = useMemo(() => {
    const pairs: Array<{
      csvIndex: number;
      csvHeader: string;
      fieldName: string;
    }> = [];
    const seenHeader = new Set<string>();
    parsed.headers.forEach((header, idx) => {
      if (!header || seenHeader.has(header)) return;
      seenHeader.add(header);
      const target = columnMapping[header];
      if (target) {
        pairs.push({ csvIndex: idx, csvHeader: header, fieldName: target });
      }
    });
    return pairs;
  }, [parsed.headers, columnMapping]);

  const previewRows = useMemo(() => parsed.rows.slice(0, 5), [parsed.rows]);
  const exceedsRowLimit = parsed.rows.length > MAX_IMPORT_ROWS;

  const missingRequiredFields = useMemo(() => {
    const mappedSet = new Set(Object.values(columnMapping).filter(Boolean));
    return schemaFields
      .filter((f) => f.required && !mappedSet.has(f.name))
      .map((f) => f.name);
  }, [schemaFields, columnMapping]);

  const duplicateTargetFields = useMemo(() => {
    const counts = new Map<string, number>();
    for (const pair of mappedPairs) {
      counts.set(pair.fieldName, (counts.get(pair.fieldName) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .filter(([, count]) => count > 1)
      .map(([fieldName]) => fieldName);
  }, [mappedPairs]);

  const duplicateTargetSet = useMemo(
    () => new Set(duplicateTargetFields),
    [duplicateTargetFields]
  );

  if (!open) return null;

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    setResult(null);
    if (file.size > 5 * 1024 * 1024) {
      setError('Die gewählte Datei ist größer als 5 MB.');
      e.target.value = '';
      return;
    }
    try {
      const text = await file.text();
      setCsvText(text);
      setFileName(file.name);
    } catch {
      setError('Die Datei konnte nicht gelesen werden.');
    }
    e.target.value = '';
  };

  const handleSubmit = async () => {
    setError(null);
    setResult(null);
    if (!csvText.trim() || parsed.rows.length === 0) {
      setError('Bitte lade zuerst eine CSV-Datei hoch oder füge CSV-Text ein.');
      return;
    }
    if (exceedsRowLimit) {
      setError(
        `Maximal ${MAX_IMPORT_ROWS} Zeilen pro Import erlaubt (aktuell: ${parsed.rows.length}).`
      );
      return;
    }
    if (mappedPairs.length === 0) {
      setError('Bitte ordne mindestens eine CSV-Spalte einem Tabellenfeld zu.');
      return;
    }
    if (duplicateTargetFields.length > 0) {
      setError(
        `Folgende Tabellenfelder sind mehrfach zugeordnet: ${duplicateTargetFields.join(', ')}. Bitte jede Zielspalte nur einmal zuordnen.`
      );
      return;
    }

    setSubmitting(true);
    try {
      const token = await getToken();
      if (!token) {
        throw new Error('Keine gültige Anmeldung vorhanden.');
      }

      const cleanMapping: Record<string, string> = {};
      for (const [csvCol, fieldName] of Object.entries(columnMapping)) {
        if (csvCol && fieldName) {
          cleanMapping[csvCol] = fieldName;
        }
      }

      const res = await api.importCollectionCsv(token, siteId, collection.id, {
        csvText,
        columnMapping: cleanMapping,
        delimiter,
        duplicateKeyField: duplicateKeyField || null,
      });

      setResult(res);
      if (res.importedCount > 0) {
        await onImported(res);
      }
    } catch (err: any) {
      setError(err?.message || 'CSV-Import fehlgeschlagen.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label={`CSV importieren in ${collection.name}`}
    >
      <div className="bg-white border border-slate-200 rounded-2xl shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden text-slate-900">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3 bg-slate-50/70">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-slate-900 text-white flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-slate-900 truncate">
                CSV importieren — {collection.name}
              </h3>
              <p className="text-[11px] text-slate-500">
                DACH-Excel-CSV (UTF-8, ; oder ,) · max. {MAX_IMPORT_ROWS}{' '}
                Zeilen · Teil-Import mit Zeilenbericht
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 cursor-pointer"
            aria-label="Schließen"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
          {/* Step 1: Source Input */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="font-semibold text-slate-800">
                1. CSV-Datei hochladen oder CSV-Text direkt einfügen
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={delimiter}
                  onChange={(e) =>
                    setDelimiter(e.target.value as 'auto' | ';' | ',')
                  }
                  aria-label="Trennzeichen"
                  className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-800"
                >
                  <option value="auto">
                    Trennzeichen: Automatisch (
                    {parsed.delimiter === ';' ? 'Semikolon ;' : 'Komma ,'})
                  </option>
                  <option value=";">Semikolon (; — DACH Excel)</option>
                  <option value=",">Komma (, — International)</option>
                </select>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv,text/csv,text/plain"
                  onChange={handleFileChange}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-medium text-slate-800 cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>.csv Datei wählen</span>
                </button>
              </div>
            </div>

            {fileName && (
              <div className="flex items-center justify-between px-3 py-1.5 rounded-lg bg-slate-100 text-[11px] text-slate-700">
                <span className="truncate">
                  Geladene Datei: <strong>{fileName}</strong>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setCsvText('');
                    setFileName(null);
                    setResult(null);
                    setError(null);
                  }}
                  className="text-slate-500 hover:text-slate-900 underline cursor-pointer ml-2"
                >
                  Leeren
                </button>
              </div>
            )}

            <textarea
              value={csvText}
              onChange={(e) => {
                setCsvText(e.target.value);
                setResult(null);
                setError(null);
              }}
              rows={5}
              placeholder={
                schemaFields.length > 0
                  ? `${schemaFields.map((f) => f.name).join(';')}\n...`
                  : 'spalte_1;spalte_2\nWert 1;Wert 2'
              }
              className="w-full rounded-lg border border-slate-300 bg-slate-50/50 px-3 py-2 font-mono text-[11px] text-slate-900 focus:outline-none focus:border-slate-500 focus:bg-white"
            />

            {parsed.headers.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
                <span>
                  Erkannt: <strong>{parsed.headers.length}</strong> Spalten ·{' '}
                  <strong
                    className={
                      exceedsRowLimit ? 'text-rose-700' : 'text-slate-900'
                    }
                  >
                    {parsed.rows.length}
                  </strong>{' '}
                  Datenzeilen (Trennzeichen{' '}
                  <code className="px-1 py-0.5 rounded bg-slate-100">
                    {parsed.delimiter}
                  </code>
                  )
                </span>
                {exceedsRowLimit && (
                  <span className="text-rose-700 font-medium">
                    Limit überschritten: max. {MAX_IMPORT_ROWS} Zeilen pro
                    Import.
                  </span>
                )}
              </div>
            )}
          </div>

          {/* Step 2: Column Mapping & Duplicate Option */}
          {parsed.headers.length > 0 && (
            <div className="space-y-3 border-t border-slate-200 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="font-semibold text-slate-800">
                  2. Spalten-Zuordnung (CSV-Spalte → Tabellenfeld)
                </h4>
                <span className="text-[11px] text-slate-500">
                  Zahlen wie <code className="font-mono">1.250,50</code>,{' '}
                  <code className="font-mono">Ja/Nein</code> &amp; Daten{' '}
                  <code className="font-mono">TT.MM.JJJJ</code> werden
                  automatisch erkannt
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {Array.from(new Set(parsed.headers.filter(Boolean))).map(
                  (header) => {
                    const selectedField = columnMapping[header] ?? '';
                    const isDupTarget =
                      Boolean(selectedField) &&
                      duplicateTargetSet.has(selectedField);
                    return (
                      <div
                        key={header}
                        className={`flex flex-col gap-1 p-2.5 rounded-lg border ${
                          isDupTarget
                            ? 'border-rose-300 bg-rose-50/70'
                            : 'border-slate-200 bg-slate-50/60'
                        }`}
                      >
                        <span
                          className="text-[11px] font-mono font-medium text-slate-700 truncate"
                          title={header}
                        >
                          {header}
                        </span>
                        <select
                          value={selectedField}
                          onChange={(e) =>
                            setColumnMapping((prev) => ({
                              ...prev,
                              [header]: e.target.value,
                            }))
                          }
                          className={`px-2 py-1.5 rounded-md border bg-white text-xs text-slate-900 ${
                            isDupTarget
                              ? 'border-rose-400'
                              : 'border-slate-300'
                          }`}
                        >
                          <option value="">— Ignorieren —</option>
                          {schemaFields.map((f) => (
                            <option key={f.name} value={f.name}>
                              {f.name} ({f.refCollection ? `→ ${f.refCollection}` : f.type}
                              {f.required ? ' *' : ''})
                            </option>
                          ))}
                        </select>
                      </div>
                    );
                  }
                )}
              </div>

              {duplicateTargetFields.length > 0 && (
                <div className="px-3 py-2 rounded-lg border border-rose-200 bg-rose-50 text-[11px] text-rose-900">
                  Doppelte Zuordnung erkannt: Folgende Zielfelder sind mehrfach
                  ausgewählt:{' '}
                  <strong>{duplicateTargetFields.join(', ')}</strong>. Bitte
                  jedes Tabellenfeld nur genau einer CSV-Spalte zuordnen.
                </div>
              )}

              {missingRequiredFields.length > 0 && (
                <div className="px-3 py-2 rounded-lg border border-amber-200 bg-amber-50 text-[11px] text-amber-900">
                  Hinweis: Folgende Pflichtfelder sind noch keiner CSV-Spalte
                  zugeordnet:{' '}
                  <strong>{missingRequiredFields.join(', ')}</strong>.
                </div>
              )}

              {/* Optional Duplicate Skip Setting */}
              <div className="p-3 rounded-lg border border-slate-200 bg-slate-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div className="space-y-0.5">
                  <label
                    htmlFor="csv-dup-key"
                    className="font-medium text-slate-800 block"
                  >
                    Duplikate optional überspringen anhand von
                  </label>
                  <p className="text-[11px] text-slate-500">
                    Prüft bestehende Datensätze und doppelte Zeilen in der Datei.
                    Leere Schlüsselwerte werden niemals übersprungen.
                  </p>
                </div>
                <select
                  id="csv-dup-key"
                  value={duplicateKeyField}
                  onChange={(e) => setDuplicateKeyField(e.target.value)}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900 sm:min-w-[240px]"
                >
                  <option value="">
                    Keine Duplikat-Prüfung (immer neu anlegen)
                  </option>
                  {eligibleDuplicateFields.map((f) => (
                    <option key={f.name} value={f.name}>
                      {f.name} ({f.type})
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {/* Step 3: 5-Row Preview */}
          {previewRows.length > 0 && mappedPairs.length > 0 && (
            <div className="space-y-2 border-t border-slate-200 pt-4">
              <div className="flex items-center justify-between">
                <h4 className="font-semibold text-slate-800">
                  3. Vorschau (erste {previewRows.length} von{' '}
                  {parsed.rows.length} Zeilen)
                </h4>
              </div>
              <div className="border border-slate-200 rounded-lg overflow-x-auto">
                <table className="w-full text-left border-collapse text-[11px]">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-2.5 py-2 font-medium w-12">Zeile</th>
                      {mappedPairs.map((pair) => (
                        <th
                          key={pair.csvHeader}
                          className="px-2.5 py-2 font-medium whitespace-nowrap"
                        >
                          <div className="text-slate-900">{pair.fieldName}</div>
                          <div className="text-[10px] font-mono text-slate-400">
                            ← {pair.csvHeader}
                          </div>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {previewRows.map((row) => (
                      <tr key={row.rowNumber} className="hover:bg-slate-50/50">
                        <td className="px-2.5 py-1.5 font-mono text-slate-400 tabular-nums">
                          {row.rowNumber}
                        </td>
                        {mappedPairs.map((pair) => (
                          <td
                            key={pair.csvHeader}
                            className="px-2.5 py-1.5 text-slate-800 max-w-[200px] truncate"
                            title={row.values[pair.csvIndex] ?? ''}
                          >
                            {row.values[pair.csvIndex]?.trim() || (
                              <span className="text-slate-300">—</span>
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Error Banner */}
          {error && (
            <div className="p-3 rounded-lg border border-rose-200 bg-rose-50 text-rose-800 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {/* Step 4: Result Summary */}
          {result && (
            <div className="space-y-3 border-t border-slate-200 pt-4">
              <div className="flex items-center gap-2 font-semibold text-slate-900">
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                <span>Import-Ergebnis ({result.totalRows} Zeilen geprüft)</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="p-3 rounded-lg border border-emerald-200 bg-emerald-50/70">
                  <div className="text-[11px] text-emerald-700">Importiert</div>
                  <div className="text-lg font-semibold text-emerald-900 tabular-nums">
                    {result.importedCount}
                  </div>
                </div>
                <div className="p-3 rounded-lg border border-amber-200 bg-amber-50/70">
                  <div className="text-[11px] text-amber-700">
                    Duplikate übersprungen
                  </div>
                  <div className="text-lg font-semibold text-amber-900 tabular-nums">
                    {result.skippedDuplicatesCount}
                  </div>
                </div>
                <div className="p-3 rounded-lg border border-rose-200 bg-rose-50/70">
                  <div className="text-[11px] text-rose-700">
                    Fehlerhafte Zeilen
                  </div>
                  <div className="text-lg font-semibold text-rose-900 tabular-nums">
                    {result.errorCount}
                  </div>
                </div>
              </div>

              {result.errors.length > 0 && (
                <div className="border border-rose-200 rounded-lg overflow-hidden">
                  <div className="px-3 py-2 bg-rose-50 border-b border-rose-200 text-[11px] font-semibold text-rose-900">
                    Validierungsfehler ({result.errors.length}
                    {result.truncatedErrors ? '+' : ''})
                  </div>
                  <div className="max-h-44 overflow-y-auto divide-y divide-rose-100 bg-white">
                    {result.errors.map((errItem, idx) => (
                      <div
                        key={`${errItem.row}-${idx}`}
                        className="px-3 py-1.5 text-[11px] flex items-start gap-2"
                      >
                        <span className="font-mono text-rose-700 shrink-0 tabular-nums">
                          Zeile {errItem.row}
                        </span>
                        {errItem.field && (
                          <span className="px-1.5 py-0.5 rounded bg-slate-100 font-mono text-[10px] text-slate-700 shrink-0">
                            {errItem.field}
                          </span>
                        )}
                        <span className="text-slate-700">
                          {errItem.message}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {result.duplicates.length > 0 && (
                <div className="border border-amber-200 rounded-lg overflow-hidden">
                  <div className="px-3 py-2 bg-amber-50 border-b border-amber-200 text-[11px] font-semibold text-amber-900">
                    Übersprungene Duplikate ({result.duplicates.length}
                    {result.truncatedDuplicates ? '+' : ''}, Feld „
                    {result.duplicateKeyField}“)
                  </div>
                  <div className="max-h-36 overflow-y-auto divide-y divide-amber-100 bg-white">
                    {result.duplicates.map((dup, idx) => (
                      <div
                        key={`${dup.row}-${idx}`}
                        className="px-3 py-1.5 text-[11px] flex items-center gap-2"
                      >
                        <span className="font-mono text-amber-800 shrink-0 tabular-nums">
                          Zeile {dup.row}
                        </span>
                        <span className="text-slate-700 truncate">
                          Schlüsselwert „{dup.keyValue}“ existiert bereits
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-slate-500">
            Gültige Zeilen werden gespeichert; ungültige werden übersprungen.
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs font-medium text-slate-700 cursor-pointer"
            >
              Schließen
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={
                submitting ||
                parsed.rows.length === 0 ||
                mappedPairs.length === 0 ||
                duplicateTargetFields.length > 0 ||
                exceedsRowLimit
              }
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-45 disabled:cursor-not-allowed text-xs font-medium text-white cursor-pointer"
            >
              {submitting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Importiere...</span>
                </>
              ) : (
                <>
                  <Upload className="w-3.5 h-3.5" />
                  <span>
                    {parsed.rows.length > 0
                      ? `${parsed.rows.length} Zeilen prüfen & importieren`
                      : 'CSV importieren'}
                  </span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
