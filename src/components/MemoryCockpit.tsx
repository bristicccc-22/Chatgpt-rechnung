import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  Layers,
  RefreshCw,
  Save,
  X,
} from 'lucide-react';
import type {
  FrozenCoreSummaryDto,
  MemoryTurnDto,
  ModuleDto,
  SiteDto,
} from '../lib/api.ts';
import type { ProviderWindowConfig } from '../db/schema.ts';

interface MemoryCockpitProps {
  site: SiteDto;
  modules: ModuleDto[];
  memoryTurns: MemoryTurnDto[];
  summaries: FrozenCoreSummaryDto[];
  onSaveSiteMemoryConfig: (patch: {
    systemPrompt: string;
    defaultWindowSize: number;
    providerWindowConfig: ProviderWindowConfig;
  }) => Promise<void>;
  onAggregate: () => Promise<void>;
  onReviewSummary: (
    summaryId: number,
    decision: 'approved' | 'rejected',
    editedText?: string
  ) => Promise<void>;
  onBack: () => void;
}

export function MemoryCockpit({
  site,
  modules,
  memoryTurns,
  summaries,
  onSaveSiteMemoryConfig,
  onAggregate,
  onReviewSummary,
  onBack,
}: MemoryCockpitProps) {
  const [systemPrompt, setSystemPrompt] = useState(site.systemPrompt);
  const [defaultWindow, setDefaultWindow] = useState(site.defaultWindowSize);
  const [providerWindows, setProviderWindows] =
    useState<ProviderWindowConfig>(site.providerWindowConfig);
  const [summaryDrafts, setSummaryDrafts] = useState<Record<number, string>>(
    {}
  );
  const [saving, setSaving] = useState(false);
  const [aggregating, setAggregating] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSystemPrompt(site.systemPrompt);
    setDefaultWindow(site.defaultWindowSize);
    setProviderWindows(site.providerWindowConfig);
  }, [site]);

  const moduleNameMap = new Map(modules.map((m) => [m.id, m.name]));
  const activeWindowTurns = memoryTurns.slice(0, defaultWindow);
  const olderTurns = memoryTurns.slice(defaultWindow);
  const undistilledOlderTurns = olderTurns.filter((t) => !t.isDistilled);

  const pendingSummaries = summaries.filter((s) => s.status === 'pending');
  const approvedSummaries = summaries.filter((s) => s.status === 'approved');

  const handleSaveConfig = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSaveSiteMemoryConfig({
        systemPrompt,
        defaultWindowSize: defaultWindow,
        providerWindowConfig: providerWindows,
      });
    } catch (err: any) {
      setError(err?.message || 'Speichern fehlgeschlagen.');
    } finally {
      setSaving(false);
    }
  };

  const handleAggregate = async () => {
    setAggregating(true);
    setError(null);
    try {
      await onAggregate();
    } catch (err: any) {
      setError(err?.message || 'Aggregation fehlgeschlagen.');
    } finally {
      setAggregating(false);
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
            Sliding-Window-Gedächtnis & Frozen Core
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Die letzten N Gespräche bleiben pro KI-Anbieter vollständig im
            Meta-Prompt; ältere Verläufe werden destilliert und nach Freigabe
            gespeichert.
          </p>
        </div>

        <button
          type="button"
          onClick={handleSaveConfig}
          disabled={saving}
          className="px-4 py-2 rounded-lg bg-[#0F172A] hover:bg-slate-800 disabled:opacity-60 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
        >
          <Save className="w-3.5 h-3.5" />
          <span>{saving ? 'Speichere...' : 'Regeln speichern'}</span>
        </button>
      </div>

      {error && (
        <div className="p-3.5 rounded-lg border border-red-200 bg-red-50 text-xs text-red-700">
          {error}
        </div>
      )}

      <section className="border border-slate-200 bg-white rounded-xl p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Layers className="w-4 h-4 text-slate-700" />
          <h2 className="text-sm font-semibold text-slate-900 font-display">
            Sliding Window pro KI-Anbieter (Letzte N Gespräche)
          </h2>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
            <label className="block text-xs text-slate-500 mb-1">
              Standard (N)
            </label>
            <input
              type="number"
              min={1}
              max={50}
              value={defaultWindow}
              onChange={(e) =>
                setDefaultWindow(
                  Math.max(1, Math.min(50, Number(e.target.value) || 5))
                )
              }
              className="w-full px-2.5 py-1.5 rounded bg-white border border-slate-300 text-sm font-mono tabular-nums text-slate-900"
            />
          </div>

          {(
            [
              ['gemini', 'Google Gemini'],
              ['openai', 'OpenAI'],
              ['anthropic', 'Anthropic'],
              ['openrouter', 'OpenRouter'],
            ] as const
          ).map(([key, label]) => (
            <div
              key={key}
              className="p-3 rounded-lg bg-slate-50 border border-slate-200"
            >
              <label className="block text-xs text-slate-500 mb-1">
                {label} (N)
              </label>
              <input
                type="number"
                min={1}
                max={50}
                value={providerWindows[key]}
                onChange={(e) =>
                  setProviderWindows((prev) => ({
                    ...prev,
                    [key]: Math.max(
                      1,
                      Math.min(50, Number(e.target.value) || 5)
                    ),
                  }))
                }
                className="w-full px-2.5 py-1.5 rounded bg-white border border-slate-300 text-sm font-mono tabular-nums text-slate-900"
              />
            </div>
          ))}
        </div>
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="border border-slate-200 bg-white rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 font-display">
                Human-in-the-Loop Freigabe-Gate
              </h2>
              <p className="text-xs text-slate-500 tabular-nums">
                {undistilledOlderTurns.length} ältere Turns außerhalb von N=
                {defaultWindow}
              </p>
            </div>
            <button
              type="button"
              onClick={handleAggregate}
              disabled={aggregating || undistilledOlderTurns.length === 0}
              className="px-3 py-1.5 rounded-lg bg-[#0F172A] disabled:opacity-40 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${aggregating ? 'animate-spin' : ''}`}
              />
              <span>
                {aggregating ? 'Destilliere...' : 'Ältere Turns destillieren'}
              </span>
            </button>
          </div>

          {pendingSummaries.length === 0 ? (
            <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-500">
              Keine offenen Entwürfe zur Prüfung.
            </div>
          ) : (
            <div className="space-y-3">
              {pendingSummaries.map((sum) => {
                const draftText = summaryDrafts[sum.id] ?? sum.summaryText;
                return (
                  <div
                    key={sum.id}
                    className="p-3.5 rounded-lg bg-amber-50 border border-amber-200 space-y-3"
                  >
                    <div className="flex items-center justify-between text-xs text-amber-800 font-medium">
                      <span>Freigabe erforderlich · Entwurf #{sum.id}</span>
                      <span className="font-mono tabular-nums">
                        {sum.sourceTurnIds.length} Turns
                      </span>
                    </div>
                    <textarea
                      rows={3}
                      value={draftText}
                      onChange={(e) =>
                        setSummaryDrafts((p) => ({
                          ...p,
                          [sum.id]: e.target.value,
                        }))
                      }
                      className="w-full p-2.5 rounded bg-white border border-amber-300 text-xs text-slate-900"
                    />
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          onReviewSummary(sum.id, 'approved', draftText)
                        }
                        className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>In Frozen Core übernehmen</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onReviewSummary(sum.id, 'rejected')}
                        className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 hover:text-red-600 text-xs flex items-center gap-1 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                        <span>Verwerfen</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="pt-2 border-t border-slate-200 space-y-2">
            <h3 className="text-xs font-medium text-slate-700">
              Permanenter Frozen Core ({approvedSummaries.length})
            </h3>
            <div className="space-y-2 max-h-48 overflow-y-auto">
              {approvedSummaries.map((sum) => (
                <div
                  key={sum.id}
                  className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-800 space-y-1"
                >
                  <p>{sum.summaryText}</p>
                  <div className="text-slate-500 font-mono tabular-nums">
                    Turns: {sum.sourceTurnIds.join(', ')}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className="border border-slate-200 bg-white rounded-xl p-5 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 font-display">
              Aktives Sliding Window ({activeWindowTurns.length} /{' '}
              {defaultWindow})
            </h2>
            <p className="text-xs text-slate-500">
              Unkomprimierte aktuelle Dialoge im Meta-Prompt.
            </p>
          </div>

          <div className="space-y-2.5 max-h-[380px] overflow-y-auto">
            {activeWindowTurns.length === 0 ? (
              <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-500">
                Noch keine Gespräche protokolliert.
              </div>
            ) : (
              activeWindowTurns.map((turn) => (
                <div
                  key={turn.id}
                  className="p-3 rounded-lg bg-slate-50 border border-slate-200 space-y-1 text-xs"
                >
                  <div className="flex items-center justify-between text-slate-500 font-mono tabular-nums">
                    <span>
                      Turn #{turn.id} ·{' '}
                      {turn.moduleId
                        ? moduleNameMap.get(turn.moduleId) ?? 'Modul'
                        : 'Global'}
                    </span>
                    <span>
                      {turn.aiProvider}/{turn.aiModel}
                    </span>
                  </div>
                  <div className="text-slate-900 font-medium">
                    {turn.userPrompt}
                  </div>
                  <div className="text-slate-600">{turn.assistantSummary}</div>
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      <section className="border border-slate-200 bg-white rounded-xl p-5 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-slate-900 font-display">
            Master-System-Prompt
          </h2>
          <button
            type="button"
            onClick={async () => {
              await navigator.clipboard.writeText(systemPrompt);
              setCopiedPrompt(true);
              setTimeout(() => setCopiedPrompt(false), 2000);
            }}
            className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-1.5 cursor-pointer"
          >
            {copiedPrompt ? (
              <Check className="w-3.5 h-3.5 text-emerald-600" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
            <span>{copiedPrompt ? 'Kopiert' : 'Kopieren'}</span>
          </button>
        </div>

        <textarea
          rows={10}
          value={systemPrompt}
          onChange={(e) => setSystemPrompt(e.target.value)}
          className="w-full p-3 rounded-lg bg-slate-50 border border-slate-300 text-xs font-mono text-slate-800 leading-relaxed"
        />
      </section>
    </div>
  );
}
