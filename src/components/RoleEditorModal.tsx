import { useEffect, useMemo, useState } from 'react';
import {
  CheckSquare,
  CornerDownRight,
  Lock,
  Shield,
  Square,
  X,
} from 'lucide-react';
import type { ModuleDto, SiteRoleDto } from '../lib/api.ts';
import { buildHierarchicalModules } from './ModuleAccessMatrix.tsx';

export interface RoleFormPayload {
  name: string;
  slug?: string;
  canWriteRecords: boolean;
  canRunJobs: boolean;
  canPublish: boolean;
  defaultModuleSlugs: string[] | null;
}

interface RoleEditorModalProps {
  isOpen: boolean;
  editingRole: SiteRoleDto | null;
  modules: ModuleDto[];
  onClose: () => void;
  onSave: (payload: RoleFormPayload, roleId?: number) => Promise<void>;
}

function previewNormalizedSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_')
    .slice(0, 64);
}

export function RoleEditorModal({
  isOpen,
  editingRole,
  modules,
  onClose,
  onSave,
}: RoleEditorModalProps) {
  const [name, setName] = useState('');
  const [slugInput, setSlugInput] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [canWriteRecords, setCanWriteRecords] = useState(true);
  const [canRunJobs, setCanRunJobs] = useState(false);
  const [canPublish, setCanPublish] = useState(false);
  const [allowAllModules, setAllowAllModules] = useState(true);
  const [selectedSlugs, setSelectedSlugs] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const treeItems = useMemo(() => buildHierarchicalModules(modules), [modules]);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    setBusy(false);
    if (editingRole) {
      setName(editingRole.name);
      setSlugInput(editingRole.slug);
      setSlugTouched(true);
      setCanWriteRecords(Boolean(editingRole.canWriteRecords));
      setCanRunJobs(Boolean(editingRole.canRunJobs));
      setCanPublish(Boolean(editingRole.canPublish));
      if (editingRole.defaultModuleSlugs === null) {
        setAllowAllModules(true);
        setSelectedSlugs(treeItems.map((i) => i.slug));
      } else {
        setAllowAllModules(false);
        setSelectedSlugs(
          editingRole.defaultModuleSlugs.map((s) => s.trim().toLowerCase())
        );
      }
    } else {
      setName('');
      setSlugInput('');
      setSlugTouched(false);
      setCanWriteRecords(true);
      setCanRunJobs(false);
      setCanPublish(false);
      setAllowAllModules(false);
      setSelectedSlugs([]);
    }
  }, [isOpen, editingRole, treeItems]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, busy, onClose]);

  if (!isOpen) return null;

  const selectedSet = new Set(selectedSlugs);
  const computedSlug = editingRole
    ? editingRole.slug
    : previewNormalizedSlug(slugTouched ? slugInput : name);

  const toggleModuleSlug = (slug: string, checked: boolean) => {
    const next = new Set(selectedSlugs);
    if (checked) {
      next.add(slug);
    } else {
      next.delete(slug);
    }
    setSelectedSlugs(Array.from(next));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('Bitte einen Rollen-Namen angeben.');
      return;
    }
    if (!editingRole && !computedSlug) {
      setError('Bitte einen gültigen Rollen-Namen oder Slug (a-z, 0-9, _) angeben.');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      await onSave(
        {
          name: trimmedName,
          slug: editingRole ? undefined : computedSlug,
          canWriteRecords,
          canRunJobs,
          canPublish,
          defaultModuleSlugs: allowAllModules ? null : selectedSlugs,
        },
        editingRole?.id
      );
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Rolle konnte nicht gespeichert werden.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-[1px] p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="role-editor-modal-title"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        className="w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-2xl border border-slate-200 bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 px-5 py-4 border-b border-slate-200 bg-white">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-slate-100 border border-slate-200 flex items-center justify-center shrink-0">
              <Shield className="w-4 h-4 text-slate-700" />
            </div>
            <div className="min-w-0">
              <h3
                id="role-editor-modal-title"
                className="text-sm font-semibold text-slate-900 truncate"
              >
                {editingRole
                  ? `Rolle bearbeiten: ${editingRole.name}`
                  : 'Neue Rolle erstellen'}
              </h3>
              <p className="text-[11px] text-slate-500">
                Berechtigungen und Standard-Module für diese Website festlegen.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
            aria-label="Schließen"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-5">
          {error && (
            <div className="p-3 rounded-lg border border-red-200 bg-red-50 text-xs text-red-700">
              {error}
            </div>
          )}

          {/* Role Name & Slug */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Rollen-Name *
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (!slugTouched && !editingRole) {
                    setSlugInput(previewNormalizedSlug(e.target.value));
                  }
                }}
                placeholder="z. B. Buchhaltung, Vertrieb, Projektleitung"
                maxLength={80}
                required
                className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-slate-50 focus:bg-white focus:border-slate-500 focus:outline-none text-xs text-slate-900"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Technischer Slug
              </label>
              {editingRole ? (
                <div className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 bg-slate-100 text-xs font-mono text-slate-600">
                  <Lock className="w-3 h-3 text-slate-400 shrink-0" />
                  <span className="truncate">{editingRole.slug}</span>
                </div>
              ) : (
                <input
                  type="text"
                  value={slugTouched ? slugInput : computedSlug}
                  onChange={(e) => {
                    setSlugTouched(true);
                    setSlugInput(e.target.value);
                  }}
                  placeholder="z. b. vertrieb_nord"
                  maxLength={64}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-slate-50 focus:bg-white focus:border-slate-500 focus:outline-none text-xs font-mono text-slate-900"
                />
              )}
              {!editingRole && computedSlug && (
                <div className="mt-1 text-[10px] text-slate-400 font-mono">
                  Gespeichert als: {computedSlug}
                </div>
              )}
            </div>
          </div>

          {/* Permission Switches */}
          <div className="space-y-2">
            <div className="text-xs font-medium text-slate-700">
              Berechtigungen
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 bg-slate-50/70 hover:bg-slate-50 cursor-pointer">
                <input
                  type="checkbox"
                  checked={canWriteRecords}
                  onChange={(e) => setCanWriteRecords(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 text-slate-900 focus:ring-slate-500"
                />
                <span className="text-xs">
                  <span className="block font-medium text-slate-900">
                    Datensätze schreiben
                  </span>
                  <span className="block text-[11px] text-slate-500">
                    Anlegen, bearbeiten &amp; löschen
                  </span>
                </span>
              </label>

              <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 bg-slate-50/70 hover:bg-slate-50 cursor-pointer">
                <input
                  type="checkbox"
                  checked={canRunJobs}
                  onChange={(e) => setCanRunJobs(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 text-slate-900 focus:ring-slate-500"
                />
                <span className="text-xs">
                  <span className="block font-medium text-slate-900">
                    Automatik-Jobs starten
                  </span>
                  <span className="block text-[11px] text-slate-500">
                    Regel-Jobs in erlaubten Modulen
                  </span>
                </span>
              </label>

              <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 bg-slate-50/70 hover:bg-slate-50 cursor-pointer">
                <input
                  type="checkbox"
                  checked={canPublish}
                  onChange={(e) => setCanPublish(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 text-slate-900 focus:ring-slate-500"
                />
                <span className="text-xs">
                  <span className="block font-medium text-slate-900">
                    Live schalten
                  </span>
                  <span className="block text-[11px] text-slate-500">
                    Änderungen veröffentlichen
                  </span>
                </span>
              </label>
            </div>
          </div>

          {/* Default Module Selection */}
          <div className="space-y-3">
            <div className="text-xs font-medium text-slate-700">
              Standard-Module für diese Rolle
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setAllowAllModules(true)}
                className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
                  allowAllModules
                    ? 'border-slate-900 bg-slate-900 text-white'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                <div className="text-xs font-semibold">
                  Alle sichtbaren Module erlauben
                </div>
                <div
                  className={`text-[11px] mt-0.5 ${
                    allowAllModules ? 'text-slate-300' : 'text-slate-500'
                  }`}
                >
                  Automatisch auch künftige Frontend-Module ({treeItems.length}{' '}
                  aktuell)
                </div>
              </button>

              <button
                type="button"
                onClick={() => setAllowAllModules(false)}
                className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
                  !allowAllModules
                    ? 'border-slate-900 bg-slate-900 text-white'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                <div className="text-xs font-semibold">
                  Nur ausgewählte Module
                </div>
                <div
                  className={`text-[11px] mt-0.5 ${
                    !allowAllModules ? 'text-slate-300' : 'text-slate-500'
                  }`}
                >
                  Exakte Freigabe per Haupt- &amp; Untermodul-Liste
                </div>
              </button>
            </div>

            {!allowAllModules && (
              <div className="rounded-xl border border-slate-200 bg-slate-50/60 overflow-hidden">
                <div className="px-3 py-2 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <span className="font-medium text-slate-700">
                    Ausgewählt:{' '}
                    <span className="font-mono text-slate-900">
                      {
                        treeItems.filter((item) => selectedSet.has(item.slug))
                          .length
                      }{' '}
                      von {treeItems.length}
                    </span>{' '}
                    Modulen
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedSlugs(treeItems.map((i) => i.slug))
                      }
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 cursor-pointer"
                    >
                      <CheckSquare className="w-3 h-3" />
                      <span>Alle</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedSlugs([])}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 cursor-pointer"
                    >
                      <Square className="w-3 h-3" />
                      <span>Keine</span>
                    </button>
                  </div>
                </div>

                {treeItems.length === 0 ? (
                  <div className="p-4 text-center text-xs text-slate-400">
                    Keine sichtbaren Frontend-Module vorhanden.
                  </div>
                ) : (
                  <div className="max-h-56 overflow-y-auto divide-y divide-slate-100 bg-white p-1.5">
                    {treeItems.map((item) => {
                      const checked = selectedSet.has(item.slug);
                      return (
                        <label
                          key={item.mod.id}
                          className="flex items-center justify-between gap-2 py-2 px-2 rounded hover:bg-slate-50 cursor-pointer"
                          style={{ paddingLeft: `${item.depth * 18 + 8}px` }}
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) =>
                                toggleModuleSlug(item.slug, e.target.checked)
                              }
                              className="rounded border-slate-300 text-slate-900 focus:ring-slate-500 shrink-0"
                            />
                            {item.depth > 0 && (
                              <CornerDownRight className="w-3 h-3 text-slate-400 shrink-0" />
                            )}
                            <span className="text-xs font-medium text-slate-800 truncate">
                              {item.mod.name}
                            </span>
                          </span>
                          <span className="text-[10px] font-mono text-slate-400 shrink-0">
                            {item.slug}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2.5 pt-3 border-t border-slate-200">
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="px-4 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 cursor-pointer"
            >
              Abbrechen
            </button>
            <button
              type="submit"
              disabled={busy}
              className="px-4 py-2 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-medium disabled:opacity-50 cursor-pointer"
            >
              {busy
                ? 'Speichere...'
                : editingRole
                ? 'Änderungen speichern'
                : 'Rolle erstellen'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
