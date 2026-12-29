import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Database,
  Download,
  ExternalLink,
  Loader2,
  Pencil,
  Plus,
  Printer,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  api,
  type CollectionDto,
  type InteractionMode,
  type PaginatedRecordsDto,
  type RecordDto,
} from '../lib/api.ts';
import type {
  CollectionFieldSchema,
  CollectionFieldType,
  DesignTokensConfig,
} from '../db/schema.ts';
import { downloadDatabaseBundleZip } from '../lib/submoduleExport.ts';
import {
  COLLECTION_FIELD_TYPES,
  filterAndSortRecords,
  formValuesToPayload,
  getQuickFilters,
  recordToFormValues,
  type SortDirection,
} from '../lib/tableUtils.ts';
import {
  ImageLightboxModal,
  RecordCellValue,
  RecordFieldInput,
} from './RecordFieldWidgets.tsx';
import { RecordPrintModal } from './RecordPrintModal.tsx';
import { CsvImportModal } from './CsvImportModal.tsx';
import {
  formatRecordDeleteLabel,
  MathDeleteConfirmModal,
} from './MathDeleteConfirmModal.tsx';

interface SchemaDraftField {
  id: string;
  name: string;
  type: CollectionFieldType;
  required: boolean;
  optionsRaw: string;
  refCollection: string;
  refLabelField: string;
}

function createInitialSchemaDraft(): SchemaDraftField[] {
  return [
    {
      id: 'f-1',
      name: 'title',
      type: 'text',
      required: true,
      optionsRaw: '',
      refCollection: '',
      refLabelField: '',
    },
    {
      id: 'f-2',
      name: 'status',
      type: 'select',
      required: true,
      optionsRaw: 'offen, in_bearbeitung, erledigt',
      refCollection: '',
      refLabelField: '',
    },
    {
      id: 'f-3',
      name: 'amount',
      type: 'currency',
      required: false,
      optionsRaw: '',
      refCollection: '',
      refLabelField: '',
    },
  ];
}

interface DatabaseStudioProps {
  siteId?: number;
  siteName: string;
  siteSlug: string;
  collections: CollectionDto[];
  records: RecordDto[];
  collectionCounts?: Record<number, number>;
  designTokens?: DesignTokensConfig;
  hasGeminiKey: boolean;
  canWrite?: boolean;
  getToken?: () => Promise<string | null>;
  onRecordsChanged?: () => Promise<void>;
  onCreateCollection: (
    name: string,
    schema: CollectionFieldSchema[]
  ) => Promise<void>;
  onCreateRecord: (
    collectionId: number,
    dataJson: Record<string, unknown>
  ) => Promise<void>;
  onUpdateRecord: (
    recordId: number,
    dataJson: Record<string, unknown>
  ) => Promise<void>;
  onDeleteRecord: (recordId: number) => Promise<void>;
  onUploadImage: (file: File) => Promise<string>;
  onImportFile: (file: File) => Promise<void>;
  onRunAiEdit: (
    instruction: string,
    mode: InteractionMode
  ) => Promise<{
    assistantSummary: string;
    plannedOnly: boolean;
    createdCollections: string[];
    extendedCollections: string[];
  }>;
  onBack: () => void;
}

export function DatabaseStudio({
  siteId,
  siteName,
  siteSlug,
  collections,
  records,
  collectionCounts,
  designTokens,
  hasGeminiKey,
  canWrite = true,
  getToken,
  onRecordsChanged,
  onCreateCollection,
  onCreateRecord,
  onUpdateRecord,
  onDeleteRecord,
  onUploadImage,
  onImportFile,
  onRunAiEdit,
  onBack,
}: DatabaseStudioProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [selectedCollectionId, setSelectedCollectionId] = useState<
    number | null
  >(collections[0]?.id ?? null);
  const [newCollectionName, setNewCollectionName] = useState('');
  const [schemaDraftFields, setSchemaDraftFields] = useState<SchemaDraftField[]>(
    createInitialSchemaDraft
  );
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const [editingRecordId, setEditingRecordId] = useState<number | null>(null);
  const [pendingDeleteRecord, setPendingDeleteRecord] =
    useState<RecordDto | null>(null);
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [fieldFilters, setFieldFilters] = useState<Record<string, string>>({});
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<SortDirection>('asc');
  const [lightboxImage, setLightboxImage] = useState<{
    src: string;
    label: string;
  } | null>(null);
  const [printRecord, setPrintRecord] = useState<RecordDto | null>(null);

  const [aiPrompt, setAiPrompt] = useState('');
  const [aiMode, setAiMode] = useState<InteractionMode>('build');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiMessage, setAiMessage] = useState<string | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [serverPageData, setServerPageData] =
    useState<PaginatedRecordsDto | null>(null);
  const [serverPageLoading, setServerPageLoading] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [csvExportBusy, setCsvExportBusy] = useState(false);
  const [csvNotice, setCsvNotice] = useState<{
    kind: 'info' | 'error';
    message: string;
  } | null>(null);
  const [csvImportOpen, setCsvImportOpen] = useState(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !designTokens) return;
    el.style.setProperty('--fc-bg', designTokens.colors.background);
    el.style.setProperty('--fc-surface', designTokens.colors.surface);
    el.style.setProperty('--fc-border', designTokens.colors.border);
    el.style.setProperty('--fc-text', designTokens.colors.text);
    el.style.setProperty('--fc-muted', designTokens.colors.mutedText);
    el.style.setProperty('--fc-primary', designTokens.colors.primary);
    el.style.setProperty('--fc-accent', designTokens.colors.accent);
    el.style.setProperty('--fc-radius', designTokens.radii.md);
  }, [designTokens]);

  const activeCollection =
    collections.find((c) => c.id === selectedCollectionId) ??
    collections[0] ??
    null;

  const activeRecords = useMemo(
    () =>
      activeCollection
        ? records.filter((r) => r.collectionId === activeCollection.id)
        : [],
    [activeCollection, records]
  );

  useEffect(() => {
    setEditingRecordId(null);
    setFormValues({});
    setFormError(null);
    setSearchQuery('');
    setDebouncedSearch('');
    setFieldFilters({});
    setSortKey(null);
    setSortDir('asc');
    setPage(1);
    setServerPageData(null);
    setLightboxImage(null);
    setPrintRecord(null);
    setCsvNotice(null);
    setCsvImportOpen(false);
  }, [activeCollection?.id]);

  const handleExportCsv = async () => {
    if (!siteId || !activeCollection || !getToken || csvExportBusy) return;
    setCsvExportBusy(true);
    setCsvNotice(null);
    try {
      const token = await getToken();
      if (!token) {
        throw new Error('Keine gültige Anmeldung vorhanden.');
      }
      const res = await api.exportCollectionCsv(
        token,
        siteId,
        activeCollection.id,
        {
          search: searchQuery.trim() || undefined,
          sortField: sortKey,
          sortDir,
          filters: fieldFilters,
        }
      );
      if (res.truncated) {
        setCsvNotice({
          kind: 'info',
          message: `Export abgeschlossen (${res.exportedCount} Zeilen, Limit von ${res.limit} Zeilen erreicht — nutze Filter für Teil-Exporte).`,
        });
      }
    } catch (err: any) {
      setCsvNotice({
        kind: 'error',
        message: err?.message || 'Excel-/CSV-Export fehlgeschlagen.',
      });
    } finally {
      setCsvExportBusy(false);
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchQuery.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const filtersSignature = useMemo(
    () => JSON.stringify(fieldFilters),
    [fieldFilters]
  );

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, filtersSignature, sortKey, sortDir, activeCollection?.id]);

  useEffect(() => {
    if (!siteId || !activeCollection || !getToken) {
      setServerPageData(null);
      return;
    }
    let active = true;
    setServerPageLoading(true);
    (async () => {
      try {
        const tok = await getToken();
        if (!tok || !active) return;
        const res = await api.listCollectionRecordsPaginated(
          tok,
          siteId,
          activeCollection.id,
          {
            page,
            limit: 50,
            search: debouncedSearch,
            sortField: sortKey,
            sortDir,
            filters: fieldFilters,
          }
        );
        if (active) setServerPageData(res);
      } catch {
        // Fallback to local records
      } finally {
        if (active) setServerPageLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [
    siteId,
    activeCollection?.id,
    records,
    refreshTick,
    getToken,
    page,
    debouncedSearch,
    sortKey,
    sortDir,
    filtersSignature,
  ]);

  const mergedRecordsForRefs = useMemo(() => {
    if (!serverPageData?.refRecords?.length) return records;
    const byId = new Map<number, RecordDto>();
    for (const r of records) byId.set(r.id, r);
    for (const r of serverPageData.refRecords) byId.set(r.id, r);
    return Array.from(byId.values());
  }, [records, serverPageData?.refRecords]);

  const activeCollectionTotal = activeCollection
    ? (collectionCounts?.[activeCollection.id] ?? activeRecords.length)
    : 0;

  const handleAddCollection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCollectionName.trim()) return;
    setSchemaError(null);
    setBusy(true);
    try {
      const schema: CollectionFieldSchema[] = schemaDraftFields
        .map((draft) => {
          const cleanName = draft.name
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_]+/g, '_')
            .replace(/^_+|_+$/g, '');
          if (!cleanName) return null;
          const field: CollectionFieldSchema = {
            name: cleanName,
            type: draft.type,
            required: draft.required,
          };
          if (draft.type === 'select') {
            const opts = Array.from(
              new Set(
                draft.optionsRaw
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean)
              )
            );
            if (opts.length > 0) {
              field.options = opts;
            }
          }
          const cleanRef = draft.refCollection
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_]+/g, '_')
            .replace(/^_+|_+$/g, '');
          if (cleanRef) {
            field.refCollection = cleanRef;
            if (draft.refLabelField.trim()) {
              field.refLabelField = draft.refLabelField.trim();
            }
          }
          return field;
        })
        .filter((f): f is CollectionFieldSchema => f !== null);

      if (schema.length === 0) {
        setSchemaError('Bitte mindestens ein gültiges Feld definieren.');
        return;
      }

      await onCreateCollection(newCollectionName.trim(), schema);
      setNewCollectionName('');
      setSchemaDraftFields(createInitialSchemaDraft());
    } catch (err: any) {
      setSchemaError(err?.message || 'Collection konnte nicht erstellt werden.');
    } finally {
      setBusy(false);
    }
  };

  const quickFilters = useMemo(
    () =>
      activeCollection
        ? getQuickFilters(
            activeCollection.schemaJson,
            collections,
            records,
            activeRecords
          )
        : [],
    [activeCollection, collections, records, activeRecords]
  );

  const displayedRecords = useMemo(
    () =>
      activeCollection
        ? filterAndSortRecords({
            records: activeRecords,
            schema: activeCollection.schemaJson,
            collections,
            allRecords: records,
            searchQuery,
            fieldFilters,
            sortKey,
            sortDir,
          })
        : [],
    [
      activeCollection,
      activeRecords,
      collections,
      records,
      searchQuery,
      fieldFilters,
      sortKey,
      sortDir,
    ]
  );

  const hasActiveFilters =
    searchQuery.trim() !== '' ||
    Object.values(fieldFilters).some((v) => v !== '');

  useEffect(() => {
    if (
      editingRecordId !== null &&
      !activeRecords.some((r) => r.id === editingRecordId) &&
      !(serverPageData?.items ?? []).some((r) => r.id === editingRecordId)
    ) {
      setEditingRecordId(null);
      setFormValues({});
      setFormError(null);
    }
  }, [activeRecords, serverPageData?.items, editingRecordId]);

  const handleToggleSort = (key: string) => {
    if (sortKey !== key) {
      setSortKey(key);
      setSortDir('asc');
    } else if (sortDir === 'asc') {
      setSortDir('desc');
    } else {
      setSortKey(null);
      setSortDir('asc');
    }
  };

  const handleStartEdit = (rec: RecordDto) => {
    if (!activeCollection) return;
    setEditingRecordId(rec.id);
    setFormValues(recordToFormValues(activeCollection.schemaJson, rec.dataJson));
    setFormError(null);
  };

  const handleCancelEdit = () => {
    setEditingRecordId(null);
    setFormValues({});
    setFormError(null);
  };

  const handleSubmitRecord = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeCollection) return;
    setBusy(true);
    setFormError(null);
    try {
      const payload = formValuesToPayload(
        activeCollection.schemaJson,
        formValues
      );
      if (editingRecordId !== null) {
        await onUpdateRecord(editingRecordId, payload);
      } else {
        await onCreateRecord(activeCollection.id, payload);
      }
      setRefreshTick((n) => n + 1);
      setFormValues({});
      setEditingRecordId(null);
    } catch (err: any) {
      setFormError(err?.message || 'Datensatz konnte nicht gespeichert werden.');
    } finally {
      setBusy(false);
    }
  };

  const handleAiSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!aiPrompt.trim()) return;
    setAiBusy(true);
    setAiError(null);
    setAiMessage(null);
    try {
      const res = await onRunAiEdit(aiPrompt.trim(), aiMode);
      setAiMessage(res.assistantSummary);
      if (!res.plannedOnly) {
        setAiPrompt('');
      }
    } catch (err: any) {
      setAiError(err?.message || 'Datenbank-KI Anfrage fehlgeschlagen.');
    } finally {
      setAiBusy(false);
    }
  };

  return (
    <div ref={containerRef} className="p-6 max-w-5xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--fc-border,theme(colors.slate.200))] pb-5">
        <div>
          <button
            type="button"
            onClick={onBack}
            className="text-xs text-slate-500 hover:text-slate-900 flex items-center gap-1 mb-2 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Zurück zur App</span>
          </button>
          <div className="flex items-center gap-2 text-xs text-amber-700 mb-1">
            <Database className="w-3.5 h-3.5" />
            <span>
              Backend-Modul · Hinter Einstellungen verborgen · Im Frontend
              unsichtbar
            </span>
          </div>
          <h1 className="text-xl font-semibold text-slate-900 font-display">
            Zentrale Datenbank — {siteName}
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() =>
              downloadDatabaseBundleZip(siteName, siteSlug, collections, records)
            }
            className="px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span>DB-Schema-Paket (ZIP)</span>
          </button>
          <label className="px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-1.5 cursor-pointer whitespace-nowrap">
            <Upload className="w-3.5 h-3.5" />
            <span>Schema / Daten importieren</span>
            <input
              type="file"
              accept=".json,.zip,.md"
              className="hidden"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (f) {
                  await onImportFile(f);
                  e.target.value = '';
                }
              }}
            />
          </label>
          <a
            href="https://aistudio.google.com/"
            target="_blank"
            rel="noopener noreferrer"
            className="px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-1.5 whitespace-nowrap"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>AI Studio</span>
          </a>
        </div>
      </div>

      {/* Inline Database-KI Bar */}
      <section className="border border-slate-200 bg-white rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-900">
            <Sparkles className="w-3.5 h-3.5 text-amber-600" />
            <span>Datenbank-KI Assistent (rein additiv)</span>
            <span className="font-normal text-slate-500">
              · {hasGeminiKey ? 'API aktiv' : 'Ohne Key: DB-Schema-Paket laden & per Upload einspielen'}
            </span>
          </div>
          <div className="flex items-center gap-1 p-0.5 rounded-lg bg-slate-100 border border-slate-200 text-[11px]">
            <button
              type="button"
              onClick={() => setAiMode('build')}
              className={`px-2.5 py-1 rounded cursor-pointer ${
                aiMode === 'build' ? 'bg-[#0F172A] text-white' : 'text-slate-600'
              }`}
            >
              Anwenden
            </button>
            <button
              type="button"
              onClick={() => setAiMode('plan')}
              className={`px-2.5 py-1 rounded cursor-pointer ${
                aiMode === 'plan' ? 'bg-sky-700 text-white' : 'text-slate-600'
              }`}
            >
              Nur planen
            </button>
          </div>
        </div>
        <form onSubmit={handleAiSubmit} className="flex gap-2">
          <input
            type="text"
            value={aiPrompt}
            onChange={(e) => setAiPrompt(e.target.value)}
            placeholder="z. B. Tabelle kunden mit name, email, telefon und status anlegen..."
            className="flex-1 min-w-0 px-3 py-2 rounded-lg border border-slate-300 bg-slate-50 text-xs text-slate-900 focus:outline-none focus:border-sky-600"
          />
          <button
            type="submit"
            disabled={aiBusy || !aiPrompt.trim()}
            className="px-4 py-2 rounded-lg bg-[#0F172A] hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-medium cursor-pointer whitespace-nowrap"
          >
            {aiBusy ? 'Arbeite...' : aiMode === 'plan' ? 'Besprechen' : 'Schema anpassen'}
          </button>
        </form>
        {aiError && <div className="text-xs text-red-600">{aiError}</div>}
        {aiMessage && (
          <div className="p-2.5 rounded-lg border border-slate-200 bg-slate-50 text-xs text-slate-800 whitespace-pre-wrap">
            {aiMessage}
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-4 space-y-4">
          <div className="border border-slate-200 bg-white rounded-xl p-4 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900 font-display">
              Collections ({collections.length})
            </h2>
            {collections.length === 0 ? (
              <p className="text-xs text-slate-500">
                Noch keine Tabellen/Collections angelegt.
              </p>
            ) : (
              <div className="space-y-1.5">
                {collections.map((col) => {
                  const count =
                    collectionCounts?.[col.id] ??
                    records.filter((r) => r.collectionId === col.id).length;
                  const isActive = activeCollection?.id === col.id;
                  return (
                    <button
                      key={col.id}
                      type="button"
                      onClick={() => setSelectedCollectionId(col.id)}
                      className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs text-left cursor-pointer border transition-colors ${
                        isActive
                          ? 'bg-[#0F172A] border-[#0F172A] text-white'
                          : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                      }`}
                    >
                      <span className="font-mono font-medium">{col.name}</span>
                      <span className="tabular-nums opacity-80">
                        {count} Einträge
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <form
            onSubmit={handleAddCollection}
            className="border border-[var(--fc-border,theme(colors.slate.200))] bg-[var(--fc-surface,#ffffff)] rounded-xl p-4 space-y-3"
          >
            <h3 className="text-sm font-semibold text-slate-900 font-display">
              Neue Collection definieren
            </h3>
            {schemaError && (
              <div className="p-2 rounded-lg border border-red-200 bg-red-50 text-[11px] text-red-700">
                {schemaError}
              </div>
            )}
            <div>
              <label className="block text-xs text-slate-500 mb-1">
                Tabellen-Key
              </label>
              <input
                type="text"
                value={newCollectionName}
                onChange={(e) => setNewCollectionName(e.target.value)}
                placeholder="z. B. rechnungen oder design_imports"
                className="w-full px-3 py-1.5 rounded-lg bg-slate-50 border border-[var(--fc-border,theme(colors.slate.300))] text-xs font-mono text-slate-900"
                required
              />
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-xs text-slate-500">
                  Felder & Schema
                </label>
                <button
                  type="button"
                  onClick={() =>
                    setSchemaDraftFields((prev) => [
                      ...prev,
                      {
                        id: `f-${Date.now()}-${prev.length}`,
                        name: '',
                        type: 'text',
                        required: false,
                        optionsRaw: '',
                        refCollection: '',
                        refLabelField: '',
                      },
                    ])
                  }
                  className="text-[11px] text-sky-700 hover:text-sky-900 font-medium flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  <span>Feld</span>
                </button>
              </div>
              <div className="space-y-2 max-h-[340px] overflow-y-auto pr-0.5">
                {schemaDraftFields.map((df, idx) => (
                  <div
                    key={df.id}
                    className="p-2.5 rounded-lg border border-[var(--fc-border,theme(colors.slate.200))] bg-slate-50/70 space-y-2"
                  >
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={df.name}
                        onChange={(e) =>
                          setSchemaDraftFields((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, name: e.target.value } : item
                            )
                          )
                        }
                        placeholder="feld_name"
                        className="flex-1 min-w-0 px-2 py-1 rounded border border-slate-300 bg-white text-xs font-mono text-slate-900"
                        required
                      />
                      <select
                        value={df.type}
                        onChange={(e) =>
                          setSchemaDraftFields((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? {
                                    ...item,
                                    type: e.target.value as CollectionFieldType,
                                  }
                                : item
                            )
                          )
                        }
                        className="px-2 py-1 rounded border border-slate-300 bg-white text-xs text-slate-800"
                        aria-label={`Typ für Feld ${df.name || idx + 1}`}
                      >
                        {COLLECTION_FIELD_TYPES.map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                      </select>
                      <label
                        className="flex items-center gap-1 text-[11px] text-slate-600 cursor-pointer shrink-0"
                        title="Pflichtfeld"
                      >
                        <input
                          type="checkbox"
                          checked={df.required}
                          onChange={(e) =>
                            setSchemaDraftFields((prev) =>
                              prev.map((item, i) =>
                                i === idx
                                  ? { ...item, required: e.target.checked }
                                  : item
                              )
                            )
                          }
                        />
                        <span>Pflicht</span>
                      </label>
                      {schemaDraftFields.length > 1 && (
                        <button
                          type="button"
                          onClick={() =>
                            setSchemaDraftFields((prev) =>
                              prev.filter((_, i) => i !== idx)
                            )
                          }
                          className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
                          title="Feld entfernen"
                          aria-label="Feld entfernen"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>

                    {df.type === 'select' && (
                      <input
                        type="text"
                        value={df.optionsRaw}
                        onChange={(e) =>
                          setSchemaDraftFields((prev) =>
                            prev.map((item, i) =>
                              i === idx
                                ? { ...item, optionsRaw: e.target.value }
                                : item
                            )
                          )
                        }
                        placeholder="Optionen (kommagetrennt, z. B. offen, bezahlt)"
                        className="w-full px-2 py-1 rounded border border-slate-300 bg-white text-[11px] text-slate-800"
                      />
                    )}

                    {collections.length > 0 && (
                      <div className="flex items-center gap-1.5">
                        <select
                          value={df.refCollection}
                          onChange={(e) =>
                            setSchemaDraftFields((prev) =>
                              prev.map((item, i) =>
                                i === idx
                                  ? { ...item, refCollection: e.target.value }
                                  : item
                              )
                            )
                          }
                          className="flex-1 min-w-0 px-2 py-1 rounded border border-slate-300 bg-white text-[11px] text-slate-700"
                          aria-label="Optionale Referenz-Collection"
                        >
                          <option value="">Keine Referenz-Collection</option>
                          {collections.map((c) => (
                            <option key={c.id} value={c.name}>
                              → {c.name}
                            </option>
                          ))}
                        </select>
                        {df.refCollection && (
                          <input
                            type="text"
                            value={df.refLabelField}
                            onChange={(e) =>
                              setSchemaDraftFields((prev) =>
                                prev.map((item, i) =>
                                  i === idx
                                    ? { ...item, refLabelField: e.target.value }
                                    : item
                                )
                              )
                            }
                            placeholder="Label-Feld (z. B. name)"
                            className="w-28 px-2 py-1 rounded border border-slate-300 bg-white text-[11px] font-mono text-slate-800"
                          />
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
            <button
              type="submit"
              disabled={busy}
              className="w-full py-2 px-3 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Collection anlegen</span>
            </button>
          </form>
        </div>

        <div className="lg:col-span-8 space-y-4">
          {activeCollection ? (
            <>
              <form
                onSubmit={handleSubmitRecord}
                className="border border-slate-200 bg-white rounded-xl p-4 space-y-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-slate-900 font-display">
                    {editingRecordId !== null ? (
                      <>
                        Datensatz <span className="font-mono">#{editingRecordId}</span>{' '}
                        in <span className="font-mono">{activeCollection.name}</span>{' '}
                        bearbeiten
                      </>
                    ) : (
                      <>
                        Neuer Datensatz in{' '}
                        <span className="font-mono">{activeCollection.name}</span>
                      </>
                    )}
                  </h2>
                  {editingRecordId !== null && (
                    <button
                      type="button"
                      onClick={handleCancelEdit}
                      className="text-xs text-slate-500 hover:text-slate-900 cursor-pointer"
                    >
                      Bearbeitung abbrechen
                    </button>
                  )}
                </div>
                {formError && (
                  <div className="p-2.5 rounded-lg border border-red-200 bg-red-50 text-xs text-red-700">
                    {formError}
                  </div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                  {activeCollection.schemaJson.map((field) => (
                    <div
                      key={field.name}
                      className={
                        field.type === 'textarea' ||
                        field.type === 'image' ||
                        field.type === 'json'
                          ? 'sm:col-span-2 lg:col-span-3'
                          : ''
                      }
                    >
                      <label className="block text-xs text-slate-500 mb-1">
                        {field.name} ·{' '}
                        {field.refCollection
                          ? `→ ${field.refCollection}`
                          : field.type}
                        {field.required ? ' *' : ''}
                      </label>
                      <RecordFieldInput
                        field={field}
                        value={
                          formValues[field.name] ??
                          (field.type === 'boolean' && !field.refCollection
                            ? 'false'
                            : '')
                        }
                        onChange={(nextVal) =>
                          setFormValues((prev) => ({
                            ...prev,
                            [field.name]: nextVal,
                          }))
                        }
                        collections={collections}
                        allRecords={mergedRecordsForRefs}
                        onUploadImage={onUploadImage}
                        variant="studio"
                        siteId={siteId}
                        getToken={getToken}
                      />
                    </div>
                  ))}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-4 py-2 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-medium cursor-pointer"
                  >
                    {busy
                      ? 'Speichere...'
                      : editingRecordId !== null
                        ? 'Änderungen speichern'
                        : 'Datensatz speichern'}
                  </button>
                  {editingRecordId !== null && (
                    <button
                      type="button"
                      onClick={handleCancelEdit}
                      className="px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-700 hover:bg-slate-50 cursor-pointer"
                    >
                      Abbrechen
                    </button>
                  )}
                </div>
              </form>

              <div className="border border-slate-200 bg-white rounded-xl overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-900 font-display inline-flex items-center gap-2">
                    <span>
                      Gespeicherte Datensätze (
                      {serverPageData
                        ? hasActiveFilters
                          ? `${serverPageData.total} / ${activeCollectionTotal}`
                          : serverPageData.total
                        : hasActiveFilters
                          ? `${displayedRecords.length} / ${activeCollectionTotal}`
                          : activeCollectionTotal}
                      )
                    </span>
                    {serverPageLoading && (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />
                    )}
                  </h3>
                  {siteId && getToken && activeCollection && (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={handleExportCsv}
                        disabled={csvExportBusy}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 text-xs font-medium text-slate-700 cursor-pointer"
                        title="Aktuelle Tabelle inkl. aktiver Suche & Filter als DACH-Excel-CSV herunterladen"
                      >
                        {csvExportBusy ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        <span>Excel / CSV Export</span>
                      </button>
                      {canWrite && (
                        <button
                          type="button"
                          onClick={() => {
                            setCsvNotice(null);
                            setCsvImportOpen(true);
                          }}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 cursor-pointer"
                          title="Bereinigte CSV-/Excel-Liste validiert importieren"
                        >
                          <Upload className="w-3.5 h-3.5" />
                          <span>CSV importieren</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {csvNotice && (
                  <div
                    className={`px-4 py-2 border-b text-xs flex items-center justify-between gap-2 ${
                      csvNotice.kind === 'error'
                        ? 'bg-rose-50 border-rose-200 text-rose-800'
                        : 'bg-amber-50 border-amber-200 text-amber-900'
                    }`}
                  >
                    <span>{csvNotice.message}</span>
                    <button
                      type="button"
                      onClick={() => setCsvNotice(null)}
                      className="p-0.5 rounded hover:bg-black/5 cursor-pointer"
                      aria-label="Hinweis schließen"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {(activeCollectionTotal > 0 || hasActiveFilters) && (
                  <div className="px-4 py-2.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center gap-2 text-xs">
                    <div className="relative flex-1 min-w-[180px]">
                      <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="search"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Suchen in allen Spalten..."
                        className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:border-slate-500"
                      />
                    </div>
                    {quickFilters.map((qf) => (
                      <select
                        key={qf.fieldName}
                        value={fieldFilters[qf.fieldName] ?? ''}
                        onChange={(e) =>
                          setFieldFilters((prev) => ({
                            ...prev,
                            [qf.fieldName]: e.target.value,
                          }))
                        }
                        aria-label={`Filter nach ${qf.label}`}
                        className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-800 max-w-[170px]"
                      >
                        <option value="">Alle ({qf.label})</option>
                        {qf.options.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    ))}
                    {hasActiveFilters && (
                      <button
                        type="button"
                        onClick={() => {
                          setSearchQuery('');
                          setFieldFilters({});
                        }}
                        className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs text-slate-700 flex items-center gap-1 cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                        <span>Zurücksetzen</span>
                      </button>
                    )}
                  </div>
                )}

                {activeCollectionTotal === 0 &&
                (serverPageData ? serverPageData.items.length === 0 : displayedRecords.length === 0) ? (
                  <div className="p-8 text-center text-xs text-slate-500">
                    Noch keine Einträge in dieser Collection.
                  </div>
                ) : (serverPageData ? serverPageData.items.length === 0 : displayedRecords.length === 0) ? (
                  <div className="p-8 text-center text-xs text-slate-500">
                    Keine Datensätze entsprechen der aktuellen Suche oder Filterung.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-slate-200 text-xs text-slate-500 bg-slate-50">
                          <th className="py-2.5 px-4 font-medium">
                            <button
                              type="button"
                              onClick={() => handleToggleSort('__id')}
                              className="inline-flex items-center gap-1 hover:text-slate-900 cursor-pointer select-none"
                            >
                              <span>ID</span>
                              {sortKey === '__id' ? (
                                sortDir === 'asc' ? (
                                  <ArrowUp className="w-3 h-3" />
                                ) : (
                                  <ArrowDown className="w-3 h-3" />
                                )
                              ) : (
                                <ArrowUpDown className="w-3 h-3 opacity-40" />
                              )}
                            </button>
                          </th>
                          {activeCollection.schemaJson.map((f) => {
                            const isSorted = sortKey === f.name;
                            return (
                              <th key={f.name} className="py-2.5 px-4 font-medium">
                                <button
                                  type="button"
                                  onClick={() => handleToggleSort(f.name)}
                                  className="inline-flex items-center gap-1 hover:text-slate-900 cursor-pointer select-none"
                                >
                                  <span>{f.name}</span>
                                  {isSorted ? (
                                    sortDir === 'asc' ? (
                                      <ArrowUp className="w-3 h-3" />
                                    ) : (
                                      <ArrowDown className="w-3 h-3" />
                                    )
                                  ) : (
                                    <ArrowUpDown className="w-3 h-3 opacity-40" />
                                  )}
                                </button>
                              </th>
                            );
                          })}
                          <th className="py-2.5 px-4 font-medium text-right">
                            Aktion
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 text-xs">
                        {(serverPageData ? serverPageData.items : displayedRecords).map((rec) => {
                          const isEditing = editingRecordId === rec.id;
                          return (
                            <tr
                              key={rec.id}
                              className={
                                isEditing ? 'bg-sky-50/70' : 'hover:bg-slate-50'
                              }
                            >
                              <td className="py-2.5 px-4 font-mono text-slate-500">
                                #{rec.id}
                              </td>
                              {activeCollection.schemaJson.map((f) => (
                                <td
                                  key={f.name}
                                  className={`py-2.5 px-4 text-slate-900 align-top ${
                                    (f.type === 'number' ||
                                      f.type === 'currency') &&
                                    !f.refCollection
                                      ? 'font-mono tabular-nums'
                                      : ''
                                  }`}
                                >
                                  <RecordCellValue
                                    field={f}
                                    rawVal={rec.dataJson[f.name]}
                                    collections={collections}
                                    allRecords={mergedRecordsForRefs}
                                    onOpenImage={(src, label) =>
                                      setLightboxImage({ src, label })
                                    }
                                  />
                                </td>
                              ))}
                              <td className="py-2.5 px-4 text-right">
                                <div className="inline-flex items-center justify-end gap-1">
                                  <button
                                    type="button"
                                    onClick={() => setPrintRecord(rec)}
                                    className="p-1.5 text-slate-500 hover:text-slate-900 cursor-pointer"
                                    title="Drucken / Als PDF speichern"
                                    aria-label={`Datensatz #${rec.id} drucken`}
                                  >
                                    <Printer className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleStartEdit(rec)}
                                    className="p-1.5 text-slate-500 hover:text-sky-700 cursor-pointer"
                                    title="Datensatz bearbeiten"
                                    aria-label={`Datensatz #${rec.id} bearbeiten`}
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setPendingDeleteRecord(rec)}
                                    className="p-1.5 text-slate-400 hover:text-red-600 cursor-pointer"
                                    title="Datensatz löschen"
                                    aria-label={`Datensatz #${rec.id} löschen`}
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {serverPageData && serverPageData.totalPages > 1 && (
                  <div className="px-4 py-2.5 border-t border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                    <span className="font-mono tabular-nums">
                      Seite {serverPageData.page} von {serverPageData.totalPages} ·{' '}
                      {serverPageData.total} Datensätze
                    </span>
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={serverPageData.page <= 1 || serverPageLoading}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                        className="px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-45 text-slate-700 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                        <span>Zurück</span>
                      </button>
                      <button
                        type="button"
                        disabled={
                          serverPageData.page >= serverPageData.totalPages ||
                          serverPageLoading
                        }
                        onClick={() =>
                          setPage((p) =>
                            Math.min(serverPageData.totalPages, p + 1)
                          )
                        }
                        className="px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-45 text-slate-700 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <span>Weiter</span>
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="border border-slate-200 bg-white rounded-xl p-8 text-center text-sm text-slate-500">
              Lege links eine erste Collection an, um zentrale App-Daten in
              Cloud SQL zu speichern.
            </div>
          )}
        </div>
      </div>
      <ImageLightboxModal
        image={lightboxImage}
        onClose={() => setLightboxImage(null)}
      />
      {activeCollection && printRecord && (
        <RecordPrintModal
          siteName={siteName}
          collection={activeCollection}
          record={printRecord}
          collections={collections}
          allRecords={mergedRecordsForRefs}
          onClose={() => setPrintRecord(null)}
        />
      )}
      <MathDeleteConfirmModal
        open={pendingDeleteRecord !== null}
        entityType="Datensatz"
        targetLabel={
          pendingDeleteRecord
            ? formatRecordDeleteLabel(
                pendingDeleteRecord,
                activeCollection?.schemaJson
              )
            : ''
        }
        description={
          activeCollection
            ? `Collection „${activeCollection.name}“ — dieser Datensatz wird unwiderruflich aus der Datenbank gelöscht.`
            : 'Dieser Datensatz wird unwiderruflich aus der Datenbank gelöscht.'
        }
        onConfirm={async () => {
          if (!pendingDeleteRecord) return;
          await onDeleteRecord(pendingDeleteRecord.id);
          setRefreshTick((n) => n + 1);
        }}
        onCancel={() => setPendingDeleteRecord(null)}
      />
      {siteId && activeCollection && getToken && canWrite && (
        <CsvImportModal
          open={csvImportOpen}
          siteId={siteId}
          collection={activeCollection}
          getToken={getToken}
          onClose={() => setCsvImportOpen(false)}
          onImported={async () => {
            setPage(1);
            setRefreshTick((n) => n + 1);
            if (onRecordsChanged) {
              await onRecordsChanged();
            }
          }}
        />
      )}
    </div>
  );
}
