import { useEffect, useState } from 'react';
import { ExternalLink, Image as ImageIcon, Mail, Upload, X } from 'lucide-react';
import type { CollectionFieldSchema } from '../db/schema.ts';
import type { CollectionDto, RecordDto } from '../lib/api.ts';
import { getCurrentAuthToken } from '../lib/supabaseAuth.ts';
import {
  formatCurrencyEuro,
  getRefOptions,
  isInternalSiteAssetUrl,
  isSafeHttpUrl,
  isSafeImageSrc,
  resolveRefDisplayValue,
} from '../lib/tableUtils.ts';
import { RefRecordSelect } from './RefRecordSelect.tsx';

const MAX_AUTH_IMAGE_CACHE_ENTRIES = 200;
const authImageCache = new Map<string, string>();
const authImagePending = new Map<string, Promise<string | null>>();
let authImageCacheEpoch = 0;

export function clearAuthImageCache(): void {
  authImageCacheEpoch += 1;
  for (const objectUrl of authImageCache.values()) {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // Ignore already-revoked object URLs
    }
  }
  authImageCache.clear();
  authImagePending.clear();
}

function setAuthImageCacheEntry(src: string, objectUrl: string): void {
  if (!authImageCache.has(src) && authImageCache.size >= MAX_AUTH_IMAGE_CACHE_ENTRIES) {
    const oldestKey = authImageCache.keys().next().value;
    if (oldestKey !== undefined) {
      const oldestUrl = authImageCache.get(oldestKey);
      authImageCache.delete(oldestKey);
      if (oldestUrl) {
        try {
          URL.revokeObjectURL(oldestUrl);
        } catch {
          // Ignore revoke errors
        }
      }
    }
  }
  authImageCache.set(src, objectUrl);
}

async function loadAuthenticatedAssetBlobUrl(src: string): Promise<string | null> {
  if (!isInternalSiteAssetUrl(src)) {
    return isSafeHttpUrl(src);
  }
  const cached = authImageCache.get(src);
  if (cached) return cached;

  const existingPromise = authImagePending.get(src);
  if (existingPromise) return existingPromise;

  const epochAtStart = authImageCacheEpoch;
  const promise = (async () => {
    try {
      const token = getCurrentAuthToken();
      if (!token || epochAtStart !== authImageCacheEpoch) return null;
      const res = await fetch(src, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (!res.ok || epochAtStart !== authImageCacheEpoch) return null;
      const blob = await res.blob();
      if (epochAtStart !== authImageCacheEpoch) return null;
      const objUrl = URL.createObjectURL(blob);
      if (epochAtStart !== authImageCacheEpoch) {
        try {
          URL.revokeObjectURL(objUrl);
        } catch {
          // ignore
        }
        return null;
      }
      setAuthImageCacheEntry(src, objUrl);
      return objUrl;
    } catch {
      return null;
    } finally {
      if (epochAtStart === authImageCacheEpoch) {
        authImagePending.delete(src);
      }
    }
  })();

  authImagePending.set(src, promise);
  return promise;
}

export function useAuthImageSrc(rawSrc: string): {
  resolvedSrc: string | null;
  loading: boolean;
  failed: boolean;
} {
  const trimmed = rawSrc.trim();
  const isInternal = isInternalSiteAssetUrl(trimmed);
  const safeExternal = isSafeHttpUrl(trimmed);

  const [resolvedSrc, setResolvedSrc] = useState<string | null>(() => {
    if (!trimmed) return null;
    if (isInternal) return authImageCache.get(trimmed) ?? null;
    return safeExternal;
  });
  const [loading, setLoading] = useState<boolean>(() => {
    if (!trimmed || !isInternal) return false;
    return !authImageCache.has(trimmed);
  });
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setFailed(false);

    if (!trimmed) {
      setResolvedSrc(null);
      setLoading(false);
      return;
    }

    if (!isInternal) {
      setResolvedSrc(safeExternal);
      setLoading(false);
      if (!safeExternal) setFailed(true);
      return;
    }

    const cached = authImageCache.get(trimmed);
    if (cached) {
      setResolvedSrc(cached);
      setLoading(false);
      return;
    }

    setLoading(true);
    loadAuthenticatedAssetBlobUrl(trimmed).then((url) => {
      if (!active) return;
      setLoading(false);
      if (url) {
        setResolvedSrc(url);
        setFailed(false);
      } else {
        setResolvedSrc(null);
        setFailed(true);
      }
    });

    return () => {
      active = false;
    };
  }, [trimmed, isInternal, safeExternal]);

  return { resolvedSrc, loading, failed };
}

export function AuthImage({
  src,
  alt,
  className,
}: {
  src: string;
  alt: string;
  className?: string;
}) {
  const { resolvedSrc, loading, failed } = useAuthImageSrc(src);

  if (loading) {
    return (
      <div
        className={`flex items-center justify-center bg-slate-100 text-[10px] text-slate-400 ${className ?? ''}`}
      >
        Lade...
      </div>
    );
  }

  if (failed || !resolvedSrc) {
    return (
      <div
        className={`flex items-center justify-center bg-slate-100 text-[10px] text-slate-400 ${className ?? ''}`}
      >
        <ImageIcon className="w-3.5 h-3.5" />
      </div>
    );
  }

  return <img src={resolvedSrc} alt={alt} className={className} />;
}

interface RecordFieldInputProps {
  field: CollectionFieldSchema;
  value: string;
  onChange: (nextValue: string) => void;
  collections: CollectionDto[];
  allRecords: RecordDto[];
  onUploadImage: (file: File) => Promise<string>;
  variant?: 'canvas' | 'studio';
  siteId?: number;
  getToken?: () => Promise<string | null>;
}

export function RecordFieldInput({
  field,
  value,
  onChange,
  collections,
  allRecords,
  onUploadImage,
  variant = 'canvas',
  siteId,
  getToken,
}: RecordFieldInputProps) {
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const inputBase =
    variant === 'studio'
      ? 'w-full px-3 py-1.5 rounded-lg bg-slate-50 border border-[var(--fc-border,theme(colors.slate.300))] text-xs text-slate-900 focus:outline-none focus:border-slate-500'
      : 'w-full px-3 py-1.5 rounded-[var(--fc-radius,0.5rem)] bg-[var(--fc-surface,#ffffff)] border border-[var(--fc-border,#CBD5E1)] text-xs text-[var(--fc-text,#0F172A)] focus:outline-none focus:border-[var(--fc-primary,#0F172A)]';

  if (field.refCollection) {
    const targetCol = collections.find((c) => c.name === field.refCollection);
    if (targetCol && siteId && getToken) {
      return (
        <RefRecordSelect
          siteId={siteId}
          collectionId={targetCol.id}
          labelField={field.refLabelField}
          value={value}
          onChange={onChange}
          initialRecords={allRecords}
          getToken={getToken}
          required={field.required}
          placeholder="Bitte wählen..."
          variant={variant}
        />
      );
    }
    const refOptions = getRefOptions(field, collections, allRecords);
    const hasMissingCurrent =
      value !== '' && !refOptions.some((opt) => String(opt.id) === String(value));
    return (
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={inputBase}
        required={field.required}
      >
        <option value="">Bitte wählen...</option>
        {refOptions.map((opt) => (
          <option key={opt.id} value={String(opt.id)}>
            {opt.label}
          </option>
        ))}
        {hasMissingCurrent && <option value={value}>#{value}</option>}
      </select>
    );
  }

  if (field.type === 'select') {
    const options = Array.isArray(field.options) ? field.options : [];
    const hasCustomValue =
      value !== '' && !options.includes(value);
    return (
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={inputBase}
        required={field.required}
      >
        {(!field.required || value === '') && (
          <option value="">Bitte wählen...</option>
        )}
        {options.map((opt) => (
          <option key={opt} value={opt}>
            {opt}
          </option>
        ))}
        {hasCustomValue && <option value={value}>{value}</option>}
      </select>
    );
  }

  if (field.type === 'boolean') {
    return (
      <select
        value={value || 'false'}
        onChange={(e) => onChange(e.target.value)}
        className={inputBase}
      >
        <option value="true">Ja</option>
        <option value="false">Nein</option>
      </select>
    );
  }

  if (field.type === 'textarea') {
    return (
      <textarea
        rows={3}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={field.name}
        className={`${inputBase} resize-y min-h-[72px]`}
        required={field.required}
      />
    );
  }

  if (field.type === 'json') {
    let jsonSyntaxError = false;
    if (value.trim() !== '') {
      try {
        JSON.parse(value.trim());
      } catch {
        jsonSyntaxError = true;
      }
    }
    return (
      <div className="space-y-1">
        <textarea
          rows={4}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder='{"key": "wert"}'
          spellCheck={false}
          className={`${inputBase} font-mono text-[11px] resize-y min-h-[84px] ${
            jsonSyntaxError ? 'border-red-400 focus:border-red-500' : ''
          }`}
          required={field.required}
        />
        {jsonSyntaxError && (
          <div className="text-[11px] text-red-600">
            Ungültiges JSON-Format (z. B. {`{"key": "wert"}`}).
          </div>
        )}
      </div>
    );
  }

  if (field.type === 'currency') {
    return (
      <div className="relative">
        <input
          type="number"
          step="0.01"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="0.00"
          className={`${inputBase} pr-7 font-mono tabular-nums`}
          required={field.required}
        />
        <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-[var(--fc-muted,#64748B)] pointer-events-none">
          €
        </span>
      </div>
    );
  }

  if (field.type === 'image') {
    const hasSafeImg = value.trim() !== '' && isSafeImageSrc(value);
    return (
      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5">
          <input
            type="text"
            value={value}
            onChange={(e) => {
              setUploadError(null);
              onChange(e.target.value);
            }}
            placeholder="https://... oder Bild hochladen"
            className={`${inputBase} flex-1 min-w-0`}
            required={field.required}
          />
          <label className="px-2.5 py-1.5 rounded-[var(--fc-radius,0.5rem)] border border-[var(--fc-border,#CBD5E1)] bg-[var(--fc-surface,#ffffff)] hover:bg-slate-50 text-xs text-[var(--fc-text,#0F172A)] flex items-center gap-1 cursor-pointer shrink-0">
            <Upload className="w-3.5 h-3.5" />
            <span>{uploading ? '...' : 'Upload'}</span>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              disabled={uploading}
              className="hidden"
              onChange={async (e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (!file) return;
                if (file.size > 2 * 1024 * 1024) {
                  setUploadError('Maximale Bildgröße: 2 MB.');
                  return;
                }
                setUploading(true);
                setUploadError(null);
                try {
                  const uploadedUrl = await onUploadImage(file);
                  onChange(uploadedUrl);
                } catch (err: any) {
                  setUploadError(
                    err?.message || 'Bild-Upload fehlgeschlagen.'
                  );
                } finally {
                  setUploading(false);
                }
              }}
            />
          </label>
        </div>

        {uploadError && (
          <div className="text-[11px] text-red-600">{uploadError}</div>
        )}

        {hasSafeImg && (
          <div className="flex items-center gap-2 p-1.5 rounded-[var(--fc-radius,0.5rem)] border border-[var(--fc-border,#CBD5E1)] bg-slate-50">
            <AuthImage
              src={value}
              alt={field.name}
              className="w-12 h-12 object-cover rounded border border-[var(--fc-border,#CBD5E1)] shrink-0"
            />
            <span className="text-[11px] text-[var(--fc-muted,#64748B)] truncate flex-1 font-mono">
              {value}
            </span>
            <button
              type="button"
              onClick={() => onChange('')}
              className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
              title="Bild entfernen"
              aria-label="Bild entfernen"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>
    );
  }

  const inputType =
    field.type === 'number'
      ? 'number'
      : field.type === 'date'
        ? 'date'
        : field.type === 'url'
          ? 'url'
          : field.type === 'email'
            ? 'email'
            : 'text';

  return (
    <input
      type={inputType}
      step={field.type === 'number' ? 'any' : undefined}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={
        field.type === 'url'
          ? 'https://...'
          : field.type === 'email'
            ? 'name@domain.de'
            : field.name
      }
      className={inputBase}
      required={field.required}
    />
  );
}

interface RecordCellValueProps {
  field: CollectionFieldSchema;
  rawVal: unknown;
  collections: CollectionDto[];
  allRecords: RecordDto[];
  onOpenImage: (src: string, label: string) => void;
}

export function RecordCellValue({
  field,
  rawVal,
  collections,
  allRecords,
  onOpenImage,
}: RecordCellValueProps) {
  if (rawVal === null || rawVal === undefined || rawVal === '') {
    return <span className="text-[var(--fc-muted,#64748B)]">—</span>;
  }

  if (field.refCollection) {
    return (
      <span>
        {resolveRefDisplayValue(field, rawVal, collections, allRecords)}
      </span>
    );
  }

  if (field.type === 'currency') {
    return (
      <span className="font-mono tabular-nums whitespace-nowrap">
        {formatCurrencyEuro(rawVal)}
      </span>
    );
  }

  if (field.type === 'textarea') {
    const full = String(rawVal);
    const preview = full.length > 80 ? `${full.slice(0, 77)}...` : full;
    return (
      <span title={full} className="block max-w-[260px] truncate">
        {preview}
      </span>
    );
  }

  if (field.type === 'url') {
    const rawStr = String(rawVal).trim();
    const safeUrl = isSafeHttpUrl(rawStr);
    if (!safeUrl) {
      return <span className="text-[var(--fc-muted,#64748B)]">{rawStr}</span>;
    }
    const label = rawStr.replace(/^https?:\/\//i, '');
    return (
      <a
        href={safeUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 text-sky-700 hover:text-sky-900 underline underline-offset-2 max-w-[220px]"
        title={safeUrl}
      >
        <span className="truncate">{label}</span>
        <ExternalLink className="w-3 h-3 shrink-0" />
      </a>
    );
  }

  if (field.type === 'email') {
    const emailStr = String(rawVal).trim();
    const isSafeEmail = /^[^\s<>"]+@[^\s<>"]+\.[^\s<>"]+$/.test(emailStr);
    if (!isSafeEmail) {
      return <span>{emailStr}</span>;
    }
    return (
      <a
        href={`mailto:${emailStr}`}
        className="inline-flex items-center gap-1 text-sky-700 hover:text-sky-900 underline underline-offset-2 max-w-[220px]"
        title={emailStr}
      >
        <Mail className="w-3 h-3 shrink-0" />
        <span className="truncate">{emailStr}</span>
      </a>
    );
  }

  if (field.type === 'image') {
    const srcStr = String(rawVal).trim();
    if (!isSafeImageSrc(srcStr)) {
      return <span className="text-[var(--fc-muted,#64748B)]">—</span>;
    }
    return (
      <button
        type="button"
        onClick={() => onOpenImage(srcStr, field.name)}
        className="group relative inline-flex items-center justify-center rounded border border-[var(--fc-border,#CBD5E1)] bg-white overflow-hidden hover:opacity-90 cursor-pointer"
        title="Bild vergrößern"
        aria-label={`${field.name} vergrößern`}
      >
        <AuthImage
          src={srcStr}
          alt={field.name}
          className="w-10 h-10 object-cover"
        />
      </button>
    );
  }

  return (
    <span>
      {resolveRefDisplayValue(field, rawVal, collections, allRecords)}
    </span>
  );
}

export function ImageLightboxModal({
  image,
  onClose,
}: {
  image: { src: string; label: string } | null;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!image) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [image, onClose]);

  if (!image) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/80 flex items-center justify-center p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`Bildvorschau ${image.label}`}
    >
      <div
        className="relative max-w-4xl max-h-[90vh] bg-[var(--fc-surface,#ffffff)] border border-[var(--fc-border,#CBD5E1)] rounded-[var(--fc-radius,0.75rem)] overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-2.5 border-b border-[var(--fc-border,#CBD5E1)] flex items-center justify-between gap-4 bg-slate-50">
          <span className="text-xs font-medium text-slate-800 truncate">
            {image.label}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-slate-200 text-slate-600 cursor-pointer"
            aria-label="Großansicht schließen"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-4 overflow-auto flex items-center justify-center bg-slate-900">
          <AuthImage
            src={image.src}
            alt={image.label}
            className="max-w-full max-h-[75vh] object-contain rounded border border-slate-700"
          />
        </div>
      </div>
    </div>
  );
}
