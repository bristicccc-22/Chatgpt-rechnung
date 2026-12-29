import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Code2,
  Eye,
  FileArchive,
  FileUp,
  Layers,
  Loader2,
  Plus,
  X,
} from 'lucide-react';
import type { PreparedBundleImport } from '../lib/bundleImport.ts';
import { buildOverviewModuleExportBundle } from '../lib/overviewTaxEngine.ts';
import { buildCompanyModuleExportBundle } from '../lib/invoicingEngine.ts';
import { BundleImportPreviewDetails } from './BundleImportModal.tsx';

type CreateModuleTab = 'manual' | 'json' | 'file';

interface CreateModuleModalProps {
  parentModuleName: string | null;
  onClose: () => void;
  onCreateManual: (input: {
    name: string;
    executionLayer: 'frontend' | 'backend';
    frontendVisible: boolean;
  }) => Promise<void>;
  onPrepareBundleJson: (rawText: string) => Promise<PreparedBundleImport>;
  onPrepareBundleFile: (file: File) => Promise<PreparedBundleImport>;
  onApplyPreparedBundle: (prepared: PreparedBundleImport) => Promise<void>;
}

export function CreateModuleModal({
  parentModuleName,
  onClose,
  onCreateManual,
  onPrepareBundleJson,
  onPrepareBundleFile,
  onApplyPreparedBundle,
}: CreateModuleModalProps) {
  const [activeTab, setActiveTab] = useState<CreateModuleTab>('manual');

  // Tab 1: Manual
  const [name, setName] = useState('');
  const [layer, setLayer] = useState<'frontend' | 'backend'>('frontend');
  const [manualBusy, setManualBusy] = useState(false);
  const [manualError, setManualError] = useState<string | null>(null);

  // Tab 2: JSON Text
  const [jsonText, setJsonText] = useState('');
  const [jsonPrepared, setJsonPrepared] = useState<PreparedBundleImport | null>(
    null
  );
  const [jsonBusy, setJsonBusy] = useState<'preview' | 'apply' | null>(null);
  const [jsonError, setJsonError] = useState<string | null>(null);

  // Tab 3: ZIP / File Upload
  const [filePrepared, setFilePrepared] = useState<PreparedBundleImport | null>(
    null
  );
  const [fileBusy, setFileBusy] = useState<'preview' | 'apply' | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const isAnyBusy =
    manualBusy || jsonBusy !== null || fileBusy !== null;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isAnyBusy) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isAnyBusy, onClose]);

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || manualBusy) return;
    setManualBusy(true);
    setManualError(null);
    try {
      await onCreateManual({
        name: trimmed,
        executionLayer: layer,
        frontendVisible: layer === 'frontend',
      });
    } catch (err: any) {
      setManualError(err?.message || 'Modul konnte nicht erstellt werden.');
    } finally {
      setManualBusy(false);
    }
  };

  const handleJsonPreview = async () => {
    if (!jsonText.trim() || jsonBusy !== null) return;
    setJsonBusy('preview');
    setJsonError(null);
    try {
      const prepared = await onPrepareBundleJson(jsonText);
      setJsonPrepared(prepared);
    } catch (err: any) {
      setJsonPrepared(null);
      setJsonError(err?.message || 'JSON-Prüfung fehlgeschlagen.');
    } finally {
      setJsonBusy(null);
    }
  };

  const handleJsonImport = async () => {
    if (!jsonText.trim() || jsonBusy !== null) return;
    setJsonBusy('apply');
    setJsonError(null);
    try {
      const prepared =
        jsonPrepared ?? (await onPrepareBundleJson(jsonText));
      await onApplyPreparedBundle(prepared);
    } catch (err: any) {
      setJsonError(err?.message || 'Bundle-Import fehlgeschlagen.');
    } finally {
      setJsonBusy(null);
    }
  };

  const handleFileSelected = async (file: File) => {
    setFileBusy('preview');
    setFileError(null);
    setFilePrepared(null);
    try {
      const prepared = await onPrepareBundleFile(file);
      setFilePrepared(prepared);
    } catch (err: any) {
      setFilePrepared(null);
      setFileError(err?.message || 'Datei konnte nicht gelesen werden.');
    } finally {
      setFileBusy(null);
    }
  };

  const handleFileImport = async () => {
    if (!filePrepared || fileBusy !== null) return;
    setFileBusy('apply');
    setFileError(null);
    try {
      await onApplyPreparedBundle(filePrepared);
    } catch (err: any) {
      setFileError(err?.message || 'Bundle-Import fehlgeschlagen.');
    } finally {
      setFileBusy(null);
    }
  };

  const tabs: Array<{
    id: CreateModuleTab;
    label: string;
    icon: React.ReactNode;
  }> = [
    {
      id: 'manual',
      label: 'Manuell',
      icon: <Layers className="w-3.5 h-3.5" />,
    },
    {
      id: 'json',
      label: 'JSON-Text importieren',
      icon: <Code2 className="w-3.5 h-3.5" />,
    },
    {
      id: 'file',
      label: 'ZIP / Datei importieren',
      icon: <FileArchive className="w-3.5 h-3.5" />,
    },
  ];

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-module-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isAnyBusy) {
          onClose();
        }
      }}
    >
      <div className="w-full max-w-2xl rounded-xl border border-border bg-card shadow-xl overflow-hidden flex flex-col max-h-[88vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-border flex items-center justify-between gap-3 bg-secondary/50">
          <div>
            <h2
              id="create-module-modal-title"
              className="text-sm font-bold text-foreground font-display"
            >
              {parentModuleName ? 'Neues Untermodul' : 'Neues Buchhaltungsmodul / JSON-Upload'}
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              {parentModuleName
                ? `Manuell unter „${parentModuleName}“ anlegen oder ein Modul-JSON (frozen-core-bundle/v1) direkt importieren.`
                : 'Leeres Modul anlegen oder ein fertiges Buchhaltungs- bzw. Steuermodul als JSON/ZIP hochladen.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isAnyBusy}
            className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-40 cursor-pointer"
            aria-label="Dialog schließen"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mode Tabs */}
        <div
          role="tablist"
          aria-label="Modul-Erstellungsmodus"
          className="px-5 pt-3 border-b border-border bg-card flex items-center gap-1 overflow-x-auto"
        >
          {tabs.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                disabled={isAnyBusy}
                onClick={() => setActiveTab(tab.id)}
                className={`px-3.5 py-2 text-xs font-medium border-b-2 -mb-px flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer disabled:opacity-50 ${
                  isActive
                    ? 'border-primary text-primary font-semibold'
                    : 'border-transparent text-muted-foreground hover:text-foreground hover:border-border'
                }`}
              >
                {tab.icon}
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* Tab 1: Manual */}
        {activeTab === 'manual' && (
          <form
            onSubmit={handleManualSubmit}
            className="flex flex-col flex-1 min-h-0"
          >
            <div className="p-5 overflow-y-auto space-y-4 text-xs">
              {parentModuleName && (
                <div className="px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 text-slate-700">
                  Übergeordnetes Hauptmodul:{' '}
                  <span className="font-semibold text-slate-900">
                    {parentModuleName}
                  </span>
                </div>
              )}

              <div className="space-y-1.5">
                <label
                  htmlFor="create-module-name"
                  className="block font-medium text-slate-700"
                >
                  Modul-Name
                </label>
                <input
                  id="create-module-name"
                  type="text"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setManualError(null);
                  }}
                  placeholder="z. B. Unternehmen, Fahrzeuge, Honorar oder Pension"
                  autoFocus
                  required
                  className="w-full px-3 py-2 rounded-lg border border-border bg-card text-foreground text-xs focus:outline-none focus:border-primary"
                />
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="create-module-layer"
                  className="block font-medium text-slate-700"
                >
                  Sichtbarkeit / Ebene
                </label>
                <select
                  id="create-module-layer"
                  value={layer}
                  onChange={(e) =>
                    setLayer(e.target.value as 'frontend' | 'backend')
                  }
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-800 text-xs focus:outline-none focus:border-sky-600"
                >
                  <option value="frontend">Frontend (Sichtbar)</option>
                  <option value="backend">Backend (Ausgeblendet)</option>
                </select>
              </div>

              {manualError && (
                <div className="p-3 rounded-lg border border-red-200 bg-red-50 text-red-700 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{manualError}</span>
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={onClose}
                disabled={manualBusy}
                className="px-3.5 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                Abbrechen
              </button>
              <button
                type="submit"
                disabled={manualBusy || !name.trim()}
                className="px-4 py-2 rounded-lg bg-primary hover:bg-primary-hover disabled:opacity-50 text-primary-foreground text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              >
                {manualBusy ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Plus className="w-3.5 h-3.5" />
                )}
                <span>{manualBusy ? 'Erstelle...' : 'Erstellen'}</span>
              </button>
            </div>
          </form>
        )}

        {/* Tab 2: JSON-Text importieren */}
        {activeTab === 'json' && (
          <div className="flex flex-col flex-1 min-h-0">
            <div className="p-5 overflow-y-auto space-y-4 text-xs">
              {parentModuleName && (
                <div className="px-3 py-2 rounded-lg bg-sky-50 border border-sky-200 text-sky-900 text-[11px]">
                  Hinweis: Beim Bundle-Import wird die Modul-Hierarchie direkt
                  aus dem JSON (<span className="font-mono">parentNameOrSlug</span>)
                  übernommen — es wird kein leeres Dummy-Modul angelegt.
                </div>
              )}

              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor="create-module-json-input"
                    className="block font-medium text-slate-700"
                  >
                    frozen-core-bundle/v1 JSON-Text
                  </label>
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        setJsonText(
                          JSON.stringify(buildOverviewModuleExportBundle(), null, 2)
                        );
                        setJsonError(null);
                        setJsonPrepared(null);
                      }}
                      className="text-[11px] font-medium text-primary hover:underline cursor-pointer"
                    >
                      Vorlage: Übersicht (2026)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setJsonText(
                          JSON.stringify(buildCompanyModuleExportBundle(), null, 2)
                        );
                        setJsonError(null);
                        setJsonPrepared(null);
                      }}
                      className="text-[11px] font-medium text-primary hover:underline cursor-pointer"
                    >
                      Vorlage: Unternehmen / EPU
                    </button>
                  </div>
                </div>
                <p className="text-[11px] text-slate-500">
                  Füge ein vollständiges Bundle-JSON (oder einen{' '}
                  <span className="font-mono">```json</span>-Block) ein. Module,
                  Untermodule und Collections werden direkt über den
                  Site-Importer angelegt.
                </p>
                <textarea
                  id="create-module-json-input"
                  rows={8}
                  value={jsonText}
                  onChange={(e) => {
                    setJsonText(e.target.value);
                    setJsonError(null);
                    setJsonPrepared(null);
                  }}
                  placeholder='{"schemaVersion": "frozen-core-bundle/v1", "bundleType": "module", "collections": [...], "modules": [...]}'
                  className="w-full p-3 rounded-lg border border-slate-300 bg-slate-50 text-[11px] font-mono text-slate-800 focus:outline-none focus:bg-white focus:border-sky-600 resize-y"
                />
              </div>

              {jsonError && (
                <div className="p-3 rounded-lg border border-red-200 bg-red-50 text-red-700 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{jsonError}</span>
                </div>
              )}

              {jsonPrepared && (
                <div className="pt-2 border-t border-slate-200 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-900">
                      Trockenlauf-Vorschau
                    </span>
                    <span className="text-[11px] text-slate-500 font-mono">
                      Format: {jsonPrepared.preview.detectedFormat}
                    </span>
                  </div>
                  <BundleImportPreviewDetails preview={jsonPrepared.preview} />
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-2.5 flex-wrap">
              <button
                type="button"
                onClick={handleJsonPreview}
                disabled={jsonBusy !== null || !jsonText.trim()}
                className="px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-50 text-xs font-medium text-slate-700 flex items-center gap-1.5 cursor-pointer"
              >
                {jsonBusy === 'preview' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Eye className="w-3.5 h-3.5" />
                )}
                <span>
                  {jsonBusy === 'preview'
                    ? 'Prüfe...'
                    : 'Vorschau prüfen (Trockenlauf)'}
                </span>
              </button>

              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={jsonBusy !== null}
                  className="px-3.5 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-700 hover:bg-slate-100 cursor-pointer"
                >
                  Abbrechen
                </button>
                <button
                  type="button"
                  onClick={handleJsonImport}
                  disabled={jsonBusy !== null || !jsonText.trim()}
                  className="px-4 py-2 rounded-lg bg-primary hover:bg-primary-hover disabled:opacity-50 text-primary-foreground text-xs font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  {jsonBusy === 'apply' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Check className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {jsonBusy === 'apply'
                      ? 'Importiere...'
                      : 'Bundle importieren'}
                  </span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Tab 3: ZIP / Datei importieren */}
        {activeTab === 'file' && (
          <div className="flex flex-col flex-1 min-h-0">
            <div className="p-5 overflow-y-auto space-y-4 text-xs">
              {parentModuleName && (
                <div className="px-3 py-2 rounded-lg bg-sky-50 border border-sky-200 text-sky-900 text-[11px]">
                  Hinweis: Die Modul-Hierarchie wird direkt aus der hochgeladenen
                  Bundle-Datei übernommen — ohne leeres Dummy-Modul.
                </div>
              )}

              <input
                ref={fileInputRef}
                type="file"
                accept=".zip,.json,.md"
                className="hidden"
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  if (f) {
                    await handleFileSelected(f);
                    e.target.value = '';
                  }
                }}
              />

              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={async (e) => {
                  e.preventDefault();
                  setDragOver(false);
                  const f = e.dataTransfer.files?.[0];
                  if (f && fileBusy === null) {
                    await handleFileSelected(f);
                  }
                }}
                onClick={() => {
                  if (fileBusy === null) {
                    fileInputRef.current?.click();
                  }
                }}
                className={`rounded-xl border-2 border-dashed p-6 text-center transition-colors cursor-pointer ${
                  dragOver
                    ? 'border-sky-500 bg-sky-50'
                    : 'border-slate-300 bg-slate-50/70 hover:border-slate-400 hover:bg-slate-50'
                }`}
              >
                {fileBusy === 'preview' ? (
                  <div className="flex flex-col items-center gap-2 text-slate-600">
                    <Loader2 className="w-6 h-6 animate-spin text-slate-700" />
                    <span className="font-medium">
                      Prüfe Datei & erstelle Import-Vorschau...
                    </span>
                  </div>
                ) : (
                  <div className="flex flex-col items-center gap-2">
                    <FileUp className="w-6 h-6 text-slate-500" />
                    <div className="font-medium text-slate-800">
                      {filePrepared
                        ? `Ausgewählt: ${filePrepared.fileName}`
                        : 'ZIP-Archiv oder JSON-Datei hierher ziehen oder auswählen'}
                    </div>
                    <div className="text-[11px] text-slate-500">
                      Unterstützt <span className="font-mono">.zip</span>,{' '}
                      <span className="font-mono">.json</span> und{' '}
                      <span className="font-mono">.md</span> (frozen-core-bundle/v1)
                    </div>
                    {filePrepared && (
                      <span className="text-[11px] font-medium text-sky-700 underline mt-0.5">
                        Andere Datei auswählen
                      </span>
                    )}
                  </div>
                )}
              </div>

              {fileError && (
                <div className="p-3 rounded-lg border border-red-200 bg-red-50 text-red-700 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{fileError}</span>
                </div>
              )}

              {filePrepared && (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-900">
                      Import-Vorschau
                    </span>
                    <span className="text-[11px] text-slate-500 font-mono">
                      Format: {filePrepared.preview.detectedFormat}
                    </span>
                  </div>
                  <BundleImportPreviewDetails preview={filePrepared.preview} />
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={onClose}
                disabled={fileBusy !== null}
                className="px-3.5 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                Abbrechen
              </button>
              <button
                type="button"
                onClick={handleFileImport}
                disabled={!filePrepared || fileBusy !== null}
                className="px-4 py-2 rounded-lg bg-primary hover:bg-primary-hover disabled:opacity-50 text-primary-foreground text-xs font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
              >
                {fileBusy === 'apply' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Check className="w-3.5 h-3.5" />
                )}
                <span>
                  {fileBusy === 'apply'
                    ? 'Importiere...'
                    : 'Bundle importieren'}
                </span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
