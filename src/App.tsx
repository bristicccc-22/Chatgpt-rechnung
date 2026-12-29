import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  clearAuthSession,
  getCurrentAuthToken,
  subscribeAuth,
  type AuthSessionUser,
} from './lib/supabaseAuth.ts';
import {
  api,
  type AppJobDto,
  type CloudflareStatusDto,
  type ModuleDto,
  type ObjectStorageStatusDto,
  type SiteBundleDto,
  type SiteDto,
} from './lib/api.ts';
import {
  applyPreparedBundleImport,
  formatBundleImportFeedback,
  prepareBundleFileImport,
  prepareBundleJsonImport,
  resolvePostImportSelection,
  type BundleImportScope,
  type PreparedBundleImport,
} from './lib/bundleImport.ts';
import {
  resolveEffectiveBuildMode,
  resolveShellCapabilities,
  resolveUnifiedAccountingTokens,
} from './lib/coreShell.ts';
import { buildOverviewModuleExportBundle } from './lib/overviewTaxEngine.ts';
import { buildCompanyModuleExportBundle } from './lib/invoicingEngine.ts';
import {
  AccountingShell,
  type SystemViewKey,
} from './components/AccountingShell.tsx';
import { AuthGate } from './components/AuthGate.tsx';
import { AppCanvas } from './components/AppCanvas.tsx';
import { BundleImportModal } from './components/BundleImportModal.tsx';
import { CreateModuleModal } from './components/CreateModuleModal.tsx';
import { MathDeleteConfirmModal } from './components/MathDeleteConfirmModal.tsx';
import { clearAuthImageCache } from './components/RecordFieldWidgets.tsx';

// PERF-01: Lazy-load heavy admin, settings & studio views to keep initial bundle lean
const AgencyCockpit = lazy(() =>
  import('./components/AgencyCockpit.tsx').then((m) => ({
    default: m.AgencyCockpit,
  }))
);
const BuilderDrawer = lazy(() =>
  import('./components/BuilderDrawer.tsx').then((m) => ({
    default: m.BuilderDrawer,
  }))
);
const DesignStudio = lazy(() =>
  import('./components/DesignStudio.tsx').then((m) => ({
    default: m.DesignStudio,
  }))
);
const DatabaseStudio = lazy(() =>
  import('./components/DatabaseStudio.tsx').then((m) => ({
    default: m.DatabaseStudio,
  }))
);
const MemoryCockpit = lazy(() =>
  import('./components/MemoryCockpit.tsx').then((m) => ({
    default: m.MemoryCockpit,
  }))
);
const SitesManager = lazy(() =>
  import('./components/SitesManager.tsx').then((m) => ({
    default: m.SitesManager,
  }))
);
const ApiKeySettings = lazy(() =>
  import('./components/ApiKeySettings.tsx').then((m) => ({
    default: m.ApiKeySettings,
  }))
);
const StripeSettings = lazy(() =>
  import('./components/StripeSettings.tsx').then((m) => ({
    default: m.StripeSettings,
  }))
);
const AccountingDataflowView = lazy(() =>
  import('./components/AccountingDataflowView.tsx').then((m) => ({
    default: m.AccountingDataflowView,
  }))
);
const CustomerInvoicePortal = lazy(() =>
  import('./components/CustomerInvoicePortal.tsx').then((m) => ({
    default: m.CustomerInvoicePortal,
  }))
);

function matchPortalInvoiceToken(pathname: string): string | null {
  const m = pathname.match(/^\/portal\/invoice\/([A-Za-z0-9_-]{32,128})\/?$/);
  return m ? m[1] : null;
}

function LazyViewFallback() {
  return (
    <div className="flex-1 p-8 max-w-6xl mx-auto w-full space-y-4">
      <div className="h-7 w-48 rounded-lg bg-secondary animate-pulse" />
      <div className="h-56 w-full rounded-xl bg-secondary/70 animate-pulse" />
    </div>
  );
}

export default function App() {
  const portalToken = matchPortalInvoiceToken(window.location.pathname);
  if (portalToken) {
    return (
      <Suspense
        fallback={
          <div className="min-h-screen bg-background text-muted-foreground flex items-center justify-center text-sm">
            Beleg wird geladen…
          </div>
        }
      >
        <CustomerInvoicePortal portalToken={portalToken} />
      </Suspense>
    );
  }
  return <AuthenticatedAccountingApp />;
}

function AuthenticatedAccountingApp() {

  const [authUser, setAuthUser] = useState<AuthSessionUser | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [idToken, setIdToken] = useState<string | null>(null);

  const [sites, setSites] = useState<SiteDto[]>([]);
  const [activeSiteId, setActiveSiteId] = useState<number | null>(null);
  const [bundle, setBundle] = useState<SiteBundleDto | null>(null);

  // Navigation state: selected root module & active submodule path
  const [selectedRootId, setSelectedRootId] = useState<number | null>(null);
  const [selectedModuleId, setSelectedModuleId] = useState<number | null>(null);

  // App-First controls
  const [systemView, setSystemView] = useState<SystemViewKey>(null);
  const [agencyTab, setAgencyTab] = useState<'audit' | 'jobs' | 'team'>('audit');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [buildMode, setBuildMode] = useState(false);
  const [showBackendInBar, setShowBackendInBar] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<'master' | 'module'>('master');
  const [autonomyMode, setAutonomyMode] = useState<
    'autonomous' | 'approval_required'
  >('approval_required');

  // Create module / submodule modal target (undefined = closed, null = root, number = parentId)
  const [createTargetParentId, setCreateTargetParentId] = useState<
    number | null | undefined
  >(undefined);
  const [confirmDeleteMod, setConfirmDeleteMod] = useState<ModuleDto | null>(
    null
  );

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [stripeReturnNotice, setStripeReturnNotice] = useState<{
    status: 'success' | 'cancel';
    recordId?: number;
  } | null>(null);
  const [pendingCheckoutModuleId, setPendingCheckoutModuleId] = useState<
    number | null
  >(null);
  const [storageStatus, setStorageStatus] =
    useState<ObjectStorageStatusDto | null>(null);
  const [cloudflareStatus, setCloudflareStatus] =
    useState<CloudflareStatusDto | null>(null);

  const [pendingImport, setPendingImport] =
    useState<PreparedBundleImport | null>(null);
  const [applyingImport, setApplyingImport] = useState(false);

  const activeSiteIdRef = useRef<number | null>(activeSiteId);
  useEffect(() => {
    activeSiteIdRef.current = activeSiteId;
  }, [activeSiteId]);

  const authUserRef = useRef<AuthSessionUser | null>(authUser);
  useEffect(() => {
    authUserRef.current = authUser;
  }, [authUser]);

  const bundleRequestSeqRef = useRef(0);
  const bundleAbortRef = useRef<AbortController | null>(null);
  const jobPollAbortRef = useRef<AbortController | null>(null);

  const abortActiveJobPolling = useCallback(() => {
    jobPollAbortRef.current?.abort();
    jobPollAbortRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      bundleAbortRef.current?.abort();
      bundleAbortRef.current = null;
      jobPollAbortRef.current?.abort();
      jobPollAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    const tok = getCurrentAuthToken();
    if (!settingsOpen || !bundle?.access?.isSuperAdmin || !tok) return;
    let active = true;
    api
      .getStorageStatus(tok, activeSiteId ?? undefined)
      .then((res) => {
        if (active) setStorageStatus(res);
      })
      .catch(() => {
        // Non-blocking read-only status indicator
      });
    api
      .getCloudflareStatus(tok, activeSiteId ?? undefined)
      .then((res) => {
        if (active) setCloudflareStatus(res);
      })
      .catch(() => {
        // Non-blocking read-only status indicator
      });
    return () => {
      active = false;
    };
  }, [settingsOpen, bundle?.access?.isSuperAdmin, activeSiteId]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const checkoutState = params.get('stripe_checkout');
    if (checkoutState === 'success' || checkoutState === 'cancel') {
      const recNum = Number(params.get('recordId'));
      const modNum = Number(params.get('moduleId'));
      setStripeReturnNotice({
        status: checkoutState,
        recordId: Number.isInteger(recNum) && recNum > 0 ? recNum : undefined,
      });
      if (Number.isInteger(modNum) && modNum > 0) {
        setPendingCheckoutModuleId(modNum);
      }
      params.delete('stripe_checkout');
      params.delete('recordId');
      params.delete('moduleId');
      const nextQs = params.toString();
      const cleanUrl = `${window.location.pathname}${nextQs ? `?${nextQs}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', cleanUrl);
    }
  }, []);

  const resetSensitiveAppState = useCallback(() => {
    bundleRequestSeqRef.current += 1;
    bundleAbortRef.current?.abort();
    bundleAbortRef.current = null;
    abortActiveJobPolling();
    clearAuthImageCache();
    setIdToken(null);
    setSites([]);
    setActiveSiteId(null);
    setBundle(null);
    setSelectedRootId(null);
    setSelectedModuleId(null);
    setSystemView(null);
    setSettingsOpen(false);
    setBuildMode(false);
    setShowBackendInBar(false);
    setDrawerOpen(false);
    setCreateTargetParentId(undefined);
    setConfirmDeleteMod(null);
    setLoading(false);
    setError(null);
    setImportNotice(null);
    setStripeReturnNotice(null);
    setPendingCheckoutModuleId(null);
    setStorageStatus(null);
    setCloudflareStatus(null);
    setPendingImport(null);
    setApplyingImport(false);
  }, [abortActiveJobPolling]);

  const handleSignOut = useCallback(async () => {
    resetSensitiveAppState();
    clearAuthSession();
  }, [resetSensitiveAppState]);

  useEffect(() => {
    const unsub = subscribeAuth((session) => {
      if (session) {
        setAuthUser(session.user);
        setIdToken(session.token);
      } else {
        setAuthUser(null);
        resetSensitiveAppState();
      }
      setAuthReady(true);
    });
    return () => unsub();
  }, [resetSensitiveAppState]);

  const refreshToken = useCallback(async () => {
    const tok = getCurrentAuthToken();
    setIdToken((prev) => (prev === tok ? prev : tok));
    return tok;
  }, []);

  const isSlugAllowedForAccess = useCallback(
    (
      access: SiteBundleDto['access'] | null | undefined,
      slug: string
    ): boolean => {
      if (!access || access.isSuperAdmin || access.role === 'customer') {
        return true;
      }
      if (!Array.isArray(access.allowedModuleSlugs)) {
        return true;
      }
      return access.allowedModuleSlugs.includes(
        String(slug || '').trim().toLowerCase()
      );
    },
    []
  );

  const findFirstAllowedSelection = useCallback(
    (
      nextBundle: SiteBundleDto,
      includeBackend: boolean
    ): { rootId: number | null; moduleId: number | null } => {
      const access = nextBundle.access;
      const featureMods = nextBundle.modules
        .filter((m) => m.moduleType === 'feature')
        .slice()
        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id - b.id);

      const visibleMods = featureMods.filter((m) =>
        includeBackend && access?.isSuperAdmin ? true : m.frontendVisible
      );

      const roots = visibleMods.filter((m) => m.parentId === null);

      const findAllowedDescendant = (parentId: number): ModuleDto | null => {
        const direct = visibleMods.filter((m) => m.parentId === parentId);
        for (const child of direct) {
          if (isSlugAllowedForAccess(access, child.slug)) {
            return child;
          }
          const deeper = findAllowedDescendant(child.id);
          if (deeper) return deeper;
        }
        return null;
      };

      for (const root of roots) {
        if (isSlugAllowedForAccess(access, root.slug)) {
          return { rootId: root.id, moduleId: root.id };
        }
        const allowedChild = findAllowedDescendant(root.id);
        if (allowedChild) {
          return { rootId: root.id, moduleId: allowedChild.id };
        }
      }

      const fallbackAllowed = visibleMods.find((m) =>
        isSlugAllowedForAccess(access, m.slug)
      );
      if (fallbackAllowed) {
        return {
          rootId: fallbackAllowed.parentId ?? fallbackAllowed.id,
          moduleId: fallbackAllowed.id,
        };
      }

      return { rootId: null, moduleId: null };
    },
    [isSlugAllowedForAccess]
  );

  const syncSelectionAfterBundle = useCallback(
    (nextBundle: SiteBundleDto) => {
      const access = nextBundle.access;
      const includeBackend = Boolean(access?.isSuperAdmin && showBackendInBar);
      const firstAllowed = findFirstAllowedSelection(nextBundle, includeBackend);

      const featureMods = nextBundle.modules.filter(
        (m) => m.moduleType === 'feature'
      );

      const resolveRootForModule = (mod: ModuleDto): number => {
        let cur: ModuleDto | undefined = mod;
        let safety = 0;
        while (cur?.parentId !== null && cur?.parentId !== undefined && safety < 10) {
          const parent = featureMods.find((m) => m.id === cur!.parentId);
          if (!parent) break;
          cur = parent;
          safety += 1;
        }
        return cur?.id ?? mod.id;
      };

      setSelectedModuleId((prevMod) => {
        if (prevMod) {
          const existing = featureMods.find((m) => m.id === prevMod);
          if (
            existing &&
            (includeBackend || existing.frontendVisible) &&
            isSlugAllowedForAccess(access, existing.slug)
          ) {
            setSelectedRootId(resolveRootForModule(existing));
            return prevMod;
          }
        }
        setSelectedRootId(firstAllowed.rootId);
        return firstAllowed.moduleId;
      });
    },
    [showBackendInBar, findFirstAllowedSelection, isSlugAllowedForAccess]
  );

  const loadSitesAndInitialBundle = useCallback(
    async (tok: string, preferredSiteId?: number) => {
      const reqSeq = ++bundleRequestSeqRef.current;
      bundleAbortRef.current?.abort();
      const controller = new AbortController();
      bundleAbortRef.current = controller;

      setLoading(true);
      setError(null);
      try {
        const siteList = await api.listSites(tok);
        if (reqSeq !== bundleRequestSeqRef.current || controller.signal.aborted) {
          return;
        }
        setSites(siteList);

        const pathSlug = window.location.pathname.startsWith('/site/')
          ? window.location.pathname.replace('/site/', '').split('/')[0]
          : null;
        const searchSlug = new URLSearchParams(window.location.search).get('site');
        const targetSlug = pathSlug || searchSlug;

        let targetId = preferredSiteId;
        if (!targetId && targetSlug) {
          const match = siteList.find(
            (s) => s.slug === targetSlug || s.domain === targetSlug
          );
          if (match) targetId = match.id;
        }
        if (!targetId) {
          targetId = siteList[0]?.id ?? null;
        }

        setActiveSiteId((prev) => {
          if (prev !== targetId) {
            clearAuthImageCache();
          }
          return targetId;
        });
        if (targetId) {
          const siteBundle = await api.getSiteBundle(
            tok,
            targetId,
            controller.signal
          );
          if (reqSeq !== bundleRequestSeqRef.current || controller.signal.aborted) {
            return;
          }
          setBundle(siteBundle);
          syncSelectionAfterBundle(siteBundle);
        } else {
          setBundle(null);
        }
      } catch (err: any) {
        if (
          err?.name === 'AbortError' ||
          reqSeq !== bundleRequestSeqRef.current ||
          controller.signal.aborted
        ) {
          return;
        }
        setError(err?.message || 'Daten konnten nicht geladen werden.');
      } finally {
        if (reqSeq === bundleRequestSeqRef.current && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    },
    [syncSelectionAfterBundle]
  );

  // BUG-04a: Decouple initial site load from hourly Firebase token refreshes.
  // Trigger ONLY when the authenticated user UID changes, preserving activeSiteIdRef if already chosen.
  const currentUserUid = authUser?.uid ?? null;
  const loadSitesAndInitialBundleRef = useRef(loadSitesAndInitialBundle);
  useEffect(() => {
    loadSitesAndInitialBundleRef.current = loadSitesAndInitialBundle;
  }, [loadSitesAndInitialBundle]);

  useEffect(() => {
    if (!currentUserUid) return;
    let active = true;
    (async () => {
      const tok = getCurrentAuthToken();
      if (!active || !tok) return;
      setIdToken((prev) => (prev === tok ? prev : tok));
      await loadSitesAndInitialBundleRef.current(
        tok,
        activeSiteIdRef.current ?? undefined
      );
    })();
    return () => {
      active = false;
    };
  }, [currentUserUid]);

  useEffect(() => {
    if (!pendingCheckoutModuleId || !bundle) return;
    const match = bundle.modules.find((m) => m.id === pendingCheckoutModuleId);
    if (match) {
      setSelectedModuleId(match.id);
      if (match.parentId === null) {
        setSelectedRootId(match.id);
      } else {
        setSelectedRootId(match.parentId);
      }
    }
    setPendingCheckoutModuleId(null);
  }, [pendingCheckoutModuleId, bundle]);

  const fetchAndApplyActiveBundle = useCallback(
    async (siteIdOverride?: number): Promise<SiteBundleDto | null> => {
      const tok = await refreshToken();
      const targetId = siteIdOverride ?? activeSiteIdRef.current ?? activeSiteId;
      if (!tok || !targetId) return null;
      const reqSeq = ++bundleRequestSeqRef.current;
      bundleAbortRef.current?.abort();
      const controller = new AbortController();
      bundleAbortRef.current = controller;
      try {
        const next = await api.getSiteBundle(tok, targetId, controller.signal);
        if (
          reqSeq !== bundleRequestSeqRef.current ||
          controller.signal.aborted ||
          (activeSiteIdRef.current !== null &&
            activeSiteIdRef.current !== next.site.id)
        ) {
          return null;
        }
        setBundle(next);
        setSites((prev) =>
          prev.map((s) => (s.id === next.site.id ? next.site : s))
        );
        syncSelectionAfterBundle(next);
        return next;
      } catch (err: any) {
        if (err?.name === 'AbortError' || controller.signal.aborted) {
          return null;
        }
        throw err;
      }
    },
    [refreshToken, activeSiteId, syncSelectionAfterBundle]
  );

  const reloadActiveBundle = useCallback(
    async (siteIdOverride?: number): Promise<void> => {
      await fetchAndApplyActiveBundle(siteIdOverride);
    },
    [fetchAndApplyActiveBundle]
  );

  useEffect(() => {
    if (bundle && !resolveShellCapabilities(bundle.access).isSuperAdmin) {
      setSystemView(null);
      setBuildMode(false);
      setDrawerOpen(false);
      setSettingsOpen(false);
    }
  }, [bundle]);

  if (!authReady) {
    return (
      <div className="min-h-screen bg-background text-muted-foreground flex items-center justify-center text-sm">
        Lade Buchhaltung...
      </div>
    );
  }

  if (!authUser || !idToken) {
    return <AuthGate />;
  }

  const capabilities = resolveShellCapabilities(bundle?.access);
  const isSuperAdmin = capabilities.isSuperAdmin;
  const effectiveBuildMode = resolveEffectiveBuildMode(bundle?.access, buildMode);

  const allFeatureModules =
    bundle?.modules.filter((m) => m.moduleType === 'feature') ?? [];

  const backendFeatureModules = allFeatureModules.filter(
    (m) => !m.frontendVisible
  );

  const hasAllowedInSubtree = (modId: number, depth = 0): boolean => {
    if (depth > 8) return false;
    const target = allFeatureModules.find((m) => m.id === modId);
    if (!target) return false;
    if (
      (effectiveBuildMode && showBackendInBar ? true : target.frontendVisible) &&
      isSlugAllowedForAccess(bundle?.access, target.slug)
    ) {
      return true;
    }
    return allFeatureModules
      .filter((m) => m.parentId === modId)
      .some((child) => hasAllowedInSubtree(child.id, depth + 1));
  };

  const findFirstAllowedChild = (parentId: number): ModuleDto | null => {
    const direct = allFeatureModules
      .filter(
        (m) =>
          m.parentId === parentId &&
          (effectiveBuildMode && showBackendInBar ? true : m.frontendVisible)
      )
      .slice()
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id - b.id);
    for (const child of direct) {
      if (isSlugAllowedForAccess(bundle?.access, child.slug)) return child;
      const deeper = findFirstAllowedChild(child.id);
      if (deeper) return deeper;
    }
    return null;
  };

  const visibleRootModules = allFeatureModules.filter(
    (m) =>
      m.parentId === null &&
      (effectiveBuildMode && showBackendInBar ? true : m.frontendVisible) &&
      hasAllowedInSubtree(m.id)
  );

  const selectedModObjRaw =
    allFeatureModules.find((m) => m.id === selectedModuleId) ?? null;
  const selectedModObj =
    selectedModObjRaw &&
    isSlugAllowedForAccess(bundle?.access, selectedModObjRaw.slug)
      ? selectedModObjRaw
      : null;

  const activeRoot =
    visibleRootModules.find((m) => m.id === selectedRootId) ??
    (selectedModObj && !selectedModObj.frontendVisible
      ? selectedModObj.parentId
        ? allFeatureModules.find((m) => m.id === selectedModObj.parentId) ??
          selectedModObj
        : selectedModObj
      : null) ??
    visibleRootModules[0] ??
    null;

  const isActiveRootDirectlyAllowed = Boolean(
    activeRoot && isSlugAllowedForAccess(bundle?.access, activeRoot.slug)
  );

  const subModulesForRoot = activeRoot
    ? allFeatureModules.filter(
        (m) =>
          m.parentId === activeRoot.id &&
          (effectiveBuildMode && showBackendInBar
            ? true
            : m.frontendVisible || selectedModuleId === m.id) &&
          hasAllowedInSubtree(m.id)
      )
    : [];

  const activeModule: ModuleDto | null =
    selectedModObj ??
    (activeRoot
      ? isActiveRootDirectlyAllowed
        ? activeRoot
        : findFirstAllowedChild(activeRoot.id)
      : null);

  // Deeper level children if selected submodule itself has children
  const deeperChildren =
    activeModule && activeModule.id !== activeRoot?.id
      ? allFeatureModules.filter(
          (m) =>
            m.parentId === activeModule.id &&
            (effectiveBuildMode && showBackendInBar
              ? true
              : m.frontendVisible) &&
            hasAllowedInSubtree(m.id)
        )
      : [];

  const getBreadcrumbNames = (mod: ModuleDto | null): string[] => {
    if (!mod || !bundle) return [];
    const chain: string[] = [];
    let current: ModuleDto | undefined = mod;
    let safety = 0;
    while (current && safety < 10) {
      chain.unshift(current.name);
      current = current.parentId
        ? bundle.modules.find((m) => m.id === current!.parentId)
        : undefined;
      safety += 1;
    }
    return chain;
  };

  const getModuleCount = (mod: ModuleDto): number => {
    if (!bundle) return 0;
    if (mod.stateJson.boundCollection) {
      const col = bundle.collections.find(
        (c) => c.name === mod.stateJson.boundCollection
      );
      if (col) {
        if (bundle.collectionCounts && col.id in bundle.collectionCounts) {
          return bundle.collectionCounts[col.id];
        }
        return bundle.records.filter((r) => r.collectionId === col.id).length;
      }
    }
    return mod.stateJson.blocks.length;
  };

  const handleSelectSite = async (siteId: number) => {
    abortActiveJobPolling();
    const reqSeq = ++bundleRequestSeqRef.current;
    bundleAbortRef.current?.abort();
    const controller = new AbortController();
    bundleAbortRef.current = controller;

    const tok = await refreshToken();
    if (!tok || reqSeq !== bundleRequestSeqRef.current || controller.signal.aborted) {
      return;
    }
    clearAuthImageCache();
    activeSiteIdRef.current = siteId;
    setActiveSiteId(siteId);
    setSelectedRootId(null);
    setSelectedModuleId(null);
    setStorageStatus(null);
    setCloudflareStatus(null);
    setLoading(true);
    try {
      const next = await api.getSiteBundle(tok, siteId, controller.signal);
      if (reqSeq !== bundleRequestSeqRef.current || controller.signal.aborted) {
        return;
      }
      setBundle(next);
      syncSelectionAfterBundle(next);
    } catch (err: any) {
      if (
        err?.name === 'AbortError' ||
        reqSeq !== bundleRequestSeqRef.current ||
        controller.signal.aborted
      ) {
        return;
      }
      setError(err?.message || 'Website konnte nicht geladen werden.');
    } finally {
      if (reqSeq === bundleRequestSeqRef.current && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  };

  const handleCreateManualModule = async (input: {
    name: string;
    executionLayer: 'frontend' | 'backend';
    frontendVisible: boolean;
  }) => {
    const tok = await refreshToken();
    if (!tok || !activeSiteId) {
      throw new Error('Keine aktive Sitzung oder Website ausgewählt.');
    }
    setError(null);
    const created = await api.createModule(tok, activeSiteId, {
      parentId: createTargetParentId ?? null,
      name: input.name,
      moduleType: 'feature',
      executionLayer: input.executionLayer,
      frontendVisible: input.frontendVisible,
    });
    setCreateTargetParentId(undefined);
    await reloadActiveBundle();
    if (!created.parentId) {
      setSelectedRootId(created.id);
    }
    setSelectedModuleId(created.id);
  };

  const requestDeleteModule = (mod: ModuleDto) => {
    setConfirmDeleteMod(mod);
  };

  const handleConfirmDeleteModule = async () => {
    if (!confirmDeleteMod) return;
    const tok = await refreshToken();
    if (!tok || !activeSiteId) {
      throw new Error('Sitzung abgelaufen.');
    }
    setError(null);
    const targetId = confirmDeleteMod.id;
    await api.deleteModule(tok, activeSiteId, targetId);
    if (selectedRootId === targetId) setSelectedRootId(null);
    if (selectedModuleId === targetId) setSelectedModuleId(null);
    await reloadActiveBundle();
  };

  const handlePrepareBundleImport = async (
    file: File,
    targetModuleId: number | null,
    scope: BundleImportScope
  ) => {
    const tok = await refreshToken();
    if (!tok || !activeSiteId) return;
    setError(null);
    try {
      const prepared = await prepareBundleFileImport(tok, activeSiteId, file, {
        targetModuleId,
        scope,
      });
      setPendingImport(prepared);
    } catch (err: any) {
      setError(err?.message || 'Datei-Import fehlgeschlagen.');
    }
  };

  const handlePrepareBundleJsonText = async (
    rawText: string,
    targetModuleId: number | null,
    scope: BundleImportScope
  ) => {
    const tok = await refreshToken();
    if (!tok || !activeSiteId) {
      throw new Error('Keine aktive Sitzung oder Website ausgewählt.');
    }
    setError(null);
    const prepared = await prepareBundleJsonImport(tok, activeSiteId, rawText, {
      targetModuleId,
      scope,
    });
    setPendingImport(prepared);
  };

  const executeAndFinalizeBundleImport = async (
    prepared: PreparedBundleImport
  ) => {
    const tok = await refreshToken();
    if (!tok || !activeSiteId) {
      throw new Error('Keine aktive Sitzung oder Website ausgewählt.');
    }
    setError(null);
    const res = await applyPreparedBundleImport(tok, activeSiteId, prepared);
    const nextBundle = await fetchAndApplyActiveBundle();
    setImportNotice(formatBundleImportFeedback(res.applied));
    if (nextBundle) {
      const nextSelection = resolvePostImportSelection(nextBundle, res.applied);
      if (nextSelection) {
        setSelectedRootId(nextSelection.rootId);
        setSelectedModuleId(nextSelection.moduleId);
      }
    }
  };

  const handleConfirmBundleImport = async () => {
    if (!pendingImport) return;
    setApplyingImport(true);
    try {
      const toApply = pendingImport;
      setPendingImport(null);
      await executeAndFinalizeBundleImport(toApply);
    } catch (err: any) {
      setError(err?.message || 'Import konnte nicht ausgeführt werden.');
    } finally {
      setApplyingImport(false);
    }
  };

  const handleDownloadMasterSnapshot = async () => {
    const tok = await refreshToken();
    if (!tok || !activeSiteId || !bundle) return;
    const snapshot = await api.getMasterSnapshot(tok, activeSiteId);
    const { downloadMasterSnapshotZip } = await import('./lib/submoduleExport.ts');
    await downloadMasterSnapshotZip(bundle.site.slug, snapshot);
  };

  const handleCopyMasterPrompt = async () => {
    const tok = await refreshToken();
    if (!tok || !activeSiteId) return;
    const snapshot = await api.getMasterSnapshot(tok, activeSiteId);
    await navigator.clipboard.writeText(snapshot.masterPromptMarkdown);
  };

  const handleUploadImageAsset = async (file: File): Promise<string> => {
    const tok = await refreshToken();
    if (!tok || !activeSiteId) {
      throw new Error('Sitzung abgelaufen.');
    }
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () =>
        reject(new Error('Bilddatei konnte nicht gelesen werden.'));
      reader.readAsDataURL(file);
    });
    const res = await api.uploadImageAsset(tok, activeSiteId, {
      fileName: file.name,
      mimeType: file.type,
      dataBase64: dataUrl,
    });
    return res.url;
  };

  const handleRunModuleJob = async (params: {
    moduleId: number;
    jobId: string;
    onProgress?: (job: AppJobDto) => void;
  }): Promise<AppJobDto> => {
    const tok = await refreshToken();
    const jobSiteId = activeSiteId;
    if (!tok || !jobSiteId) {
      throw new Error('Sitzung abgelaufen.');
    }
    abortActiveJobPolling();
    const pollController = new AbortController();
    jobPollAbortRef.current = pollController;

    const started = await api.runJob(tok, jobSiteId, {
      moduleId: params.moduleId,
      jobId: params.jobId,
    });
    if (!pollController.signal.aborted && activeSiteIdRef.current === jobSiteId) {
      params.onProgress?.(started.job);
    }

    let currentJob = started.job;
    const deadline = Date.now() + 120_000;
    try {
      while (
        !pollController.signal.aborted &&
        activeSiteIdRef.current === jobSiteId &&
        currentJob.status !== 'completed' &&
        currentJob.status !== 'failed' &&
        Date.now() < deadline
      ) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            pollController.signal.removeEventListener('abort', onAbort);
            resolve();
          }, 600);
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          if (pollController.signal.aborted) {
            clearTimeout(timer);
            resolve();
          } else {
            pollController.signal.addEventListener('abort', onAbort, {
              once: true,
            });
          }
        });
        if (pollController.signal.aborted || activeSiteIdRef.current !== jobSiteId) {
          return currentJob;
        }
        const freshTok = (await refreshToken()) ?? tok;
        if (pollController.signal.aborted || activeSiteIdRef.current !== jobSiteId) {
          return currentJob;
        }
        currentJob = await api.getJob(
          freshTok,
          jobSiteId,
          started.jobId,
          pollController.signal
        );
        if (pollController.signal.aborted || activeSiteIdRef.current !== jobSiteId) {
          return currentJob;
        }
        params.onProgress?.(currentJob);
      }

      if (!pollController.signal.aborted && activeSiteIdRef.current === jobSiteId) {
        await reloadActiveBundle(jobSiteId);
      }
      return currentJob;
    } catch (err: any) {
      if (err?.name === 'AbortError' || pollController.signal.aborted) {
        return currentJob;
      }
      throw err;
    } finally {
      if (jobPollAbortRef.current === pollController) {
        jobPollAbortRef.current = null;
      }
    }
  };

  const handleCreateStripeCheckout = async (params: {
    moduleId: number;
    recordId: number;
  }) => {
    const tok = await refreshToken();
    if (!tok || !activeSiteId) {
      throw new Error('Sitzung abgelaufen.');
    }
    const res = await api.createStripeCheckout(tok, activeSiteId, params);
    await reloadActiveBundle();
    return res;
  };

  const unifiedTokens = resolveUnifiedAccountingTokens(
    bundle?.site.designTokens
  );

  return (
    <>
      <AccountingShell
        bundle={bundle}
        sites={sites}
        activeSiteId={activeSiteId}
        userEmail={authUser?.email}
        capabilities={capabilities}
        effectiveBuildMode={effectiveBuildMode}
        systemView={systemView}
        visibleRootModules={visibleRootModules}
        backendFeatureModules={backendFeatureModules}
        activeRoot={activeRoot}
        activeModule={activeModule}
        subModulesForRoot={subModulesForRoot}
        deeperChildren={deeperChildren}
        isActiveRootDirectlyAllowed={isActiveRootDirectlyAllowed}
        isSlugAllowedForAccess={isSlugAllowedForAccess}
        findFirstAllowedChild={findFirstAllowedChild}
        getModuleCount={getModuleCount}
        storageStatus={storageStatus}
        cloudflareStatus={cloudflareStatus}
        systemToolsOpen={settingsOpen}
        onToggleSystemTools={() => setSettingsOpen((v) => !v)}
        importNotice={importNotice}
        onDismissImportNotice={() => setImportNotice(null)}
        stripeReturnNotice={stripeReturnNotice}
        onDismissStripeReturnNotice={() => setStripeReturnNotice(null)}
        error={error}
        onDismissError={() => setError(null)}
        onSelectSite={handleSelectSite}
        onSelectRootModule={(mod) => {
          const isRootAllowed = isSlugAllowedForAccess(
            bundle?.access,
            mod.slug
          );
          setSelectedRootId(mod.id);
          if (isRootAllowed) {
            setSelectedModuleId(mod.id);
          } else {
            const firstChild = findFirstAllowedChild(mod.id);
            setSelectedModuleId(firstChild?.id ?? null);
          }
        }}
        onSelectSubModule={(sub) => {
          const isSubAllowed = isSlugAllowedForAccess(bundle?.access, sub.slug);
          if (isSubAllowed) {
            setSelectedModuleId(sub.id);
          } else {
            const deeper = findFirstAllowedChild(sub.id);
            if (deeper) setSelectedModuleId(deeper.id);
          }
        }}
        onSelectDirectModuleId={(modId) => setSelectedModuleId(modId)}
        onSelectSystemView={(view, nextAgencyTab) => {
          if (view !== null && !capabilities.canOpenSystemTools) return;
          if (nextAgencyTab) setAgencyTab(nextAgencyTab);
          setSystemView(view);
        }}
        onToggleBuildMode={() => {
          if (!capabilities.canToggleBuildMode) return;
          const next = !buildMode;
          setBuildMode(next);
          if (next) {
            setDrawerOpen(true);
            setDrawerTab(autonomyMode === 'autonomous' ? 'master' : 'module');
          }
        }}
        onOpenMasterAi={() => {
          if (!capabilities.isSuperAdmin) return;
          setDrawerTab('master');
          setDrawerOpen((open) => (drawerTab === 'master' ? !open : true));
        }}
        onOpenCreateModule={(parentId) => {
          if (!capabilities.canUploadModuleJson) return;
          setBuildMode(true);
          setCreateTargetParentId(parentId);
        }}
        onRequestDeleteModule={(mod) => {
          if (!capabilities.canManageModules) return;
          requestDeleteModule(mod);
        }}
        onSignOut={handleSignOut}
      >
        {/* Main Content + Right Slide-over / Docked Drawer */}
        {loading || !bundle ? (
          <div className="flex-1 p-6 sm:p-8 max-w-6xl mx-auto w-full space-y-4">
            <div className="h-8 w-56 rounded-lg bg-secondary animate-pulse" />
            <div className="h-64 w-full rounded-xl bg-secondary/70 animate-pulse" />
          </div>
        ) : systemView === 'dataflow' && isSuperAdmin ? (
          <main className="flex-1 overflow-y-auto">
            <Suspense fallback={<LazyViewFallback />}>
              <AccountingDataflowView
                siteId={bundle.site.id}
                siteName={bundle.site.name}
                getToken={refreshToken}
                onBundleMutated={reloadActiveBundle}
                onBack={() => setSystemView(null)}
              />
            </Suspense>
          </main>
        ) : systemView === 'database' && isSuperAdmin ? (
          <main className="flex-1 overflow-y-auto">
            <Suspense fallback={<LazyViewFallback />}>
              <DatabaseStudio
                siteId={bundle.site.id}
                siteName={bundle.site.name}
                siteSlug={bundle.site.slug}
                collections={bundle.collections}
                records={bundle.records}
                collectionCounts={bundle.collectionCounts}
                designTokens={unifiedTokens}
            hasGeminiKey={bundle.providers.gemini}
            canWrite={
              bundle.access?.role !== 'customer' &&
              (bundle.access?.canWriteRecords !== undefined
                ? Boolean(bundle.access.canWriteRecords)
                : bundle.access?.role !== 'viewer')
            }
            getToken={refreshToken}
            onRecordsChanged={reloadActiveBundle}
            onCreateCollection={async (name, schema) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return;
              await api.createCollection(tok, activeSiteId, name, schema);
              await reloadActiveBundle();
            }}
            onCreateRecord={async (collectionId, dataJson) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return;
              await api.createRecord(
                tok,
                activeSiteId,
                collectionId,
                dataJson
              );
              await reloadActiveBundle();
            }}
            onUpdateRecord={async (recordId, dataJson) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return;
              await api.updateRecord(tok, activeSiteId, recordId, dataJson);
              await reloadActiveBundle();
            }}
            onDeleteRecord={async (recordId) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return;
              await api.deleteRecord(tok, activeSiteId, recordId);
              await reloadActiveBundle();
            }}
            onUploadImage={handleUploadImageAsset}
            onImportFile={(file) =>
              handlePrepareBundleImport(file, null, 'database')
            }
            onRunAiEdit={async (instruction, mode) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) {
                throw new Error('Sitzung abgelaufen.');
              }
              const res = await api.runDatabaseAiEdit(
                tok,
                activeSiteId,
                instruction,
                mode
              );
              if (!res.plannedOnly) {
                await reloadActiveBundle();
              }
              return res;
            }}
            onBack={() => setSystemView(null)}
          />
          </Suspense>
        </main>
      ) : systemView === 'design' && isSuperAdmin ? (
        <main className="flex-1 overflow-y-auto">
          <Suspense fallback={<LazyViewFallback />}>
            <DesignStudio
            siteName={bundle.site.name}
            siteSlug={bundle.site.slug}
            designTokens={unifiedTokens}
            hasGeminiKey={bundle.providers.gemini}
            onSave={async (nextTokens) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return;
              await api.updateSite(tok, activeSiteId, {
                designTokens: nextTokens,
              });
              await reloadActiveBundle();
            }}
            onImportFile={(file) =>
              handlePrepareBundleImport(file, null, 'design')
            }
            onRunAiEdit={async (instruction, mode) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) {
                throw new Error('Sitzung abgelaufen.');
              }
              const res = await api.runDesignAiEdit(
                tok,
                activeSiteId,
                instruction,
                mode
              );
              if (!res.plannedOnly) {
                await reloadActiveBundle();
              }
              return res;
            }}
            onBack={() => setSystemView(null)}
          />
          </Suspense>
        </main>
      ) : systemView === 'memory' && isSuperAdmin ? (
        <main className="flex-1 overflow-y-auto">
          <Suspense fallback={<LazyViewFallback />}>
            <MemoryCockpit
            site={bundle.site}
            modules={bundle.modules}
            memoryTurns={bundle.memoryTurns}
            summaries={bundle.frozenCoreSummaries}
            onSaveSiteMemoryConfig={async (patch) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return;
              await api.updateSite(tok, activeSiteId, patch);
              await reloadActiveBundle();
            }}
            onAggregate={async () => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return;
              await api.aggregateMemory(tok, activeSiteId);
              await reloadActiveBundle();
            }}
            onReviewSummary={async (summaryId, decision, editedText) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return;
              await api.reviewSummary(
                tok,
                activeSiteId,
                summaryId,
                decision,
                editedText
              );
              await reloadActiveBundle();
            }}
            onBack={() => setSystemView(null)}
          />
          </Suspense>
        </main>
      ) : systemView === 'sites' && isSuperAdmin ? (
        <main className="flex-1 overflow-y-auto">
          <Suspense fallback={<LazyViewFallback />}>
            <SitesManager
            sites={sites}
            activeSiteId={activeSiteId}
            activeBundle={bundle}
            onSelectSite={(id) => {
              handleSelectSite(id);
              setSystemView(null);
            }}
            onLoadSitesPage={async (params) => {
              const tok = await refreshToken();
              if (!tok) {
                return { items: [], total: 0, page: 1, limit: 25, totalPages: 1 };
              }
              return api.listSitesPaginated(tok, params);
            }}
            onCreateSite={async (input) => {
              const tok = await refreshToken();
              if (!tok) return;
              const created = await api.createSite(tok, input);
              await loadSitesAndInitialBundle(tok, created.id);
              setSystemView(null);
            }}
            onDeleteSite={async (id) => {
              const tok = await refreshToken();
              if (!tok) return;
              await api.deleteSite(tok, id);
              await loadSitesAndInitialBundle(tok);
            }}
            onUploadBundleFile={handlePrepareBundleImport}
            onImportJsonText={handlePrepareBundleJsonText}
            onOpenAgencyCockpit={() => {
              setAgencyTab('audit');
              setSystemView('agency');
            }}
            onBack={() => setSystemView(null)}
          />
          </Suspense>
        </main>
      ) : systemView === 'agency' && isSuperAdmin ? (
        <main className="flex-1 overflow-y-auto">
          <Suspense fallback={<LazyViewFallback />}>
            <AgencyCockpit
              siteId={bundle.site.id}
              siteName={bundle.site.name}
              siteOwnerId={bundle.site.ownerId}
              access={bundle.access ?? null}
              modules={bundle.modules}
              collections={bundle.collections}
              records={bundle.records}
              getToken={refreshToken}
              initialTab={agencyTab}
            onLoadAuditLogs={async (filters) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return [];
              return api.getAuditLogs(tok, activeSiteId, filters);
            }}
            onLoadJobs={async () => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return [];
              return api.listJobs(tok, activeSiteId);
            }}
            onLoadTeam={async () => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return { members: [], invites: [] };
              return api.getTeam(tok, activeSiteId);
            }}
            onLoadRoles={async () => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return [];
              return api.listRoles(tok, activeSiteId);
            }}
            onCreateRole={async (payload) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) throw new Error('Sitzung abgelaufen.');
              await api.createRole(tok, activeSiteId, payload);
            }}
            onUpdateRole={async (roleId, payload) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) throw new Error('Sitzung abgelaufen.');
              await api.updateRole(tok, activeSiteId, roleId, payload);
            }}
            onDeleteRole={async (roleId) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) throw new Error('Sitzung abgelaufen.');
              await api.deleteRole(tok, activeSiteId, roleId);
            }}
            onCreateInvite={async (input) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) throw new Error('Sitzung abgelaufen.');
              await api.createTeamInvite(tok, activeSiteId, input);
            }}
            onUpdateInvite={async (inviteId, patch) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) throw new Error('Sitzung abgelaufen.');
              await api.updateTeamInvite(tok, activeSiteId, inviteId, patch);
            }}
            onUpdateMember={async (memberId, patch) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) throw new Error('Sitzung abgelaufen.');
              await api.updateTeamMember(tok, activeSiteId, memberId, patch);
            }}
            onBack={() => setSystemView(null)}
          />
          </Suspense>
        </main>
      ) : systemView === 'apikeys' && isSuperAdmin ? (
        <main className="flex-1 overflow-y-auto">
          <Suspense fallback={<LazyViewFallback />}>
            <ApiKeySettings
              siteId={activeSiteId}
              getFreshToken={refreshToken}
              onBack={() => {
                setSystemView(null);
                void reloadActiveBundle();
              }}
            />
          </Suspense>
        </main>
      ) : systemView === 'stripe' && bundle?.access?.isSuperAdmin ? (
        <main className="flex-1 overflow-y-auto">
          <Suspense fallback={<LazyViewFallback />}>
            <StripeSettings
              siteId={activeSiteId}
              siteName={bundle.site.name}
              getFreshToken={refreshToken}
              onBack={() => setSystemView(null)}
            />
          </Suspense>
        </main>
      ) : (
        <div className="flex-1 flex flex-col lg:flex-row min-h-0">
          <AppCanvas
            bundle={bundle}
            activeModule={activeModule}
            breadcrumbNames={getBreadcrumbNames(activeModule)}
            buildMode={effectiveBuildMode}
            onOpenCreateModule={() => {
              setBuildMode(true);
              setCreateTargetParentId(null);
            }}
            onOpenMasterAi={() => {
              setDrawerTab('master');
              setDrawerOpen(true);
            }}
            onCreateRecord={async (collectionId, dataJson) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return;
              await api.createRecord(
                tok,
                activeSiteId,
                collectionId,
                dataJson
              );
              await reloadActiveBundle();
            }}
            onRecordsChanged={reloadActiveBundle}
            onUpdateRecord={async (recordId, dataJson) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return;
              await api.updateRecord(tok, activeSiteId, recordId, dataJson);
              await reloadActiveBundle();
            }}
            onDeleteRecord={async (recordId) => {
              const tok = await refreshToken();
              if (!tok || !activeSiteId) return;
              await api.deleteRecord(tok, activeSiteId, recordId);
              await reloadActiveBundle();
            }}
            onUploadImage={handleUploadImageAsset}
            onRunModuleJob={handleRunModuleJob}
            onCreateStripeCheckout={handleCreateStripeCheckout}
            getToken={refreshToken}
            onNavigateModule={(modId) => {
              const target = bundle.modules.find((m) => m.id === modId);
              if (!target) return;
              setSystemView(null);
              if (target.parentId) {
                setSelectedRootId(target.parentId);
              } else {
                setSelectedRootId(target.id);
              }
              setSelectedModuleId(target.id);
            }}
            onInstallOverviewModule={
              capabilities.canUploadModuleJson
                ? async () => {
                    const tok = await refreshToken();
                    if (!tok || !activeSiteId) return;
                    const starterBundle = buildOverviewModuleExportBundle();
                    await api.importBundle(tok, activeSiteId, starterBundle, {
                      dryRun: false,
                      scope: 'module',
                    });
                    setImportNotice(
                      'Übersichts-Modul (Steuerjahr 2026) erfolgreich per Append-Only-Import angelegt.'
                    );
                    await reloadActiveBundle();
                  }
                : undefined
            }
            onInstallCompanyModule={
              capabilities.canUploadModuleJson
                ? async () => {
                    const tok = await refreshToken();
                    if (!tok || !activeSiteId) return;
                    const companyBundle = buildCompanyModuleExportBundle();
                    await api.importBundle(tok, activeSiteId, companyBundle, {
                      dryRun: false,
                      scope: 'module',
                    });
                    setImportNotice(
                      'Unternehmen / EPU (Fakturierung & Storno) erfolgreich per Append-Only-Import angelegt.'
                    );
                    await reloadActiveBundle();
                  }
                : undefined
            }
          />

          {isSuperAdmin && drawerOpen && (
            <Suspense fallback={null}>
              <BuilderDrawer
                key={bundle.site.id}
                bundle={bundle}
              siteName={bundle.site.name}
              modules={bundle.modules}
              activeModule={activeModule}
              collections={bundle.collections}
              providers={bundle.providers}
              initialTab={drawerTab}
              autonomyMode={autonomyMode}
              onChangeAutonomyMode={setAutonomyMode}
              onClose={() => setDrawerOpen(false)}
              onOpenApiKeysSettings={() => setSystemView('apikeys')}
              onDownloadMasterSnapshot={handleDownloadMasterSnapshot}
              onCopyMasterPrompt={handleCopyMasterPrompt}
              onUploadBundleFile={handlePrepareBundleImport}
              onImportJsonText={handlePrepareBundleJsonText}
              onChatMasterAi={async (
                message,
                mode,
                interactionMode,
                attachments
              ) => {
                const tok = await refreshToken();
                if (!tok || !activeSiteId) {
                  throw new Error('Sitzung abgelaufen.');
                }
                const res = await api.chatMasterAi(
                  tok,
                  activeSiteId,
                  message,
                  mode,
                  interactionMode,
                  attachments
                );
                if (res.executed) {
                  await reloadActiveBundle();
                }
                return res;
              }}
              onExecuteMasterAction={async (action) => {
                const tok = await refreshToken();
                if (!tok || !activeSiteId) return;
                await api.executeMasterAction(tok, activeSiteId, action);
                await reloadActiveBundle();
              }}
              onUpdateModule={async (moduleId, patch) => {
                const tok = await refreshToken();
                if (!tok || !activeSiteId) return;
                await api.updateModule(tok, activeSiteId, moduleId, patch);
                await reloadActiveBundle();
              }}
              onDeleteModule={async (moduleId) => {
                const target = allFeatureModules.find((m) => m.id === moduleId);
                if (target) {
                  requestDeleteModule(target);
                }
              }}
              onRunModuleAiEdit={async (
                moduleId,
                instruction,
                interactionMode,
                attachments
              ) => {
                const tok = await refreshToken();
                if (!tok || !activeSiteId) {
                  throw new Error('Sitzung abgelaufen.');
                }
                const res = await api.runModuleAiEdit(
                  tok,
                  activeSiteId,
                  moduleId,
                  instruction,
                  interactionMode,
                  attachments
                );
                if (!res.plannedOnly) {
                  await reloadActiveBundle();
                }
                return {
                  assistantReply: res.assistantReply,
                  plannedOnly: res.plannedOnly,
                  metaPromptUsed: res.metaPromptUsed,
                };
              }}
              onFetchHandoffPreview={async (moduleId, instruction) => {
                const tok = await refreshToken();
                if (!tok || !activeSiteId) {
                  throw new Error('Sitzung abgelaufen.');
                }
                return api.getHandoffPreview(
                  tok,
                  activeSiteId,
                  moduleId,
                  instruction
                );
              }}
              onListModuleSnapshots={async (moduleId) => {
                const tok = await refreshToken();
                if (!tok || !activeSiteId) return [];
                return api.listModuleSnapshots(tok, activeSiteId, moduleId);
              }}
              onRestoreModuleSnapshot={async (moduleId, snapshotId) => {
                const tok = await refreshToken();
                if (!tok || !activeSiteId) {
                  throw new Error('Sitzung abgelaufen.');
                }
                const res = await api.restoreModuleSnapshot(
                  tok,
                  activeSiteId,
                  moduleId,
                  snapshotId
                );
                await reloadActiveBundle();
                return res.snapshots;
              }}
              onDeleteModuleSnapshot={async (moduleId, snapshotId) => {
                const tok = await refreshToken();
                if (!tok || !activeSiteId) {
                  throw new Error('Sitzung abgelaufen.');
                }
                const res = await api.deleteModuleSnapshot(
                  tok,
                  activeSiteId,
                  moduleId,
                  snapshotId
                );
                return res.snapshots;
              }}
            />
            </Suspense>
          )}
        </div>
      )}
      </AccountingShell>

      {isSuperAdmin && createTargetParentId !== undefined && (
        <CreateModuleModal
          parentModuleName={
            createTargetParentId === null
              ? null
              : (allFeatureModules.find((m) => m.id === createTargetParentId)
                  ?.name ??
                activeRoot?.name ??
                null)
          }
          onClose={() => setCreateTargetParentId(undefined)}
          onCreateManual={handleCreateManualModule}
          onPrepareBundleJson={async (rawText) => {
            const tok = await refreshToken();
            if (!tok || !activeSiteId) {
              throw new Error('Keine aktive Sitzung oder Website ausgewählt.');
            }
            return prepareBundleJsonImport(tok, activeSiteId, rawText, {
              targetModuleId: null,
              scope: 'module',
            });
          }}
          onPrepareBundleFile={async (file) => {
            const tok = await refreshToken();
            if (!tok || !activeSiteId) {
              throw new Error('Keine aktive Sitzung oder Website ausgewählt.');
            }
            return prepareBundleFileImport(tok, activeSiteId, file, {
              targetModuleId: null,
              scope: 'module',
            });
          }}
          onApplyPreparedBundle={async (prepared) => {
            await executeAndFinalizeBundleImport(prepared);
            setCreateTargetParentId(undefined);
          }}
        />
      )}

      {pendingImport && (
        <BundleImportModal
          preview={pendingImport.preview}
          fileName={pendingImport.fileName}
          applying={applyingImport}
          onConfirm={handleConfirmBundleImport}
          onCancel={() => setPendingImport(null)}
        />
      )}

      <MathDeleteConfirmModal
        open={confirmDeleteMod !== null}
        entityType="Modul"
        targetLabel={confirmDeleteMod?.name ?? ''}
        description={
          confirmDeleteMod &&
          allFeatureModules.some((m) => m.parentId === confirmDeleteMod.id)
            ? 'Alle zugehörigen Untermodule werden ebenfalls unwiderruflich entfernt.'
            : 'Das Modul und seine gespeicherten Inhalte werden unwiderruflich entfernt.'
        }
        onConfirm={handleConfirmDeleteModule}
        onCancel={() => setConfirmDeleteMod(null)}
      />
    </>
  );
}
