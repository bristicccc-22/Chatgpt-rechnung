import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  CreditCard,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
  Webhook,
} from 'lucide-react';
import { api, type StripeStatusDto } from '../lib/api.ts';

interface StripeSettingsProps {
  siteId?: number | null;
  siteName?: string;
  getFreshToken: () => Promise<string | null>;
  onBack?: () => void;
}

const STRIPE_WEBHOOK_EVENTS = [
  'checkout.session.completed',
  'payment_intent.processing',
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'invoice.paid',
  'invoice.payment_failed',
  'charge.dispute.created',
];

export function StripeSettings({
  siteId,
  siteName,
  getFreshToken,
  onBack,
}: StripeSettingsProps) {
  const [status, setStatus] = useState<StripeStatusDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [keyType, setKeyType] = useState<'stripe_secret' | 'stripe_webhook'>(
    'stripe_secret'
  );
  const [scope, setScope] = useState<'site' | 'global'>(
    siteId ? 'site' : 'global'
  );
  const [label, setLabel] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const [testingId, setTestingId] = useState<number | null>(null);
  const [testResults, setTestResults] = useState<
    Record<number, { success: boolean; message: string }>
  >({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);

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

  const origin =
    typeof window !== 'undefined' ? window.location.origin : '';
  const globalWebhookUrl = `${origin}/api/webhooks/stripe`;
  const siteWebhookUrl = siteId
    ? `${origin}/api/webhooks/stripe/${siteId}`
    : null;

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const tok = await requireToken();
      const res = await api.getStripeStatus(tok, siteId ?? undefined);
      setStatus(res);
    } catch (err: any) {
      setError(
        err?.message || 'Stripe-Einstellungen konnten nicht geladen werden.'
      );
    } finally {
      setLoading(false);
    }
  }, [requireToken, siteId]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleCopy = async (val: string) => {
    try {
      await navigator.clipboard.writeText(val);
      setCopiedUrl(val);
      setTimeout(() => {
        setCopiedUrl((prev) => (prev === val ? null : prev));
      }, 2000);
    } catch {
      setError('Kopieren in die Zwischenablage fehlgeschlagen.');
    }
  };

  const handleSaveKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = secretValue.trim();
    if (!trimmed) {
      setError('Bitte einen Stripe-Schlüssel eingeben.');
      return;
    }

    setSubmitting(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const tok = await requireToken();
      await api.createApiKey(tok, {
        siteId: scope === 'site' && siteId ? siteId : undefined,
        providerSlug: keyType,
        label:
          label.trim() ||
          (keyType === 'stripe_secret'
            ? 'Stripe Secret Key (SEPA)'
            : 'Stripe Webhook Secret'),
        apiKey: trimmed,
        isDefault: true,
        active: true,
      });
      setSecretValue('');
      setLabel('');
      setSuccessMsg(
        keyType === 'stripe_secret'
          ? 'Stripe Secret Key wurde verschlüsselt (AES-256-GCM) im Backend hinterlegt.'
          : 'Stripe Webhook-Secret wurde verschlüsselt (AES-256-GCM) im Backend hinterlegt.'
      );
      await loadStatus();
    } catch (err: any) {
      setError(err?.message || 'Speichern fehlgeschlagen.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleActive = async (
    item: StripeStatusDto['keys'][number]
  ) => {
    setError(null);
    try {
      const tok = await requireToken();
      await api.updateApiKey(tok, item.id, { active: !item.active });
      await loadStatus();
    } catch (err: any) {
      setError(err?.message || 'Status konnte nicht geändert werden.');
    }
  };

  const handleDelete = async (id: number) => {
    setError(null);
    setSuccessMsg(null);
    try {
      const tok = await requireToken();
      await api.deleteApiKey(tok, id);
      setConfirmDeleteId(null);
      setSuccessMsg('Stripe-Schlüssel unwiderruflich gelöscht.');
      await loadStatus();
    } catch (err: any) {
      setError(err?.message || 'Löschen fehlgeschlagen.');
    }
  };

  const handleTest = async (id: number) => {
    setTestingId(id);
    setError(null);
    try {
      const tok = await requireToken();
      const res = await api.testApiKey(tok, id);
      setTestResults((prev) => ({ ...prev, [id]: res }));
    } catch (err: any) {
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          success: false,
          message: err?.message || 'Verbindungstest fehlgeschlagen.',
        },
      }));
    } finally {
      setTestingId(null);
    }
  };

  const secretReady = Boolean(status?.hasDbSecret || status?.hasEnvSecret);
  const webhookReady = Boolean(status?.hasDbWebhook || status?.hasEnvWebhook);

  return (
    <div className="max-w-4xl mx-auto p-6 space-y-6">
      <div className="flex items-center justify-between border-b border-slate-200 pb-4">
        <div>
          <h2 className="text-xl font-bold text-slate-900 flex items-center gap-2">
            <CreditCard className="w-5 h-5 text-emerald-600" />
            <span>Zahlungen &amp; Stripe-Integration (SEPA)</span>
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            SEPA-Basislastschrift für Einmalzahlungen &amp; Abos in EUR.
            Schlüssel werden mit AES-256-GCM verschlüsselt und verlassen den
            Server niemals im Klartext.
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

      {/* Status Overview */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-1">
          <div className="text-[11px] font-medium text-slate-500">
            Stripe Secret Key (sk_...)
          </div>
          <div className="text-sm font-semibold text-slate-900">
            {loading
              ? 'Prüfe...'
              : secretReady
                ? status?.hasDbSecret
                  ? 'Aktiv (Backend-Tresor)'
                  : `Aktiv (Env · ${status?.envSecretMode ?? 'konfiguriert'})`
                : 'Nicht konfiguriert'}
          </div>
          <div className="text-[11px] text-slate-500">
            {status?.hasEnvSecret
              ? 'Env-Fallback STRIPE_SECRET_KEY vorhanden'
              : 'Optional auch per STRIPE_SECRET_KEY'}
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-1">
          <div className="text-[11px] font-medium text-slate-500">
            Webhook-Secret (whsec_...)
          </div>
          <div className="text-sm font-semibold text-slate-900">
            {loading
              ? 'Prüfe...'
              : webhookReady
                ? status?.hasDbWebhook
                  ? 'Aktiv (Backend-Tresor)'
                  : 'Aktiv (Env-Variable)'
                : 'Nicht konfiguriert'}
          </div>
          <div className="text-[11px] text-slate-500">
            Signaturprüfung auf unverändertem Raw-Body
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-1">
          <div className="text-[11px] font-medium text-slate-500">
            Verarbeitete Webhook-Events
          </div>
          <div className="text-sm font-semibold font-mono tabular-nums text-slate-900">
            {loading ? '—' : status?.recentWebhookCount ?? 0}
          </div>
          <div className="text-[11px] text-slate-500">
            Idempotent gespeichert in stripe_webhook_events
          </div>
        </div>
      </div>

      {/* Webhook Endpoints Box */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 space-y-3">
        <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
          <Webhook className="w-4 h-4 text-emerald-600" />
          <span>Stripe Webhook-Endpunkte</span>
        </div>
        <p className="text-xs text-slate-600">
          Trage eine dieser URLs im Stripe-Dashboard unter{' '}
          <span className="font-medium text-slate-800">
            Developers → Webhooks
          </span>{' '}
          ein und hinterlege das erzeugte Signing Secret (
          <code className="font-mono bg-slate-100 px-1 py-0.5 rounded">
            whsec_...
          </code>
          ) unten.
        </p>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg border border-slate-200 bg-slate-50 text-xs">
            <div className="min-w-0">
              <div className="text-[11px] text-slate-500">
                Globaler Webhook-Endpunkt (alle Websites)
              </div>
              <div className="font-mono text-slate-900 break-all">
                {globalWebhookUrl}
              </div>
            </div>
            <button
              type="button"
              onClick={() => handleCopy(globalWebhookUrl)}
              className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs font-medium text-slate-700 flex items-center gap-1.5 shrink-0 cursor-pointer"
            >
              {copiedUrl === globalWebhookUrl ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Kopiert</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>Kopieren</span>
                </>
              )}
            </button>
          </div>

          {siteWebhookUrl && (
            <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg border border-slate-200 bg-slate-50 text-xs">
              <div className="min-w-0">
                <div className="text-[11px] text-slate-500">
                  Mandanten-Endpunkt für „{siteName || `Website #${siteId}`}“
                </div>
                <div className="font-mono text-slate-900 break-all">
                  {siteWebhookUrl}
                </div>
              </div>
              <button
                type="button"
                onClick={() => handleCopy(siteWebhookUrl)}
                className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs font-medium text-slate-700 flex items-center gap-1.5 shrink-0 cursor-pointer"
              >
                {copiedUrl === siteWebhookUrl ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                    <span>Kopiert</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>Kopieren</span>
                  </>
                )}
              </button>
            </div>
          )}
        </div>

        <div className="pt-1 text-[11px] text-slate-500">
          <span className="font-medium text-slate-700">
            Zu abonnierende SEPA-Events:
          </span>{' '}
          <span className="font-mono">
            {STRIPE_WEBHOOK_EVENTS.join(', ')}
          </span>
        </div>
      </div>

      {/* Stored Encrypted Stripe Keys */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 bg-slate-50 font-medium text-xs text-slate-700 flex items-center justify-between">
          <span>
            Verschlüsselte Stripe-Schlüssel ({status?.keys.length ?? 0})
          </span>
          <span className="text-[11px] text-slate-400 font-normal">
            Strikt nur Site-Owner &amp; super_admin
          </span>
        </div>

        {loading ? (
          <div className="p-8 text-center text-xs text-slate-400">
            Lade Stripe-Konfiguration...
          </div>
        ) : !status || status.keys.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">
            Noch keine Stripe-Schlüssel im Backend gespeichert. Falls{' '}
            <code className="font-mono">STRIPE_SECRET_KEY</code> /{' '}
            <code className="font-mono">STRIPE_WEBHOOK_SECRET</code> als
            Server-Umgebungsvariablen gesetzt sind, werden diese automatisch
            verwendet.
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {status.keys.map((k) => {
              const testRes = testResults[k.id];
              const isSecret = k.providerSlug === 'stripe_secret';
              return (
                <div
                  key={k.id}
                  className="p-4 flex flex-wrap items-center justify-between gap-4 text-xs"
                >
                  <div className="space-y-1 min-w-[240px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-slate-900">
                        {k.label ||
                          (isSecret ? 'Stripe Secret Key' : 'Webhook Secret')}
                      </span>
                      <span className="px-2 py-0.5 rounded bg-slate-100 font-mono text-[10px] text-slate-600">
                        {k.providerSlug}
                      </span>
                      <span className="px-2 py-0.5 rounded bg-slate-100 text-[10px] text-slate-600">
                        {k.siteId ? `Website #${k.siteId}` : 'Global (Owner)'}
                      </span>
                      {!k.active && (
                        <span className="px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[10px]">
                          Inaktiv
                        </span>
                      )}
                    </div>
                    <div className="text-slate-500 font-mono">
                      Vorschau: {k.keyPreview}
                    </div>
                    {testRes && (
                      <div
                        className={`mt-1 font-medium ${
                          testRes.success ? 'text-emerald-700' : 'text-red-600'
                        }`}
                      >
                        Test: {testRes.message}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleTest(k.id)}
                      disabled={testingId === k.id}
                      className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${
                          testingId === k.id ? 'animate-spin' : ''
                        }`}
                      />
                      <span>
                        {testingId === k.id
                          ? 'Teste...'
                          : isSecret
                            ? 'Verbindung testen'
                            : 'Format prüfen'}
                      </span>
                    </button>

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

                    {confirmDeleteId === k.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleDelete(k.id)}
                          className="px-2 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white text-[11px] font-medium cursor-pointer"
                        >
                          Löschen bestätigen
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="px-2 py-1 rounded-lg border border-slate-200 bg-white text-slate-600 text-[11px] cursor-pointer"
                        >
                          Abbruch
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(k.id)}
                        className="p-1.5 rounded-lg border border-red-200 bg-white text-red-600 hover:bg-red-50 cursor-pointer"
                        title="Schlüssel löschen"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Add New Stripe Key Form */}
      <form
        onSubmit={handleSaveKey}
        className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 space-y-4"
      >
        <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
          <Plus className="w-4 h-4 text-emerald-600" />
          <span>Stripe-Schlüssel verschlüsselt hinterlegen</span>
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Schlüssel-Typ
            </label>
            <select
              value={keyType}
              onChange={(e) =>
                setKeyType(
                  e.target.value as 'stripe_secret' | 'stripe_webhook'
                )
              }
              className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
            >
              <option value="stripe_secret">
                Stripe Secret Key (sk_test_... / sk_live_...)
              </option>
              <option value="stripe_webhook">
                Stripe Webhook Signing Secret (whsec_...)
              </option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Gültigkeitsbereich
            </label>
            <select
              value={scope}
              onChange={(e) => setScope(e.target.value as 'site' | 'global')}
              className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
            >
              {siteId && (
                <option value="site">
                  Nur für aktive Website ({siteName || `#${siteId}`})
                </option>
              )}
              <option value="global">Global (Standard für alle eigenen Websites)</option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Bezeichnung (optional)
            </label>
            <input
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={
                keyType === 'stripe_secret'
                  ? 'z. B. Stripe Live SEPA'
                  : 'z. B. Webhook Live'
              }
              className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Schlüssel (wird AES-256-GCM verschlüsselt)
            </label>
            <input
              type="password"
              value={secretValue}
              onChange={(e) => setSecretValue(e.target.value)}
              placeholder={
                keyType === 'stripe_secret'
                  ? 'sk_test_... oder sk_live_...'
                  : 'whsec_...'
              }
              className="w-full px-3 py-2 rounded-lg border border-slate-300 text-xs text-slate-900 font-mono"
              required
            />
          </div>
        </div>

        <div className="pt-3 border-t border-slate-100 flex justify-end">
          <button
            type="submit"
            disabled={submitting}
            className="px-4 py-2 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white font-medium text-xs disabled:opacity-50 cursor-pointer flex items-center gap-2"
          >
            <Shield className="w-3.5 h-3.5" />
            <span>
              {submitting
                ? 'Verschlüssele & Speichere...'
                : 'Stripe-Schlüssel sicher speichern'}
            </span>
          </button>
        </div>
      </form>
    </div>
  );
}
