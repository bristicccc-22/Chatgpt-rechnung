import { useState, useEffect, useRef } from 'react';
import {
  ArrowLeft,
  Download,
  ExternalLink,
  RotateCcw,
  Save,
  Sparkles,
  Upload,
} from 'lucide-react';
import type { DesignTokensConfig } from '../db/schema.ts';
import type { InteractionMode } from '../lib/api.ts';
import { DEFAULT_DESIGN_TOKENS } from '../lib/defaults.ts';
import { downloadDesignBundleZip } from '../lib/submoduleExport.ts';

interface DesignStudioProps {
  siteName: string;
  siteSlug: string;
  designTokens: DesignTokensConfig;
  hasGeminiKey: boolean;
  onSave: (nextTokens: DesignTokensConfig) => Promise<void>;
  onImportFile: (file: File) => Promise<void>;
  onRunAiEdit: (
    instruction: string,
    mode: InteractionMode
  ) => Promise<{
    assistantSummary: string;
    updatedTokens: DesignTokensConfig;
    plannedOnly: boolean;
  }>;
  onBack: () => void;
}

export function DesignStudio({
  siteName,
  siteSlug,
  designTokens,
  hasGeminiKey,
  onSave,
  onImportFile,
  onRunAiEdit,
  onBack,
}: DesignStudioProps) {
  const [draft, setDraft] = useState<DesignTokensConfig>(designTokens);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [aiPrompt, setAiPrompt] = useState('');
  const [aiMode, setAiMode] = useState<InteractionMode>('build');
  const [aiBusy, setAiBusy] = useState(false);
  const [aiMessage, setAiMessage] = useState<string | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setDraft(designTokens);
  }, [designTokens]);

  useEffect(() => {
    const el = previewRef.current;
    if (!el) return;
    el.style.setProperty('--ds-bg', draft.colors.background);
    el.style.setProperty('--ds-surface', draft.colors.surface);
    el.style.setProperty('--ds-border', draft.colors.border);
    el.style.setProperty('--ds-text', draft.colors.text);
    el.style.setProperty('--ds-muted', draft.colors.mutedText);
    el.style.setProperty('--ds-primary', draft.colors.primary);
    el.style.setProperty('--ds-accent', draft.colors.accent);
    el.style.setProperty('--ds-pad', draft.spacing.containerPadding);
    el.style.setProperty('--ds-card-pad', draft.spacing.cardPadding);
    el.style.setProperty('--ds-radius-sm', draft.radii.sm);
    el.style.setProperty('--ds-radius-md', draft.radii.md);
    el.style.setProperty('--ds-font-display', draft.typography.displayFont);
  }, [draft]);

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave(draft);
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2500);
    } finally {
      setSaving(false);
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
        setDraft(res.updatedTokens);
        setAiPrompt('');
      }
    } catch (err: any) {
      setAiError(err?.message || 'Design-KI Anfrage fehlgeschlagen.');
    } finally {
      setAiBusy(false);
    }
  };

  const updateColor = (
    key: keyof DesignTokensConfig['colors'],
    value: string
  ) => {
    setDraft((prev) => ({
      ...prev,
      colors: { ...prev.colors, [key]: value },
    }));
  };

  const updateSpacing = (
    key: keyof DesignTokensConfig['spacing'],
    value: string
  ) => {
    setDraft((prev) => ({
      ...prev,
      spacing: { ...prev.spacing, [key]: value },
    }));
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
            Design-System & Modul-Strukturvertrag
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Hinter den Einstellungen verborgen · Steuert Farben, Abstände und
            einheitlichen Aufbau aller App-Module.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {savedNotice && (
            <span className="text-xs text-emerald-700 font-medium">
              Tokens gespeichert
            </span>
          )}
          <button
            type="button"
            onClick={() => downloadDesignBundleZip(siteName, siteSlug, draft)}
            className="px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Design-Paket (ZIP)</span>
          </button>
          <label className="px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-1.5 cursor-pointer whitespace-nowrap">
            <Upload className="w-3.5 h-3.5" />
            <span>Importieren</span>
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
          <button
            type="button"
            onClick={() => setDraft(DEFAULT_DESIGN_TOKENS)}
            className="px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Standard</span>
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="px-4 py-2 rounded-lg bg-[#0F172A] hover:bg-slate-800 disabled:opacity-60 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{saving ? 'Speichere...' : 'Tokens speichern'}</span>
          </button>
        </div>
      </div>

      {/* Inline Design-KI Bar */}
      <section className="border border-slate-200 bg-white rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-900">
            <Sparkles className="w-3.5 h-3.5 text-sky-600" />
            <span>Design-KI Assistent</span>
            <span className="font-normal text-slate-500">
              · {hasGeminiKey ? 'API aktiv' : 'Ohne Key: ZIP exportieren & in AI Studio bearbeiten'}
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
            placeholder="z. B. Primärfarbe auf tiefes Petrol setzen und Karten-Radien leicht abrunden..."
            className="flex-1 min-w-0 px-3 py-2 rounded-lg border border-slate-300 bg-slate-50 text-xs text-slate-900 focus:outline-none focus:border-sky-600"
          />
          <button
            type="submit"
            disabled={aiBusy || !aiPrompt.trim()}
            className="px-4 py-2 rounded-lg bg-[#0F172A] hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-medium cursor-pointer whitespace-nowrap"
          >
            {aiBusy ? 'Arbeite...' : aiMode === 'plan' ? 'Besprechen' : 'Design anpassen'}
          </button>
        </form>
        {aiError && <div className="text-xs text-red-600">{aiError}</div>}
        {aiMessage && (
          <div className="p-2.5 rounded-lg border border-slate-200 bg-slate-50 text-xs text-slate-800 whitespace-pre-wrap">
            {aiMessage}
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="border border-slate-200 bg-white rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900 font-display">
              Globale Farb-Tokens
            </h2>
            <select
              value={draft.themeMode}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  themeMode: e.target.value as 'dark' | 'light',
                }))
              }
              className="px-2.5 py-1 rounded-lg bg-slate-50 border border-slate-300 text-xs text-slate-800"
            >
              <option value="light">Studio Hell</option>
              <option value="dark">Dunkel</option>
            </select>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {(
              [
                ['background', 'Hintergrund (--fc-bg)'],
                ['surface', 'Fläche (--fc-surface)'],
                ['border', 'Rahmen (--fc-border)'],
                ['text', 'Text (--fc-text)'],
                ['mutedText', 'Sekundärtext (--fc-muted)'],
                ['primary', 'Primärakzent (--fc-primary)'],
                ['accent', 'Akzent (--fc-accent)'],
              ] as const
            ).map(([key, label]) => (
              <div
                key={key}
                className="flex items-center justify-between gap-2 p-2.5 rounded-lg bg-slate-50 border border-slate-200"
              >
                <span className="text-xs text-slate-700 truncate">{label}</span>
                <div className="flex items-center gap-2 shrink-0">
                  <input
                    type="color"
                    value={draft.colors[key]}
                    onChange={(e) => updateColor(key, e.target.value)}
                    className="w-6 h-6 rounded cursor-pointer bg-transparent border-0"
                  />
                  <span className="text-xs font-mono text-slate-500">
                    {draft.colors[key]}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="border border-slate-200 bg-white rounded-xl p-5 space-y-4">
          <h2 className="text-sm font-semibold text-slate-900 font-display">
            Abstände, Radien & Typografie
          </h2>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-500 mb-1">
                Container-Padding
              </label>
              <input
                type="text"
                value={draft.spacing.containerPadding}
                onChange={(e) =>
                  updateSpacing('containerPadding', e.target.value)
                }
                className="w-full px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-300 text-xs font-mono text-slate-900"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-500 mb-1">
                Sektions-Abstand
              </label>
              <input
                type="text"
                value={draft.spacing.sectionGap}
                onChange={(e) => updateSpacing('sectionGap', e.target.value)}
                className="w-full px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-300 text-xs font-mono text-slate-900"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-500 mb-1">
                Karten-Innenabstand
              </label>
              <input
                type="text"
                value={draft.spacing.cardPadding}
                onChange={(e) => updateSpacing('cardPadding', e.target.value)}
                className="w-full px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-300 text-xs font-mono text-slate-900"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-500 mb-1">
                Standard-Radius
              </label>
              <input
                type="text"
                value={draft.radii.md}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    radii: { ...prev.radii, md: e.target.value },
                  }))
                }
                className="w-full px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-300 text-xs font-mono text-slate-900"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-500 mb-1">
                Display-Schriftart
              </label>
              <input
                type="text"
                value={draft.typography.displayFont}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    typography: {
                      ...prev.typography,
                      displayFont: e.target.value,
                    },
                  }))
                }
                className="w-full px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-300 text-xs text-slate-900"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-500 mb-1">
                Body-Schriftart
              </label>
              <input
                type="text"
                value={draft.typography.bodyFont}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    typography: {
                      ...prev.typography,
                      bodyFont: e.target.value,
                    },
                  }))
                }
                className="w-full px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-300 text-xs text-slate-900"
              />
            </div>
          </div>
        </section>
      </div>

      <section className="border border-slate-200 bg-white rounded-xl p-5 space-y-3">
        <h2 className="text-sm font-semibold text-slate-900 font-display">
          Verbindliche Modul-Struktur-Anweisung (Module Contract)
        </h2>
        <textarea
          rows={3}
          value={draft.moduleContract}
          onChange={(e) =>
            setDraft((prev) => ({ ...prev, moduleContract: e.target.value }))
          }
          className="w-full p-3 rounded-lg bg-slate-50 border border-slate-300 text-sm text-slate-900 focus:outline-none focus:border-sky-600"
        />
      </section>

      <section className="border border-slate-200 bg-white rounded-xl p-5 space-y-3">
        <h2 className="text-sm font-semibold text-slate-900 font-display">
          Vorschau der Token-Vererbung
        </h2>
        <div
          ref={previewRef}
          className="border border-[var(--ds-border)] bg-[var(--ds-bg)] text-[var(--ds-text)] rounded-[var(--ds-radius-md)] p-[var(--ds-pad)] transition-colors"
        >
          <div className="border border-[var(--ds-border)] bg-[var(--ds-surface)] rounded-[var(--ds-radius-md)] p-[var(--ds-card-pad)]">
            <h3 className="text-base font-semibold font-[var(--ds-font-display)]">
              Beispiel-Untermodul
            </h3>
            <p className="text-sm mt-1 text-[var(--ds-muted)]">
              Abstände, Radien und Farben stammen zentral aus dem Design-Modul.
            </p>
            <div className="mt-4 flex items-center gap-3">
              <span className="px-3.5 py-1.5 text-xs font-medium text-white bg-[var(--ds-primary)] rounded-[var(--ds-radius-sm)]">
                Primäre Aktion
              </span>
              <span className="text-xs font-medium text-[var(--ds-accent)]">
                Cloud SQL verknüpft
              </span>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
