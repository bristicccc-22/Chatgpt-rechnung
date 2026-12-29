import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Download,
  Globe,
  Loader2,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  PaginatedSitesDto,
  SiteBundleDto,
  SiteDto,
} from '../lib/api.ts';
import {
  buildMasterBundleJson,
  downloadFullSiteZip,
} from '../lib/submoduleExport.ts';
import { MathDeleteConfirmModal } from './MathDeleteConfirmModal.tsx';

interface SitesManagerProps {
  sites: SiteDto[];
  activeSiteId: number | null;
  activeBundle: SiteBundleDto | null;
  onSelectSite: (siteId: number) => void;
  onCreateSite: (input: {
    name: string;
    domain?: string;
    description?: string;
  }) => Promise<void>;
  onDeleteSite: (siteId: number) => Promise<void>;
  onLoadSitesPage?: (params: {
    search?: string;
    page?: number;
    limit?: number;
  }) => Promise<PaginatedSitesDto>;
  onOpenAgencyCockpit?: () => void;
  onUploadBundleFile?: (
    file: File,
    targetModuleId: number | null,
    scope: 'master'
  ) => Promise<void>;
  onImportJsonText?: (
    rawText: string,
    targetModuleId: number | null,
    scope: 'master'
  ) => Promise<void>;
  onBack: () => void;
}

export function SitesManager({
  sites,
  activeSiteId,
  activeBundle,
  onSelectSite,
  onCreateSite,
  onDeleteSite,
  onLoadSitesPage,
  onOpenAgencyCockpit,
  onUploadBundleFile,
  onImportJsonText,
  onBack,
}: SitesManagerProps) {
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [page, setPage] = useState(1);
  const [serverPage, setServerPage] = useState<PaginatedSitesDto | null>(null);
  const [pageLoading, setPageLoading] = useState(false);
  const [name, setName] = useState('');
  const [domain, setDomain] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [jsonCopied, setJsonCopied] = useState(false);
  const [pasteJsonText, setPasteJsonText] = useState('');
  const [pasteBusy, setPasteBusy] = useState(false);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [pendingDeleteSite, setPendingDeleteSite] = useState<SiteDto | null>(
    null
  );
  const loadSitesPageRef = useRef(onLoadSitesPage);
  loadSitesPageRef.current = onLoadSitesPage;
  const hasServerPagination = Boolean(onLoadSitesPage);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    const loader = loadSitesPageRef.current;
    if (!hasServerPagination || !loader) {
      setServerPage(null);
      return;
    }
    let active = true;
    setPageLoading(true);
    loader({ search: debouncedSearch, page, limit: 25 })
      .then((res) => {
        if (active) setServerPage(res);
      })
      .catch(() => {
        // Fallback to local sites list
      })
      .finally(() => {
        if (active) setPageLoading(false);
      });
    return () => {
      active = false;
    };
  }, [hasServerPagination, debouncedSearch, page, sites.length]);

  const filtered = serverPage
    ? serverPage.items
    : sites.filter(
        (s) =>
          s.name.toLowerCase().includes(search.toLowerCase()) ||
          s.domain.toLowerCase().includes(search.toLowerCase()) ||
          s.slug.toLowerCase().includes(search.toLowerCase())
      );

  const totalSitesCount = serverPage ? serverPage.total : sites.length;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      await onCreateSite({
        name: name.trim(),
        domain: domain.trim() || undefined,
        description: description.trim() || undefined,
      });
      setName('');
      setDomain('');
      setDescription('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <button
            type="button"
            onClick={onBack}
            className="text-xs text-slate-500 hover:text-slate-900 flex items-center gap-1 mb-2 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Zurück zur App</span>
          </button>
          <h1 className="text-xl font-semibold text-slate-900 font-display">
            Mandanten-Websites ({totalSitesCount})
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Verwaltung für hunderte isolierte Websites in Cloud SQL PostgreSQL.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onOpenAgencyCockpit && (
            <button
              type="button"
              onClick={onOpenAgencyCockpit}
              className="px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
              <span>Audit-Log & Team</span>
            </button>
          )}
          {activeBundle && (
            <button
              type="button"
              onClick={() => downloadFullSiteZip(activeBundle)}
              className="px-4 py-2 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Aktive App als ZIP exportieren</span>
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <form
          onSubmit={handleCreate}
          className="lg:col-span-4 border border-slate-200 bg-white rounded-xl p-5 space-y-3 h-fit"
        >
          <h2 className="text-sm font-semibold text-slate-900 font-display">
            Neue leere App anlegen
          </h2>
          <div>
            <label className="block text-xs text-slate-500 mb-1">
              App- / Website-Name
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="z. B. Kundenportal"
              className="w-full px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-300 text-sm text-slate-900"
              required
            />
          </div>
          <div>
            <label className="block text-xs text-slate-500 mb-1">
              Domain (optional)
            </label>
            <input
              type="text"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="kundenportal.de"
              className="w-full px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-300 text-xs font-mono text-slate-900"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-500 mb-1">
              Beschreibung
            </label>
            <textarea
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Zweck dieser App..."
              className="w-full px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-300 text-xs text-slate-900"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="w-full py-2 px-3 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{busy ? 'Erstelle...' : 'Leere App erstellen'}</span>
          </button>
        </form>

        <div className="lg:col-span-8 space-y-4">
          <div className="border border-slate-200 bg-white rounded-xl overflow-hidden">
            <div className="p-3.5 border-b border-slate-200 flex items-center gap-2">
              <Search className="w-4 h-4 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Websites suchen (Name, Domain, Slug)..."
                className="flex-1 bg-transparent text-xs text-slate-900 focus:outline-none"
              />
              {pageLoading && (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />
              )}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-xs text-slate-500 bg-slate-50">
                    <th className="py-2.5 px-4 font-medium">ID</th>
                    <th className="py-2.5 px-4 font-medium">App / Website</th>
                    <th className="py-2.5 px-4 font-medium">Domain</th>
                    <th className="py-2.5 px-4 font-medium">Fenster</th>
                    <th className="py-2.5 px-4 font-medium text-right">
                      Aktion
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 text-xs">
                  {filtered.map((site) => {
                    const isActive = site.id === activeSiteId;
                    return (
                      <tr
                        key={site.id}
                        className={isActive ? 'bg-slate-50' : 'hover:bg-slate-50'}
                      >
                        <td className="py-2.5 px-4 font-mono tabular-nums text-slate-500">
                          #{site.id}
                        </td>
                        <td className="py-2.5 px-4">
                          <div className="font-medium text-slate-900 flex items-center gap-2">
                            <Globe className="w-3.5 h-3.5 text-slate-500" />
                            <span>{site.name}</span>
                          </div>
                        </td>
                        <td className="py-2.5 px-4 font-mono text-slate-600">
                          {site.domain || site.slug}
                        </td>
                        <td className="py-2.5 px-4 font-mono tabular-nums text-slate-600">
                          N={site.defaultWindowSize}
                        </td>
                        <td className="py-2.5 px-4 text-right space-x-2">
                          <button
                            type="button"
                            onClick={() => onSelectSite(site.id)}
                            className={`px-2.5 py-1 rounded text-xs cursor-pointer ${
                              isActive
                                ? 'bg-[#0F172A] text-white font-medium'
                                : 'border border-slate-300 text-slate-700 hover:bg-slate-100'
                            }`}
                          >
                            {isActive ? 'Aktiv' : 'Öffnen'}
                          </button>
                          {totalSitesCount > 1 && (
                            <button
                              type="button"
                              onClick={() => setPendingDeleteSite(site)}
                              className="p-1 text-slate-400 hover:text-red-600 cursor-pointer align-middle"
                              title="Website löschen"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {serverPage && serverPage.totalPages > 1 && (
              <div className="px-4 py-2.5 border-t border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                <span className="font-mono tabular-nums">
                  Seite {serverPage.page} von {serverPage.totalPages} ·{' '}
                  {serverPage.total} Websites
                </span>
                <div className="inline-flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={serverPage.page <= 1 || pageLoading}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="px-2.5 py-1 rounded-md border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-45 text-slate-700 inline-flex items-center gap-1 cursor-pointer"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                    <span>Zurück</span>
                  </button>
                  <button
                    type="button"
                    disabled={
                      serverPage.page >= serverPage.totalPages || pageLoading
                    }
                    onClick={() =>
                      setPage((p) => Math.min(serverPage.totalPages, p + 1))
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

          {activeBundle && (
            <div className="border border-slate-200 bg-white rounded-xl p-5 space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900 font-display">
                    Backup & JSON-Import / Export — {activeBundle.site.name}
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Vollständiges Bundle (frozen-core-bundle/v1, ohne API-Keys/Secrets) kopieren oder direkt als JSON einfügen.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      setPasteError(null);
                      try {
                        const jsonText = JSON.stringify(
                          buildMasterBundleJson(activeBundle),
                          null,
                          2
                        );
                        await navigator.clipboard.writeText(jsonText);
                        setJsonCopied(true);
                        setTimeout(() => setJsonCopied(false), 2000);
                      } catch (err: any) {
                        setPasteError(
                          err?.message || 'JSON konnte nicht kopiert werden.'
                        );
                      }
                    }}
                    className="px-3 py-1.5 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    {jsonCopied ? (
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {jsonCopied ? 'Kopiert!' : 'Aktuelles JSON kopieren'}
                    </span>
                  </button>

                  {onUploadBundleFile && (
                    <label className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap">
                      <Upload className="w-3.5 h-3.5" />
                      <span>JSON/ZIP hochladen</span>
                      <input
                        type="file"
                        accept=".json,.zip,.md"
                        className="hidden"
                        onChange={async (e) => {
                          const f = e.target.files?.[0];
                          if (f) {
                            await onUploadBundleFile(f, null, 'master');
                            e.target.value = '';
                          }
                        }}
                      />
                    </label>
                  )}
                </div>
              </div>

              {onImportJsonText && (
                <div className="pt-3 border-t border-slate-100 space-y-2">
                  <label className="block text-xs font-medium text-slate-700">
                    JSON-Text direkt einfügen
                  </label>
                  <textarea
                    rows={5}
                    value={pasteJsonText}
                    onChange={(e) => {
                      setPasteJsonText(e.target.value);
                      setPasteError(null);
                    }}
                    placeholder='{"schemaVersion": "frozen-core-bundle/v1", ...}'
                    className="w-full p-3 rounded-lg border border-slate-300 bg-slate-50 text-xs font-mono text-slate-800 focus:outline-none focus:bg-white focus:border-sky-600"
                  />
                  {pasteError && (
                    <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                      {pasteError}
                    </div>
                  )}
                  <button
                    type="button"
                    disabled={pasteBusy || !pasteJsonText.trim()}
                    onClick={async () => {
                      setPasteBusy(true);
                      setPasteError(null);
                      try {
                        await onImportJsonText(pasteJsonText, null, 'master');
                        setPasteJsonText('');
                      } catch (err: any) {
                        setPasteError(
                          err?.message || 'JSON-Prüfung fehlgeschlagen.'
                        );
                      } finally {
                        setPasteBusy(false);
                      }
                    }}
                    className="px-3.5 py-2 rounded-lg bg-[#0F172A] hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <ClipboardPaste className="w-3.5 h-3.5" />
                    <span>
                      {pasteBusy ? 'Prüfe...' : 'JSON prüfen & importieren'}
                    </span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <MathDeleteConfirmModal
        open={pendingDeleteSite !== null}
        entityType="Website"
        targetLabel={
          pendingDeleteSite
            ? `${pendingDeleteSite.name} (${pendingDeleteSite.slug})`
            : ''
        }
        description="Alle Module, Collections, Datensätze und Backups dieser Website werden unwiderruflich gelöscht."
        onConfirm={async () => {
          if (!pendingDeleteSite) return;
          await onDeleteSite(pendingDeleteSite.id);
        }}
        onCancel={() => setPendingDeleteSite(null)}
      />
    </div>
  );
}
