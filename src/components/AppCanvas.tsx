import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  CreditCard,
  Download,
  ExternalLink,
  Filter,
  Globe,
  Loader2,
  Lock,
  Pencil,
  Play,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { BlockActionConfig, ModuleRowAction } from '../db/schema.ts';
import {
  api,
  type AppJobDto,
  type ModuleDto,
  type PaginatedRecordsDto,
  type RecordDto,
  type SiteBundleDto,
  type StripeCheckoutResponseDto,
} from '../lib/api.ts';
import {
  buildRowActionPatch,
  computeBlockMetricValue,
  shouldShowRowAction,
} from '../lib/moduleRuntime.ts';
import {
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
import { resolveUnifiedAccountingTokens } from '../lib/coreShell.ts';
import { AccountingOverviewModule } from './AccountingOverviewModule.tsx';
import { AccountingCompanyModule } from './AccountingCompanyModule.tsx';

function parseSafeExternalOrigin(
  rawUrl?: string
): { safeUrl: string; origin: string } | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const isDev = Boolean(import.meta.env.DEV);
    const isHttps = parsed.protocol === 'https:';
    // SEC-10e: Permit http://localhost / http://127.0.0.1 ONLY in dev builds
    const isLocalHttp =
      isDev &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
    if (!isHttps && !isLocalHttp) return null;
    // Never embed the host app's own origin in an iframe with allow-scripts + allow-same-origin
    if (
      typeof window !== 'undefined' &&
      parsed.origin === window.location.origin
    ) {
      return null;
    }
    return { safeUrl: parsed.toString(), origin: parsed.origin };
  } catch {
    return null;
  }
}

function parseSafeCheckoutHref(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function formatHumanSlug(raw: string): string {
  return raw
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

interface AppCanvasProps {
  bundle: SiteBundleDto;
  activeModule: ModuleDto | null;
  breadcrumbNames: string[];
  buildMode: boolean;
  onOpenCreateModule: () => void;
  onOpenMasterAi: () => void;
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
  onRunModuleJob?: (params: {
    moduleId: number;
    jobId: string;
    onProgress?: (job: AppJobDto) => void;
  }) => Promise<AppJobDto>;
  onCreateStripeCheckout?: (params: {
    moduleId: number;
    recordId: number;
  }) => Promise<StripeCheckoutResponseDto>;
  getToken?: () => Promise<string | null>;
  onRecordsChanged?: () => Promise<void>;
  onNavigateModule?: (moduleId: number) => void;
  onInstallOverviewModule?: () => Promise<void>;
  onInstallCompanyModule?: () => Promise<void>;
}

export function AppCanvas({
  bundle,
  activeModule,
  breadcrumbNames,
  buildMode,
  onOpenCreateModule,
  onOpenMasterAi,
  onCreateRecord,
  onUpdateRecord,
  onDeleteRecord,
  onUploadImage,
  onRunModuleJob,
  onCreateStripeCheckout,
  getToken,
  onRecordsChanged,
  onNavigateModule,
  onInstallOverviewModule,
  onInstallCompanyModule,
}: AppCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [showAddRow, setShowAddRow] = useState(false);
  const [installingOverview, setInstallingOverview] = useState(false);
  const [installingCompany, setInstallingCompany] = useState(false);
  const [editingRecordId, setEditingRecordId] = useState<number | null>(null);
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [viewMode, setViewMode] = useState<'iframe' | 'core'>('iframe');
  const [searchQuery, setSearchQuery] = useState('');
  const [fieldFilters, setFieldFilters] = useState<Record<string, string>>({});
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<SortDirection>('asc');
  const [lightboxImage, setLightboxImage] = useState<{
    src: string;
    label: string;
  } | null>(null);
  const [printRecord, setPrintRecord] = useState<RecordDto | null>(null);
  const [pendingDeleteRecord, setPendingDeleteRecord] =
    useState<RecordDto | null>(null);
  const [rowActionBusyKey, setRowActionBusyKey] = useState<string | null>(null);
  const [rowActionError, setRowActionError] = useState<string | null>(null);
  const [runningJobId, setRunningJobId] = useState<string | null>(null);
  const [activeJobStatus, setActiveJobStatus] = useState<AppJobDto | null>(
    null
  );
  const [jobActionError, setJobActionError] = useState<string | null>(null);
  const [stripeBusyRecordId, setStripeBusyRecordId] = useState<number | null>(
    null
  );
  const [stripeCheckoutNotice, setStripeCheckoutNotice] = useState<{
    recordId: number;
    checkoutUrl: string;
    amountCents: number;
    mode: 'payment' | 'subscription';
  } | null>(null);
  const [copiedCheckoutKey, setCopiedCheckoutKey] = useState<string | null>(
    null
  );
  const [page, setPage] = useState(1);
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [serverPageData, setServerPageData] =
    useState<PaginatedRecordsDto | null>(null);
  const [serverPageLoading, setServerPageLoading] = useState(false);
  const [sqlMetrics, setSqlMetrics] = useState<Record<
    string,
    { raw: number; formatted: string }
  > | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [csvExportBusy, setCsvExportBusy] = useState(false);
  const [csvNotice, setCsvNotice] = useState<{
    kind: 'info' | 'error';
    message: string;
  } | null>(null);
  const [csvImportOpen, setCsvImportOpen] = useState(false);
  const formRef = useRef<HTMLFormElement | null>(null);

  const isCustomerRole = bundle.access?.role === 'customer';
  const canWrite =
    bundle.access?.canWriteRecords !== undefined
      ? Boolean(bundle.access.canWriteRecords)
      : bundle.access?.role !== 'viewer';
  const canImportCsv = canWrite && !isCustomerRole;
  const canRunJobs =
    bundle.access?.canRunJobs !== undefined
      ? Boolean(bundle.access.canRunJobs)
      : bundle.access?.role !== 'viewer' && bundle.access?.role !== 'customer';

  const handleExportCsv = async () => {
    if (!boundCollection || !getToken || csvExportBusy) return;
    setCsvExportBusy(true);
    setCsvNotice(null);
    try {
      const token = await getToken();
      if (!token) {
        throw new Error('Keine gültige Anmeldung vorhanden.');
      }
      const res = await api.exportCollectionCsv(
        token,
        bundle.site.id,
        boundCollection.id,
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

  const safeExternal = parseSafeExternalOrigin(activeModule?.externalAppUrl);

  useEffect(() => {
    setViewMode(safeExternal ? 'iframe' : 'core');
    setShowAddRow(false);
    setEditingRecordId(null);
    setFormValues({});
    setFormError(null);
    setSearchQuery('');
    setFieldFilters({});
    setSortKey(null);
    setSortDir('asc');
    setLightboxImage(null);
    setPrintRecord(null);
    setRowActionBusyKey(null);
    setRowActionError(null);
    setRunningJobId(null);
    setActiveJobStatus(null);
    setJobActionError(null);
    setStripeBusyRecordId(null);
    setStripeCheckoutNotice(null);
    setCopiedCheckoutKey(null);
    setPage(1);
    setDebouncedSearch('');
    setServerPageData(null);
    setSqlMetrics(null);
    setCsvNotice(null);
    setCsvImportOpen(false);
  }, [activeModule?.id, activeModule?.externalAppUrl]);

  const unifiedDesignTokens = useMemo(
    () => resolveUnifiedAccountingTokens(bundle.site.designTokens),
    [bundle.site.designTokens]
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const t = unifiedDesignTokens;
    el.style.setProperty('--fc-bg', t.colors.background);
    el.style.setProperty('--fc-surface', t.colors.surface);
    el.style.setProperty('--fc-border', t.colors.border);
    el.style.setProperty('--fc-text', t.colors.text);
    el.style.setProperty('--fc-muted', t.colors.mutedText);
    el.style.setProperty('--fc-primary', t.colors.primary);
    el.style.setProperty('--fc-accent', t.colors.accent);
    el.style.setProperty('--fc-pad', t.spacing.containerPadding);
    el.style.setProperty('--fc-card-pad', t.spacing.cardPadding);
    el.style.setProperty('--fc-radius', t.radii.md);
    el.style.setProperty('--fc-font-display', t.typography.displayFont);
    el.style.setProperty('--fc-font-body', t.typography.bodyFont);
  }, [unifiedDesignTokens]);

  const boundCollection = useMemo(() => {
    const rawName = activeModule?.stateJson.boundCollection;
    if (!rawName || !rawName.trim()) return null;
    const target = rawName.trim();
    let found = bundle.collections.find((c) => c.name === target);
    if (found) return found;
    found = bundle.collections.find(
      (c) => c.name.toLowerCase() === target.toLowerCase()
    );
    if (found) return found;
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const normTarget = norm(target);
    found = bundle.collections.find((c) => norm(c.name) === normTarget);
    if (found) return found;
    return null;
  }, [activeModule?.stateJson.boundCollection, bundle.collections]);

  const boundRecords = boundCollection
    ? bundle.records.filter((r) => r.collectionId === boundCollection.id)
    : [];

  const postContextToIframe = useCallback(() => {
    if (!safeExternal || !activeModule || !iframeRef.current?.contentWindow) {
      return;
    }
    iframeRef.current.contentWindow.postMessage(
      {
        type: 'frozen_core_context',
        siteName: bundle.site.name,
        designTokens: unifiedDesignTokens,
        module: {
          id: activeModule.id,
          name: activeModule.name,
          slug: activeModule.slug,
          submodulePath: activeModule.submodulePath,
        },
        boundCollection: boundCollection
          ? {
              name: boundCollection.name,
              schemaJson: boundCollection.schemaJson,
            }
          : null,
      },
      safeExternal.origin
    );
  }, [safeExternal, activeModule, bundle.site.name, unifiedDesignTokens, boundCollection]);

  useEffect(() => {
    postContextToIframe();
  }, [postContextToIframe]);

  useEffect(() => {
    if (!safeExternal) return;
    const handleMessage = async (event: MessageEvent) => {
      if (event.origin !== safeExternal.origin) return;
      if (
        !iframeRef.current?.contentWindow ||
        event.source !== iframeRef.current.contentWindow
      ) {
        return;
      }
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || !msg.requestId || !msg.action) return;

      const { requestId, action, collectionName, dataJson, recordId, fileName, mimeType, dataBase64, jobId } = msg;

      try {
        if (!canWrite && action !== 'fc:records:list') {
          iframeRef.current?.contentWindow?.postMessage(
            { requestId, success: false, error: 'Keine Schreibrechte für Rolle "viewer".' },
            safeExternal.origin
          );
          return;
        }

        if (action === 'fc:records:list') {
          // SEC-10a/b: Fail-closed when no boundCollection exists and forbid cross-collection reads
          if (!boundCollection) {
            throw new Error('Dieses Modul ist an keine Collection gebunden.');
          }
          if (
            collectionName !== undefined &&
            collectionName !== null &&
            String(collectionName).trim() !== '' &&
            String(collectionName).trim() !== boundCollection.name
          ) {
            throw new Error(
              'Zugriff ausschließlich auf die gebundene Collection dieses Moduls erlaubt.'
            );
          }
          iframeRef.current?.contentWindow?.postMessage(
            { requestId, success: true, data: boundRecords },
            safeExternal.origin
          );
        } else if (action === 'fc:records:create') {
          // SEC-10a: Fail-closed when no boundCollection exists
          if (!boundCollection) {
            throw new Error('Dieses Modul ist an keine Collection gebunden.');
          }
          await onCreateRecord(boundCollection.id, dataJson ?? {});
          iframeRef.current?.contentWindow?.postMessage(
            { requestId, success: true },
            safeExternal.origin
          );
        } else if (action === 'fc:records:update') {
          // SEC-10a/c: Fail-closed when no boundCollection exists & verify record belongs to boundCollection
          if (!boundCollection) {
            throw new Error('Dieses Modul ist an keine Collection gebunden.');
          }
          const numId = Number(recordId);
          if (!Number.isInteger(numId) || numId <= 0) {
            throw new Error('Gültige recordId erforderlich.');
          }
          const belongsToBoundCollection =
            boundRecords.some((r) => r.id === numId) ||
            Boolean(
              serverPageData?.items?.some(
                (r) => r.id === numId && r.collectionId === boundCollection.id
              )
            );
          if (!belongsToBoundCollection) {
            throw new Error(
              'Datensatz gehört nicht zur gebundenen Collection dieses Moduls.'
            );
          }
          await onUpdateRecord(numId, dataJson ?? {});
          iframeRef.current?.contentWindow?.postMessage(
            { requestId, success: true },
            safeExternal.origin
          );
        } else if (action === 'fc:assets:upload') {
          if (!fileName || !mimeType || !dataBase64) throw new Error('Unvollständige Asset-Daten.');
          const token = getToken ? await getToken() : null;
          if (!token) throw new Error('Nicht authentifiziert.');
          const uploaded = await api.uploadImageAsset(token, bundle.site.id, {
            fileName,
            mimeType,
            dataBase64,
          });
          iframeRef.current?.contentWindow?.postMessage(
            { requestId, success: true, data: uploaded },
            safeExternal.origin
          );
        } else if (action === 'fc:jobs:run') {
          if (!canRunJobs) {
            throw new Error('Keine Ausführungsrechte für Hintergrund-Jobs.');
          }
          // SEC-10d: Validate jobId strictly against activeModule.stateJson.jobs and NEVER forward free payloads
          const targetJobId = typeof jobId === 'string' ? jobId.trim() : '';
          const moduleJobs = activeModule?.stateJson?.jobs ?? [];
          const matchedJob = targetJobId
            ? moduleJobs.find((j) => j.id === targetJobId)
            : undefined;
          if (!activeModule || !matchedJob) {
            throw new Error(
              'Ungültige oder nicht für dieses Modul freigegebene jobId.'
            );
          }
          const token = getToken ? await getToken() : null;
          if (!token) throw new Error('Nicht authentifiziert.');
          const res = await api.runJob(token, bundle.site.id, {
            moduleId: activeModule.id,
            jobId: matchedJob.id,
          });
          iframeRef.current?.contentWindow?.postMessage(
            { requestId, success: true, data: res },
            safeExternal.origin
          );
        } else {
          iframeRef.current?.contentWindow?.postMessage(
            { requestId, success: false, error: `Unbekannte Aktion ${action}` },
            safeExternal.origin
          );
        }
      } catch (err: any) {
        iframeRef.current?.contentWindow?.postMessage(
          { requestId, success: false, error: err?.message || 'Bridge-Aktion fehlgeschlagen.' },
          safeExternal.origin
        );
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [safeExternal, boundCollection, boundRecords, serverPageData, bundle, activeModule, canWrite, canRunJobs, onCreateRecord, onUpdateRecord, getToken]);

  const quickFilters = useMemo(
    () =>
      boundCollection
        ? getQuickFilters(
            boundCollection.schemaJson,
            bundle.collections,
            bundle.records,
            boundRecords
          )
        : [],
    [boundCollection, bundle.collections, bundle.records, boundRecords]
  );

  const displayedRecords = useMemo(
    () =>
      boundCollection
        ? filterAndSortRecords({
            records: boundRecords,
            schema: boundCollection.schemaJson,
            collections: bundle.collections,
            allRecords: bundle.records,
            searchQuery,
            fieldFilters,
            sortKey,
            sortDir,
          })
        : [],
    [
      boundCollection,
      boundRecords,
      bundle.collections,
      bundle.records,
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
    setServerPageData(null);
  }, [boundCollection?.id]);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, filtersSignature, sortKey, sortDir]);

  // Server-side paginated collection records (50 rows/page, SQL filter/search/sort + refLabels)
  useEffect(() => {
    if (!boundCollection || !getToken) {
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
          bundle.site.id,
          boundCollection.id,
          {
            page,
            limit: 50,
            search: debouncedSearch,
            sortField: sortKey,
            sortDir,
            filters: fieldFilters,
          }
        );
        if (active) {
          setServerPageData(res);
        }
      } catch {
        // Fallback to local bundle records if request fails
      } finally {
        if (active) setServerPageLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [
    boundCollection?.id,
    bundle.site.id,
    bundle.records,
    refreshTick,
    getToken,
    page,
    debouncedSearch,
    sortKey,
    sortDir,
    filtersSignature,
  ]);

  const hasDynamicMetricBlocks = useMemo(
    () =>
      Boolean(
        activeModule?.stateJson.blocks.some(
          (b) => b.kind === 'metric' && Boolean(b.metricConfig)
        )
      ),
    [activeModule]
  );

  // Server-side SQL aggregation for metricConfig blocks (exact KPIs across 50,000+ rows)
  useEffect(() => {
    if (!activeModule || !hasDynamicMetricBlocks || !getToken) {
      setSqlMetrics(null);
      return;
    }
    let active = true;
    (async () => {
      try {
        const tok = await getToken();
        if (!tok || !active) return;
        const res = await api.getModuleMetrics(
          tok,
          bundle.site.id,
          activeModule.id
        );
        if (active) {
          setSqlMetrics(res.metrics);
        }
      } catch {
        // Keep client-side fallback if offline/error
      }
    })();
    return () => {
      active = false;
    };
  }, [
    activeModule?.id,
    activeModule?.stateJson.blocks,
    hasDynamicMetricBlocks,
    bundle.site.id,
    bundle.records,
    refreshTick,
    getToken,
  ]);

  const mergedRecordsForRefs = useMemo(() => {
    if (!serverPageData?.refRecords?.length) return bundle.records;
    const byId = new Map<number, RecordDto>();
    for (const r of bundle.records) byId.set(r.id, r);
    for (const r of serverPageData.refRecords) byId.set(r.id, r);
    return Array.from(byId.values());
  }, [bundle.records, serverPageData?.refRecords]);

  const activeTableRows = serverPageData
    ? serverPageData.items
    : displayedRecords;

  const totalCollectionCount = boundCollection
    ? (bundle.collectionCounts?.[boundCollection.id] ?? boundRecords.length)
    : 0;

  useEffect(() => {
    if (
      editingRecordId !== null &&
      !boundRecords.some((r) => r.id === editingRecordId) &&
      !activeTableRows.some((r) => r.id === editingRecordId)
    ) {
      setEditingRecordId(null);
      setFormValues({});
      setFormError(null);
    }
  }, [boundRecords, activeTableRows, editingRecordId]);

  const handleRefreshTable = async () => {
    setRefreshing(true);
    setRefreshTick((n) => n + 1);
    try {
      if (onRecordsChanged) {
        await onRecordsChanged();
      }
    } finally {
      setRefreshing(false);
    }
  };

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

  const handleOpenCreateForm = () => {
    if (safeExternal) setViewMode('core');
    setEditingRecordId(null);
    setFormError(null);
    if (!boundCollection) {
      setFormValues({});
      setFormError(
        activeModule?.stateJson.boundCollection
          ? `Collection „${activeModule.stateJson.boundCollection}“ konnte in den Collections nicht gefunden werden.`
          : 'Keine Collection für dieses Modul gebunden.'
      );
    } else {
      const initial: Record<string, string> = {};
      for (const f of boundCollection.schemaJson) {
        initial[f.name] = f.type === 'boolean' && !f.refCollection ? 'false' : '';
      }
      setFormValues(initial);
    }
    setShowAddRow(true);
  };

  const handleStartEdit = (rec: RecordDto) => {
    if (!boundCollection) return;
    setEditingRecordId(rec.id);
    setFormValues(recordToFormValues(boundCollection.schemaJson, rec.dataJson));
    setFormError(null);
    setShowAddRow(true);
  };

  const handleCancelForm = () => {
    setShowAddRow(false);
    setEditingRecordId(null);
    setFormValues({});
    setFormError(null);
  };

  const handleSubmitRecord = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!boundCollection) return;
    setBusy(true);
    setFormError(null);
    try {
      const payload = formValuesToPayload(
        boundCollection.schemaJson,
        formValues
      );
      if (editingRecordId !== null) {
        await onUpdateRecord(editingRecordId, payload);
      } else {
        await onCreateRecord(boundCollection.id, payload);
      }
      setRefreshTick((n) => n + 1);
      setFormValues({});
      setEditingRecordId(null);
      setShowAddRow(false);
    } catch (err: any) {
      setFormError(err?.message || 'Datensatz konnte nicht gespeichert werden.');
    } finally {
      setBusy(false);
    }
  };

  const handleBlockAction = async (actionConfig: BlockActionConfig) => {
    if (actionConfig.actionType === 'open_create_form') {
      if (!canWrite) return;
      handleOpenCreateForm();
      return;
    }

    if (actionConfig.actionType === 'apply_filter' && actionConfig.filterField) {
      if (safeExternal) setViewMode('core');
      if (actionConfig.filterField === '__search') {
        setSearchQuery(actionConfig.filterValue ?? '');
      } else {
        setFieldFilters((prev) => ({
          ...prev,
          [actionConfig.filterField!]: actionConfig.filterValue ?? '',
        }));
      }
      return;
    }

    if (actionConfig.actionType === 'reset_filters') {
      setSearchQuery('');
      setFieldFilters({});
      return;
    }

    if (
      actionConfig.actionType === 'run_job' &&
      actionConfig.jobId &&
      activeModule &&
      onRunModuleJob
    ) {
      if (!canRunJobs) {
        setJobActionError(
          'Keine Ausführungsrechte für Hintergrund-Jobs (nur super_admin, designer, support).'
        );
        return;
      }
      setRunningJobId(actionConfig.jobId);
      setJobActionError(null);
      setActiveJobStatus(null);
      try {
        const finalJob = await onRunModuleJob({
          moduleId: activeModule.id,
          jobId: actionConfig.jobId,
          onProgress: (job) => setActiveJobStatus(job),
        });
        setActiveJobStatus(finalJob);
        setRefreshTick((n) => n + 1);
        if (finalJob.status === 'failed') {
          setJobActionError(
            finalJob.errorMessage || 'Hintergrund-Job fehlgeschlagen.'
          );
        }
      } catch (err: any) {
        setJobActionError(
          err?.message || 'Hintergrund-Job konnte nicht gestartet werden.'
        );
      } finally {
        setRunningJobId(null);
      }
    }
  };

  const handleTriggerStripeCheckout = async (rec: RecordDto) => {
    if (!activeModule || !onCreateStripeCheckout) return;
    setStripeBusyRecordId(rec.id);
    setRowActionError(null);
    try {
      const result = await onCreateStripeCheckout({
        moduleId: activeModule.id,
        recordId: rec.id,
      });
      setRefreshTick((n) => n + 1);
      setStripeCheckoutNotice({
        recordId: rec.id,
        checkoutUrl: result.checkoutUrl,
        amountCents: result.amountCents,
        mode: result.mode,
      });
    } catch (err: any) {
      setRowActionError(
        err?.message || 'SEPA-Zahlungslink konnte nicht erstellt werden.'
      );
    } finally {
      setStripeBusyRecordId(null);
    }
  };

  const handleCopyCheckoutLink = async (key: string, url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedCheckoutKey(key);
      setTimeout(() => {
        setCopiedCheckoutKey((prev) => (prev === key ? null : prev));
      }, 2000);
    } catch {
      setRowActionError('Zahlungslink konnte nicht kopiert werden.');
    }
  };

  const handleRunRowAction = async (rec: RecordDto, action: ModuleRowAction) => {
    if (action.actionType === 'stripe_checkout') {
      await handleTriggerStripeCheckout(rec);
      return;
    }
    if (!action.patch) return;
    const busyKey = `${rec.id}:${action.id}`;
    setRowActionBusyKey(busyKey);
    setRowActionError(null);
    try {
      const patchPayload = buildRowActionPatch(action.patch);
      await onUpdateRecord(rec.id, patchPayload);
      setRefreshTick((n) => n + 1);
    } catch (err: any) {
      setRowActionError(
        err?.message || `Aktion „${action.label}“ fehlgeschlagen.`
      );
    } finally {
      setRowActionBusyKey(null);
    }
  };

  const rowActions = activeModule?.stateJson.rowActions ?? [];
  const stripeConfig = activeModule?.stateJson.stripeConfig;
  const stripeEnabled = Boolean(stripeConfig?.enabled);
  const stripeStatusField = stripeConfig?.statusField || 'status';
  const stripeCheckoutUrlField =
    stripeConfig?.checkoutUrlField || 'stripe_payment_url';
  const stripePaidStatus = stripeConfig?.statusMap?.paid || 'bezahlt';
  const stripeProcessingStatus =
    stripeConfig?.statusMap?.processing || 'in_bearbeitung';
  const hasExplicitStripeRowAction = rowActions.some(
    (a) => a.actionType === 'stripe_checkout'
  );
  const quickFilterFieldsSet = useMemo(
    () => new Set(quickFilters.map((qf) => qf.fieldName)),
    [quickFilters]
  );
  const customActiveFilters = Object.entries(fieldFilters).filter(
    ([field, val]) => val !== '' && !quickFilterFieldsSet.has(field)
  );

  const isCompactTableView =
    activeModule?.stateJson.layoutVariant === 'table' &&
    Boolean(boundCollection) &&
    (!safeExternal || viewMode === 'core');

  const moduleBlocks = activeModule?.stateJson.blocks ?? [];
  const tableMetricBlocks = isCompactTableView
    ? moduleBlocks.filter((b) => b.kind === 'metric')
    : [];
  const tableActionButtons = isCompactTableView
    ? moduleBlocks.filter(
        (b) =>
          b.kind === 'action' &&
          (b.actionConfig?.actionType === 'open_create_form' ||
            b.actionConfig?.actionType === 'run_job')
      )
    : [];
  const tableFilterPills = isCompactTableView
    ? moduleBlocks.filter(
        (b) =>
          b.kind === 'action' &&
          (b.actionConfig?.actionType === 'reset_filters' ||
            b.actionConfig?.actionType === 'apply_filter')
      )
    : [];
  const tableOtherBlocks = isCompactTableView
    ? moduleBlocks.filter(
        (b) =>
          b.kind !== 'metric' &&
          !(
            b.kind === 'action' &&
            (b.actionConfig?.actionType === 'open_create_form' ||
              b.actionConfig?.actionType === 'run_job' ||
              b.actionConfig?.actionType === 'reset_filters' ||
              b.actionConfig?.actionType === 'apply_filter')
          )
      )
    : [];
  const hasTableCreateActionBlock = tableActionButtons.some(
    (b) => b.actionConfig?.actionType === 'open_create_form'
  );
  const pillFilterFieldsSet = new Set(
    tableFilterPills
      .map((b) => b.actionConfig?.filterField)
      .filter((f): f is string => Boolean(f && f !== '__search'))
  );
  const remainingTableQuickFilters = isCompactTableView
    ? quickFilters.filter((qf) => !pillFilterFieldsSet.has(qf.fieldName))
    : quickFilters;
  const remainingCustomActiveFilters = isCompactTableView
    ? customActiveFilters.filter(([field]) => !pillFilterFieldsSet.has(field))
    : customActiveFilters;

  if (!activeModule) {
    const isAdmin = Boolean(bundle.access?.isSuperAdmin);
    return (
      <div
        ref={containerRef}
        className="flex-1 bg-[var(--fc-bg)] text-[var(--fc-text)] p-6 sm:p-8 flex items-center justify-center"
      >
        <div className="max-w-xl w-full border border-border bg-card rounded-xl p-6 sm:p-8 text-center space-y-4">
          {isAdmin ? (
            <>
              <h1 className="text-xl font-extrabold tracking-tight text-foreground font-display">
                Noch keine Buchhaltungsmodule geladen
              </h1>
              <p className="text-sm text-muted-foreground leading-relaxed">
                Der Buchhaltungs-Core ist bereit. Lade dein erstes Modul per
                JSON-Upload (z. B. Übersicht, Unternehmen, Fahrzeuge, Honorar,
                Pension oder AMS) oder erstelle es direkt im Build-Modus.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                {onInstallOverviewModule && (
                  <button
                    type="button"
                    disabled={installingOverview}
                    onClick={async () => {
                      setInstallingOverview(true);
                      try {
                        await onInstallOverviewModule();
                      } finally {
                        setInstallingOverview(false);
                      }
                    }}
                    className="px-4 py-2 rounded-lg bg-primary hover:bg-primary-hover text-primary-foreground text-sm font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-50"
                  >
                    <Plus className="w-4 h-4" />
                    <span>
                      {installingOverview
                        ? 'Lege Übersicht an…'
                        : 'Übersichts-Modul (2026) anlegen'}
                    </span>
                  </button>
                )}
                {onInstallCompanyModule && (
                  <button
                    type="button"
                    disabled={installingCompany}
                    onClick={async () => {
                      setInstallingCompany(true);
                      try {
                        await onInstallCompanyModule();
                      } finally {
                        setInstallingCompany(false);
                      }
                    }}
                    className="px-4 py-2 rounded-lg border border-border bg-card hover:bg-secondary text-foreground text-sm font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-50"
                  >
                    <Plus className="w-4 h-4 text-primary" />
                    <span>
                      {installingCompany
                        ? 'Lege Unternehmen an…'
                        : 'Unternehmen / EPU anlegen'}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={onOpenCreateModule}
                  className="px-4 py-2 rounded-lg border border-border bg-card hover:bg-secondary text-foreground text-sm font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <Upload className="w-4 h-4 text-primary" />
                  <span>JSON-Modul hochladen</span>
                </button>
                <button
                  type="button"
                  onClick={onOpenMasterAi}
                  className="px-4 py-2 rounded-lg border border-border bg-card hover:bg-secondary text-foreground text-sm font-medium flex items-center gap-2 cursor-pointer whitespace-nowrap"
                >
                  <Sparkles className="w-4 h-4 text-primary" />
                  <span>KI-Assistent öffnen</span>
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="w-10 h-10 rounded-full bg-secondary border border-border flex items-center justify-center mx-auto">
                <Lock className="w-4 h-4 text-muted-foreground" />
              </div>
              <h1 className="text-lg font-bold text-foreground font-display">
                Noch keine Bereiche freigegeben
              </h1>
              <p className="text-sm text-muted-foreground leading-relaxed">
                Für Ihr Benutzerkonto sind aktuell keine Buchhaltungsbereiche
                freigegeben. Bitte wenden Sie sich an Ihren Administrator.
              </p>
            </>
          )}
        </div>
      </div>
    );
  }

  // Render dedicated Deniz3 Overview Dashboard when activeModule is the Übersicht module
  const isOverviewModule =
    activeModule.stateJson?.appComponent === 'accounting_overview' ||
    activeModule.slug === 'uebersicht';

  if (isOverviewModule && getToken) {
    return (
      <AccountingOverviewModule
        siteId={bundle.site.id}
        siteName={bundle.site.name}
        activeModule={activeModule}
        allModules={bundle.modules}
        isSuperAdmin={Boolean(bundle.access?.isSuperAdmin)}
        canWrite={canWrite}
        getToken={getToken}
        onNavigateModule={(modId) => onNavigateModule?.(modId)}
      />
    );
  }

  // Render dedicated Deniz3 Company / EPU Invoicing UI when activeModule is Unternehmen / EPU
  const isCompanyModule =
    activeModule.stateJson?.appComponent === 'accounting_company' ||
    activeModule.slug === 'unternehmen';

  if (isCompanyModule && getToken) {
    return (
      <AccountingCompanyModule
        bundle={bundle}
        activeModule={activeModule}
        isSuperAdmin={Boolean(bundle.access?.isSuperAdmin)}
        canWrite={canWrite}
        getToken={getToken}
        onCreateRecord={onCreateRecord}
        onUpdateRecord={onUpdateRecord}
        onDeleteRecord={onDeleteRecord}
        onCreateStripeCheckout={onCreateStripeCheckout}
        onRecordsChanged={async () => {
          await onRecordsChanged?.();
        }}
      />
    );
  }

  return (
    <div
      ref={containerRef}
      className="flex-1 bg-[var(--fc-bg)] text-[var(--fc-text)] p-[var(--fc-pad)] overflow-y-auto"
    >
      <div className="max-w-6xl mx-auto space-y-6">
        {/* Module Header */}
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            {breadcrumbNames.length > 1 && (
              <div className="text-xs text-[var(--fc-muted)] mb-1">
                {breadcrumbNames.join(' / ')}
              </div>
            )}
            <h1 className="text-2xl font-bold tracking-tight text-[var(--fc-text)] font-[var(--fc-font-display)]">
              {activeModule.stateJson.headline}
            </h1>
            {isCompactTableView && tableMetricBlocks.length > 0 ? (
              <p className="text-sm text-[var(--fc-muted)] mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                {tableMetricBlocks.map((blk, idx) => {
                  const displayValue = blk.metricConfig
                    ? (sqlMetrics?.[blk.id]?.formatted ??
                      computeBlockMetricValue(
                        blk.metricConfig,
                        boundCollection?.name,
                        bundle.collections,
                        bundle.records
                      ))
                    : blk.value;
                  return (
                    <span
                      key={blk.id}
                      className="inline-flex items-baseline gap-1"
                    >
                      {idx > 0 && (
                        <span
                          aria-hidden="true"
                          className="text-slate-300 mr-0.5"
                        >
                          ·
                        </span>
                      )}
                      <span className="font-medium text-slate-700 tabular-nums">
                        {displayValue}
                      </span>
                      {blk.label && <span>{blk.label}</span>}
                    </span>
                  );
                })}
              </p>
            ) : (
              <p className="text-sm text-[var(--fc-muted)] mt-1">
                {activeModule.stateJson.subtitle}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {safeExternal && (
              <div className="flex items-center gap-1 p-0.5 rounded-lg bg-secondary border border-border text-xs">
                <button
                  type="button"
                  onClick={() => setViewMode('iframe')}
                  className={`px-2.5 py-1 rounded cursor-pointer ${
                    viewMode === 'iframe'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-foreground'
                  }`}
                >
                  {buildMode ? 'Live-Applet' : 'Live-Ansicht'}
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('core')}
                  className={`px-2.5 py-1 rounded cursor-pointer ${
                    viewMode === 'core'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-foreground'
                  }`}
                >
                  {buildMode ? 'Core-Blöcke & DB' : 'Übersicht'}
                </button>
              </div>
            )}

            {viewMode !== 'iframe' &&
              canWrite &&
              (!isCompactTableView || !hasTableCreateActionBlock) && (
              <button
                type="button"
                onClick={handleOpenCreateForm}
                className="px-4 py-2 rounded-lg bg-[var(--fc-primary)] hover:opacity-90 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Eintrag hinzufügen</span>
              </button>
            )}
          </div>
        </div>

        {/* Hidden module notice if SuperAdmin inspects a backend module in Build Mode */}
        {buildMode && !activeModule.frontendVisible && (
          <div className="px-4 py-2.5 rounded-lg border border-amber-300 bg-amber-50 text-xs text-amber-900">
            Backend-Modul: Im regulären Endnutzer-Frontend ausgeblendet und über
            Einstellungen → Backend-Module aufrufbar.
          </div>
        )}

        {/* Sandboxed External AI Studio Live Applet View */}
        {safeExternal && viewMode === 'iframe' ? (
          <div className="border border-[var(--fc-border)] bg-[var(--fc-surface)] rounded-[var(--fc-radius)] overflow-hidden">
            {buildMode && (
              <div className="px-4 py-2.5 border-b border-[var(--fc-border)] bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 text-slate-700 min-w-0">
                  <Globe className="w-3.5 h-3.5 text-sky-600 shrink-0" />
                  <span className="font-mono truncate">{safeExternal.safeUrl}</span>
                </div>
                <a
                  href={safeExternal.safeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sky-700 hover:text-sky-900 flex items-center gap-1 shrink-0"
                >
                  <span>In Tab öffnen</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            )}
            <iframe
              ref={iframeRef}
              src={safeExternal.safeUrl}
              title={activeModule.name}
              onLoad={postContextToIframe}
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
              referrerPolicy="no-referrer"
              className="w-full h-[640px] bg-white border-0"
            />
          </div>
        ) : null}

        {/* Compact Table Toolbar: Action Row + Full-Width Search & Status Filter Pills */}
        {isCompactTableView && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleRefreshTable}
                disabled={refreshing || serverPageLoading}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-60 px-3.5 py-2 text-sm font-medium text-slate-700 transition-colors cursor-pointer whitespace-nowrap"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 shrink-0 ${
                    refreshing || serverPageLoading ? 'animate-spin' : ''
                  }`}
                />
                <span>Aktualisieren</span>
              </button>
              {tableActionButtons.map((blk) => {
                const cfg = blk.actionConfig!;
                const isJobAction = cfg.actionType === 'run_job';
                const isCreateAction = cfg.actionType === 'open_create_form';
                const isThisJobRunning =
                  isJobAction &&
                  Boolean(cfg.jobId) &&
                  runningJobId === cfg.jobId;
                const isDisabled =
                  (isJobAction && (!canRunJobs || runningJobId !== null)) ||
                  (isCreateAction && !canWrite);
                return (
                  <button
                    key={blk.id}
                    type="button"
                    disabled={isDisabled}
                    onClick={() => handleBlockAction(cfg)}
                    title={blk.description || undefined}
                    className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-sm font-medium transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed ${
                      isCreateAction
                        ? 'bg-[var(--fc-primary)] hover:opacity-90 text-white'
                        : 'border border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                    }`}
                  >
                    {isCreateAction ? (
                      <Plus className="w-4 h-4 shrink-0" />
                    ) : isThisJobRunning ? (
                      <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
                    ) : (
                      <Play className="w-3.5 h-3.5 shrink-0 text-slate-500" />
                    )}
                    <span>
                      {isThisJobRunning
                        ? 'Job wird ausgeführt...'
                        : blk.value || blk.label}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="space-y-2.5">
              <div className="relative w-full">
                <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Suchen in allen Spalten..."
                  className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-slate-200 bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-slate-400 transition-colors"
                />
              </div>

              {tableFilterPills.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {tableFilterPills.map((blk) => {
                    const cfg = blk.actionConfig!;
                    const isActive =
                      cfg.actionType === 'reset_filters'
                        ? !hasActiveFilters
                        : Boolean(cfg.filterField) &&
                          (cfg.filterField === '__search'
                            ? searchQuery === (cfg.filterValue ?? '')
                            : fieldFilters[cfg.filterField!] ===
                              (cfg.filterValue ?? ''));
                    return (
                      <button
                        key={blk.id}
                        type="button"
                        onClick={() => handleBlockAction(cfg)}
                        className={`rounded-xl px-3.5 py-2 text-sm font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                          isActive
                            ? 'bg-slate-900 text-white border-slate-900'
                            : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        {blk.value || blk.label}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {tableOtherBlocks.length > 0 && (
              <div className="grid gap-4 grid-cols-1 md:grid-cols-3">
                {tableOtherBlocks.map((blk) => (
                  <div
                    key={blk.id}
                    className="border border-[var(--fc-border)] bg-[var(--fc-surface)] rounded-[var(--fc-radius)] p-[var(--fc-card-pad)]"
                  >
                    <div className="text-xs text-[var(--fc-muted)] mb-1">
                      {blk.label}
                    </div>
                    <div className="text-sm text-[var(--fc-text)] leading-relaxed">
                      {blk.value}
                    </div>
                    {blk.description && (
                      <p className="text-xs text-[var(--fc-muted)] mt-1.5">
                        {blk.description}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Module Blocks (Grid / Split / Non-Bound Table) */}
        {!isCompactTableView &&
          (!safeExternal || viewMode === 'core') &&
          activeModule.stateJson.blocks.length > 0 && (
          <div
            className={`grid gap-4 ${
              activeModule.stateJson.layoutVariant === 'split'
                ? 'grid-cols-1 md:grid-cols-2'
                : 'grid-cols-1 md:grid-cols-3'
            }`}
          >
            {activeModule.stateJson.blocks.map((blk) => {
              const isMetric = blk.kind === 'metric';
              const displayValue =
                isMetric && blk.metricConfig
                  ? (sqlMetrics?.[blk.id]?.formatted ??
                    computeBlockMetricValue(
                      blk.metricConfig,
                      boundCollection?.name,
                      bundle.collections,
                      bundle.records
                    ))
                  : blk.value;

              if (blk.kind === 'action' && blk.actionConfig) {
                const cfg = blk.actionConfig;
                const isJobAction = cfg.actionType === 'run_job';
                const isThisJobRunning =
                  isJobAction &&
                  Boolean(cfg.jobId) &&
                  runningJobId === cfg.jobId;
                const isDisabled =
                  (isJobAction && (!canRunJobs || runningJobId !== null)) ||
                  (cfg.actionType === 'open_create_form' && !canWrite);
                const isFilterActive =
                  cfg.actionType === 'apply_filter' &&
                  cfg.filterField &&
                  (cfg.filterField === '__search'
                    ? searchQuery === (cfg.filterValue ?? '')
                    : fieldFilters[cfg.filterField] === (cfg.filterValue ?? ''));

                return (
                  <button
                    key={blk.id}
                    type="button"
                    disabled={isDisabled}
                    onClick={() => handleBlockAction(cfg)}
                    className={`text-left border rounded-[var(--fc-radius)] p-[var(--fc-card-pad)] transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                      isFilterActive
                        ? 'border-[var(--fc-primary)] bg-sky-50/60'
                        : 'border-[var(--fc-border)] bg-[var(--fc-surface)] hover:border-[var(--fc-primary)] hover:bg-slate-50/70'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs text-[var(--fc-muted)] mb-1">
                      <span>{blk.label}</span>
                      {cfg.actionType === 'open_create_form' ? (
                        <Plus className="w-3.5 h-3.5 text-[var(--fc-primary)] shrink-0" />
                      ) : cfg.actionType === 'reset_filters' ? (
                        <RotateCcw className="w-3.5 h-3.5 text-[var(--fc-muted)] shrink-0" />
                      ) : cfg.actionType === 'run_job' ? (
                        isThisJobRunning ? (
                          <Loader2 className="w-3.5 h-3.5 text-[var(--fc-primary)] shrink-0 animate-spin" />
                        ) : (
                          <Play className="w-3.5 h-3.5 text-[var(--fc-primary)] shrink-0" />
                        )
                      ) : (
                        <Filter className="w-3.5 h-3.5 text-[var(--fc-primary)] shrink-0" />
                      )}
                    </div>
                    <div className="text-sm font-medium text-[var(--fc-text)] leading-relaxed">
                      {isThisJobRunning
                        ? 'Job wird ausgeführt...'
                        : blk.value || blk.label}
                    </div>
                    {blk.description && (
                      <p className="text-xs text-[var(--fc-muted)] mt-1.5">
                        {blk.description}
                      </p>
                    )}
                  </button>
                );
              }

              return (
                <div
                  key={blk.id}
                  className="border border-[var(--fc-border)] bg-[var(--fc-surface)] rounded-[var(--fc-radius)] p-[var(--fc-card-pad)]"
                >
                  <div className="text-xs text-[var(--fc-muted)] mb-1">
                    {blk.label}
                  </div>
                  <div
                    className={
                      isMetric
                        ? 'text-xl font-semibold text-[var(--fc-text)] font-mono tabular-nums'
                        : 'text-sm text-[var(--fc-text)] leading-relaxed'
                    }
                  >
                    {displayValue}
                  </div>
                  {blk.description && (
                    <p className="text-xs text-[var(--fc-muted)] mt-1.5">
                      {blk.description}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Live Background Job Status Banner */}
        {(activeJobStatus || jobActionError) && (
          <div
            className={`px-4 py-3 rounded-[var(--fc-radius)] border text-xs flex flex-wrap items-center justify-between gap-3 ${
              activeJobStatus?.status === 'failed' || jobActionError
                ? 'border-red-200 bg-red-50 text-red-800'
                : activeJobStatus?.status === 'completed'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : 'border-sky-200 bg-sky-50 text-sky-900'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              {activeJobStatus?.status === 'completed' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              ) : activeJobStatus?.status === 'failed' || jobActionError ? (
                <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
              ) : (
                <Loader2 className="w-4 h-4 text-sky-600 shrink-0 animate-spin" />
              )}
              <div className="min-w-0">
                <div className="font-medium">
                  {jobActionError
                    ? jobActionError
                    : `${activeJobStatus?.jobType ?? 'Job'} (${activeJobStatus?.status ?? 'running'} · ${activeJobStatus?.progressPercent ?? 0}%): ${activeJobStatus?.progressMessage ?? ''}`}
                </div>
                {activeJobStatus?.status === 'completed' &&
                  activeJobStatus.resultJson && (
                    <div className="text-[11px] font-mono opacity-85 truncate mt-0.5">
                      {JSON.stringify(activeJobStatus.resultJson)}
                    </div>
                  )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setActiveJobStatus(null);
                setJobActionError(null);
              }}
              className="text-xs font-medium opacity-75 hover:opacity-100 cursor-pointer"
            >
              Schließen
            </button>
          </div>
        )}

        {/* Create / Edit Record Modal Dialog */}
        {showAddRow && (
          <div
            className="fixed inset-0 z-[100] bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
            onClick={handleCancelForm}
            role="dialog"
            aria-modal="true"
          >
            <div
              className="relative w-full max-w-2xl bg-[var(--fc-surface,#ffffff)] border border-[var(--fc-border,#CBD5E1)] rounded-[var(--fc-radius,0.75rem)] shadow-2xl overflow-hidden flex flex-col my-8 max-h-[90vh]"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="px-5 py-4 border-b border-[var(--fc-border,#CBD5E1)] bg-slate-50 flex items-center justify-between gap-3 shrink-0">
                <div className="text-sm font-semibold text-[var(--fc-text,#0F172A)]">
                  {editingRecordId !== null
                    ? buildMode
                      ? `Eintrag #${editingRecordId} in ${boundCollection?.name ?? activeModule?.stateJson.boundCollection ?? 'Collection'} bearbeiten`
                      : `Eintrag #${editingRecordId} bearbeiten`
                    : buildMode
                      ? `Neuer Eintrag in ${boundCollection?.name ?? activeModule?.stateJson.boundCollection ?? 'Collection'}`
                      : 'Neuer Eintrag'}
                </div>
                <button
                  type="button"
                  onClick={handleCancelForm}
                  className="p-1.5 rounded-lg hover:bg-slate-200 text-slate-500 hover:text-slate-900 cursor-pointer"
                  aria-label="Formular schließen"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-5 overflow-y-auto flex-1 space-y-4">
                {!boundCollection ? (
                  <div className="p-4 rounded-lg border border-red-200 bg-red-50 text-xs text-red-800 space-y-2">
                    <p className="font-semibold">Collection nicht gefunden</p>
                    <p>
                      Die für dieses Modul gebundene Collection (
                      <code className="font-mono bg-red-100 px-1 py-0.5 rounded">
                        {activeModule?.stateJson.boundCollection || 'keine'}
                      </code>
                      ) konnte im Projekt nicht aufgelöst werden. Bitte prüfen Sie die Modulkonfiguration oder importieren Sie die benötigten Collections.
                    </p>
                    {formError && (
                      <p className="text-red-700 font-mono text-[11px] mt-1">{formError}</p>
                    )}
                  </div>
                ) : (
                  <form
                    ref={formRef}
                    onSubmit={handleSubmitRecord}
                    id="record-modal-form"
                    className="space-y-4"
                  >
                    {formError && (
                      <div className="p-3 rounded-lg border border-red-200 bg-red-50 text-xs text-red-700">
                        {formError}
                      </div>
                    )}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      {boundCollection.schemaJson.map((f) => (
                        <div
                          key={f.name}
                          className={
                            f.type === 'textarea' || f.type === 'image' || f.type === 'json'
                              ? 'sm:col-span-2'
                              : ''
                          }
                        >
                          <label className="block text-xs font-medium text-[var(--fc-muted,#64748B)] mb-1">
                            {f.name}
                            {f.refCollection ? ` (${f.refCollection})` : ''}
                            {f.required ? ' *' : ''}
                          </label>
                          <RecordFieldInput
                            field={f}
                            value={
                              formValues[f.name] ??
                              (f.type === 'boolean' && !f.refCollection ? 'false' : '')
                            }
                            onChange={(nextVal) =>
                              setFormValues((p) => ({
                                ...p,
                                [f.name]: nextVal,
                              }))
                            }
                            collections={bundle.collections}
                            allRecords={mergedRecordsForRefs}
                            onUploadImage={onUploadImage}
                            variant="canvas"
                            siteId={bundle.site.id}
                            getToken={getToken}
                          />
                        </div>
                      ))}
                    </div>
                  </form>
                )}
              </div>

              <div className="px-5 py-3.5 border-t border-[var(--fc-border,#CBD5E1)] bg-slate-50 flex items-center justify-end gap-2.5 shrink-0">
                <button
                  type="button"
                  onClick={handleCancelForm}
                  className="px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs font-medium text-slate-700 cursor-pointer"
                >
                  Abbrechen
                </button>
                {boundCollection && (
                  <button
                    type="submit"
                    form="record-modal-form"
                    disabled={busy}
                    className="px-4 py-2 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                  >
                    {busy
                      ? 'Speichere...'
                      : editingRecordId !== null
                        ? 'Änderungen speichern'
                        : 'Eintrag erstellen'}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Bound Database Records Table / Compact Empty State */}
        {boundCollection &&
        isCompactTableView &&
        activeTableRows.length === 0 ? (
          <div className="space-y-3">
            {csvNotice && (
              <div
                className={`px-4 py-2.5 rounded-xl border text-xs flex items-center justify-between gap-2 ${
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
            {rowActionError && (
              <div className="px-4 py-2.5 rounded-xl border border-red-200 bg-red-50 text-xs text-red-700 flex items-center justify-between gap-2">
                <span>{rowActionError}</span>
                <button
                  type="button"
                  onClick={() => setRowActionError(null)}
                  className="text-red-800 font-medium cursor-pointer"
                >
                  Schließen
                </button>
              </div>
            )}
            <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center">
              <h2 className="text-base font-semibold text-slate-900">
                {totalCollectionCount === 0
                  ? 'Noch kein Eintrag vorhanden'
                  : 'Keine Einträge gefunden'}
              </h2>
              <p className="text-sm text-slate-500 mt-1.5 max-w-md mx-auto leading-relaxed">
                {activeModule.stateJson.subtitle ||
                  (totalCollectionCount === 0
                    ? 'Erstelle deinen ersten Eintrag oder importiere Daten per CSV.'
                    : 'Für die aktuelle Suche oder Filterauswahl wurden keine Einträge gefunden.')}
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setFieldFilters({});
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 px-3.5 py-2 text-sm font-medium text-slate-700 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Filter zurücksetzen</span>
                  </button>
                )}
                {totalCollectionCount === 0 && canImportCsv && getToken && (
                  <button
                    type="button"
                    onClick={() => {
                      setCsvNotice(null);
                      setCsvImportOpen(true);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 px-3.5 py-2 text-sm font-medium text-slate-700 cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>CSV importieren</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : boundCollection && (
          <div className="border border-[var(--fc-border)] bg-[var(--fc-surface)] rounded-[var(--fc-radius)] overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[var(--fc-border)] flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-3 min-w-0">
                <span className="font-semibold text-[var(--fc-text)]">
                  {buildMode
                    ? boundCollection.name
                    : formatHumanSlug(boundCollection.name)}
                </span>
                <span className="text-[var(--fc-muted)] font-mono tabular-nums inline-flex items-center gap-2">
                  {serverPageLoading && (
                    <Loader2 className="w-3 h-3 animate-spin text-slate-400" />
                  )}
                  <span>
                    {serverPageData
                      ? hasActiveFilters
                        ? `${serverPageData.total} / ${totalCollectionCount} Einträge`
                        : `${serverPageData.total} Einträge`
                      : hasActiveFilters
                        ? `${displayedRecords.length} / ${totalCollectionCount} Einträge`
                        : `${totalCollectionCount} Einträge`}
                  </span>
                </span>
              </div>
              {getToken && (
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
                  {canImportCsv && (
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
                className={`px-5 py-2.5 border-b text-xs flex items-center justify-between gap-2 ${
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

            {(!isCompactTableView
              ? totalCollectionCount > 0 || hasActiveFilters
              : remainingTableQuickFilters.length > 0 ||
                remainingCustomActiveFilters.length > 0) && (
              <div className="px-5 py-3 border-b border-[var(--fc-border)] bg-slate-50/70 flex flex-wrap items-center gap-2.5 text-xs">
                {!isCompactTableView && (
                  <div className="relative flex-1 min-w-[200px]">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="search"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Suchen in allen Spalten..."
                      className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:border-slate-500"
                    />
                  </div>
                )}
                {remainingTableQuickFilters.map((qf) => (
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
                    className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-800 max-w-[180px]"
                  >
                    <option value="">Alle ({qf.label})</option>
                    {qf.options.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                ))}
                {remainingCustomActiveFilters.map(([field, val]) => (
                  <button
                    key={`cf-${field}`}
                    type="button"
                    onClick={() =>
                      setFieldFilters((prev) => {
                        const next = { ...prev };
                        delete next[field];
                        return next;
                      })
                    }
                    className="px-2.5 py-1.5 rounded-lg border border-sky-300 bg-sky-50 text-xs text-sky-900 flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                    title="Aktiven Block-Filter entfernen"
                  >
                    <span className="font-mono">
                      {field} {val}
                    </span>
                    <X className="w-3 h-3" />
                  </button>
                ))}
                {hasActiveFilters && !isCompactTableView && (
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

            {stripeCheckoutNotice && (
              <div className="mx-5 mt-3 p-3 rounded-lg border border-emerald-200 bg-emerald-50 text-xs text-emerald-900 flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex items-center gap-2 min-w-0">
                  <CreditCard className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>
                    SEPA-Zahlungslink für Eintrag #{stripeCheckoutNotice.recordId}{' '}
                    erstellt (
                    {new Intl.NumberFormat('de-DE', {
                      style: 'currency',
                      currency: 'EUR',
                    }).format(stripeCheckoutNotice.amountCents / 100)}
                    {stripeCheckoutNotice.mode === 'subscription'
                      ? ' · Abo'
                      : ''}
                    ).
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <a
                    href={stripeCheckoutNotice.checkoutUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-2.5 py-1 rounded-md bg-emerald-700 hover:bg-emerald-800 text-white font-medium inline-flex items-center gap-1"
                  >
                    <span>Zahlungslink öffnen</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                  <button
                    type="button"
                    onClick={() =>
                      handleCopyCheckoutLink(
                        `banner:${stripeCheckoutNotice.recordId}`,
                        stripeCheckoutNotice.checkoutUrl
                      )
                    }
                    className="px-2.5 py-1 rounded-md border border-emerald-300 bg-white hover:bg-emerald-100 text-emerald-900 font-medium inline-flex items-center gap-1 cursor-pointer"
                  >
                    {copiedCheckoutKey ===
                    `banner:${stripeCheckoutNotice.recordId}` ? (
                      <>
                        <Check className="w-3 h-3 text-emerald-700" />
                        <span>Kopiert</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" />
                        <span>Link kopieren</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => setStripeCheckoutNotice(null)}
                    className="text-emerald-800 hover:text-emerald-950 font-medium cursor-pointer"
                  >
                    Schließen
                  </button>
                </div>
              </div>
            )}

            {rowActionError && (
              <div className="mx-5 mt-3 p-2.5 rounded-lg border border-red-200 bg-red-50 text-xs text-red-700 flex items-center justify-between gap-2">
                <span>{rowActionError}</span>
                <button
                  type="button"
                  onClick={() => setRowActionError(null)}
                  className="text-red-800 font-medium cursor-pointer"
                >
                  Schließen
                </button>
              </div>
            )}

            {totalCollectionCount === 0 && activeTableRows.length === 0 ? (
              <div className="p-8 text-center text-xs text-[var(--fc-muted)]">
                Noch keine Datensätze in dieser Collection.
              </div>
            ) : activeTableRows.length === 0 ? (
              <div className="p-8 text-center text-xs text-[var(--fc-muted)]">
                Keine Datensätze entsprechen der aktuellen Suche oder Filterung.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[var(--fc-border)] text-[var(--fc-muted)] bg-slate-50">
                      {boundCollection.schemaJson.map((f) => {
                        const isSorted = sortKey === f.name;
                        return (
                          <th key={f.name} className="py-2.5 px-5 font-medium">
                            <button
                              type="button"
                              onClick={() => handleToggleSort(f.name)}
                              className="inline-flex items-center gap-1 hover:text-[var(--fc-text)] cursor-pointer select-none"
                            >
                              <span>
                                {buildMode ? f.name : formatHumanSlug(f.name)}
                              </span>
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
                      <th className="py-2.5 px-5 text-right font-medium">
                        Aktion
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--fc-border)]">
                    {activeTableRows.map((rec) => {
                      const isEditing = editingRecordId === rec.id;
                      return (
                        <tr
                          key={rec.id}
                          className={
                            isEditing
                              ? 'bg-sky-50/70'
                              : 'hover:bg-slate-50/70'
                          }
                        >
                          {boundCollection.schemaJson.map((f) => (
                            <td
                              key={f.name}
                              className={`py-3 px-5 text-[var(--fc-text)] align-top ${
                                (f.type === 'number' || f.type === 'currency') &&
                                !f.refCollection
                                  ? 'font-mono tabular-nums'
                                  : ''
                              }`}
                            >
                              <RecordCellValue
                                field={f}
                                rawVal={rec.dataJson[f.name]}
                                collections={bundle.collections}
                                allRecords={mergedRecordsForRefs}
                                onOpenImage={(src, label) =>
                                  setLightboxImage({ src, label })
                                }
                              />
                            </td>
                          ))}
                          <td className="py-3 px-5 text-right">
                            <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                              {(() => {
                                const currentStripeStatus = String(
                                  rec.dataJson[stripeStatusField] ?? ''
                                )
                                  .trim()
                                  .toLowerCase();
                                const isPaid =
                                  stripeEnabled &&
                                  currentStripeStatus ===
                                    stripePaidStatus.toLowerCase();
                                const isProcessing =
                                  stripeEnabled &&
                                  currentStripeStatus ===
                                    stripeProcessingStatus.toLowerCase();
                                const isStripeLocked = isPaid || isProcessing;
                                const existingCheckoutUrl = stripeEnabled
                                  ? parseSafeCheckoutHref(
                                      rec.dataJson[stripeCheckoutUrlField]
                                    )
                                  : null;
                                const isStripeBusy =
                                  stripeBusyRecordId === rec.id;

                                return (
                                  <>
                                    {canWrite &&
                                      rowActions
                                        .filter((act) =>
                                          shouldShowRowAction(act, rec.dataJson)
                                        )
                                        .map((act) => {
                                          const isStripeAct =
                                            act.actionType ===
                                            'stripe_checkout';
                                          if (isStripeAct && !stripeEnabled) {
                                            return null;
                                          }
                                          const busyKey = `${rec.id}:${act.id}`;
                                          const isBusy = isStripeAct
                                            ? isStripeBusy
                                            : rowActionBusyKey === busyKey;
                                          const disabled = isStripeAct
                                            ? isStripeLocked ||
                                              stripeBusyRecordId !== null
                                            : rowActionBusyKey !== null;
                                          return (
                                            <button
                                              key={act.id}
                                              type="button"
                                              disabled={disabled}
                                              onClick={() =>
                                                handleRunRowAction(rec, act)
                                              }
                                              title={
                                                isStripeAct && isPaid
                                                  ? 'Bereits bezahlt — neuer SEPA-Link gesperrt'
                                                  : isStripeAct && isProcessing
                                                    ? 'SEPA-Lastschrift läuft — neuer SEPA-Link gesperrt'
                                                    : undefined
                                              }
                                              className={`px-2 py-1 rounded border disabled:opacity-50 text-[11px] font-medium whitespace-nowrap cursor-pointer inline-flex items-center gap-1 ${
                                                isStripeAct
                                                  ? 'border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-900'
                                                  : 'border-[var(--fc-border)] bg-[var(--fc-surface)] hover:bg-slate-100 text-[var(--fc-text)]'
                                              }`}
                                            >
                                              {isStripeAct &&
                                                (isBusy ? (
                                                  <Loader2 className="w-3 h-3 animate-spin" />
                                                ) : (
                                                  <CreditCard className="w-3 h-3" />
                                                ))}
                                              <span>
                                                {isBusy
                                                  ? 'Erstelle...'
                                                  : isStripeAct && isPaid
                                                    ? 'Bezahlt'
                                                    : isStripeAct &&
                                                        isProcessing
                                                      ? 'In Bearbeitung'
                                                      : act.label}
                                              </span>
                                            </button>
                                          );
                                        })}

                                    {stripeEnabled &&
                                      canWrite &&
                                      onCreateStripeCheckout &&
                                      !hasExplicitStripeRowAction &&
                                      (isPaid ? (
                                        <span
                                          className="px-2 py-1 rounded border border-emerald-200 bg-emerald-50 text-emerald-800 text-[11px] font-medium inline-flex items-center gap-1 whitespace-nowrap"
                                          title="Bereits bezahlt — neuer SEPA-Zahlungslink ist gesperrt"
                                        >
                                          <Lock className="w-3 h-3" />
                                          <span>Bezahlt</span>
                                        </span>
                                      ) : isProcessing ? (
                                        <span
                                          className="px-2 py-1 rounded border border-amber-200 bg-amber-50 text-amber-800 text-[11px] font-medium inline-flex items-center gap-1 whitespace-nowrap"
                                          title="SEPA-Lastschrift läuft — neuer Zahlungslink ist gegen Doppelabbuchung gesperrt"
                                        >
                                          <Lock className="w-3 h-3" />
                                          <span>In Bearbeitung</span>
                                        </span>
                                      ) : (
                                        <button
                                          type="button"
                                          disabled={stripeBusyRecordId !== null}
                                          onClick={() =>
                                            handleTriggerStripeCheckout(rec)
                                          }
                                          className="px-2.5 py-1 rounded border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 disabled:opacity-50 text-[11px] font-medium text-emerald-900 inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
                                        >
                                          {isStripeBusy ? (
                                            <Loader2 className="w-3 h-3 animate-spin" />
                                          ) : (
                                            <CreditCard className="w-3 h-3" />
                                          )}
                                          <span>
                                            {isStripeBusy
                                              ? 'Erstelle...'
                                              : isCustomerRole
                                                ? 'Per SEPA zahlen'
                                                : 'SEPA-Link erstellen'}
                                          </span>
                                        </button>
                                      ))}

                                    {existingCheckoutUrl && (
                                      <>
                                        <a
                                          href={existingCheckoutUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="px-2 py-1 rounded border border-slate-300 bg-white hover:bg-slate-100 text-[11px] font-medium text-slate-800 inline-flex items-center gap-1 whitespace-nowrap"
                                          title="Vorhandenen Stripe-Zahlungslink öffnen"
                                        >
                                          <span>Zahlungslink öffnen</span>
                                          <ExternalLink className="w-3 h-3" />
                                        </a>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            handleCopyCheckoutLink(
                                              `row:${rec.id}`,
                                              existingCheckoutUrl
                                            )
                                          }
                                          className="p-1 rounded border border-slate-200 bg-white hover:bg-slate-100 text-slate-600 hover:text-slate-900 cursor-pointer"
                                          title="Zahlungslink kopieren"
                                          aria-label={`Zahlungslink für Eintrag #${rec.id} kopieren`}
                                        >
                                          {copiedCheckoutKey ===
                                          `row:${rec.id}` ? (
                                            <Check className="w-3.5 h-3.5 text-emerald-600" />
                                          ) : (
                                            <Copy className="w-3.5 h-3.5" />
                                          )}
                                        </button>
                                      </>
                                    )}
                                  </>
                                );
                              })()}
                              <button
                                type="button"
                                onClick={() => setPrintRecord(rec)}
                                className="p-1 text-slate-500 hover:text-slate-900 cursor-pointer"
                                title="Drucken / Als PDF speichern"
                                aria-label={`Eintrag #${rec.id} drucken`}
                              >
                                <Printer className="w-3.5 h-3.5" />
                              </button>
                              {canWrite && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => handleStartEdit(rec)}
                                    className="p-1 text-slate-500 hover:text-sky-700 cursor-pointer"
                                    title="Eintrag bearbeiten"
                                    aria-label={`Eintrag #${rec.id} bearbeiten`}
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setPendingDeleteRecord(rec)}
                                    className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
                                    title="Eintrag löschen"
                                    aria-label={`Eintrag #${rec.id} löschen`}
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              )}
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
              <div className="px-5 py-3 border-t border-[var(--fc-border)] bg-slate-50/70 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                <span className="font-mono tabular-nums">
                  Seite {serverPageData.page} von {serverPageData.totalPages} ·{' '}
                  {serverPageData.total} Einträge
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
        )}
      </div>
      <ImageLightboxModal
        image={lightboxImage}
        onClose={() => setLightboxImage(null)}
      />
      {boundCollection && printRecord && (
        <RecordPrintModal
          siteName={bundle.site.name}
          moduleHeadline={activeModule.stateJson.headline}
          collection={boundCollection}
          record={printRecord}
          collections={bundle.collections}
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
                boundCollection?.schemaJson
              )
            : ''
        }
        description={
          boundCollection
            ? `Aus Tabelle „${boundCollection.name}“ — dieser Datensatz wird unwiderruflich gelöscht.`
            : 'Dieser Datensatz wird unwiderruflich gelöscht.'
        }
        onConfirm={async () => {
          if (!pendingDeleteRecord) return;
          await onDeleteRecord(pendingDeleteRecord.id);
          setRefreshTick((n) => n + 1);
        }}
        onCancel={() => setPendingDeleteRecord(null)}
      />
      {boundCollection && getToken && canImportCsv && (
        <CsvImportModal
          open={csvImportOpen}
          siteId={bundle.site.id}
          collection={boundCollection}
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
