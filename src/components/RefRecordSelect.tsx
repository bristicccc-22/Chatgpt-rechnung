import { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Search } from 'lucide-react';
import { api, type RecordDto } from '../lib/api.ts';

export interface RefRecordSelectProps {
  siteId?: number;
  collectionId?: number;
  labelField?: string;
  value: string;
  onChange: (nextVal: string) => void;
  initialRecords: RecordDto[];
  getToken?: () => Promise<string | null>;
  required?: boolean;
  placeholder?: string;
  searchPlaceholder?: string;
  variant?: 'canvas' | 'studio' | 'amber';
}

function deriveOptionLabel(record: RecordDto, labelField?: string): string {
  const data = record.dataJson ?? {};
  const candidates = [
    labelField ? data[labelField] : undefined,
    data.firma,
    data.company,
    data.name,
    data.title,
    data.titel,
    data.vorname,
    data.email,
    data.rechnungsnummer,
  ];
  for (const cand of candidates) {
    if (cand !== undefined && cand !== null && String(cand).trim() !== '') {
      return `#${record.id} — ${String(cand).trim()}`;
    }
  }
  return `#${record.id}`;
}

export function RefRecordSelect({
  siteId,
  collectionId,
  labelField,
  value,
  onChange,
  initialRecords,
  getToken,
  required = false,
  placeholder = 'Bitte wählen...',
  searchPlaceholder = 'Suchen (Name, Firma oder #ID)...',
  variant = 'canvas',
}: RefRecordSelectProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [remoteRecords, setRemoteRecords] = useState<RecordDto[]>([]);
  const [resolvedSelected, setResolvedSelected] = useState<RecordDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [remoteTotal, setRemoteTotal] = useState<number | null>(null);

  const getTokenRef = useRef(getToken);
  useEffect(() => {
    getTokenRef.current = getToken;
  }, [getToken]);

  const localCollectionRecords = useMemo(() => {
    if (!collectionId) return [];
    return initialRecords.filter((r) => r.collectionId === collectionId);
  }, [initialRecords, collectionId]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchQuery.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  // Async debounced server-side search via GET /api/sites/:siteId/collections/:collectionId/records
  useEffect(() => {
    if (!siteId || !collectionId || !getTokenRef.current) {
      setRemoteRecords([]);
      return;
    }

    const controller = new AbortController();
    let active = true;

    (async () => {
      setLoading(true);
      try {
        const tok = await getTokenRef.current?.();
        if (!tok || !active || controller.signal.aborted) return;
        const cleanSearch = debouncedQuery.startsWith('#')
          ? debouncedQuery.slice(1).trim()
          : debouncedQuery;
        const res = await api.listCollectionRecordsPaginated(
          tok,
          siteId,
          collectionId,
          {
            page: 1,
            limit: 50,
            search: cleanSearch || undefined,
          },
          controller.signal
        );
        if (!active || controller.signal.aborted) return;
        setRemoteRecords(res.items);
        setRemoteTotal(res.total);
      } catch {
        // Ignore aborted requests or fallback cleanly to localCollectionRecords
      } finally {
        if (active && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [siteId, collectionId, debouncedQuery]);

  // If the currently selected record ID is beyond the first 50 loaded rows, resolve its label asynchronously
  useEffect(() => {
    const trimmedVal = String(value ?? '').trim();
    if (!trimmedVal || !siteId || !collectionId || !getTokenRef.current) {
      setResolvedSelected(null);
      return;
    }
    const alreadyKnown =
      localCollectionRecords.find((r) => String(r.id) === trimmedVal) ??
      remoteRecords.find((r) => String(r.id) === trimmedVal);
    if (alreadyKnown) {
      setResolvedSelected(alreadyKnown);
      return;
    }

    const controller = new AbortController();
    let active = true;
    (async () => {
      try {
        const tok = await getTokenRef.current?.();
        if (!tok || !active || controller.signal.aborted) return;
        const res = await api.listCollectionRecordsPaginated(
          tok,
          siteId,
          collectionId,
          {
            page: 1,
            limit: 25,
            search: trimmedVal,
          },
          controller.signal
        );
        if (!active || controller.signal.aborted) return;
        const exact = res.items.find((r) => String(r.id) === trimmedVal) ?? null;
        setResolvedSelected(exact);
      } catch {
        // Fallback displays #value cleanly
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [value, siteId, collectionId, localCollectionRecords, remoteRecords]);

  const mergedOptions = useMemo(() => {
    const map = new Map<number, RecordDto>();
    const sourceList =
      remoteRecords.length > 0 || debouncedQuery !== ''
        ? remoteRecords
        : localCollectionRecords;

    if (resolvedSelected) {
      map.set(resolvedSelected.id, resolvedSelected);
    }
    for (const r of sourceList) {
      map.set(r.id, r);
    }
    if (!debouncedQuery) {
      for (const r of localCollectionRecords) {
        if (!map.has(r.id)) map.set(r.id, r);
      }
    }

    return Array.from(map.values()).map((r) => ({
      id: r.id,
      label: deriveOptionLabel(r, labelField),
    }));
  }, [remoteRecords, localCollectionRecords, resolvedSelected, debouncedQuery, labelField]);

  const hasMissingCurrent =
    value !== '' && !mergedOptions.some((opt) => String(opt.id) === String(value));

  const selectClass =
    variant === 'amber'
      ? 'w-full px-2.5 py-1.5 rounded-lg bg-white border border-amber-300 text-xs text-slate-900 focus:outline-none focus:border-amber-500'
      : variant === 'studio'
        ? 'w-full px-3 py-1.5 rounded-lg bg-slate-50 border border-[var(--fc-border,theme(colors.slate.300))] text-xs text-slate-900 focus:outline-none focus:border-slate-500'
        : 'w-full px-3 py-1.5 rounded-[var(--fc-radius,0.5rem)] bg-[var(--fc-surface,#ffffff)] border border-[var(--fc-border,#CBD5E1)] text-xs text-[var(--fc-text,#0F172A)] focus:outline-none focus:border-[var(--fc-primary,#0F172A)]';

  const searchInputClass =
    variant === 'amber'
      ? 'w-full pl-7 pr-7 py-1 rounded-lg bg-white border border-amber-200 text-[11px] text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-amber-400'
      : 'w-full pl-7 pr-7 py-1 rounded-lg bg-slate-50/80 border border-slate-200 text-[11px] text-slate-800 placeholder:text-slate-400 focus:bg-white focus:border-slate-400 focus:outline-none';

  const showSearch = Boolean(siteId && collectionId && getToken);

  return (
    <div className="space-y-1.5">
      {showSearch && (
        <div className="relative">
          <Search className="w-3 h-3 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={
              remoteTotal !== null && remoteTotal > 50
                ? `${searchPlaceholder} (${remoteTotal} gesamt)`
                : searchPlaceholder
            }
            className={searchInputClass}
            aria-label="Referenz-Datensätze durchsuchen"
          />
          {loading && (
            <Loader2 className="w-3 h-3 text-slate-400 animate-spin absolute right-2.5 top-1/2 -translate-y-1/2" />
          )}
        </div>
      )}
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={selectClass}
        required={required}
      >
        <option value="">{placeholder}</option>
        {mergedOptions.map((opt) => (
          <option key={opt.id} value={String(opt.id)}>
            {opt.label}
          </option>
        ))}
        {hasMissingCurrent && <option value={value}>#{value}</option>}
      </select>
    </div>
  );
}
