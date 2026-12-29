import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  CheckCircle2,
  Clock,
  RefreshCw,
  Search,
  ShieldCheck,
  Users,
  XCircle,
} from 'lucide-react';
import type {
  AppJobDto,
  AuditLogDto,
  CollectionDto,
  ModuleDto,
  RecordDto,
  SiteAccessDto,
  SiteRoleDto,
  TeamInviteDto,
  TeamMemberDto,
} from '../lib/api.ts';
import type { RoleFormPayload } from './RoleEditorModal.tsx';
import { TeamRolesSection } from './TeamRolesSection.tsx';

interface AgencyCockpitProps {
  siteId: number;
  siteName: string;
  siteOwnerId?: number;
  access: SiteAccessDto | null;
  modules: ModuleDto[];
  collections?: CollectionDto[];
  records?: RecordDto[];
  getToken?: () => Promise<string | null>;
  initialTab?: 'audit' | 'jobs' | 'team';
  onLoadAuditLogs: (filters: {
    q?: string;
    action?: string;
    targetType?: string;
  }) => Promise<AuditLogDto[]>;
  onLoadJobs: () => Promise<AppJobDto[]>;
  onLoadTeam: () => Promise<{
    members: TeamMemberDto[];
    invites: TeamInviteDto[];
    roles?: SiteRoleDto[];
  }>;
  onLoadRoles: () => Promise<SiteRoleDto[]>;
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
  onBack: () => void;
}

const ROLE_LABELS: Record<string, string> = {
  super_admin: 'Super-Admin',
  designer: 'Designer',
  support: 'Support',
  accounting: 'Buchhaltung',
  viewer: 'Viewer (Nur Lesen)',
  customer: 'Kunde (Kundenportal)',
};

export function AgencyCockpit({
  siteId,
  siteName,
  siteOwnerId,
  access,
  modules,
  collections = [],
  records = [],
  getToken,
  initialTab = 'audit',
  onLoadAuditLogs,
  onLoadJobs,
  onLoadTeam,
  onLoadRoles,
  onCreateRole,
  onUpdateRole,
  onDeleteRole,
  onCreateInvite,
  onUpdateInvite,
  onUpdateMember,
  onBack,
}: AgencyCockpitProps) {
  const [tab, setTab] = useState<'audit' | 'jobs' | 'team'>(initialTab);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  // Audit log state
  const [auditLogs, setAuditLogs] = useState<AuditLogDto[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditSearch, setAuditSearch] = useState('');
  const [auditAction, setAuditAction] = useState('');
  const [auditTargetType, setAuditTargetType] = useState('');

  // Jobs state
  const [jobs, setJobs] = useState<AppJobDto[]>([]);
  const [jobsLoading, setJobsLoading] = useState(false);

  // Team & Roles state
  const [members, setMembers] = useState<TeamMemberDto[]>([]);
  const [invites, setInvites] = useState<TeamInviteDto[]>([]);
  const [roles, setRoles] = useState<SiteRoleDto[]>([]);
  const [teamLoading, setTeamLoading] = useState(false);

  const [error, setError] = useState<string | null>(null);

  const fetchAudit = useCallback(
    async (qOverride?: string) => {
      if (!access?.isSuperAdmin) return;
      setAuditLoading(true);
      setError(null);
      try {
        const list = await onLoadAuditLogs({
          q: qOverride !== undefined ? qOverride : auditSearch,
          action: auditAction || undefined,
          targetType: auditTargetType || undefined,
        });
        setAuditLogs(list);
      } catch (err: any) {
        setError(err?.message || 'Audit-Log konnte nicht geladen werden.');
      } finally {
        setAuditLoading(false);
      }
    },
    [access?.isSuperAdmin, onLoadAuditLogs, auditSearch, auditAction, auditTargetType]
  );

  const fetchJobs = useCallback(async () => {
    setJobsLoading(true);
    setError(null);
    try {
      const list = await onLoadJobs();
      setJobs(list);
    } catch (err: any) {
      setError(err?.message || 'Jobs konnten nicht geladen werden.');
    } finally {
      setJobsLoading(false);
    }
  }, [onLoadJobs]);

  const fetchTeamAndRoles = useCallback(async () => {
    setTeamLoading(true);
    setError(null);
    try {
      const [teamRes, rolesRes] = await Promise.all([
        onLoadTeam(),
        access?.isSuperAdmin ? onLoadRoles() : Promise.resolve([]),
      ]);
      setMembers(teamRes.members);
      setInvites(teamRes.invites);
      setRoles(
        rolesRes.length > 0
          ? rolesRes
          : Array.isArray(teamRes.roles)
          ? teamRes.roles
          : []
      );
    } catch (err: any) {
      setError(
        err?.message || 'Team- und Rollendaten konnten nicht geladen werden.'
      );
    } finally {
      setTeamLoading(false);
    }
  }, [access?.isSuperAdmin, onLoadTeam, onLoadRoles]);

  useEffect(() => {
    if (tab === 'audit') fetchAudit();
  }, [tab, siteId, auditAction, auditTargetType, fetchAudit]);

  useEffect(() => {
    if (tab === 'jobs') fetchJobs();
    if (tab === 'team') fetchTeamAndRoles();
  }, [tab, siteId, fetchJobs, fetchTeamAndRoles]);

  const handleAuditSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    fetchAudit(auditSearch);
  };

  return (
    <div className="p-4 sm:p-6 max-w-6xl mx-auto space-y-6">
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
          <h1 className="text-lg sm:text-xl font-semibold text-slate-900 font-display">
            {tab === 'team'
              ? `Team & Rechte — ${siteName}`
              : `Agentur-Cockpit & Revisionssicheres Audit-Log — ${siteName}`}
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 mt-1">
            {tab === 'team'
              ? `Flexible Rollen, individuelle Modul-Freigaben und Team-Mitglieder für Site #${siteId}.`
              : `Append-Only Protokoll aller Datensatz- und Job-Mutationen, asynchrone Hintergrund-Jobs und Team-Rollen für Site #${siteId}.`}
          </p>
        </div>

        {access && (
          <div className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white text-xs space-y-0.5">
            <div className="text-slate-400">Aktive Rolle</div>
            <div className="font-semibold text-slate-900 flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
              <span>
                {access.roleName || ROLE_LABELS[access.role] || access.role}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Section Tabs */}
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 pb-3">
        {access?.isSuperAdmin && (
          <button
            type="button"
            onClick={() => setTab('audit')}
            className={`px-3.5 py-2 rounded-lg text-xs font-medium flex items-center gap-1.5 cursor-pointer ${
              tab === 'audit'
                ? 'bg-[#0F172A] text-white'
                : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-50'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Append-Only Audit-Log</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => setTab('jobs')}
          className={`px-3.5 py-2 rounded-lg text-xs font-medium flex items-center gap-1.5 cursor-pointer ${
            tab === 'jobs'
              ? 'bg-[#0F172A] text-white'
              : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-50'
          }`}
        >
          <Activity className="w-3.5 h-3.5" />
          <span>Hintergrund-Jobs</span>
        </button>
        <button
          type="button"
          onClick={() => setTab('team')}
          className={`px-3.5 py-2 rounded-lg text-xs font-medium flex items-center gap-1.5 cursor-pointer ${
            tab === 'team'
              ? 'bg-[#0F172A] text-white'
              : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-50'
          }`}
        >
          <Users className="w-3.5 h-3.5" />
          <span>Team &amp; Rechte</span>
        </button>
      </div>

      {error && (
        <div className="p-3 rounded-lg border border-red-200 bg-red-50 text-xs text-red-700">
          {error}
        </div>
      )}

      {tab === 'audit' && access?.isSuperAdmin && (
        <div className="space-y-4">
          <div className="border border-slate-200 bg-white rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
            <form
              onSubmit={handleAuditSearchSubmit}
              className="flex flex-wrap items-center gap-2.5 flex-1 min-w-[260px]"
            >
              <div className="relative flex-1 min-w-[220px]">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={auditSearch}
                  onChange={(e) => setAuditSearch(e.target.value)}
                  placeholder="Suche nach Akteur, Collection, Record-ID, Aktion oder Inhalt..."
                  className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-300 bg-slate-50 text-xs text-slate-900 focus:outline-none focus:bg-white focus:border-slate-500"
                />
              </div>
              <select
                value={auditAction}
                onChange={(e) => setAuditAction(e.target.value)}
                aria-label="Nach Aktion filtern"
                className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-800"
              >
                <option value="">Alle Aktionen</option>
                <option value="record.create">record.create</option>
                <option value="record.update">record.update</option>
                <option value="record.delete">record.delete</option>
                <option value="job.queued">job.queued</option>
                <option value="job.running">job.running</option>
                <option value="job.completed">job.completed</option>
                <option value="job.failed">job.failed</option>
                <option value="bundle.import">bundle.import</option>
                <option value="role.create">role.create</option>
                <option value="role.update">role.update</option>
                <option value="role.delete">role.delete</option>
                <option value="team.create_invite">team.create_invite</option>
                <option value="team.update_invite">team.update_invite</option>
                <option value="team.update_member">team.update_member</option>
              </select>
              <select
                value={auditTargetType}
                onChange={(e) => setAuditTargetType(e.target.value)}
                aria-label="Nach Zieltyp filtern"
                className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-800"
              >
                <option value="">Alle Zieltypen</option>
                <option value="siteRecord">siteRecord</option>
                <option value="appJob">appJob</option>
                <option value="site">site</option>
                <option value="siteRole">siteRole</option>
                <option value="siteMembership">siteMembership</option>
                <option value="teamInvite">teamInvite</option>
              </select>
              <button
                type="submit"
                disabled={auditLoading}
                className="px-3.5 py-1.5 rounded-lg bg-[#0F172A] hover:bg-slate-800 text-white text-xs font-medium cursor-pointer"
              >
                {auditLoading ? 'Suche...' : 'Suchen'}
              </button>
            </form>

            <button
              type="button"
              onClick={() => fetchAudit()}
              className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs text-slate-700 flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${auditLoading ? 'animate-spin' : ''}`} />
              <span>Aktualisieren</span>
            </button>
          </div>

          <div className="border border-slate-200 bg-white rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-slate-800">
                Unveränderbare Protokolleinträge ({auditLogs.length})
              </span>
              <span className="text-[11px] text-slate-500">
                Revisionssicher (Append-Only · Vorher/Nachher bis 600 Zeichen)
              </span>
            </div>

            {auditLogs.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                {auditLoading
                  ? 'Lade Audit-Einträge...'
                  : 'Keine passenden Audit-Einträge gefunden.'}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-slate-500">
                      <th className="py-2.5 px-4 font-medium">Zeitstempel</th>
                      <th className="py-2.5 px-4 font-medium">Akteur</th>
                      <th className="py-2.5 px-4 font-medium">Aktion</th>
                      <th className="py-2.5 px-4 font-medium">Collection / Ziel</th>
                      <th className="py-2.5 px-4 font-medium">Vorher</th>
                      <th className="py-2.5 px-4 font-medium">Nachher</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {auditLogs.map((entry) => (
                      <tr key={entry.id} className="hover:bg-slate-50/70 align-top">
                        <td className="py-2.5 px-4 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                          {new Date(entry.createdAt).toLocaleString('de-DE')}
                        </td>
                        <td className="py-2.5 px-4 text-slate-800">
                          <div className="font-medium break-all">{entry.actorEmail || 'system'}</div>
                          <div className="text-[10px] text-slate-400 font-mono">
                            site #{entry.siteId ?? siteId}
                          </div>
                        </td>
                        <td className="py-2.5 px-4 whitespace-nowrap">
                          <span className="px-2 py-0.5 rounded bg-slate-100 border border-slate-200 font-mono text-[11px] text-slate-800">
                            {entry.action}
                          </span>
                        </td>
                        <td className="py-2.5 px-4">
                          <div className="font-medium text-slate-900">
                            {entry.tenantName || entry.targetType}
                          </div>
                          <div className="text-[11px] font-mono text-slate-500">
                            {entry.targetType} #{entry.targetId}
                          </div>
                        </td>
                        <td className="py-2.5 px-4 max-w-[260px]">
                          <pre className="text-[11px] font-mono text-slate-600 whitespace-pre-wrap break-all bg-slate-50 p-1.5 rounded border border-slate-200 max-h-28 overflow-y-auto">
                            {entry.beforeSummary}
                          </pre>
                        </td>
                        <td className="py-2.5 px-4 max-w-[260px]">
                          <pre className="text-[11px] font-mono text-slate-800 whitespace-pre-wrap break-all bg-slate-50 p-1.5 rounded border border-slate-200 max-h-28 overflow-y-auto">
                            {entry.afterSummary}
                          </pre>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'jobs' && (
        <div className="border border-slate-200 bg-white rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-800">
              Letzte Hintergrund-Jobs ({jobs.length})
            </span>
            <button
              type="button"
              onClick={fetchJobs}
              className="px-3 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${jobsLoading ? 'animate-spin' : ''}`} />
              <span>Aktualisieren</span>
            </button>
          </div>
          {jobs.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">
              {jobsLoading ? 'Lade Jobs...' : 'Noch keine Hintergrund-Jobs ausgeführt.'}
            </div>
          ) : (
            <div className="divide-y divide-slate-200">
              {jobs.map((job) => (
                <div key={job.id} className="p-4 text-xs space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {job.status === 'completed' ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                      ) : job.status === 'failed' ? (
                        <XCircle className="w-4 h-4 text-red-600" />
                      ) : (
                        <Clock className="w-4 h-4 text-amber-600" />
                      )}
                      <span className="font-semibold text-slate-900">
                        {job.jobType}
                      </span>
                      <span className="font-mono text-[11px] text-slate-500">
                        {job.id}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="px-2 py-0.5 rounded bg-slate-100 border border-slate-200 font-mono text-[11px]">
                        {job.status} ({job.progressPercent}%)
                      </span>
                      <span className="text-[11px] text-slate-400 font-mono">
                        {new Date(job.updatedAt).toLocaleString('de-DE')}
                      </span>
                    </div>
                  </div>
                  <div className="text-slate-600">{job.progressMessage}</div>
                  {job.errorMessage && (
                    <div className="p-2 rounded bg-red-50 border border-red-200 text-red-700">
                      {job.errorMessage}
                    </div>
                  )}
                  {job.resultJson && (
                    <pre className="p-2 rounded bg-slate-50 border border-slate-200 font-mono text-[11px] text-slate-700 overflow-x-auto max-h-36">
                      {JSON.stringify(job.resultJson, null, 2)}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'team' && (
        <TeamRolesSection
          siteId={siteId}
          siteOwnerId={siteOwnerId}
          access={access}
          modules={modules}
          collections={collections}
          records={records}
          getToken={getToken}
          roles={roles}
          members={members}
          invites={invites}
          loading={teamLoading}
          onRefresh={fetchTeamAndRoles}
          onCreateRole={async (payload) => {
            await onCreateRole(payload);
            await fetchAudit();
          }}
          onUpdateRole={async (roleId, payload) => {
            await onUpdateRole(roleId, payload);
            await fetchAudit();
          }}
          onDeleteRole={async (roleId) => {
            await onDeleteRole(roleId);
            await fetchAudit();
          }}
          onCreateInvite={async (input) => {
            await onCreateInvite(input);
            await fetchAudit();
          }}
          onUpdateInvite={async (inviteId, patch) => {
            await onUpdateInvite(inviteId, patch);
            await fetchAudit();
          }}
          onUpdateMember={async (memberId, patch) => {
            await onUpdateMember(memberId, patch);
            await fetchAudit();
          }}
        />
      )}
    </div>
  );
}
