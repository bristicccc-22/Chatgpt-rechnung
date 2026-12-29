import { useEffect, useRef, useState } from 'react';
import { Trash2, X } from 'lucide-react';

export interface MathDeleteConfirmModalProps {
  open: boolean;
  entityType: string;
  targetLabel: string;
  description?: string;
  confirmLabel?: string;
  onConfirm: () => Promise<void> | void;
  onCancel: () => void;
}

function generateChallenge(): { a: number; b: number } {
  // Random integers between 2 and 15 inclusive
  const a = Math.floor(Math.random() * 14) + 2;
  const b = Math.floor(Math.random() * 14) + 2;
  return { a, b };
}

export function formatRecordDeleteLabel(
  record: { id: number; dataJson: Record<string, unknown> },
  schemaFields?: Array<{ name: string; type: string }>
): string {
  const data = record.dataJson ?? {};
  const preferredKeys = [
    'title',
    'name',
    'firma',
    'company',
    'kunde',
    'customer',
    'projekt',
    'bezeichnung',
    'label',
    'email',
  ];
  for (const key of preferredKeys) {
    const val = data[key];
    if (typeof val === 'string' && val.trim()) {
      return `#${record.id} – ${val.trim().slice(0, 80)}`;
    }
  }
  if (Array.isArray(schemaFields)) {
    for (const f of schemaFields) {
      if (f.type === 'text' || f.type === 'email' || f.type === 'select') {
        const val = data[f.name];
        if (typeof val === 'string' && val.trim()) {
          return `#${record.id} – ${val.trim().slice(0, 80)}`;
        }
      }
    }
  }
  for (const val of Object.values(data)) {
    if (typeof val === 'string' && val.trim() && !val.startsWith('data:')) {
      return `#${record.id} – ${val.trim().slice(0, 80)}`;
    }
  }
  return `Datensatz #${record.id}`;
}

export function MathDeleteConfirmModal({
  open,
  entityType,
  targetLabel,
  description,
  confirmLabel = 'Endgültig löschen',
  onConfirm,
  onCancel,
}: MathDeleteConfirmModalProps) {
  const [challenge, setChallenge] = useState<{ a: number; b: number }>(
    generateChallenge
  );
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setAnswer('');
      setBusy(false);
      setError(null);
      return;
    }
    setChallenge(generateChallenge());
    setAnswer('');
    setBusy(false);
    setError(null);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [open, entityType, targetLabel]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, busy, onCancel]);

  if (!open) return null;

  const expected = challenge.a + challenge.b;
  const trimmed = answer.trim();
  const isValid = /^\d+$/.test(trimmed) && Number(trimmed) === expected;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isValid || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onCancel();
    } catch (err: any) {
      setError(err?.message || 'Löschen fehlgeschlagen.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="math-delete-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onCancel();
        }
      }}
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md rounded-xl border border-[var(--fc-border,#E2E8F0)] bg-[var(--fc-surface,#FFFFFF)] text-[var(--fc-text,#0F172A)] shadow-xl overflow-hidden flex flex-col"
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-[var(--fc-border,#E2E8F0)] bg-[var(--fc-bg,#F8FAFC)] flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-8 h-8 rounded-lg border border-red-200 bg-red-50 text-red-600 flex items-center justify-center shrink-0 mt-0.5">
              <Trash2 className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2
                id="math-delete-modal-title"
                className="text-sm font-semibold text-[var(--fc-text,#0F172A)] font-display"
              >
                {entityType} löschen
              </h2>
              <p className="text-xs text-[var(--fc-muted,#64748B)] mt-0.5">
                Bitte bestätige den Löschvorgang mit der Rechenaufgabe.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-800 hover:bg-slate-200/60 disabled:opacity-40 cursor-pointer shrink-0"
            aria-label="Dialog schließen"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 text-xs">
          <div className="p-3.5 rounded-lg border border-red-200/80 bg-red-50/60 space-y-1">
            <div className="text-[11px] font-medium uppercase tracking-wide text-red-700">
              Wird gelöscht ({entityType})
            </div>
            <div className="text-sm font-semibold text-red-950 break-words">
              {targetLabel}
            </div>
            {description && (
              <p className="text-[11px] text-red-800/90 leading-relaxed pt-0.5">
                {description}
              </p>
            )}
          </div>

          <div className="p-3.5 rounded-lg border border-[var(--fc-border,#E2E8F0)] bg-[var(--fc-bg,#F8FAFC)] space-y-2.5">
            <label
              htmlFor="math-delete-answer-input"
              className="block text-xs font-medium text-[var(--fc-text,#0F172A)]"
            >
              Sicherheitsabfrage: Was ist{' '}
              <span className="font-mono font-semibold tabular-nums px-1.5 py-0.5 rounded bg-[var(--fc-surface,#FFFFFF)] border border-[var(--fc-border,#E2E8F0)]">
                {challenge.a} + {challenge.b}
              </span>
              ?
            </label>
            <input
              ref={inputRef}
              id="math-delete-answer-input"
              type="number"
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="off"
              autoFocus
              value={answer}
              onChange={(e) => {
                setAnswer(e.target.value);
                if (error) setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isValid) {
                  e.preventDefault();
                }
              }}
              placeholder="Ergebnis eingeben"
              className="w-full px-3 py-2 rounded-lg border border-[var(--fc-border,#CBD5E1)] bg-[var(--fc-surface,#FFFFFF)] text-sm font-mono tabular-nums text-[var(--fc-text,#0F172A)] focus:outline-none focus:border-red-500"
            />
          </div>

          {error && (
            <div className="p-2.5 rounded-lg border border-red-200 bg-red-50 text-red-700 text-xs">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-[var(--fc-border,#E2E8F0)] bg-[var(--fc-bg,#F8FAFC)] flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="px-3.5 py-2 rounded-lg border border-[var(--fc-border,#CBD5E1)] bg-[var(--fc-surface,#FFFFFF)] hover:bg-slate-100 disabled:opacity-45 text-xs font-medium text-slate-700 cursor-pointer"
          >
            Abbrechen
          </button>
          <button
            type="submit"
            disabled={!isValid || busy}
            className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-opacity"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>{busy ? 'Lösche...' : confirmLabel}</span>
          </button>
        </div>
      </form>
    </div>
  );
}
