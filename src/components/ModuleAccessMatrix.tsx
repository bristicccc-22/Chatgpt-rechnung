import { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import type { ModuleDto, SiteRoleDto } from '../lib/api.ts';

export interface HierarchicalModuleItem {
  mod: ModuleDto;
  slug: string;
  depth: number;
}

/**
 * Builds an ordered, hierarchical flat list of all frontend-visible feature modules
 * (root modules -> children -> deeper children) so role editors and member exception
 * matrices mirror the actual navigation structure.
 */
export function buildHierarchicalModules(
  modules: ModuleDto[]
): HierarchicalModuleItem[] {
  const visible = modules
    .filter((m) => m.moduleType === 'feature' && m.frontendVisible)
    .slice()
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id - b.id);

  const byId = new Map<number, ModuleDto>();
  for (const m of visible) byId.set(m.id, m);

  const childrenByParent = new Map<number | null, ModuleDto[]>();
  for (const m of visible) {
    const parentKey =
      m.parentId !== null && byId.has(m.parentId) ? m.parentId : null;
    const list = childrenByParent.get(parentKey) ?? [];
    list.push(m);
    childrenByParent.set(parentKey, list);
  }

  const result: HierarchicalModuleItem[] = [];
  const visited = new Set<number>();

  const walk = (parentKey: number | null, depth: number) => {
    const list = childrenByParent.get(parentKey) ?? [];
    for (const m of list) {
      if (visited.has(m.id)) continue;
      visited.add(m.id);
      result.push({
        mod: m,
        slug: String(m.slug || '').trim().toLowerCase(),
        depth,
      });
      walk(m.id, Math.min(depth + 1, 3));
    }
  };

  walk(null, 0);

  // Defensive fallback for any cyclic/orphan modules
  for (const m of visible) {
    if (!visited.has(m.id)) {
      result.push({
        mod: m,
        slug: String(m.slug || '').trim().toLowerCase(),
        depth: 0,
      });
    }
  }

  return result;
}

export type ModuleAccessStatus = 'role' | 'revoked' | 'extra' | 'locked';

export interface ComputedModuleAccessSummary {
  totalCount: number;
  effectiveCount: number;
  extraCount: number;
  revokedCount: number;
  statusBySlug: Map<
    string,
    {
      inBase: boolean;
      effective: boolean;
      status: ModuleAccessStatus;
    }
  >;
}

/**
 * Computes effective per-module access strictly following the Stage 8A formula:
 * Basis (roleDef.defaultModuleSlugs; null => all visible modules) + Extra - Entzug.
 * Revocation ALWAYS wins.
 */
export function computeModuleAccessSummary(
  treeItems: HierarchicalModuleItem[],
  roleDef: SiteRoleDto | null,
  extraModuleSlugs: string[],
  revokedModuleSlugs: string[]
): ComputedModuleAccessSummary {
  const baseIsAll = roleDef ? roleDef.defaultModuleSlugs === null : false;
  const baseSet = new Set(
    (roleDef?.defaultModuleSlugs ?? []).map((s) => s.trim().toLowerCase())
  );
  const extraSet = new Set(
    (extraModuleSlugs ?? []).map((s) => s.trim().toLowerCase())
  );
  const revokedSet = new Set(
    (revokedModuleSlugs ?? []).map((s) => s.trim().toLowerCase())
  );

  const statusBySlug = new Map<
    string,
    { inBase: boolean; effective: boolean; status: ModuleAccessStatus }
  >();

  let effectiveCount = 0;
  let extraCount = 0;
  let revokedCount = 0;

  for (const item of treeItems) {
    const s = item.slug;
    const inBase = roleDef ? (baseIsAll ? true : baseSet.has(s)) : false;
    const isRevoked = revokedSet.has(s);
    const isExtra = !inBase && extraSet.has(s);
    const effective = (inBase || isExtra) && !isRevoked;

    let status: ModuleAccessStatus;
    if (inBase && !isRevoked) {
      status = 'role';
    } else if (inBase && isRevoked) {
      status = 'revoked';
      revokedCount += 1;
    } else if (!inBase && isExtra && !isRevoked) {
      status = 'extra';
      extraCount += 1;
    } else {
      status = 'locked';
    }

    if (effective) effectiveCount += 1;
    statusBySlug.set(s, { inBase, effective, status });
  }

  return {
    totalCount: treeItems.length,
    effectiveCount,
    extraCount,
    revokedCount,
    statusBySlug,
  };
}

const STATUS_BADGE: Record<
  ModuleAccessStatus,
  { label: string; className: string }
> = {
  role: {
    label: 'Über Rolle',
    className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  },
  revoked: {
    label: 'Entzogen',
    className: 'bg-rose-50 text-rose-700 border-rose-200',
  },
  extra: {
    label: 'Extra freigegeben',
    className: 'bg-sky-50 text-sky-800 border-sky-200',
  },
  locked: {
    label: 'Gesperrt',
    className: 'bg-slate-100 text-slate-500 border-slate-200',
  },
};

export interface ModuleAccessMatrixProps {
  modules: ModuleDto[];
  roleDef: SiteRoleDto | null;
  extraModuleSlugs: string[];
  revokedModuleSlugs: string[];
  onChange: (nextExtra: string[], nextRevoked: string[]) => void;
  defaultExpanded?: boolean;
  disabled?: boolean;
}

export function ModuleAccessMatrix({
  modules,
  roleDef,
  extraModuleSlugs,
  revokedModuleSlugs,
  onChange,
  defaultExpanded = false,
  disabled = false,
}: ModuleAccessMatrixProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  const treeItems = useMemo(() => buildHierarchicalModules(modules), [modules]);

  const summary = useMemo(
    () =>
      computeModuleAccessSummary(
        treeItems,
        roleDef,
        extraModuleSlugs,
        revokedModuleSlugs
      ),
    [treeItems, roleDef, extraModuleSlugs, revokedModuleSlugs]
  );

  const hasOverrides =
    extraModuleSlugs.length > 0 || revokedModuleSlugs.length > 0;

  const handleToggleSlug = (slug: string, inBase: boolean, nextChecked: boolean) => {
    if (disabled) return;
    const norm = slug.trim().toLowerCase();
    const extraSet = new Set(
      extraModuleSlugs.map((s) => s.trim().toLowerCase()).filter(Boolean)
    );
    const revokedSet = new Set(
      revokedModuleSlugs.map((s) => s.trim().toLowerCase()).filter(Boolean)
    );

    if (inBase) {
      extraSet.delete(norm);
      if (nextChecked) {
        revokedSet.delete(norm);
      } else {
        revokedSet.add(norm);
      }
    } else {
      revokedSet.delete(norm);
      if (nextChecked) {
        extraSet.add(norm);
      } else {
        extraSet.delete(norm);
      }
    }

    onChange(Array.from(extraSet), Array.from(revokedSet));
  };

  const handleResetToRoleDefault = () => {
    if (disabled) return;
    onChange([], []);
  };

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/70 overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full px-3 py-2.5 flex flex-wrap items-center justify-between gap-2 text-left hover:bg-slate-100/70 transition-colors cursor-pointer"
        aria-expanded={expanded}
      >
        <span className="flex items-center gap-1.5 text-xs font-medium text-slate-800">
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          )}
          <SlidersHorizontal className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          <span>Modul-Zugriff anpassen</span>
        </span>

        <span className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="font-mono font-medium text-slate-700 bg-white border border-slate-200 px-2 py-0.5 rounded">
            Effektiv sichtbar: {summary.effectiveCount} von {summary.totalCount}
          </span>
          {summary.extraCount > 0 && (
            <span className="px-1.5 py-0.5 rounded border bg-sky-50 text-sky-800 border-sky-200 font-medium">
              +{summary.extraCount} Extra
            </span>
          )}
          {summary.revokedCount > 0 && (
            <span className="px-1.5 py-0.5 rounded border bg-rose-50 text-rose-700 border-rose-200 font-medium">
              −{summary.revokedCount} Entzug
            </span>
          )}
        </span>
      </button>

      {expanded && (
        <div className="border-t border-slate-200 bg-white p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] pb-2 border-b border-slate-100">
            <span className="text-slate-600">
              Effektiv sichtbar:{' '}
              <strong className="text-slate-900">
                {summary.effectiveCount} von {summary.totalCount} Modulen
              </strong>
              {roleDef ? (
                <span className="text-slate-400">
                  {' '}
                  (Basis: {roleDef.name})
                </span>
              ) : null}
            </span>
            <button
              type="button"
              onClick={handleResetToRoleDefault}
              disabled={disabled || !hasOverrides}
              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Auf Rollen-Standard zurücksetzen</span>
            </button>
          </div>

          {treeItems.length === 0 ? (
            <div className="py-3 text-center text-xs text-slate-400">
              Keine sichtbaren Frontend-Module auf dieser Website vorhanden.
            </div>
          ) : (
            <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 pr-0.5">
              {treeItems.map((item) => {
                const st = summary.statusBySlug.get(item.slug) ?? {
                  inBase: false,
                  effective: false,
                  status: 'locked' as ModuleAccessStatus,
                };
                const badge = STATUS_BADGE[st.status];

                return (
                  <label
                    key={item.mod.id}
                    className={`flex items-center justify-between gap-2 py-2 px-1.5 rounded hover:bg-slate-50 transition-colors ${
                      disabled ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'
                    }`}
                    style={{ paddingLeft: `${item.depth * 18 + 6}px` }}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <input
                        type="checkbox"
                        checked={st.effective}
                        disabled={disabled}
                        onChange={(e) =>
                          handleToggleSlug(item.slug, st.inBase, e.target.checked)
                        }
                        className="rounded border-slate-300 text-slate-900 focus:ring-slate-500 shrink-0"
                      />
                      {item.depth > 0 && (
                        <CornerDownRight className="w-3 h-3 text-slate-400 shrink-0" />
                      )}
                      <span className="text-xs font-medium text-slate-800 truncate">
                        {item.mod.name}
                      </span>
                      <span className="hidden sm:inline text-[10px] font-mono text-slate-400 truncate">
                        {item.slug}
                      </span>
                    </span>

                    <span
                      className={`shrink-0 px-2 py-0.5 rounded border text-[10px] font-medium whitespace-nowrap ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
