import { Check, Database, Layers, Palette, ShieldCheck, Sparkles, X } from 'lucide-react';
import type { BundleImportPreviewDto } from '../lib/api.ts';

interface BundleImportModalProps {
  preview: BundleImportPreviewDto;
  fileName: string;
  applying: boolean;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}

export function BundleImportPreviewDetails({
  preview,
}: {
  preview: BundleImportPreviewDto;
}) {
  return (
    <div className="space-y-4 text-xs">
      {preview.appendOnlyReport && (
        <div className="p-3 rounded-lg border border-primary/25 bg-primary/5 text-foreground flex items-start gap-2.5">
          <ShieldCheck className="w-4 h-4 text-primary shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <div className="font-semibold text-foreground">
              Append-Only-Prüfung bestanden — Bestehende Datenbanken geschützt
            </div>
            <div className="text-[11px] text-muted-foreground font-mono tabular-nums">
              {preview.appendOnlyReport.preservedFieldsCount} bestehende Felder erhalten · +
              {preview.appendOnlyReport.addedFieldsCount} neue Felder · +
              {preview.appendOnlyReport.newCollectionsCount} neue Tabellen
            </div>
          </div>
        </div>
      )}

      {preview.warnings.length > 0 && (
        <div className="p-3 rounded-lg border border-amber-200 bg-amber-50 text-amber-900 space-y-1">
          <div className="font-semibold">Hinweise</div>
          {preview.warnings.map((w, i) => (
            <div key={i}>• {w}</div>
          ))}
        </div>
      )}

      {preview.designChanges.length > 0 && (
        <div className="border border-slate-200 rounded-lg p-3.5 space-y-1.5">
          <div className="font-semibold text-slate-900 flex items-center gap-1.5">
            <Palette className="w-3.5 h-3.5 text-sky-600" />
            <span>Design-System Änderungen</span>
          </div>
          <ul className="text-slate-700 space-y-1 pl-5 list-disc">
            {preview.designChanges.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      )}

      {(preview.collectionsToCreate.length > 0 ||
        preview.collectionsToExtend.length > 0) && (
        <div className="border border-slate-200 rounded-lg p-3.5 space-y-2">
          <div className="font-semibold text-slate-900 flex items-center gap-1.5">
            <Database className="w-3.5 h-3.5 text-amber-600" />
            <span>Datenbank-Collections (rein additiv)</span>
          </div>
          {preview.collectionsToCreate.map((c) => (
            <div
              key={`new-${c.name}`}
              className="p-2 rounded bg-emerald-50 border border-emerald-200 text-emerald-950"
            >
              <div className="font-mono font-medium">
                + Neue Tabelle: {c.name}
                {c.seedCount > 0 ? ` (${c.seedCount} Datensätze)` : ''}
              </div>
              <div className="text-[11px] text-emerald-800 mt-0.5">
                Felder: {c.fields.map((f) => `${f.name}:${f.type}`).join(', ')}
              </div>
            </div>
          ))}
          {preview.collectionsToExtend.map((c) => (
            <div
              key={`ext-${c.collectionId}`}
              className="p-2 rounded bg-sky-50 border border-sky-200 text-sky-950"
            >
              <div className="font-mono font-medium">
                ~ Erweitere Tabelle: {c.name}
                {c.seedCount > 0 ? ` (+${c.seedCount} Datensätze)` : ''}
              </div>
              <div className="text-[11px] text-sky-800 mt-0.5">
                {c.addedFields.length > 0
                  ? `Neue Felder: ${c.addedFields.map((f) => `${f.name}:${f.type}`).join(', ')}`
                  : 'Keine neuen Spalten, nur Datensätze'}
              </div>
            </div>
          ))}
        </div>
      )}

      {(preview.modulesToCreate.length > 0 ||
        preview.modulesToUpdate.length > 0) && (
        <div className="border border-slate-200 rounded-lg p-3.5 space-y-2">
          <div className="font-semibold text-slate-900 flex items-center gap-1.5">
            <Layers className="w-3.5 h-3.5 text-slate-700" />
            <span>
              Module & Untermodule (
              {preview.modulesToCreate.length + preview.modulesToUpdate.length})
            </span>
          </div>
          {preview.modulesToCreate.map((m) => (
            <div
              key={`newmod-${m.slug}-${m.submodulePath}`}
              className="p-2 rounded bg-emerald-50 border border-emerald-200 text-emerald-950"
            >
              <div className="font-medium">
                + Neu: {m.name} ·{' '}
                <span className="font-mono text-[11px]">{m.submodulePath}</span>
              </div>
              <div className="text-[11px] text-emerald-800 mt-0.5">
                {m.frontendVisible ? 'Frontend sichtbar' : 'Nur Backend'}
                {m.hasMetaPrompt ? ' · mit Meta-Prompt' : ''}
                {m.hasExternalAppUrl ? ' · mit Live-Applet-URL' : ''}
              </div>
            </div>
          ))}
          {preview.modulesToUpdate.map((m) => (
            <div
              key={`updmod-${m.id}`}
              className="p-2 rounded bg-slate-50 border border-slate-200 text-slate-800"
            >
              <div className="font-medium">
                ~ Aktualisieren: {m.name} ·{' '}
                <span className="font-mono text-[11px]">{m.submodulePath}</span>
              </div>
              <div className="text-[11px] text-slate-600 mt-0.5">
                Headline: {m.headline}
                {m.hasMetaPrompt ? ' · neuer Meta-Prompt gespeichert' : ''}
                {m.hasExternalAppUrl ? ' · Live-Applet-URL aktualisiert' : ''}
              </div>
            </div>
          ))}
        </div>
      )}

      {preview.latestMetaPromptPreview && (
        <div className="border border-slate-200 rounded-lg p-3.5 space-y-1.5">
          <div className="font-semibold text-slate-900 flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-sky-600" />
            <span>Mitgelieferter Meta-Prompt</span>
          </div>
          <pre className="p-2.5 rounded bg-slate-50 border border-slate-200 text-[11px] font-mono text-slate-700 whitespace-pre-wrap max-h-32 overflow-y-auto">
            {preview.latestMetaPromptPreview}
          </pre>
        </div>
      )}
    </div>
  );
}

export function BundleImportModal({
  preview,
  fileName,
  applying,
  onConfirm,
  onCancel,
}: BundleImportModalProps) {
  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/45 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bundle-import-title"
    >
      <div className="w-full max-w-2xl rounded-xl border border-slate-200 bg-white shadow-xl overflow-hidden flex flex-col max-h-[85vh]">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3 bg-slate-50">
          <div>
            <h2
              id="bundle-import-title"
              className="text-sm font-semibold text-slate-900 font-display"
            >
              Import-Vorschau prüfen
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {fileName} · Format: {preview.detectedFormat}
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={applying}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-800 hover:bg-slate-200/60 cursor-pointer"
            aria-label="Vorschau schließen"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto">
          <BundleImportPreviewDetails preview={preview} />
        </div>

        <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onCancel}
            disabled={applying}
            className="px-3.5 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-700 hover:bg-slate-100 cursor-pointer"
          >
            Abbrechen
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={applying}
            className="px-4 py-2 rounded-lg bg-[#0F172A] hover:bg-slate-800 disabled:opacity-60 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Check className="w-3.5 h-3.5" />
            <span>
              {applying ? 'Importiere...' : 'Änderungen jetzt importieren'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
