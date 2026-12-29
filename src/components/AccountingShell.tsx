import React, { useState } from 'react';
import {
  ArrowLeftRight,
  BarChart3,
  Brain,
  Briefcase,
  Building2,
  Car,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CreditCard,
  Database,
  FileText,
  Globe,
  HardDrive,
  HeartPulse,
  Home,
  Key,
  Landmark,
  Layers,
  LayoutDashboard,
  LogOut,
  MoreHorizontal,
  Palette,
  Plus,
  Receipt,
  Settings,
  ShieldCheck,
  Sparkles,
  Sprout,
  TrendingUp,
  Upload,
  UserCheck,
  Users,
  Wallet,
  Wrench,
  X,
} from 'lucide-react';
import type {
  CloudflareStatusDto,
  ModuleDto,
  ObjectStorageStatusDto,
  SiteBundleDto,
  SiteDto,
} from '../lib/api.ts';
import {
  partitionMobileNavItems,
  pickModuleNavIconKey,
  type AccountingNavIconKey,
  type CoreShellCapabilities,
} from '../lib/coreShell.ts';

export type SystemViewKey =
  | null
  | 'dataflow'
  | 'database'
  | 'design'
  | 'memory'
  | 'sites'
  | 'agency'
  | 'apikeys'
  | 'stripe';

interface AccountingShellProps {
  bundle: SiteBundleDto | null;
  sites: SiteDto[];
  activeSiteId: number | null;
  userEmail: string | null | undefined;
  capabilities: CoreShellCapabilities;
  effectiveBuildMode: boolean;
  systemView: SystemViewKey;
  visibleRootModules: ModuleDto[];
  backendFeatureModules: ModuleDto[];
  activeRoot: ModuleDto | null;
  activeModule: ModuleDto | null;
  subModulesForRoot: ModuleDto[];
  deeperChildren: ModuleDto[];
  isActiveRootDirectlyAllowed: boolean;
  isSlugAllowedForAccess: (
    access: SiteBundleDto['access'] | null | undefined,
    slug: string
  ) => boolean;
  findFirstAllowedChild: (parentId: number) => ModuleDto | null;
  getModuleCount: (mod: ModuleDto) => number;
  storageStatus: ObjectStorageStatusDto | null;
  cloudflareStatus: CloudflareStatusDto | null;
  systemToolsOpen: boolean;
  onToggleSystemTools: () => void;
  importNotice: string | null;
  onDismissImportNotice: () => void;
  stripeReturnNotice: { status: 'success' | 'cancel'; recordId?: number } | null;
  onDismissStripeReturnNotice: () => void;
  error: string | null;
  onDismissError: () => void;
  onSelectSite: (siteId: number) => void;
  onSelectRootModule: (mod: ModuleDto) => void;
  onSelectSubModule: (mod: ModuleDto) => void;
  onSelectDirectModuleId: (moduleId: number) => void;
  onSelectSystemView: (
    view: SystemViewKey,
    agencyTab?: 'audit' | 'jobs' | 'team'
  ) => void;
  onToggleBuildMode: () => void;
  onOpenMasterAi: () => void;
  onOpenCreateModule: (parentId: number | null) => void;
  onRequestDeleteModule: (mod: ModuleDto) => void;
  onSignOut: () => void;
  children: React.ReactNode;
}

function renderNavIcon(key: AccountingNavIconKey, className = 'w-4 h-4 shrink-0') {
  switch (key) {
    case 'overview':
      return <LayoutDashboard className={className} />;
    case 'company':
      return <Building2 className={className} />;
    case 'vehicles':
      return <Car className={className} />;
    case 'honorar':
      return <FileText className={className} />;
    case 'employment':
      return <Briefcase className={className} />;
    case 'pension':
      return <Landmark className={className} />;
    case 'ams':
      return <UserCheck className={className} />;
    case 'realestate':
      return <Home className={className} />;
    case 'capital':
      return <TrendingUp className={className} />;
    case 'sickpay':
      return <HeartPulse className={className} />;
    case 'agriculture':
      return <Sprout className={className} />;
    case 'rksv':
      return <Receipt className={className} />;
    case 'reports':
      return <BarChart3 className={className} />;
    case 'expenses':
      return <Wallet className={className} />;
    case 'customers':
      return <Users className={className} />;
    default:
      return <Layers className={className} />;
  }
}

export function AccountingShell({
  bundle,
  sites,
  activeSiteId,
  userEmail,
  capabilities,
  effectiveBuildMode,
  systemView,
  visibleRootModules,
  backendFeatureModules,
  activeRoot,
  activeModule,
  subModulesForRoot,
  deeperChildren,
  isActiveRootDirectlyAllowed,
  isSlugAllowedForAccess,
  getModuleCount,
  storageStatus,
  cloudflareStatus,
  systemToolsOpen,
  onToggleSystemTools,
  importNotice,
  onDismissImportNotice,
  stripeReturnNotice,
  onDismissStripeReturnNotice,
  error,
  onDismissError,
  onSelectSite,
  onSelectRootModule,
  onSelectSubModule,
  onSelectDirectModuleId,
  onSelectSystemView,
  onToggleBuildMode,
  onOpenMasterAi,
  onOpenCreateModule,
  onRequestDeleteModule,
  onSignOut,
  children,
}: AccountingShellProps) {
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);

  const siteName = bundle?.site.name ?? 'Buchhaltung';
  const roleLabel = bundle?.access?.roleName || bundle?.access?.role || '';
  const mobileNav = partitionMobileNavItems(visibleRootModules, 4);
  const showMobileMoreButton =
    mobileNav.overflow.length > 0 || capabilities.isSuperAdmin;

  const systemMenuItems: Array<{
    id: string;
    label: string;
    icon: React.ReactNode;
    active: boolean;
    onClick: () => void;
  }> = [
    {
      id: 'dataflow',
      label: 'Datenfluss & Journal',
      icon: <ArrowLeftRight className="w-3.5 h-3.5 shrink-0 text-primary" />,
      active: systemView === 'dataflow',
      onClick: () => onSelectSystemView('dataflow'),
    },
    {
      id: 'database',
      label: 'Zentrale Datenbank',
      icon: <Database className="w-3.5 h-3.5 shrink-0 text-primary" />,
      active: systemView === 'database',
      onClick: () => onSelectSystemView('database'),
    },
    {
      id: 'design',
      label: 'Design-System',
      icon: <Palette className="w-3.5 h-3.5 shrink-0 text-primary" />,
      active: systemView === 'design',
      onClick: () => onSelectSystemView('design'),
    },
    {
      id: 'team',
      label: 'Team & Rechte',
      icon: <Users className="w-3.5 h-3.5 shrink-0 text-primary" />,
      active: systemView === 'agency',
      onClick: () => onSelectSystemView('agency', 'team'),
    },
    {
      id: 'audit',
      label: 'Audit-Log & Jobs',
      icon: <ShieldCheck className="w-3.5 h-3.5 shrink-0 text-primary" />,
      active: false,
      onClick: () => onSelectSystemView('agency', 'audit'),
    },
    {
      id: 'apikeys',
      label: 'KI-API-Keys',
      icon: <Key className="w-3.5 h-3.5 shrink-0 text-primary" />,
      active: systemView === 'apikeys',
      onClick: () => onSelectSystemView('apikeys'),
    },
    {
      id: 'stripe',
      label: 'Stripe & SEPA',
      icon: <CreditCard className="w-3.5 h-3.5 shrink-0 text-primary" />,
      active: systemView === 'stripe',
      onClick: () => onSelectSystemView('stripe'),
    },
    {
      id: 'sites',
      label: `Mandanten (${sites.length})`,
      icon: <Globe className="w-3.5 h-3.5 shrink-0 text-muted-foreground" />,
      active: systemView === 'sites',
      onClick: () => onSelectSystemView('sites'),
    },
    {
      id: 'memory',
      label: 'KI-Gedächtnis',
      icon: <Brain className="w-3.5 h-3.5 shrink-0 text-muted-foreground" />,
      active: systemView === 'memory',
      onClick: () => onSelectSystemView('memory'),
    },
  ];

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col lg:flex-row">
      {/* Desktop Sidebar (Deniz3 Architecture) */}
      <aside
        aria-label="Hauptnavigation"
        className="hidden lg:flex w-64 shrink-0 flex-col bg-sidebar border-r border-sidebar-border h-screen sticky top-0"
      >
        {/* Brand Header */}
        <div className="px-4 py-4 border-b border-sidebar-border space-y-2.5">
          <button
            type="button"
            onClick={() => onSelectSystemView(null)}
            className="w-full flex items-center gap-2.5 text-left group cursor-pointer"
          >
            <div className="w-9 h-9 rounded-xl bg-primary text-primary-foreground flex items-center justify-center shrink-0">
              <Receipt className="w-4 h-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-extrabold tracking-tight text-foreground font-display truncate">
                {siteName}
              </div>
              <div className="text-[11px] text-muted-foreground truncate">
                Buchhaltungs-Core
              </div>
            </div>
          </button>

          {sites.length > 1 && (
            <select
              value={activeSiteId ?? ''}
              onChange={(e) => onSelectSite(Number(e.target.value))}
              aria-label="Aktiven Mandanten wechseln"
              className="w-full px-2.5 py-1.5 rounded-lg border border-border bg-secondary text-xs text-foreground font-medium focus:outline-none focus:border-primary"
            >
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Accounting Modules Navigation */}
        <nav
          aria-label="Buchhaltungsmodule"
          className="flex-1 overflow-y-auto px-3 py-3 space-y-1"
        >
          <div className="px-2.5 pb-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            Module
          </div>

          {visibleRootModules.length === 0 ? (
            <div className="px-2.5 py-2 text-xs text-muted-foreground leading-relaxed">
              {capabilities.isSuperAdmin
                ? 'Noch keine Module aktiv.'
                : 'Keine freigegebenen Module.'}
            </div>
          ) : (
            visibleRootModules.map((mod) => {
              const isSelected = systemView === null && activeRoot?.id === mod.id;
              const isRootAllowed = isSlugAllowedForAccess(
                bundle?.access,
                mod.slug
              );
              const count = isRootAllowed ? getModuleCount(mod) : null;
              const iconKey = pickModuleNavIconKey(mod.slug, mod.name);

              return (
                <div
                  key={mod.id}
                  className={`rounded-lg flex items-center transition-colors ${
                    isSelected
                      ? 'bg-primary-soft text-primary'
                      : 'text-foreground/85 hover:bg-accent hover:text-foreground'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      onSelectSystemView(null);
                      onSelectRootModule(mod);
                    }}
                    className={`flex-1 min-w-0 py-2 text-sm flex items-center gap-2.5 text-left cursor-pointer ${
                      isSelected ? 'font-semibold' : 'font-medium'
                    } ${effectiveBuildMode ? 'pl-2.5 pr-1' : 'px-2.5'}`}
                  >
                    {renderNavIcon(iconKey, 'w-4 h-4 shrink-0')}
                    <span className="truncate flex-1">{mod.name}</span>
                    {count !== null && (
                      <span
                        className={`text-xs font-mono tabular-nums shrink-0 ${
                          isSelected ? 'text-primary' : 'text-muted-foreground'
                        }`}
                      >
                        {count}
                      </span>
                    )}
                    {effectiveBuildMode && !mod.frontendVisible && (
                      <span className="text-[10px] font-medium text-copper shrink-0">
                        Core
                      </span>
                    )}
                  </button>

                  {effectiveBuildMode && (
                    <button
                      type="button"
                      onClick={() => onRequestDeleteModule(mod)}
                      className="p-1.5 mr-1 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10 cursor-pointer shrink-0"
                      title={`Modul "${mod.name}" entfernen`}
                      aria-label={`Modul ${mod.name} entfernen`}
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              );
            })
          )}

          {/* SuperAdmin-only quick JSON Upload / New Module CTA */}
          {capabilities.canUploadModuleJson &&
            (effectiveBuildMode || visibleRootModules.length === 0) && (
              <button
                type="button"
                onClick={() => onOpenCreateModule(null)}
                className="w-full mt-2 px-2.5 py-2 rounded-lg border border-dashed border-border hover:border-primary/50 hover:bg-primary-soft/60 text-xs font-medium text-muted-foreground hover:text-primary flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Upload className="w-3.5 h-3.5 shrink-0" />
                <span>Modul / JSON hochladen</span>
              </button>
            )}
        </nav>

        {/* SuperAdmin-Only Build & System Section (strictly hidden for customers/employees) */}
        {capabilities.isSuperAdmin && (
          <div className="px-3 py-3 border-t border-sidebar-border space-y-2 bg-secondary/40">
            <div className="px-1 flex items-center justify-between text-[11px] font-medium text-muted-foreground">
              <span>SuperAdmin</span>
              <span className="font-mono text-[10px] text-primary">
                {effectiveBuildMode ? 'Build aktiv' : 'Standard'}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={onToggleBuildMode}
                aria-pressed={effectiveBuildMode}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 border transition-colors whitespace-nowrap cursor-pointer ${
                  effectiveBuildMode
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'bg-card border-border text-foreground hover:bg-accent'
                }`}
              >
                <Wrench className="w-3.5 h-3.5 shrink-0" />
                <span>Build</span>
              </button>

              <button
                type="button"
                onClick={onOpenMasterAi}
                className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-card hover:bg-accent border border-border text-foreground flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap cursor-pointer"
              >
                <Sparkles className="w-3.5 h-3.5 shrink-0 text-primary" />
                <span>KI-Assistent</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => onOpenCreateModule(null)}
              className="w-full px-2.5 py-1.5 rounded-lg bg-primary-soft hover:bg-primary/15 text-primary text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5 shrink-0" />
              <span>JSON-Modul hochladen</span>
            </button>

            {/* Collapsible Core System Tools */}
            <div>
              <button
                type="button"
                onClick={onToggleSystemTools}
                aria-expanded={systemToolsOpen}
                className="w-full px-2.5 py-1.5 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent flex items-center justify-between transition-colors cursor-pointer"
              >
                <span className="flex items-center gap-2">
                  <Settings className="w-3.5 h-3.5 shrink-0" />
                  <span>System &amp; Core</span>
                </span>
                {systemToolsOpen ? (
                  <ChevronUp className="w-3.5 h-3.5 shrink-0" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                )}
              </button>

              {systemToolsOpen && (
                <div className="mt-1.5 space-y-0.5 max-h-60 overflow-y-auto pr-0.5">
                  {systemMenuItems.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={item.onClick}
                      className={`w-full px-2.5 py-1.5 rounded-lg text-left text-xs flex items-center gap-2 transition-colors cursor-pointer ${
                        item.active
                          ? 'bg-primary-soft text-primary font-semibold'
                          : 'text-foreground/80 hover:bg-accent hover:text-foreground'
                      }`}
                    >
                      {item.icon}
                      <span className="truncate">{item.label}</span>
                    </button>
                  ))}

                  {backendFeatureModules.length > 0 && (
                    <div className="pt-2 mt-1.5 border-t border-border">
                      <div className="px-2.5 pb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground flex items-center justify-between">
                        <span>Backend-Module</span>
                        <span className="font-mono tabular-nums">
                          {backendFeatureModules.length}
                        </span>
                      </div>
                      {backendFeatureModules.map((bm) => (
                        <button
                          key={bm.id}
                          type="button"
                          onClick={() => {
                            onSelectSystemView(null);
                            onSelectDirectModuleId(bm.id);
                          }}
                          className="w-full px-2.5 py-1.5 rounded-lg text-left text-xs text-foreground/80 hover:bg-accent flex items-center justify-between gap-2 cursor-pointer"
                        >
                          <span className="truncate">{bm.name}</span>
                          <span className="text-[10px] font-mono text-muted-foreground shrink-0">
                            Core
                          </span>
                        </button>
                      ))}
                    </div>
                  )}

                  {(storageStatus || cloudflareStatus) && (
                    <div className="pt-2 mt-1.5 border-t border-border px-2.5 space-y-1 text-[10px] text-muted-foreground">
                      {storageStatus && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1">
                            <HardDrive className="w-3 h-3" />
                            Speicher
                          </span>
                          <span className="font-mono truncate">
                            {storageStatus.label}
                          </span>
                        </div>
                      )}
                      {cloudflareStatus && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1">
                            <Globe className="w-3 h-3" />
                            SSL
                          </span>
                          <span className="font-mono truncate">
                            {cloudflareStatus.label}
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Sidebar Footer: Account + Sign Out */}
        <div className="px-3 py-3 border-t border-sidebar-border flex items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium text-foreground truncate">
              {userEmail || 'Angemeldet'}
            </div>
            {!capabilities.isSuperAdmin && roleLabel && (
              <div className="text-[11px] text-muted-foreground truncate">
                {roleLabel}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={onSignOut}
            aria-label="Abmelden"
            title="Abmelden"
            className="p-2 rounded-lg border border-border bg-card hover:bg-accent text-muted-foreground hover:text-foreground transition-colors shrink-0 cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
          </button>
        </div>
      </aside>

      {/* Mobile Slim Top Header */}
      <header className="lg:hidden sticky top-0 z-20 h-14 px-4 bg-card border-b border-border flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => onSelectSystemView(null)}
          className="flex items-center gap-2.5 min-w-0 cursor-pointer"
        >
          <div className="w-8 h-8 rounded-lg bg-primary text-primary-foreground flex items-center justify-center shrink-0">
            <Receipt className="w-4 h-4" />
          </div>
          <span className="text-sm font-extrabold tracking-tight text-foreground font-display truncate">
            {siteName}
          </span>
        </button>

        <div className="flex items-center gap-2 shrink-0">
          {capabilities.isSuperAdmin && effectiveBuildMode && (
            <button
              type="button"
              onClick={onToggleBuildMode}
              className="px-2.5 py-1 rounded-lg bg-primary text-primary-foreground text-xs font-medium whitespace-nowrap cursor-pointer"
            >
              Build aktiv
            </button>
          )}
          <button
            type="button"
            onClick={onSignOut}
            aria-label="Abmelden"
            className="p-2 rounded-lg border border-border bg-card text-muted-foreground hover:text-foreground cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0 pb-16 lg:pb-0">
        {/* Submodule Bar (only when active root has submodules or SuperAdmin build mode is active) */}
        {systemView === null &&
          bundle &&
          activeRoot &&
          (subModulesForRoot.length > 0 || effectiveBuildMode) && (
            <div className="bg-card border-b border-border px-4 sm:px-6 py-2 flex items-center gap-1.5 overflow-x-auto">
              {isActiveRootDirectlyAllowed && (
                <button
                  type="button"
                  onClick={() => onSelectDirectModuleId(activeRoot.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    activeModule?.id === activeRoot.id
                      ? 'bg-primary-soft text-primary font-semibold'
                      : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                  }`}
                >
                  Übersicht
                </button>
              )}

              {subModulesForRoot.map((sub) => {
                const isSelected = activeModule?.id === sub.id;
                return (
                  <div
                    key={sub.id}
                    className={`rounded-lg flex items-center shrink-0 transition-colors ${
                      isSelected
                        ? 'bg-primary-soft text-primary'
                        : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectSubModule(sub)}
                      className={`py-1.5 text-xs whitespace-nowrap cursor-pointer flex items-center gap-1.5 ${
                        isSelected ? 'font-semibold' : 'font-medium'
                      } ${effectiveBuildMode ? 'pl-3 pr-1' : 'px-3'}`}
                    >
                      <span>{sub.name}</span>
                      {!sub.frontendVisible && (
                        <span className="text-[10px] text-copper">Core</span>
                      )}
                    </button>
                    {effectiveBuildMode && (
                      <button
                        type="button"
                        onClick={() => onRequestDeleteModule(sub)}
                        className="p-1 mr-0.5 rounded text-muted-foreground hover:text-destructive hover:bg-destructive/10 cursor-pointer"
                        title={`Untermodul "${sub.name}" entfernen`}
                        aria-label={`Untermodul ${sub.name} entfernen`}
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                );
              })}

              {deeperChildren.map((child) => (
                <div
                  key={child.id}
                  className="rounded-lg border border-border bg-card flex items-center shrink-0"
                >
                  <button
                    type="button"
                    onClick={() => onSelectDirectModuleId(child.id)}
                    className={`py-1.5 text-xs text-muted-foreground hover:text-foreground whitespace-nowrap cursor-pointer ${
                      effectiveBuildMode ? 'pl-2.5 pr-1' : 'px-2.5'
                    }`}
                  >
                    {child.name}
                  </button>
                  {effectiveBuildMode && (
                    <button
                      type="button"
                      onClick={() => onRequestDeleteModule(child)}
                      className="p-1 mr-0.5 rounded text-muted-foreground hover:text-destructive hover:bg-destructive/10 cursor-pointer"
                      title={`Untermodul "${child.name}" entfernen`}
                      aria-label={`Untermodul ${child.name} entfernen`}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              ))}

              {effectiveBuildMode && (
                <button
                  type="button"
                  onClick={() => onOpenCreateModule(activeRoot.id)}
                  className="px-2.5 py-1.5 rounded-lg border border-dashed border-border hover:border-primary/50 text-xs text-muted-foreground hover:text-primary flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  <span>Untermodul</span>
                </button>
              )}
            </div>
          )}

        {/* Inline Notices */}
        {importNotice && (
          <div className="mx-4 sm:mx-6 mt-4 p-3 rounded-xl border border-primary/25 bg-primary-soft text-xs text-foreground flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0 text-primary" />
              <span>{importNotice}</span>
            </div>
            <button
              type="button"
              onClick={onDismissImportNotice}
              className="font-medium text-primary hover:underline cursor-pointer shrink-0"
            >
              Schließen
            </button>
          </div>
        )}

        {stripeReturnNotice && (
          <div
            className={`mx-4 sm:mx-6 mt-4 p-3 rounded-xl border text-xs flex items-center justify-between gap-3 ${
              stripeReturnNotice.status === 'success'
                ? 'border-primary/25 bg-primary-soft text-foreground'
                : 'border-copper/30 bg-copper-soft text-foreground'
            }`}
          >
            <div className="flex items-center gap-2">
              <CheckCircle2
                className={`w-4 h-4 shrink-0 ${
                  stripeReturnNotice.status === 'success'
                    ? 'text-primary'
                    : 'text-copper'
                }`}
              />
              <span>
                {stripeReturnNotice.status === 'success'
                  ? `SEPA-Lastschrift${stripeReturnNotice.recordId ? ` für Datensatz #${stripeReturnNotice.recordId}` : ''} wurde eingereicht. Der Zahlungsstatus wird automatisch aktualisiert.`
                  : `SEPA-Checkout${stripeReturnNotice.recordId ? ` für Datensatz #${stripeReturnNotice.recordId}` : ''} wurde abgebrochen.`}
              </span>
            </div>
            <button
              type="button"
              onClick={onDismissStripeReturnNotice}
              className="font-medium opacity-80 hover:opacity-100 cursor-pointer shrink-0"
            >
              Schließen
            </button>
          </div>
        )}

        {error && (
          <div className="mx-4 sm:mx-6 mt-4 p-3 rounded-xl border border-destructive/25 bg-destructive/5 text-xs text-destructive flex items-center justify-between gap-3">
            <span>{error}</span>
            <button
              type="button"
              onClick={onDismissError}
              className="font-medium underline cursor-pointer shrink-0"
            >
              Schließen
            </button>
          </div>
        )}

        {/* Active View / Canvas */}
        {children}
      </div>

      {/* Mobile Compact Bottom Navigation Bar (Deniz3 Architecture) */}
      <nav
        aria-label="Mobile Navigation"
        className="lg:hidden fixed bottom-0 inset-x-0 z-30 h-16 bg-card/95 backdrop-blur border-t border-border px-2 flex items-center justify-around"
      >
        {mobileNav.primary.map((mod) => {
          const isSelected = systemView === null && activeRoot?.id === mod.id;
          const iconKey = pickModuleNavIconKey(mod.slug, mod.name);
          return (
            <button
              key={mod.id}
              type="button"
              onClick={() => {
                setMobileMoreOpen(false);
                onSelectSystemView(null);
                onSelectRootModule(mod);
              }}
              className={`flex flex-col items-center justify-center gap-1 px-2 py-1.5 rounded-lg min-w-0 flex-1 max-w-[96px] cursor-pointer transition-colors ${
                isSelected ? 'text-primary font-semibold' : 'text-muted-foreground'
              }`}
            >
              {renderNavIcon(iconKey, 'w-5 h-5 shrink-0')}
              <span className="text-[11px] truncate w-full text-center">
                {mod.name}
              </span>
            </button>
          );
        })}

        {showMobileMoreButton && (
          <button
            type="button"
            onClick={() => setMobileMoreOpen((v) => !v)}
            aria-expanded={mobileMoreOpen}
            className={`flex flex-col items-center justify-center gap-1 px-2 py-1.5 rounded-lg min-w-0 flex-1 max-w-[96px] cursor-pointer transition-colors ${
              mobileMoreOpen || systemView !== null
                ? 'text-primary font-semibold'
                : 'text-muted-foreground'
            }`}
          >
            <MoreHorizontal className="w-5 h-5 shrink-0" />
            <span className="text-[11px]">Mehr</span>
          </button>
        )}
      </nav>

      {/* Mobile Overflow & SuperAdmin Sheet */}
      {mobileMoreOpen && (
        <div
          className="lg:hidden fixed inset-0 z-40 bg-foreground/30 flex items-end"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMobileMoreOpen(false);
          }}
        >
          <div className="w-full max-h-[78vh] overflow-y-auto rounded-t-2xl bg-card border-t border-border p-4 pb-8 space-y-4">
            <div className="flex items-center justify-between">
              <span className="text-sm font-bold font-display text-foreground">
                Navigation &amp; Optionen
              </span>
              <button
                type="button"
                onClick={() => setMobileMoreOpen(false)}
                aria-label="Menü schließen"
                className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {sites.length > 1 && (
              <div className="space-y-1">
                <label
                  htmlFor="mobile-site-select"
                  className="text-xs font-medium text-muted-foreground"
                >
                  Mandant
                </label>
                <select
                  id="mobile-site-select"
                  value={activeSiteId ?? ''}
                  onChange={(e) => {
                    onSelectSite(Number(e.target.value));
                    setMobileMoreOpen(false);
                  }}
                  className="w-full px-3 py-2 rounded-lg border border-border bg-secondary text-xs text-foreground"
                >
                  {sites.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {mobileNav.overflow.length > 0 && (
              <div className="space-y-1">
                <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground px-1">
                  Weitere Module
                </div>
                {mobileNav.overflow.map((mod) => {
                  const iconKey = pickModuleNavIconKey(mod.slug, mod.name);
                  return (
                    <button
                      key={mod.id}
                      type="button"
                      onClick={() => {
                        onSelectSystemView(null);
                        onSelectRootModule(mod);
                        setMobileMoreOpen(false);
                      }}
                      className="w-full px-3 py-2.5 rounded-lg text-left text-sm font-medium text-foreground hover:bg-accent flex items-center gap-2.5 cursor-pointer"
                    >
                      {renderNavIcon(iconKey, 'w-4 h-4 shrink-0 text-primary')}
                      <span className="truncate">{mod.name}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {capabilities.isSuperAdmin && (
              <div className="space-y-2 pt-2 border-t border-border">
                <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground px-1">
                  SuperAdmin &amp; Build-Modus
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      onToggleBuildMode();
                      setMobileMoreOpen(false);
                    }}
                    className={`px-3 py-2 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 border cursor-pointer ${
                      effectiveBuildMode
                        ? 'bg-primary text-primary-foreground border-primary'
                        : 'bg-card border-border text-foreground'
                    }`}
                  >
                    <Wrench className="w-3.5 h-3.5" />
                    <span>{effectiveBuildMode ? 'Build aktiv' : 'Build-Modus'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onOpenCreateModule(null);
                      setMobileMoreOpen(false);
                    }}
                    className="px-3 py-2 rounded-lg text-xs font-semibold bg-primary-soft text-primary flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>JSON-Upload</span>
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-1.5 pt-1">
                  {systemMenuItems.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        item.onClick();
                        setMobileMoreOpen(false);
                      }}
                      className="px-2.5 py-2 rounded-lg text-left text-xs text-foreground hover:bg-accent border border-border/60 flex items-center gap-2 cursor-pointer"
                    >
                      {item.icon}
                      <span className="truncate">{item.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
