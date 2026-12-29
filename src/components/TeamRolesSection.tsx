import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Shield,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type {
  CollectionDto,
  ModuleDto,
  RecordDto,
  SiteAccessDto,
  SiteRoleDto,
  TeamInviteDto,
  TeamMemberDto,
} from '../lib/api.ts';
import { MathDeleteConfirmModal } from './MathDeleteConfirmModal.tsx';
import {
  buildHierarchicalModules,
  computeModuleAccessSummary,
  ModuleAccessMatrix,
} from './ModuleAccessMatrix.tsx';
import { RoleEditorModal, type RoleFormPayload } from './RoleEditorModal.tsx';
import { RefRecordSelect } from './RefRecordSelect.tsx';

export interface TeamRolesSectionProps {
  siteId?: number;
  siteOwnerId?: number;
  access: SiteAccessDto | null;
  modules: ModuleDto[];
  collections?: CollectionDto[];
  records?: RecordDto[];
  getToken?: () => Promise<string | null>;
  roles: SiteRoleDto[];
  members: TeamMemberDto[];
  invites: TeamInviteDto[];
  loading: boolean;
  onRefresh: () => Promise<void>;
  onCreateRole: (payload: RoleFormPayload) => Promise<void>;
  onUpdateRole: (roleId: number, payload: RoleFormPayload) => Promise<void>;
  onDeleteRole: (roleId: number) => Promise<void>;
  onCreateInvite: (input: {
    email: string;
    displayName?: string;
    role: string;
    canPublish?: boolean;
    customerRecordId?: number | null;
    extraModuleSlugs?: string[];
    revokedModuleSlugs?: string[];
  }) => Promise<void>;
  onUpdateInvite: (
    inviteId: number,
    patch: {
      displayName?: string;
      role?: string;
      canPublish?: boolean;
      active?: boolean;
      customerRecordId?: number | null;
      extraModuleSlugs?: string[];
      revokedModuleSlugs?: string[];
    }
  ) => Promise<void>;
  onUpdateMember: (
    memberId: number,
    patch: {
      displayName?: string;
      role?: string;
      canPublish?: boolean;
      active?: boolean;
      customerRecordId?: number | null;
      extraModuleSlugs?: string[];
      revokedModuleSlugs?: string[];
    }
  ) => Promise<void>;
}

const FALLBACK_ROLE_LABELS: Record<string, string> = {
  super_admin: 'Super-Admin (Vollzugriff)',
  designer: 'Designer',
  support: 'Support',
  viewer: 'Viewer (Nur Lesen)',
  accounting: 'Buchhaltung',
  customer: 'Kunde (Kundenportal)',
};

function isEmployeeConfigurableRole(roleSlug: string): boolean {
  const norm = String(roleSlug || '').trim().toLowerCase();
  return Boolean(norm) && norm !== 'super_admin' && norm !== 'customer';
}

export function TeamRolesSection({
  siteId,
  siteOwnerId,
  access,
  modules,
  collections = [],
  records = [],
  getToken,
  roles,
  members,
  invites,
  loading,
  onRefresh,
  onCreateRole,
  onUpdateRole,
  onDeleteRole,
  onCreateInvite,
  onUpdateInvite,
  onUpdateMember,
}: TeamRolesSectionProps) {
  const isSuperAdmin = Boolean(access?.isSuperAdmin);

  const treeItems = useMemo(() => buildHierarchicalModules(modules), [modules]);
  const roleBySlug = useMemo(() => {
    const map = new Map<string, SiteRoleDto>();
    for (const r of roles) {
      map.set(r.slug.trim().toLowerCase(), r);
    }
    return map;
  }, [roles]);

  // Customer collection detection for async searchable customerRecordId dropdown
  const customerCollection = useMemo(
    () =>
      collections.find((c) => {
        const n = c.name.trim().toLowerCase();
        return (
          n === 'kunden' ||
          n === 'customers' ||
          n === 'customer' ||
          n === 'kunde' ||
          n.includes('kund')
        );
      }) ?? null,
    [collections]
  );

  // Feedback banner
  const [sectionError, setSectionError] = useState<string | null>(null);
  const [sectionSuccess, setSectionSuccess] = useState<string | null>(null);

  const flashSuccess = (msg: string) => {
    setSectionSuccess(msg);
    setTimeout(() => {
      setSectionSuccess((prev) => (prev === msg ? null : prev));
    }, 3500);
  };

  // Role modal & delete confirmation state
  const [roleModalOpen, setRoleModalOpen] = useState(false);
  const [editingRole, setEditingRole] = useState<SiteRoleDto | null>(null);
  const [pendingDeleteRole, setPendingDeleteRole] =
    useState<SiteRoleDto | null>(null);

  // Invite form state
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [inviteRole, setInviteRole] = useState<string>('designer');
  const [inviteCustomerRecordId, setInviteCustomerRecordId] = useState('');
  const [inviteExtraSlugs, setInviteExtraSlugs] = useState<string[]>([]);
  const [inviteRevokedSlugs, setInviteRevokedSlugs] = useState<string[]>([]);
  const [inviteBusy, setInviteBusy] = useState(false);

  // Member inline editor state
  const [editingMemberId, setEditingMemberId] = useState<number | null>(null);
  const [memberDraftRole, setMemberDraftRole] = useState<string>('viewer');
  const [memberDraftActive, setMemberDraftActive] = useState<boolean>(true);
  const [memberDraftCustomerRecordId, setMemberDraftCustomerRecordId] =
    useState<string>('');
  const [memberDraftExtraSlugs, setMemberDraftExtraSlugs] = useState<string[]>(
    []
  );
  const [memberDraftRevokedSlugs, setMemberDraftRevokedSlugs] = useState<
    string[]
  >([]);
  const [memberSaveBusy, setMemberSaveBusy] = useState(false);
  const [savedMemberBadgeId, setSavedMemberBadgeId] = useState<number | null>(
    null
  );

  // Invite inline editor state
  const [editingInviteId, setEditingInviteId] = useState<number | null>(null);
  const [inviteDraftRole, setInviteDraftRole] = useState<string>('designer');
  const [inviteDraftActive, setInviteDraftActive] = useState<boolean>(true);
  const [inviteDraftCustomerRecordId, setInviteDraftCustomerRecordId] =
    useState<string>('');
  const [inviteDraftExtraSlugs, setInviteDraftExtraSlugs] = useState<string[]>(
    []
  );
  const [inviteDraftRevokedSlugs, setInviteDraftRevokedSlugs] = useState<
    string[]
  >([]);
  const [inviteSaveBusy, setInviteSaveBusy] = useState(false);
  const [savedInviteBadgeId, setSavedInviteBadgeId] = useState<number | null>(
    null
  );

  const getRoleDisplayName = (slug: string): string => {
    const norm = String(slug || '').trim().toLowerCase();
    const def = roleBySlug.get(norm);
    if (def) return def.name;
    return FALLBACK_ROLE_LABELS[norm] ?? slug;
  };

  const renderRoleDropdownOptions = () => (
    <>
      <option value="super_admin">Super-Admin (Vollzugriff + Team)</option>
      {roles.length > 0 ? (
        roles.map((r) => (
          <option key={r.id} value={r.slug}>
            {r.name}
            {r.slug !== r.name.toLowerCase() ? ` (${r.slug})` : ''}
            {!r.canWriteRecords
              ? ' — Nur Lesen'
              : r.canRunJobs
              ? ' — Schreiben + Jobs'
              : ' — Schreiben'}
          </option>
        ))
      ) : (
        <>
          <option value="designer">Designer (Schreiben + Jobs)</option>
          <option value="support">Support (Schreiben + Jobs)</option>
          <option value="accounting">Buchhaltung (Schreiben + Jobs)</option>
          <option value="viewer">Viewer (Nur Lesen)</option>
        </>
      )}
      <option value="customer">Kunde (Kundenportal)</option>
    </>
  );

  const handleSaveRoleModal = async (
    payload: RoleFormPayload,
    roleId?: number
  ) => {
    setSectionError(null);
    if (roleId) {
      await onUpdateRole(roleId, payload);
      flashSuccess(`Rolle „${payload.name}“ wurde aktualisiert.`);
    } else {
      await onCreateRole(payload);
      flashSuccess(`Rolle „${payload.name}“ wurde erstellt.`);
    }
    await onRefresh();
  };

  const handleConfirmDeleteRole = async () => {
    if (!pendingDeleteRole) return;
    setSectionError(null);
    const deletedName = pendingDeleteRole.name;
    await onDeleteRole(pendingDeleteRole.id);
    setPendingDeleteRole(null);
    flashSuccess(`Rolle „${deletedName}“ wurde gelöscht.`);
    await onRefresh();
  };

  const handleInviteRoleChange = (nextRole: string) => {
    setInviteRole(nextRole);
    setInviteExtraSlugs([]);
    setInviteRevokedSlugs([]);
    if (nextRole !== 'customer') {
      setInviteCustomerRecordId('');
    }
  };

  const handleInviteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteEmail.trim()) return;
    setInviteBusy(true);
    setSectionError(null);
    try {
      const roleDef = roleBySlug.get(inviteRole.trim().toLowerCase()) ?? null;
      const parsedCustId =
        inviteRole === 'customer' && inviteCustomerRecordId.trim()
          ? Number(inviteCustomerRecordId.trim())
          : null;
      if (
        inviteRole === 'customer' &&
        inviteCustomerRecordId.trim() &&
        (!Number.isInteger(parsedCustId) || (parsedCustId ?? 0) <= 0)
      ) {
        setSectionError(
          'Bitte eine gültige positive Kunden-Datensatz-ID (customerRecordId) eingeben.'
        );
        return;
      }

      await onCreateInvite({
        email: inviteEmail.trim(),
        displayName: inviteName.trim() || undefined,
        role: inviteRole,
        canPublish:
          inviteRole === 'super_admin' || Boolean(roleDef?.canPublish),
        customerRecordId: inviteRole === 'customer' ? parsedCustId : null,
        extraModuleSlugs: isEmployeeConfigurableRole(inviteRole)
          ? inviteExtraSlugs
          : [],
        revokedModuleSlugs: isEmployeeConfigurableRole(inviteRole)
          ? inviteRevokedSlugs
          : [],
      });
      setInviteEmail('');
      setInviteName('');
      setInviteCustomerRecordId('');
      setInviteExtraSlugs([]);
      setInviteRevokedSlugs([]);
      flashSuccess('Einladung wurde gespeichert.');
      await onRefresh();
    } catch (err: any) {
      setSectionError(
        err?.message || 'Einladung konnte nicht erstellt werden.'
      );
    } finally {
      setInviteBusy(false);
    }
  };

  const openMemberEditor = (m: TeamMemberDto) => {
    if (editingMemberId === m.id) {
      setEditingMemberId(null);
      return;
    }
    setEditingMemberId(m.id);
    setMemberDraftRole(m.role);
    setMemberDraftActive(Boolean(m.active));
    setMemberDraftCustomerRecordId(
      m.customerRecordId ? String(m.customerRecordId) : ''
    );
    setMemberDraftExtraSlugs(
      Array.isArray(m.extraModuleSlugs) ? m.extraModuleSlugs : []
    );
    setMemberDraftRevokedSlugs(
      Array.isArray(m.revokedModuleSlugs) ? m.revokedModuleSlugs : []
    );
    setSectionError(null);
  };

  const handleSaveMember = async (member: TeamMemberDto) => {
    setMemberSaveBusy(true);
    setSectionError(null);
    try {
      const roleDef =
        roleBySlug.get(memberDraftRole.trim().toLowerCase()) ?? null;
      const parsedCustId =
        memberDraftRole === 'customer' && memberDraftCustomerRecordId.trim()
          ? Number(memberDraftCustomerRecordId.trim())
          : null;
      if (
        memberDraftRole === 'customer' &&
        memberDraftCustomerRecordId.trim() &&
        (!Number.isInteger(parsedCustId) || (parsedCustId ?? 0) <= 0)
      ) {
        setSectionError(
          'Bitte eine gültige positive Kunden-Datensatz-ID (customerRecordId) eingeben.'
        );
        return;
      }

      await onUpdateMember(member.id, {
        role: memberDraftRole,
        active: memberDraftActive,
        canPublish:
          memberDraftRole === 'super_admin' || Boolean(roleDef?.canPublish),
        customerRecordId: memberDraftRole === 'customer' ? parsedCustId : null,
        extraModuleSlugs: isEmployeeConfigurableRole(memberDraftRole)
          ? memberDraftExtraSlugs
          : [],
        revokedModuleSlugs: isEmployeeConfigurableRole(memberDraftRole)
          ? memberDraftRevokedSlugs
          : [],
      });
      setEditingMemberId(null);
      setSavedMemberBadgeId(member.id);
      setTimeout(() => {
        setSavedMemberBadgeId((prev) => (prev === member.id ? null : prev));
      }, 3000);
      flashSuccess(
        `Zugriffsrechte für ${member.displayName || member.email} wurden gespeichert.`
      );
      await onRefresh();
    } catch (err: any) {
      setSectionError(
        err?.message || 'Mitglied konnte nicht aktualisiert werden.'
      );
    } finally {
      setMemberSaveBusy(false);
    }
  };

  const openInviteEditor = (inv: TeamInviteDto) => {
    if (editingInviteId === inv.id) {
      setEditingInviteId(null);
      return;
    }
    setEditingInviteId(inv.id);
    setInviteDraftRole(inv.role);
    setInviteDraftActive(Boolean(inv.active));
    setInviteDraftCustomerRecordId(
      inv.customerRecordId ? String(inv.customerRecordId) : ''
    );
    setInviteDraftExtraSlugs(
      Array.isArray(inv.extraModuleSlugs) ? inv.extraModuleSlugs : []
    );
    setInviteDraftRevokedSlugs(
      Array.isArray(inv.revokedModuleSlugs) ? inv.revokedModuleSlugs : []
    );
    setSectionError(null);
  };

  const handleSaveInviteEdit = async (inv: TeamInviteDto) => {
    setInviteSaveBusy(true);
    setSectionError(null);
    try {
      const roleDef =
        roleBySlug.get(inviteDraftRole.trim().toLowerCase()) ?? null;
      const parsedCustId =
        inviteDraftRole === 'customer' && inviteDraftCustomerRecordId.trim()
          ? Number(inviteDraftCustomerRecordId.trim())
          : null;
      if (
        inviteDraftRole === 'customer' &&
        inviteDraftCustomerRecordId.trim() &&
        (!Number.isInteger(parsedCustId) || (parsedCustId ?? 0) <= 0)
      ) {
        setSectionError(
          'Bitte eine gültige positive Kunden-Datensatz-ID (customerRecordId) eingeben.'
        );
        return;
      }

      await onUpdateInvite(inv.id, {
        role: inviteDraftRole,
        active: inviteDraftActive,
        canPublish:
          inviteDraftRole === 'super_admin' || Boolean(roleDef?.canPublish),
        customerRecordId: inviteDraftRole === 'customer' ? parsedCustId : null,
        extraModuleSlugs: isEmployeeConfigurableRole(inviteDraftRole)
          ? inviteDraftExtraSlugs
          : [],
        revokedModuleSlugs: isEmployeeConfigurableRole(inviteDraftRole)
          ? inviteDraftRevokedSlugs
          : [],
      });
      setEditingInviteId(null);
      setSavedInviteBadgeId(inv.id);
      setTimeout(() => {
        setSavedInviteBadgeId((prev) => (prev === inv.id ? null : prev));
      }, 3000);
      flashSuccess(`Einladung für ${inv.email} wurde aktualisiert.`);
      await onRefresh();
    } catch (err: any) {
      setSectionError(
        err?.message || 'Einladung konnte nicht aktualisiert werden.'
      );
    } finally {
      setInviteSaveBusy(false);
    }
  };

  const inviteRoleDef = roleBySlug.get(inviteRole.trim().toLowerCase()) ?? null;

  return (
    <div className="space-y-6">
      {sectionError && (
        <div className="p-3 rounded-xl border border-red-200 bg-red-50 text-xs text-red-700 flex items-center justify-between gap-2">
          <span>{sectionError}</span>
          <button
            type="button"
            onClick={() => setSectionError(null)}
            className="p-0.5 text-red-500 hover:text-red-800 cursor-pointer"
            aria-label="Fehlermeldung schließen"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {sectionSuccess && (
        <div className="p-3 rounded-xl border border-emerald-200 bg-emerald-50 text-xs text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{sectionSuccess}</span>
        </div>
      )}

      {/* =====================================================================
          1. ROLLEN VERWALTEN (nur sichtbar für Site-Owner & super_admin)
         ===================================================================== */}
      {isSuperAdmin && (
        <section className="border border-slate-200 bg-white rounded-xl overflow-hidden">
          <div className="px-4 sm:px-5 py-3.5 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                <Shield className="w-4 h-4 text-slate-700 shrink-0" />
                <span>Rollen verwalten ({roles.length})</span>
              </h2>
              <p className="text-[11px] text-slate-500 mt-0.5">
                System-Vorlagen und eigene Rollen mit Schreib-, Job-, Publish- und
                Standard-Modulrechten für diese Website.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={onRefresh}
                disabled={loading}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`}
                />
                <span>Aktualisieren</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditingRole(null);
                  setRoleModalOpen(true);
                }}
                className="px-3 py-1.5 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Neue Rolle erstellen</span>
              </button>
            </div>
          </div>

          {roles.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">
              {loading
                ? 'Lade Rollen...'
                : 'Noch keine Rollen geladen. Klicke auf Aktualisieren.'}
            </div>
          ) : (
            <div className="divide-y divide-slate-200">
              {roles.map((role) => {
                const allowedCount =
                  role.defaultModuleSlugs === null
                    ? treeItems.length
                    : treeItems.filter((item) =>
                        role.defaultModuleSlugs!.includes(item.slug)
                      ).length;

                return (
                  <div
                    key={role.id}
                    className="px-4 sm:px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-slate-50/60"
                  >
                    <div className="space-y-1.5 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs sm:text-sm font-semibold text-slate-900">
                          {role.name}
                        </span>
                        <span className="text-[11px] font-mono text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded">
                          {role.slug}
                        </span>
                        {role.isSystem ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-slate-200 bg-slate-100 text-[10px] font-medium text-slate-600">
                            <Lock className="w-2.5 h-2.5" />
                            <span>System-Rolle</span>
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded border border-sky-200 bg-sky-50 text-[10px] font-medium text-sky-800">
                            Eigene Rolle
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <span className="px-2 py-0.5 rounded border border-slate-200 bg-white text-slate-700 font-medium">
                          {role.defaultModuleSlugs === null
                            ? `Alle sichtbaren Module (${treeItems.length})`
                            : `${allowedCount} von ${treeItems.length} Modulen`}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded border font-medium ${
                            role.canWriteRecords
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                              : 'border-slate-200 bg-slate-50 text-slate-400'
                          }`}
                        >
                          {role.canWriteRecords ? 'Schreiben' : 'Nur Lesen'}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded border font-medium ${
                            role.canRunJobs
                              ? 'border-indigo-200 bg-indigo-50 text-indigo-800'
                              : 'border-slate-200 bg-slate-50 text-slate-400'
                          }`}
                        >
                          Jobs: {role.canRunJobs ? 'Ja' : 'Nein'}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded border font-medium ${
                            role.canPublish
                              ? 'border-amber-200 bg-amber-50 text-amber-800'
                              : 'border-slate-200 bg-slate-50 text-slate-400'
                          }`}
                        >
                          Publish: {role.canPublish ? 'Ja' : 'Nein'}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingRole(role);
                          setRoleModalOpen(true);
                        }}
                        className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                        <span>Bearbeiten</span>
                      </button>

                      {role.isSystem ? (
                        <span
                          className="px-2.5 py-1.5 rounded-lg border border-slate-100 bg-slate-50 text-[11px] text-slate-400 inline-flex items-center gap-1"
                          title="System-Rollen sind geschützt und können nicht gelöscht werden."
                        >
                          <Lock className="w-3 h-3" />
                          <span>Geschützt</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setPendingDeleteRole(role)}
                          className="px-2.5 py-1.5 rounded-lg border border-rose-200 bg-white hover:bg-rose-50 text-xs font-medium text-rose-700 inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>Löschen</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* =====================================================================
          2. VORAB EINLADEN & AKTIVE MITARBEITER MIT FLEXIBLEN ROLLEN & AUSNAHMEN
         ===================================================================== */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {isSuperAdmin && (
          <form
            onSubmit={handleInviteSubmit}
            className="lg:col-span-5 border border-slate-200 bg-white rounded-xl p-4 sm:p-5 space-y-3.5 h-fit"
          >
            <div>
              <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                <UserPlus className="w-4 h-4 text-slate-700" />
                <span>Vorab einladen</span>
              </h2>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Mitarbeiter oder Kunden mit Rolle und optionalen Modul-Ausnahmen
                freischalten.
              </p>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                E-Mail-Adresse *
              </label>
              <input
                type="email"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                placeholder="kollege@firma.de"
                className="w-full px-3 py-2 rounded-lg bg-slate-50 border border-slate-300 focus:bg-white focus:border-slate-500 focus:outline-none text-xs text-slate-900"
                required
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Anzeigename (optional)
              </label>
              <input
                type="text"
                value={inviteName}
                onChange={(e) => setInviteName(e.target.value)}
                placeholder="Max Mustermann"
                className="w-full px-3 py-2 rounded-lg bg-slate-50 border border-slate-300 focus:bg-white focus:border-slate-500 focus:outline-none text-xs text-slate-900"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">
                Rolle
              </label>
              <select
                value={inviteRole}
                onChange={(e) => handleInviteRoleChange(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-slate-50 border border-slate-300 focus:bg-white focus:border-slate-500 focus:outline-none text-xs text-slate-900"
              >
                {renderRoleDropdownOptions()}
              </select>
            </div>

            {inviteRole === 'customer' && (
              <div className="p-3 rounded-lg border border-amber-200 bg-amber-50/70 space-y-2">
                <label className="block text-xs font-medium text-amber-900">
                  Kunden-Datensatz-ID (customerRecordId)
                </label>
                {customerCollection && (
                  <RefRecordSelect
                    siteId={siteId}
                    collectionId={customerCollection.id}
                    value={inviteCustomerRecordId}
                    onChange={setInviteCustomerRecordId}
                    initialRecords={records}
                    getToken={getToken}
                    placeholder="— Kunden-Datensatz wählen (optional) —"
                    searchPlaceholder="Kunde suchen (Name, Firma, E-Mail oder #ID)..."
                    variant="amber"
                  />
                )}
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={inviteCustomerRecordId}
                  onChange={(e) => setInviteCustomerRecordId(e.target.value)}
                  placeholder="z. B. 42"
                  className="w-full px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-xs font-mono text-slate-900"
                />
                <p className="text-[11px] text-amber-800">
                  Isoliert das Kundenportal strikt auf diesen Datensatz.
                </p>
              </div>
            )}

            {isEmployeeConfigurableRole(inviteRole) && (
              <ModuleAccessMatrix
                modules={modules}
                roleDef={inviteRoleDef}
                extraModuleSlugs={inviteExtraSlugs}
                revokedModuleSlugs={inviteRevokedSlugs}
                onChange={(nextExtra, nextRevoked) => {
                  setInviteExtraSlugs(nextExtra);
                  setInviteRevokedSlugs(nextRevoked);
                }}
              />
            )}

            <button
              type="submit"
              disabled={inviteBusy}
              className="w-full py-2 px-3 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-medium disabled:opacity-50 cursor-pointer"
            >
              {inviteBusy ? 'Speichere...' : 'Einladung erstellen'}
            </button>
          </form>
        )}

        <div
          className={`${
            isSuperAdmin ? 'lg:col-span-7' : 'lg:col-span-12'
          } space-y-5`}
        >
          {/* Aktive Mitarbeiter */}
          <div className="border border-slate-200 bg-white rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-slate-800 flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5 text-slate-600" />
                <span>Aktive Mitarbeiter ({members.length})</span>
              </span>
              <button
                type="button"
                onClick={onRefresh}
                disabled={loading}
                className="px-2.5 py-1 rounded border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 cursor-pointer"
              >
                {loading ? 'Lade...' : 'Aktualisieren'}
              </button>
            </div>

            {members.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                Noch keine aktiven Mitglieder vorhanden.
              </div>
            ) : (
              <div className="divide-y divide-slate-200 text-xs">
                {members.map((m) => {
                  const isOwner =
                    siteOwnerId !== undefined && m.userId === siteOwnerId;
                  const isEditing = editingMemberId === m.id;
                  const memberRoleDef =
                    roleBySlug.get(m.role.trim().toLowerCase()) ?? null;
                  const memberSummary = isEmployeeConfigurableRole(m.role)
                    ? computeModuleAccessSummary(
                        treeItems,
                        memberRoleDef,
                        m.extraModuleSlugs ?? [],
                        m.revokedModuleSlugs ?? []
                      )
                    : null;

                  const draftRoleDef =
                    roleBySlug.get(memberDraftRole.trim().toLowerCase()) ??
                    null;

                  return (
                    <div key={`m-${m.id}`} className="p-4 space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-slate-900">
                              {m.displayName || m.email}
                            </span>
                            {isOwner && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-[10px] font-medium text-emerald-800">
                                <ShieldCheck className="w-3 h-3" />
                                <span>Site-Owner</span>
                              </span>
                            )}
                            {savedMemberBadgeId === m.id && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-[10px] font-medium text-emerald-700">
                                <CheckCircle2 className="w-3 h-3" />
                                <span>Gespeichert</span>
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-500 font-mono break-all">
                            {m.email}
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            <span className="px-2 py-0.5 rounded bg-slate-100 border border-slate-200 font-medium text-[11px] text-slate-800">
                              {getRoleDisplayName(m.role)}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded border text-[10px] font-medium ${
                                m.active
                                  ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                                  : 'bg-slate-100 border-slate-200 text-slate-500'
                              }`}
                            >
                              {m.active ? 'Aktiv' : 'Deaktiviert'}
                            </span>
                            {m.role === 'customer' && m.customerRecordId && (
                              <span className="px-2 py-0.5 rounded bg-amber-50 border border-amber-200 font-mono text-[10px] text-amber-800">
                                Kunde #{m.customerRecordId}
                              </span>
                            )}
                            {memberSummary && (
                              <span className="px-2 py-0.5 rounded bg-white border border-slate-200 font-mono text-[10px] text-slate-600">
                                {memberSummary.effectiveCount}/{memberSummary.totalCount}{' '}
                                Module
                              </span>
                            )}
                            {memberSummary && memberSummary.extraCount > 0 && (
                              <span className="px-1.5 py-0.5 rounded bg-sky-50 border border-sky-200 text-[10px] font-medium text-sky-800">
                                +{memberSummary.extraCount} Extra
                              </span>
                            )}
                            {memberSummary &&
                              memberSummary.revokedCount > 0 && (
                                <span className="px-1.5 py-0.5 rounded bg-rose-50 border border-rose-200 text-[10px] font-medium text-rose-700">
                                  −{memberSummary.revokedCount} Entzug
                                </span>
                              )}
                          </div>
                        </div>

                        {isSuperAdmin && !isOwner && (
                          <button
                            type="button"
                            onClick={() => openMemberEditor(m)}
                            className={`px-2.5 py-1.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 shrink-0 cursor-pointer ${
                              isEditing
                                ? 'border-slate-900 bg-slate-900 text-white'
                                : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                            }`}
                          >
                            <Pencil className="w-3.5 h-3.5" />
                            <span>
                              {isEditing ? 'Schließen' : 'Rolle & Module'}
                            </span>
                          </button>
                        )}
                      </div>

                      {isSuperAdmin && !isOwner && isEditing && (
                        <div className="pt-3 border-t border-slate-100 space-y-3">
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div>
                              <label className="block text-[11px] font-medium text-slate-600 mb-1">
                                Zugewiesene Rolle
                              </label>
                              <select
                                value={memberDraftRole}
                                onChange={(e) => {
                                  const nextRole = e.target.value;
                                  setMemberDraftRole(nextRole);
                                  if (nextRole !== m.role) {
                                    setMemberDraftExtraSlugs([]);
                                    setMemberDraftRevokedSlugs([]);
                                  }
                                }}
                                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 bg-slate-50 focus:bg-white text-xs text-slate-900"
                              >
                                {renderRoleDropdownOptions()}
                              </select>
                            </div>

                            <div className="flex items-end pb-1">
                              <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={memberDraftActive}
                                  onChange={(e) =>
                                    setMemberDraftActive(e.target.checked)
                                  }
                                  className="rounded border-slate-300 text-slate-900 focus:ring-slate-500"
                                />
                                <span>Zugang aktiv</span>
                              </label>
                            </div>
                          </div>

                          {memberDraftRole === 'customer' && (
                            <div className="p-3 rounded-lg border border-amber-200 bg-amber-50/70 space-y-2">
                              <label className="block text-xs font-medium text-amber-900">
                                Kunden-Datensatz-ID (customerRecordId)
                              </label>
                              {customerCollection && (
                                <RefRecordSelect
                                  siteId={siteId}
                                  collectionId={customerCollection.id}
                                  value={memberDraftCustomerRecordId}
                                  onChange={setMemberDraftCustomerRecordId}
                                  initialRecords={records}
                                  getToken={getToken}
                                  placeholder="— Kunden-Datensatz wählen (optional) —"
                                  searchPlaceholder="Kunde suchen (Name, Firma, E-Mail oder #ID)..."
                                  variant="amber"
                                />
                              )}
                              <input
                                type="number"
                                min={1}
                                step={1}
                                value={memberDraftCustomerRecordId}
                                onChange={(e) =>
                                  setMemberDraftCustomerRecordId(e.target.value)
                                }
                                placeholder="z. B. 42"
                                className="w-full px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-xs font-mono text-slate-900"
                              />
                            </div>
                          )}

                          {isEmployeeConfigurableRole(memberDraftRole) && (
                            <ModuleAccessMatrix
                              modules={modules}
                              roleDef={draftRoleDef}
                              extraModuleSlugs={memberDraftExtraSlugs}
                              revokedModuleSlugs={memberDraftRevokedSlugs}
                              defaultExpanded={true}
                              onChange={(nextExtra, nextRevoked) => {
                                setMemberDraftExtraSlugs(nextExtra);
                                setMemberDraftRevokedSlugs(nextRevoked);
                              }}
                            />
                          )}

                          <div className="flex flex-wrap items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => setEditingMemberId(null)}
                              disabled={memberSaveBusy}
                              className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs text-slate-700 cursor-pointer"
                            >
                              Abbrechen
                            </button>
                            <button
                              type="button"
                              onClick={() => handleSaveMember(m)}
                              disabled={memberSaveBusy}
                              className="px-3.5 py-1.5 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-medium disabled:opacity-50 cursor-pointer"
                            >
                              {memberSaveBusy
                                ? 'Speichere...'
                                : 'Änderungen speichern'}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Offene & vergangene Einladungen */}
          <div className="border border-slate-200 bg-white rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-800">
                Einladungen ({invites.length})
              </span>
            </div>

            {invites.length === 0 ? (
              <div className="p-5 text-center text-xs text-slate-400">
                Keine Einladungen vorhanden.
              </div>
            ) : (
              <div className="divide-y divide-slate-200 text-xs">
                {invites.map((inv) => {
                  const isEditing = editingInviteId === inv.id;
                  const invRoleDef =
                    roleBySlug.get(inv.role.trim().toLowerCase()) ?? null;
                  const invSummary = isEmployeeConfigurableRole(inv.role)
                    ? computeModuleAccessSummary(
                        treeItems,
                        invRoleDef,
                        inv.extraModuleSlugs ?? [],
                        inv.revokedModuleSlugs ?? []
                      )
                    : null;
                  const draftRoleDef =
                    roleBySlug.get(inviteDraftRole.trim().toLowerCase()) ??
                    null;

                  return (
                    <div
                      key={`inv-${inv.id}`}
                      className="p-4 space-y-3 bg-slate-50/40"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-slate-800">
                              {inv.displayName || inv.email}
                            </span>
                            {savedInviteBadgeId === inv.id && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-[10px] font-medium text-emerald-700">
                                <CheckCircle2 className="w-3 h-3" />
                                <span>Gespeichert</span>
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-500 font-mono break-all">
                            {inv.email}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            <span className="px-2 py-0.5 rounded bg-amber-50 border border-amber-200 font-medium text-[11px] text-amber-800">
                              {getRoleDisplayName(inv.role)}
                            </span>
                            <span className="text-[11px] text-slate-500">
                              {inv.active ? 'Offen' : 'Angenommen / Inaktiv'}
                            </span>
                            {inv.role === 'customer' && inv.customerRecordId && (
                              <span className="px-2 py-0.5 rounded bg-amber-50 border border-amber-200 font-mono text-[10px] text-amber-800">
                                Kunde #{inv.customerRecordId}
                              </span>
                            )}
                            {invSummary && (
                              <span className="px-2 py-0.5 rounded bg-white border border-slate-200 font-mono text-[10px] text-slate-600">
                                {invSummary.effectiveCount}/
                                {invSummary.totalCount} Module
                              </span>
                            )}
                            {invSummary && invSummary.extraCount > 0 && (
                              <span className="px-1.5 py-0.5 rounded bg-sky-50 border border-sky-200 text-[10px] font-medium text-sky-800">
                                +{invSummary.extraCount} Extra
                              </span>
                            )}
                            {invSummary && invSummary.revokedCount > 0 && (
                              <span className="px-1.5 py-0.5 rounded bg-rose-50 border border-rose-200 text-[10px] font-medium text-rose-700">
                                −{invSummary.revokedCount} Entzug
                              </span>
                            )}
                          </div>
                        </div>

                        {isSuperAdmin && inv.active && (
                          <button
                            type="button"
                            onClick={() => openInviteEditor(inv)}
                            className={`px-2.5 py-1.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 shrink-0 cursor-pointer ${
                              isEditing
                                ? 'border-slate-900 bg-slate-900 text-white'
                                : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
                            }`}
                          >
                            <Pencil className="w-3.5 h-3.5" />
                            <span>{isEditing ? 'Schließen' : 'Bearbeiten'}</span>
                          </button>
                        )}
                      </div>

                      {isSuperAdmin && isEditing && (
                        <div className="pt-3 border-t border-slate-200/80 space-y-3">
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div>
                              <label className="block text-[11px] font-medium text-slate-600 mb-1">
                                Rolle
                              </label>
                              <select
                                value={inviteDraftRole}
                                onChange={(e) => {
                                  const nextRole = e.target.value;
                                  setInviteDraftRole(nextRole);
                                  if (nextRole !== inv.role) {
                                    setInviteDraftExtraSlugs([]);
                                    setInviteDraftRevokedSlugs([]);
                                  }
                                }}
                                className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900"
                              >
                                {renderRoleDropdownOptions()}
                              </select>
                            </div>
                            <div className="flex items-end pb-1">
                              <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={inviteDraftActive}
                                  onChange={(e) =>
                                    setInviteDraftActive(e.target.checked)
                                  }
                                  className="rounded border-slate-300 text-slate-900 focus:ring-slate-500"
                                />
                                <span>Einladung aktiv</span>
                              </label>
                            </div>
                          </div>

                          {inviteDraftRole === 'customer' && (
                            <div className="p-3 rounded-lg border border-amber-200 bg-amber-50/70 space-y-2">
                              <label className="block text-xs font-medium text-amber-900">
                                Kunden-Datensatz-ID (customerRecordId)
                              </label>
                              {customerCollection && (
                                <RefRecordSelect
                                  siteId={siteId}
                                  collectionId={customerCollection.id}
                                  value={inviteDraftCustomerRecordId}
                                  onChange={setInviteDraftCustomerRecordId}
                                  initialRecords={records}
                                  getToken={getToken}
                                  placeholder="— Kunden-Datensatz wählen (optional) —"
                                  searchPlaceholder="Kunde suchen (Name, Firma, E-Mail oder #ID)..."
                                  variant="amber"
                                />
                              )}
                              <input
                                type="number"
                                min={1}
                                step={1}
                                value={inviteDraftCustomerRecordId}
                                onChange={(e) =>
                                  setInviteDraftCustomerRecordId(e.target.value)
                                }
                                placeholder="z. B. 42"
                                className="w-full px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-xs font-mono text-slate-900"
                              />
                            </div>
                          )}

                          {isEmployeeConfigurableRole(inviteDraftRole) && (
                            <ModuleAccessMatrix
                              modules={modules}
                              roleDef={draftRoleDef}
                              extraModuleSlugs={inviteDraftExtraSlugs}
                              revokedModuleSlugs={inviteDraftRevokedSlugs}
                              defaultExpanded={true}
                              onChange={(nextExtra, nextRevoked) => {
                                setInviteDraftExtraSlugs(nextExtra);
                                setInviteDraftRevokedSlugs(nextRevoked);
                              }}
                            />
                          )}

                          <div className="flex flex-wrap items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => setEditingInviteId(null)}
                              disabled={inviteSaveBusy}
                              className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs text-slate-700 cursor-pointer"
                            >
                              Abbrechen
                            </button>
                            <button
                              type="button"
                              onClick={() => handleSaveInviteEdit(inv)}
                              disabled={inviteSaveBusy}
                              className="px-3.5 py-1.5 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-medium disabled:opacity-50 cursor-pointer"
                            >
                              {inviteSaveBusy
                                ? 'Speichere...'
                                : 'Einladung speichern'}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Role Create / Edit Modal */}
      <RoleEditorModal
        isOpen={roleModalOpen}
        editingRole={editingRole}
        modules={modules}
        onClose={() => {
          setRoleModalOpen(false);
          setEditingRole(null);
        }}
        onSave={handleSaveRoleModal}
      />

      {/* Math Delete Confirm Modal (7C) for Custom Roles */}
      <MathDeleteConfirmModal
        open={Boolean(pendingDeleteRole)}
        entityType="Eigene Rolle"
        targetLabel={
          pendingDeleteRole
            ? `${pendingDeleteRole.name} (${pendingDeleteRole.slug})`
            : ''
        }
        description="Diese benutzerdefinierte Rolle wird dauerhaft entfernt. Falls sie noch aktiven Mitarbeitern oder offenen Einladungen zugewiesen ist, blockiert der Server das Löschen automatisch."
        confirmLabel="Rolle endgültig löschen"
        onCancel={() => setPendingDeleteRole(null)}
        onConfirm={handleConfirmDeleteRole}
      />
    </div>
  );
}
