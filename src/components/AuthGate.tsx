import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Receipt,
  ShieldCheck,
} from 'lucide-react';
import {
  fetchAuthConfig,
  registerWithSupabase,
  signInWithSupabase,
  type AuthConfigDto,
} from '../lib/supabaseAuth.ts';

type AuthTab = 'login' | 'register';

export function AuthGate() {
  const [tab, setTab] = useState<AuthTab>('login');
  const [config, setConfig] = useState<AuthConfigDto | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetchAuthConfig()
      .then((cfg) => {
        if (!active) return;
        setConfig(cfg);
        if (!cfg.hasUsers) {
          setTab('register');
        }
      })
      .catch(() => {
        // Default to login view if config endpoint is momentarily unreachable
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setError('Bitte E-Mail-Adresse und Passwort eingeben.');
      return;
    }

    if (tab === 'register') {
      if (password.length < 8) {
        setError('Das Passwort muss mindestens 8 Zeichen lang sein.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Die beiden Passwörter stimmen nicht überein.');
        return;
      }
    }

    setLoading(true);
    setError(null);
    setInfoMessage(null);
    try {
      if (tab === 'login') {
        await signInWithSupabase(trimmedEmail, password);
      } else {
        const result = await registerWithSupabase(trimmedEmail, password);
        if (result.needsEmailConfirmation) {
          setInfoMessage(
            'Konto erstellt. Bitte bestätige deine E-Mail-Adresse über den Link von Supabase und melde dich anschließend an.'
          );
          setTab('login');
          setPassword('');
          setConfirmPassword('');
        }
      }
    } catch (err: any) {
      setError(
        err?.message ||
          (tab === 'login'
            ? 'Anmeldung fehlgeschlagen.'
            : 'Registrierung fehlgeschlagen.')
      );
    } finally {
      setLoading(false);
    }
  };

  const providerLabel =
    config?.provider === 'supabase_gotrue'
      ? 'Supabase Auth'
      : 'Supabase PostgreSQL';

  return (
    <div className="min-h-screen bg-background text-foreground flex items-center justify-center p-4 sm:p-6">
      <div className="w-full max-w-md border border-border bg-card rounded-2xl p-6 sm:p-8">
        <div className="flex items-center gap-3.5 mb-6">
          <div className="w-11 h-11 rounded-xl bg-primary text-primary-foreground flex items-center justify-center shrink-0">
            <Receipt className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h1 className="text-xl font-extrabold tracking-tight text-foreground font-display">
              Buchhaltungs-Core
            </h1>
            <p className="text-xs text-muted-foreground mt-0.5">
              Modulare Buchhaltung · {providerLabel}
            </p>
          </div>
        </div>

        {/* Mode Tabs */}
        <div
          role="tablist"
          aria-label="Anmeldeart"
          className="grid grid-cols-2 p-1 rounded-xl bg-secondary border border-border mb-5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'login'}
            onClick={() => {
              setTab('login');
              setError(null);
              setInfoMessage(null);
            }}
            className={`py-2 px-3 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
              tab === 'login'
                ? 'bg-card text-foreground border border-border/80'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Anmelden
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'register'}
            onClick={() => {
              setTab('register');
              setError(null);
              setInfoMessage(null);
            }}
            className={`py-2 px-3 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
              tab === 'register'
                ? 'bg-card text-foreground border border-border/80'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Konto erstellen
          </button>
        </div>

        {config && !config.hasUsers && tab === 'register' && (
          <div className="mb-4 p-3 rounded-xl border border-primary/25 bg-primary-soft text-xs text-foreground leading-relaxed">
            Erster Start: Erstelle jetzt dein SuperAdmin-Konto mit deiner
            E-Mail-Adresse und einem Passwort (mind. 8 Zeichen).
          </div>
        )}

        {infoMessage && (
          <div
            role="status"
            className="mb-4 p-3 rounded-xl border border-primary/25 bg-primary-soft text-xs text-foreground flex items-start gap-2"
          >
            <CheckCircle2 className="w-4 h-4 text-primary shrink-0 mt-0.5" />
            <span>{infoMessage}</span>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mb-4 p-3 rounded-xl border border-destructive/30 bg-destructive/10 text-xs text-destructive"
          >
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="auth-email"
              className="block text-xs font-medium text-foreground"
            >
              E-Mail-Adresse
            </label>
            <input
              id="auth-email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setError(null);
              }}
              placeholder="name@beispiel.at"
              className="w-full px-3.5 py-2.5 rounded-xl border border-border bg-background text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:bg-card transition-colors"
            />
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="auth-password"
              className="block text-xs font-medium text-foreground"
            >
              Passwort
            </label>
            <div className="relative">
              <input
                id="auth-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete={
                  tab === 'login' ? 'current-password' : 'new-password'
                }
                required
                minLength={tab === 'register' ? 8 : 1}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setError(null);
                }}
                placeholder={
                  tab === 'register' ? 'Mindestens 8 Zeichen' : 'Dein Passwort'
                }
                className="w-full pl-3.5 pr-10 py-2.5 rounded-xl border border-border bg-background text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:bg-card transition-colors"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={
                  showPassword ? 'Passwort verbergen' : 'Passwort anzeigen'
                }
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-muted-foreground hover:text-foreground cursor-pointer"
              >
                {showPassword ? (
                  <EyeOff className="w-4 h-4" />
                ) : (
                  <Eye className="w-4 h-4" />
                )}
              </button>
            </div>
          </div>

          {tab === 'register' && (
            <div className="space-y-1.5">
              <label
                htmlFor="auth-password-confirm"
                className="block text-xs font-medium text-foreground"
              >
                Passwort bestätigen
              </label>
              <input
                id="auth-password-confirm"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                required
                minLength={8}
                value={confirmPassword}
                onChange={(e) => {
                  setConfirmPassword(e.target.value);
                  setError(null);
                }}
                placeholder="Passwort wiederholen"
                className="w-full px-3.5 py-2.5 rounded-xl border border-border bg-background text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:bg-card transition-colors"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-primary hover:bg-primary-hover disabled:opacity-60 text-primary-foreground font-semibold text-sm transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          >
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                <span>
                  {tab === 'login' ? 'Anmeldung läuft...' : 'Erstelle Konto...'}
                </span>
              </>
            ) : (
              <>
                <span>
                  {tab === 'login' ? 'Mit Supabase anmelden' : 'Konto erstellen'}
                </span>
                <ArrowRight className="w-4 h-4 shrink-0" />
              </>
            )}
          </button>
        </form>

        <div className="mt-6 pt-5 border-t border-border flex items-start gap-2.5 text-xs text-muted-foreground">
          <ShieldCheck className="w-4 h-4 text-primary shrink-0 mt-0.5" />
          <p className="leading-relaxed">
            Direkte Anmeldung über deine verbundene Supabase-Instanz — ohne
            Firebase-Weiterleitung, mit mandantenisoliertem Rollen- und
            Storno-Prinzip.
          </p>
        </div>
      </div>
    </div>
  );
}
