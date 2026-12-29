import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Key, Plus, Check, Trash2, RefreshCw, AlertCircle, Shield, Globe, Cpu } from 'lucide-react';
import { api } from '../lib/api.ts';
import { MathDeleteConfirmModal } from './MathDeleteConfirmModal.tsx';

interface ApiKeySettingsProps {
  siteId?: number | null;
  getFreshToken: () => Promise<string | null>;
  onBack?: () => void;
}

interface ApiKeyItem {
  id: number;
  siteId: number | null;
  providerSlug: string;
  label: string;
  keyPreview: string;
  baseUrl: string;
  defaultModel: string;
  isDefault: boolean;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

const KNOWN_PROVIDERS = [
  { slug: 'gemini', name: 'Google Gemini', defaultModel: 'gemini-2.5-flash' },
  { slug: 'openai', name: 'OpenAI (GPT)', defaultModel: 'gpt-4o' },
  { slug: 'anthropic', name: 'Anthropic (Claude)', defaultModel: 'claude-3-5-sonnet-20241022' },
  { slug: 'openrouter', name: 'OpenRouter', defaultModel: 'anthropic/claude-3.5-sonnet' },
  { slug: 'custom', name: 'Benutzerdefiniert / Zukünftiger Anbieter', defaultModel: '' },
];

export function ApiKeySettings({ siteId, getFreshToken, onBack }: ApiKeySettingsProps) {
  const [keys, setKeys] = useState<ApiKeyItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Form state
  const [selectedProvider, setSelectedProvider] = useState('gemini');
  const [customSlug, setCustomSlug] = useState('');
  const [label, setLabel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [defaultModel, setDefaultModel] = useState('gemini-2.5-flash');
  const [isDefault, setIsDefault] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Testing state
  const [testingId, setTestingId] = useState<number | null>(null);
  const [testResults, setTestResults] = useState<Record<number, { success: boolean; message: string }>>({});
  const [pendingDeleteKey, setPendingDeleteKey] = useState<ApiKeyItem | null>(null);

  const getFreshTokenRef = useRef(getFreshToken);
  useEffect(() => {
    getFreshTokenRef.current = getFreshToken;
  }, [getFreshToken]);

  const requireToken = useCallback(async (): Promise<string> => {
    const tok = await getFreshTokenRef.current();
    if (!tok) {
      throw new Error('Sitzung abgelaufen. Bitte neu anmelden.');
    }
    return tok;
  }, []);

  const loadKeys = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const tok = await requireToken();
      const res = await api.listApiKeys(tok, siteId ?? undefined);
      setKeys(
        res.filter(
          (k) =>
            k.providerSlug !== 'stripe_secret' &&
            k.providerSlug !== 'stripe_webhook'
        )
      );
    } catch (err: any) {
      setError(err?.message || 'API-Keys konnten nicht geladen werden.');
    } finally {
      setLoading(false);
    }
  }, [requireToken, siteId]);

  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  const handleProviderChange = (slug: string) => {
    setSelectedProvider(slug);
    const found = KNOWN_PROVIDERS.find((p) => p.slug === slug);
    if (found && slug !== 'custom') {
      setDefaultModel(found.defaultModel);
      if (!label) setLabel(found.name);
    }
  };

  const handleCreateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const provider = selectedProvider === 'custom' ? customSlug.toLowerCase().trim() : selectedProvider;
    if (!provider || !apiKey.trim()) {
      setError('Provider-Slug und API-Key sind erforderlich.');
      return;
    }

    setSubmitting(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const tok = await requireToken();
      await api.createApiKey(tok, {
        siteId: siteId ?? undefined,
        providerSlug: provider,
        label: label.trim() || provider,
        apiKey: apiKey.trim(),
        baseUrl: baseUrl.trim(),
        defaultModel: defaultModel.trim(),
        isDefault,
        active: true,
      });
      setApiKey('');
      setLabel('');
      setBaseUrl('');
      setSuccessMsg('API-Key erfolgreich im Backend verschlüsselt hinterlegt.');
      await loadKeys();
    } catch (err: any) {
      setError(err?.message || 'Speichern fehlgeschlagen.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteConfirmed = async (id: number) => {
    try {
      const tok = await requireToken();
      await api.deleteApiKey(tok, id);
      setSuccessMsg('API-Key gelöscht.');
      await loadKeys();
    } catch (err: any) {
      setError(err?.message || 'Löschen fehlgeschlagen.');
      throw err;
    }
  };

  const handleToggleActive = async (item: ApiKeyItem) => {
    try {
      const tok = await requireToken();
      await api.updateApiKey(tok, item.id, { active: !item.active });
      await loadKeys();
    } catch (err: any) {
      setError(err?.message || 'Aktualisieren fehlgeschlagen.');
    }
  };

  const handleSetDefault = async (item: ApiKeyItem) => {
    try {
      const tok = await requireToken();
      await api.updateApiKey(tok, item.id, { isDefault: true });
      await loadKeys();
    } catch (err: any) {
      setError(err?.message || 'Standard setzen fehlgeschlagen.');
    }
  };

  const handleTestKey = async (id: number) => {
    setTestingId(id);
    setError(null);
    try {
      const tok = await requireToken();
      const res = await api.testApiKey(tok, id);
      setTestResults((prev) => ({ ...prev, [id]: res }));
    } catch (err: any) {
      setTestResults((prev) => ({ ...prev, [id]: { success: false, message: err?.message || 'Test fehlgeschlagen' } }));
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div className="max-w-4xl mx-auto p-6 space-y-6">
      <div className="flex items-center justify-between border-b border-slate-200 pb-4">
        <div>
          <h2 className="text-xl font-bold text-slate-900 flex items-center gap-2">
            <Key className="w-5 h-5 text-indigo-600" />
            <span>Zentrale KI-API-Key Verwaltung</span>
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Sichere AES-256-GCM Verschlüsselung im Backend. Keys werden niemals im Klartext an den Browser gesendet.
          </p>
        </div>
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            Zurück
          </button>
        )}
      </div>

      {error && (
        <div className="p-3 rounded-lg border border-red-200 bg-red-50 text-xs text-red-700 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 text-red-600" />
          <span>{error}</span>
        </div>
      )}

      {successMsg && (
        <div className="p-3 rounded-lg border border-emerald-200 bg-emerald-50 text-xs text-emerald-800 flex items-center gap-2">
          <Check className="w-4 h-4 shrink-0 text-emerald-600" />
          <span>{successMsg}</span>
        </div>
      )}

      {/* Existing Keys Table */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 bg-slate-50 font-medium text-xs text-slate-700 flex items-center justify-between">
          <span>Hinterlegte API-Keys im Backend ({keys.length})</span>
          <span className="text-[11px] text-slate-400 font-normal">Nur Super-Admins & Site-Owner</span>
        </div>
        {loading ? (
          <div className="p-8 text-center text-xs text-slate-400">Lade API-Keys...</div>
        ) : keys.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">
            Noch keine API-Keys im Backend hinterlegt. Das System greift auf Umgebungsvariablen (Env-Vars) zurück, sofern konfiguriert.
          </div>
        ) : (
          <div className="divide-y divide-slate-100 overflow-x-auto">
            {keys.map((k) => {
              const testRes = testResults[k.id];
              return (
                <div key={k.id} className="p-4 flex flex-wrap items-center justify-between gap-4 text-xs">
                  <div className="space-y-1 min-w-[240px]">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-slate-900">{k.label || k.providerSlug}</span>
                      <span className="px-2 py-0.5 rounded bg-slate-100 font-mono text-[10px] text-slate-600 uppercase">
                        {k.providerSlug}
                      </span>
                      {k.isDefault && (
                        <span className="px-2 py-0.5 rounded bg-indigo-50 border border-indigo-200 text-indigo-700 text-[10px] font-medium">
                          Standard
                        </span>
                      )}
                      {!k.active && (
                        <span className="px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[10px]">
                          Inaktiv
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-3 text-slate-500 font-mono">
                      <span>Vorschau: {k.keyPreview}</span>
                      {k.defaultModel && <span>Modell: {k.defaultModel}</span>}
                    </div>
                    {k.baseUrl && (
                      <div className="text-slate-400 text-[11px] truncate max-w-md">
                        Base-URL: {k.baseUrl}
                      </div>
                    )}
                    {testRes && (
                      <div className={`mt-1 font-medium ${testRes.success ? 'text-emerald-700' : 'text-red-600'}`}>
                        Test: {testRes.message}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleTestKey(k.id)}
                      disabled={testingId === k.id}
                      className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw className={`w-3 h-3 ${testingId === k.id ? 'animate-spin' : ''}`} />
                      <span>{testingId === k.id ? 'Teste...' : 'Verbindung testen'}</span>
                    </button>

                    {!k.isDefault && (
                      <button
                        type="button"
                        onClick={() => handleSetDefault(k)}
                        className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 cursor-pointer"
                      >
                        Als Standard
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => handleToggleActive(k)}
                      className={`px-2.5 py-1 rounded-lg border text-xs font-medium cursor-pointer ${
                        k.active
                          ? 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
                          : 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                      }`}
                    >
                      {k.active ? 'Deaktivieren' : 'Aktivieren'}
                    </button>

                    <button
                      type="button"
                      onClick={() => setPendingDeleteKey(k)}
                      className="p-1.5 rounded-lg border border-red-200 bg-white text-red-600 hover:bg-red-50 cursor-pointer"
                      title="Löschen"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Add New API Key Form */}
      <form onSubmit={handleCreateKey} className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 space-y-4">
        <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
          <Plus className="w-4 h-4 text-indigo-600" />
          <span>Neuen API-Key hinzufügen</span>
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Anbieter / Provider</label>
            <select
              value={selectedProvider}
              onChange={(e) => handleProviderChange(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
            >
              {KNOWN_PROVIDERS.map((p) => (
                <option key={p.slug} value={p.slug}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>

          {selectedProvider === 'custom' && (
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Freier Provider-Slug</label>
              <input
                type="text"
                value={customSlug}
                onChange={(e) => setCustomSlug(e.target.value)}
                placeholder="z. b. deepseek oder mistral"
                className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 font-mono"
                required
              />
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Anzeigename (Label)</label>
            <input
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="z. B. Haupt-Gemini Key"
              className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900"
            />
          </div>

          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-slate-700 mb-1">API-Key (Klartext — wird verschlüsselt gespeichert)</label>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="sk-... oder AIza..."
              className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 font-mono"
              required
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Standard-Modell (optional)</label>
            <input
              type="text"
              value={defaultModel}
              onChange={(e) => setDefaultModel(e.target.value)}
              placeholder="z. B. gemini-2.5-flash oder gpt-4o"
              className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 font-mono"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Base-URL (für eigene OpenAI-kompatible APIs)</label>
            <input
              type="url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://api.deepseek.com/v1"
              className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 font-mono"
            />
          </div>
        </div>

        <div className="flex items-center gap-3 pt-2">
          <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={isDefault}
              onChange={(e) => setIsDefault(e.target.checked)}
              className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
            />
            <span>Als Standard für diesen Anbieter verwenden</span>
          </label>
        </div>

        <div className="pt-3 border-t border-slate-100 flex justify-end">
          <button
            type="submit"
            disabled={submitting}
            className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-xs disabled:opacity-50 cursor-pointer flex items-center gap-2"
          >
            <Shield className="w-3.5 h-3.5" />
            <span>{submitting ? 'Verschlüssele & Speichere...' : 'API-Key sicher im Backend speichern'}</span>
          </button>
        </div>
      </form>

      <MathDeleteConfirmModal
        open={pendingDeleteKey !== null}
        entityType="API-Key"
        targetLabel={
          pendingDeleteKey
            ? `${pendingDeleteKey.label || pendingDeleteKey.providerSlug} (${pendingDeleteKey.keyPreview})`
            : ''
        }
        description="Der gespeicherte API-Key wird unwiderruflich aus dem Backend entfernt."
        onConfirm={async () => {
          if (!pendingDeleteKey) return;
          await handleDeleteConfirmed(pendingDeleteKey.id);
        }}
        onCancel={() => setPendingDeleteKey(null)}
      />
    </div>
  );
}
