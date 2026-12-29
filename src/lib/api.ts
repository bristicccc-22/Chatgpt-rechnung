import type {
  CollectionFieldSchema,
  DesignTokensConfig,
  ModuleHandoffEntry,
  ModuleStateTree,
  ProviderWindowConfig,
} from '../db/schema.ts';

export interface SiteDto {
  id: number;
  ownerId: number;
  name: string;
  slug: string;
  domain: string;
  description: string;
  systemPrompt: string;
  defaultWindowSize: number;
  providerWindowConfig: ProviderWindowConfig;
  designTokens: DesignTokensConfig;
  gitRepoUrl: string;
  createdAt: string;
  updatedAt: string;
}

export interface ModuleDto {
  id: number;
  siteId: number;
  parentId: number | null;
  name: string;
  slug: string;
  moduleType: 'design' | 'database' | 'feature';
  executionLayer: 'frontend' | 'backend' | 'shared';
  frontendVisible: boolean;
  sortOrder: number;
  aiProvider: 'gemini' | 'openai' | 'anthropic' | 'openrouter';
  aiModel: string;
  repoUrl: string;
  externalAppUrl: string;
  submodulePath: string;
  branch: string;
  commitHash: string;
  stateJson: ModuleStateTree;
  handoffLog: ModuleHandoffEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface CollectionDto {
  id: number;
  siteId: number;
  name: string;
  schemaJson: CollectionFieldSchema[];
  createdAt: string;
}

export interface RecordDto {
  id: number;
  siteId: number;
  collectionId: number;
  dataJson: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryTurnDto {
  id: number;
  siteId: number;
  moduleId: number | null;
  aiProvider: string;
  aiModel: string;
  userPrompt: string;
  assistantSummary: string;
  stateDiffJson: Record<string, unknown>;
  isDistilled: boolean;
  createdAt: string;
}

export interface FrozenCoreSummaryDto {
  id: number;
  siteId: number;
  summaryText: string;
  sourceTurnIds: number[];
  status: 'pending' | 'approved' | 'rejected';
  approvedByUid: string | null;
  approvedAt: string | null;
  createdAt: string;
}

export type ApiKeySourceDto = 'db' | 'env' | 'none';

export interface ProviderAvailabilityDto {
  gemini: boolean;
  openai: boolean;
  anthropic: boolean;
  openrouter: boolean;
  sources?: {
    gemini: ApiKeySourceDto;
    openai: ApiKeySourceDto;
    anthropic: ApiKeySourceDto;
    openrouter: ApiKeySourceDto;
  };
}

export interface MasterProposedActionDto {
  id: string;
  actionType:
    | 'create_module'
    | 'update_module'
    | 'create_collection'
    | 'update_collection_schema'
    | 'update_design_tokens';
  targetModuleName: string;
  parentModuleName?: string;
  executionLayer: 'frontend' | 'backend' | 'shared';
  frontendVisible: boolean;
  instruction: string;
  collectionFieldsRaw?: string;
  designPatchJson?: string;
}

export interface BundleImportPreviewDto {
  detectedFormat: string;
  latestMetaPromptPreview: string | null;
  designChanges: string[];
  collectionsToCreate: Array<{
    name: string;
    fields: CollectionFieldSchema[];
    seedCount: number;
  }>;
  collectionsToExtend: Array<{
    collectionId: number;
    name: string;
    addedFields: CollectionFieldSchema[];
    seedCount: number;
  }>;
  modulesToCreate: Array<{
    name: string;
    slug: string;
    parentNameOrSlug: string | null;
    submodulePath: string;
    executionLayer: string;
    frontendVisible: boolean;
    hasMetaPrompt: boolean;
    hasExternalAppUrl: boolean;
  }>;
  modulesToUpdate: Array<{
    id: number;
    name: string;
    submodulePath: string;
    headline: string;
    hasMetaPrompt: boolean;
    hasExternalAppUrl: boolean;
  }>;
  appendOnlyReport?: {
    compliant: boolean;
    blockedReasons: string[];
    preservedFieldsCount: number;
    addedFieldsCount: number;
    newCollectionsCount: number;
    warnings: string[];
  };
  warnings: string[];
}

export interface MasterSnapshotDto {
  snapshotJson: {
    schemaVersion: string;
    bundleType: 'master';
    exportedAt: string;
    site: {
      id: number;
      name: string;
      slug: string;
      domain: string;
      description: string;
      systemPrompt: string;
    };
    designTokens: DesignTokensConfig;
    collections: Array<{ name: string; schemaJson: CollectionFieldSchema[] }>;
    modules: Array<Record<string, unknown>>;
    frozenCoreSummaries: string[];
    recentTurns: Array<Record<string, unknown>>;
  };
  masterPromptMarkdown: string;
  gitmodulesText: string;
}

export type InteractionMode = 'build' | 'plan';

export interface ChatAttachmentDto {
  id: string;
  name: string;
  kind: 'text' | 'image';
  mimeType: string;
  content: string;
}

export interface SiteBundleDto {
  site: SiteDto;
  modules: ModuleDto[];
  collections: CollectionDto[];
  records: RecordDto[];
  recordsTruncated?: boolean;
  collectionCounts?: Record<number, number>;
  memoryTurns: MemoryTurnDto[];
  frozenCoreSummaries: FrozenCoreSummaryDto[];
  providers: ProviderAvailabilityDto;
  access?: SiteAccessDto;
}

export interface PaginatedSitesDto {
  items: SiteDto[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface PaginatedRecordsDto {
  items: RecordDto[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  refLabels: Record<string, Record<string, string>>;
  refRecords: RecordDto[];
}

export interface ModuleSqlMetricsDto {
  metrics: Record<string, { raw: number; formatted: string }>;
  collectionCounts: Record<number, number>;
}

async function apiFetch<T>(
  url: string,
  token: string,
  options: RequestInit = {}
): Promise<T> {
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Anfrage fehlgeschlagen (${res.status})`);
  }
  return data as T;
}

export const api = {
  listSites: (token: string) => apiFetch<SiteDto[]>('/api/sites', token),
  listSitesPaginated: (
    token: string,
    params?: { search?: string; page?: number; limit?: number }
  ) => {
    const qs = new URLSearchParams();
    qs.set('paginated', 'true');
    if (params?.search) qs.set('search', params.search);
    if (params?.page) qs.set('page', String(params.page));
    if (params?.limit) qs.set('limit', String(params.limit));
    return apiFetch<PaginatedSitesDto>(`/api/sites?${qs.toString()}`, token);
  },
  createSite: (
    token: string,
    body: { name: string; domain?: string; description?: string }
  ) =>
    apiFetch<SiteDto>('/api/sites', token, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getSiteBundle: (token: string, siteId: number, signal?: AbortSignal) =>
    apiFetch<SiteBundleDto>(
      `/api/sites/${siteId}`,
      token,
      signal ? { signal } : {}
    ),
  updateSite: (token: string, siteId: number, patch: Partial<SiteDto>) =>
    apiFetch<SiteDto>(`/api/sites/${siteId}`, token, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteSite: (token: string, siteId: number) =>
    apiFetch<{ deleted: boolean }>(`/api/sites/${siteId}`, token, {
      method: 'DELETE',
    }),
  createModule: (
    token: string,
    siteId: number,
    body: {
      parentId?: number | null;
      name: string;
      moduleType?: string;
      executionLayer?: string;
      frontendVisible?: boolean;
      aiProvider?: string;
      aiModel?: string;
    }
  ) =>
    apiFetch<ModuleDto>(`/api/sites/${siteId}/modules`, token, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateModule: (
    token: string,
    siteId: number,
    moduleId: number,
    patch: Partial<ModuleDto>
  ) =>
    apiFetch<ModuleDto>(`/api/sites/${siteId}/modules/${moduleId}`, token, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteModule: (token: string, siteId: number, moduleId: number) =>
    apiFetch<{ deleted: boolean }>(
      `/api/sites/${siteId}/modules/${moduleId}`,
      token,
      { method: 'DELETE' }
    ),
  importModule: (
    token: string,
    siteId: number,
    payload: unknown,
    targetModuleId?: number | null
  ) =>
    apiFetch<ModuleDto>(`/api/sites/${siteId}/modules/import`, token, {
      method: 'POST',
      body: JSON.stringify({ payload, targetModuleId }),
    }),
  runModuleAiEdit: (
    token: string,
    siteId: number,
    moduleId: number,
    instruction: string,
    interactionMode: InteractionMode = 'build',
    attachments: ChatAttachmentDto[] = []
  ) =>
    apiFetch<{
      module: ModuleDto;
      turn: MemoryTurnDto | null;
      assistantReply: string;
      plannedOnly: boolean;
      metaPromptUsed: string;
      windowSizeUsed: number;
    }>(`/api/sites/${siteId}/modules/${moduleId}/ai-edit`, token, {
      method: 'POST',
      body: JSON.stringify({ instruction, interactionMode, attachments }),
    }),
  getHandoffPreview: (
    token: string,
    siteId: number,
    moduleId: number,
    instruction?: string
  ) =>
    apiFetch<{ metaPrompt: string; windowSize: number }>(
      `/api/sites/${siteId}/modules/${moduleId}/handoff-preview`,
      token,
      {
        method: 'POST',
        body: JSON.stringify({ instruction }),
      }
    ),
  createCollection: (
    token: string,
    siteId: number,
    name: string,
    schemaJson: CollectionFieldSchema[]
  ) =>
    apiFetch<CollectionDto>(`/api/sites/${siteId}/collections`, token, {
      method: 'POST',
      body: JSON.stringify({ name, schemaJson }),
    }),
  createRecord: (
    token: string,
    siteId: number,
    collectionId: number,
    dataJson: Record<string, unknown>
  ) =>
    apiFetch<RecordDto>(
      `/api/sites/${siteId}/collections/${collectionId}/records`,
      token,
      {
        method: 'POST',
        body: JSON.stringify({ dataJson }),
      }
    ),
  updateRecord: (
    token: string,
    siteId: number,
    recordId: number,
    dataJson: Record<string, unknown>
  ) =>
    apiFetch<RecordDto>(
      `/api/sites/${siteId}/records/${recordId}`,
      token,
      {
        method: 'PATCH',
        body: JSON.stringify({ dataJson }),
      }
    ),
  listCollectionRecordsPaginated: (
    token: string,
    siteId: number,
    collectionId: number,
    params?: {
      page?: number;
      limit?: number;
      search?: string;
      sortField?: string | null;
      sortDir?: 'asc' | 'desc';
      filters?: Record<string, string>;
    },
    signal?: AbortSignal
  ) => {
    const qs = new URLSearchParams();
    qs.set('page', String(params?.page ?? 1));
    qs.set('limit', String(params?.limit ?? 50));
    if (params?.search?.trim()) qs.set('search', params.search.trim());
    if (params?.sortField) qs.set('sortField', params.sortField);
    if (params?.sortDir) qs.set('sortDir', params.sortDir);
    if (params?.filters && Object.keys(params.filters).length > 0) {
      const nonEmpty: Record<string, string> = {};
      for (const [k, v] of Object.entries(params.filters)) {
        if (v !== undefined && v !== null && String(v).trim() !== '') {
          nonEmpty[k] = String(v);
        }
      }
      if (Object.keys(nonEmpty).length > 0) {
        qs.set('filters', JSON.stringify(nonEmpty));
      }
    }
    return apiFetch<PaginatedRecordsDto>(
      `/api/sites/${siteId}/collections/${collectionId}/records?${qs.toString()}`,
      token,
      signal ? { signal } : {}
    );
  },
  exportCollectionCsv: async (
    token: string,
    siteId: number,
    collectionId: number,
    params?: {
      search?: string;
      sortField?: string | null;
      sortDir?: 'asc' | 'desc';
      filters?: Record<string, string>;
    }
  ): Promise<CsvExportDownloadDto> => {
    const qs = new URLSearchParams();
    if (params?.search?.trim()) qs.set('search', params.search.trim());
    if (params?.sortField) qs.set('sortField', params.sortField);
    if (params?.sortDir) qs.set('sortDir', params.sortDir);
    if (params?.filters && Object.keys(params.filters).length > 0) {
      const nonEmpty: Record<string, string> = {};
      for (const [k, v] of Object.entries(params.filters)) {
        if (v !== undefined && v !== null && String(v).trim() !== '') {
          nonEmpty[k] = String(v);
        }
      }
      if (Object.keys(nonEmpty).length > 0) {
        qs.set('filters', JSON.stringify(nonEmpty));
      }
    }
    const querySuffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await fetch(
      `/api/sites/${siteId}/collections/${collectionId}/export.csv${querySuffix}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }
    );
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(
        errData?.error || `CSV-Export fehlgeschlagen (${res.status})`
      );
    }

    const blob = await res.blob();
    const disp = res.headers.get('Content-Disposition') || '';
    const filenameMatch = /filename="([^"]+)"/.exec(disp);
    const filename = filenameMatch?.[1] || `export-${collectionId}.csv`;
    const exportedCount = Number(res.headers.get('X-Export-Count') || '0');
    const limit = Number(res.headers.get('X-Export-Limit') || '5000');
    const truncated = res.headers.get('X-Export-Truncated') === 'true';

    // Trigger browser file download cleanly
    const objectUrl = URL.createObjectURL(blob);
    try {
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }

    return { filename, exportedCount, limit, truncated };
  },
  importCollectionCsv: (
    token: string,
    siteId: number,
    collectionId: number,
    payload: {
      csvText: string;
      columnMapping: Record<string, string>;
      delimiter?: ';' | ',' | 'auto';
      duplicateKeyField?: string | null;
    }
  ) =>
    apiFetch<CsvImportResultDto>(
      `/api/sites/${siteId}/collections/${collectionId}/import-csv`,
      token,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),
  getModuleMetrics: (token: string, siteId: number, moduleId: number) =>
    apiFetch<ModuleSqlMetricsDto>(
      `/api/sites/${siteId}/modules/${moduleId}/metrics`,
      token,
      { method: 'POST' }
    ),
  deleteRecord: (token: string, siteId: number, recordId: number) =>
    apiFetch<{ deleted: boolean }>(
      `/api/sites/${siteId}/records/${recordId}`,
      token,
      { method: 'DELETE' }
    ),
  uploadImageAsset: (
    token: string,
    siteId: number,
    body: {
      fileName: string;
      mimeType: string;
      dataBase64: string;
      isPublic?: boolean;
      collectionId?: number;
      moduleId?: number;
    }
  ) =>
    apiFetch<{
      id: string;
      url: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      storageProvider?: 'postgres' | 's3' | 'supabase';
      externalUrl?: string | null;
    }>(`/api/sites/${siteId}/assets/images`, token, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  aggregateMemory: (token: string, siteId: number) =>
    apiFetch<FrozenCoreSummaryDto>(
      `/api/sites/${siteId}/memory/aggregate`,
      token,
      { method: 'POST' }
    ),
  reviewSummary: (
    token: string,
    siteId: number,
    summaryId: number,
    decision: 'approved' | 'rejected',
    editedText?: string
  ) =>
    apiFetch<FrozenCoreSummaryDto>(
      `/api/sites/${siteId}/memory/summaries/${summaryId}/review`,
      token,
      {
        method: 'POST',
        body: JSON.stringify({ decision, editedText }),
      }
    ),
  chatMasterAi: (
    token: string,
    siteId: number,
    message: string,
    autonomyMode: 'autonomous' | 'approval_required',
    interactionMode: InteractionMode = 'build',
    attachments: ChatAttachmentDto[] = []
  ) =>
    apiFetch<{
      assistantReply: string;
      proposedActions: MasterProposedActionDto[];
      executed: boolean;
      results: Array<Record<string, unknown>>;
    }>(`/api/sites/${siteId}/master-ai`, token, {
      method: 'POST',
      body: JSON.stringify({
        message,
        autonomyMode,
        interactionMode,
        attachments,
      }),
    }),
  executeMasterAction: (
    token: string,
    siteId: number,
    action: MasterProposedActionDto
  ) =>
    apiFetch<Record<string, unknown>>(
      `/api/sites/${siteId}/master-ai/execute-action`,
      token,
      {
        method: 'POST',
        body: JSON.stringify({ action }),
      }
    ),
  getMasterSnapshot: (token: string, siteId: number) =>
    apiFetch<MasterSnapshotDto>(`/api/sites/${siteId}/master-snapshot`, token),
  importBundle: (
    token: string,
    siteId: number,
    payload: unknown,
    options?: {
      dryRun?: boolean;
      targetModuleId?: number | null;
      scope?: 'master' | 'module' | 'design' | 'database';
    }
  ) =>
    apiFetch<{
      dryRun: boolean;
      preview: BundleImportPreviewDto;
      applied?: Record<string, unknown>;
    }>(`/api/sites/${siteId}/bundles/import`, token, {
      method: 'POST',
      body: JSON.stringify({
        payload,
        dryRun: Boolean(options?.dryRun),
        targetModuleId: options?.targetModuleId ?? null,
        scope: options?.scope,
      }),
    }),
  runDesignAiEdit: (
    token: string,
    siteId: number,
    instruction: string,
    interactionMode: InteractionMode = 'build'
  ) =>
    apiFetch<{
      assistantSummary: string;
      updatedTokens: DesignTokensConfig;
      plannedOnly: boolean;
    }>(`/api/sites/${siteId}/design/ai-edit`, token, {
      method: 'POST',
      body: JSON.stringify({ instruction, interactionMode }),
    }),
  runDatabaseAiEdit: (
    token: string,
    siteId: number,
    instruction: string,
    interactionMode: InteractionMode = 'build'
  ) =>
    apiFetch<{
      assistantSummary: string;
      plannedOnly: boolean;
      createdCollections: string[];
      extendedCollections: string[];
    }>(`/api/sites/${siteId}/collections/ai-edit`, token, {
      method: 'POST',
      body: JSON.stringify({ instruction, interactionMode }),
    }),
  // Core Background Jobs
  listJobs: (token: string, siteId: number) =>
    apiFetch<AppJobDto[]>(`/api/sites/${siteId}/jobs`, token),
  runJob: (
    token: string,
    siteId: number,
    body: {
      moduleId?: number;
      jobId?: string;
      jobType?: string;
      payload?: Record<string, unknown>;
      recordId?: number;
      collection?: string;
    }
  ) =>
    apiFetch<{ jobId: string; status: AppJobDto['status']; job: AppJobDto }>(
      `/api/sites/${siteId}/jobs/run`,
      token,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),
  getJob: (token: string, siteId: number, jobId: string, signal?: AbortSignal) =>
    apiFetch<AppJobDto>(
      `/api/sites/${siteId}/jobs/${jobId}`,
      token,
      signal ? { signal } : {}
    ),
  // Core RBAC, Flexible Roles (Stage 8A/8B) & Audit
  getSiteAccess: (token: string, siteId: number) =>
    apiFetch<SiteAccessDto>(`/api/sites/${siteId}/access`, token),
  listRoles: (token: string, siteId: number) =>
    apiFetch<SiteRoleDto[]>(`/api/sites/${siteId}/roles`, token),
  createRole: (
    token: string,
    siteId: number,
    body: {
      name: string;
      slug?: string;
      canWriteRecords?: boolean;
      canRunJobs?: boolean;
      canPublish?: boolean;
      defaultModuleSlugs?: string[] | null;
    }
  ) =>
    apiFetch<SiteRoleDto>(`/api/sites/${siteId}/roles`, token, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateRole: (
    token: string,
    siteId: number,
    roleId: number,
    patch: {
      name?: string;
      canWriteRecords?: boolean;
      canRunJobs?: boolean;
      canPublish?: boolean;
      defaultModuleSlugs?: string[] | null;
    }
  ) =>
    apiFetch<SiteRoleDto>(`/api/sites/${siteId}/roles/${roleId}`, token, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteRole: (token: string, siteId: number, roleId: number) =>
    apiFetch<{ deleted: boolean; id: number }>(
      `/api/sites/${siteId}/roles/${roleId}`,
      token,
      { method: 'DELETE' }
    ),
  getTeam: (token: string, siteId: number) =>
    apiFetch<{
      members: TeamMemberDto[];
      invites: TeamInviteDto[];
      roles?: SiteRoleDto[];
    }>(`/api/sites/${siteId}/team`, token),
  createTeamInvite: (
    token: string,
    siteId: number,
    body: {
      email: string;
      displayName?: string;
      role: string;
      canPublish?: boolean;
      customerRecordId?: number | null;
      extraModuleSlugs?: string[];
      revokedModuleSlugs?: string[];
    }
  ) =>
    apiFetch<TeamInviteDto>(`/api/sites/${siteId}/team/invites`, token, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateTeamInvite: (
    token: string,
    siteId: number,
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
  ) =>
    apiFetch<TeamInviteDto>(
      `/api/sites/${siteId}/team/invites/${inviteId}`,
      token,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }
    ),
  updateTeamMember: (
    token: string,
    siteId: number,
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
  ) =>
    apiFetch<TeamMemberDto>(
      `/api/sites/${siteId}/team/members/${memberId}`,
      token,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }
    ),
  getAuditLogs: (
    token: string,
    siteId: number,
    filters?: { q?: string; action?: string; targetType?: string }
  ) => {
    const params = new URLSearchParams();
    if (filters?.q?.trim()) params.set('q', filters.q.trim());
    if (filters?.action?.trim()) params.set('action', filters.action.trim());
    if (filters?.targetType?.trim()) {
      params.set('targetType', filters.targetType.trim());
    }
    const qs = params.toString();
    return apiFetch<AuditLogDto[]>(
      `/api/sites/${siteId}/audit-logs${qs ? `?${qs}` : ''}`,
      token
    );
  },
  listApiKeys: (token: string, siteId?: number) =>
    apiFetch<ApiKeyItemDto[]>(siteId ? `/api/sites/${siteId}/settings/api-keys` : `/api/settings/api-keys`, token),
  createApiKey: (token: string, body: { siteId?: number; providerSlug: string; label?: string; apiKey: string; baseUrl?: string; defaultModel?: string; isDefault?: boolean; active?: boolean }) =>
    apiFetch<ApiKeyItemDto>(body.siteId ? `/api/sites/${body.siteId}/settings/api-keys` : `/api/settings/api-keys`, token, { method: 'POST', body: JSON.stringify(body) }),
  updateApiKey: (token: string, id: number, patch: { label?: string; apiKey?: string; baseUrl?: string; defaultModel?: string; isDefault?: boolean; active?: boolean }) =>
    apiFetch<ApiKeyItemDto>(`/api/settings/api-keys/${id}`, token, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteApiKey: (token: string, id: number) =>
    apiFetch<{ deleted: boolean }>(`/api/settings/api-keys/${id}`, token, { method: 'DELETE' }),
  testApiKey: (token: string, id: number) =>
    apiFetch<{ success: boolean; message: string }>(`/api/settings/api-keys/${id}/test`, token, { method: 'POST' }),
  getStripeStatus: (token: string, siteId?: number) =>
    apiFetch<StripeStatusDto>(
      siteId
        ? `/api/sites/${siteId}/settings/stripe/status`
        : `/api/settings/stripe/status`,
      token
    ),
  getStorageStatus: (token: string, siteId?: number) =>
    apiFetch<ObjectStorageStatusDto>(
      siteId
        ? `/api/sites/${siteId}/settings/storage/status`
        : `/api/settings/storage/status`,
      token
    ),
  getCloudflareStatus: (token: string, siteId?: number) =>
    apiFetch<CloudflareStatusDto>(
      siteId
        ? `/api/sites/${siteId}/settings/cloudflare/status`
        : `/api/settings/cloudflare/status`,
      token
    ),
  createStripeCheckout: (
    token: string,
    siteId: number,
    body: { moduleId: number; recordId: number }
  ) =>
    apiFetch<StripeCheckoutResponseDto>(
      `/api/sites/${siteId}/payments/stripe/checkout`,
      token,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),
  listModuleSnapshots: (token: string, siteId: number, moduleId: number) =>
    apiFetch<ModuleSnapshotDto[]>(
      `/api/sites/${siteId}/modules/${moduleId}/snapshots`,
      token
    ),
  restoreModuleSnapshot: (
    token: string,
    siteId: number,
    moduleId: number,
    snapshotId: number
  ) =>
    apiFetch<{ module: ModuleDto; snapshots: ModuleSnapshotDto[] }>(
      `/api/sites/${siteId}/modules/${moduleId}/snapshots/${snapshotId}/restore`,
      token,
      { method: 'POST' }
    ),
  deleteModuleSnapshot: (
    token: string,
    siteId: number,
    moduleId: number,
    snapshotId: number
  ) =>
    apiFetch<{ deletedId: number; snapshots: ModuleSnapshotDto[] }>(
      `/api/sites/${siteId}/modules/${moduleId}/snapshots/${snapshotId}`,
      token,
      { method: 'DELETE' }
    ),
  getAccountingJournal: (
    token: string,
    siteId: number,
    params?: { limit?: number; moduleSlug?: string; domain?: string }
  ) => {
    const qs = new URLSearchParams();
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.moduleSlug) qs.set('moduleSlug', params.moduleSlug);
    if (params?.domain) qs.set('domain', params.domain);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<{
      entries: JournalEntryDto[];
      summary: JournalSummaryDto;
    }>(`/api/sites/${siteId}/accounting/journal${suffix}`, token);
  },
  createAccountingJournalEntry: (
    token: string,
    siteId: number,
    body: {
      direction: 'plus' | 'minus';
      grossAmount: number;
      vatRate?: number;
      moduleSlug?: string;
      moduleName?: string;
      domain?: string;
      bookingDate?: string;
      description: string;
      category?: string;
      taxCode?: string;
      docNumber?: string;
    }
  ) =>
    apiFetch<JournalEntryDto>(
      `/api/sites/${siteId}/accounting/journal`,
      token,
      { method: 'POST', body: JSON.stringify(body) }
    ),
  stornoAccountingJournalEntry: (
    token: string,
    siteId: number,
    entryId: number,
    reason?: string
  ) =>
    apiFetch<JournalEntryDto>(
      `/api/sites/${siteId}/accounting/journal/${entryId}/storno`,
      token,
      { method: 'POST', body: JSON.stringify({ reason }) }
    ),
  allocateNextDocNumber: (
    token: string,
    siteId: number,
    body: {
      docType: string;
      companyKey?: string;
      fiscalYear?: number;
      prefix?: string;
    }
  ) =>
    apiFetch<{
      docNumber: string;
      sequenceNumber: number;
      docType: string;
      fiscalYear: number;
      prefix: string;
      companyKey: string;
    }>(`/api/sites/${siteId}/accounting/sequences/next`, token, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getAccountingDataflow: (token: string, siteId: number) =>
    apiFetch<SiteDataflowReportDto>(
      `/api/sites/${siteId}/accounting/dataflow`,
      token
    ),
  evaluateAccountingConfig: (
    token: string,
    siteId: number,
    body: {
      accountingConfig: Record<string, unknown>;
      recordData: Record<string, unknown>;
      moduleSlug?: string;
      moduleName?: string;
    }
  ) =>
    apiFetch<AccountingEvalResultDto>(
      `/api/sites/${siteId}/accounting/evaluate`,
      token,
      { method: 'POST', body: JSON.stringify(body) }
    ),
  ensureCompanyCollections: (token: string, siteId: number) =>
    apiFetch<{ ensured: boolean }>(
      `/api/sites/${siteId}/invoicing/ensure-collections`,
      token,
      { method: 'POST' }
    ),
  finalizeInvoiceDocument: (token: string, siteId: number, recordId: number) =>
    apiFetch<{
      record: RecordDto;
      docNumber: string;
      journalEntry: JournalEntryDto | null;
    }>(`/api/sites/${siteId}/invoicing/documents/${recordId}/finalize`, token, {
      method: 'POST',
    }),
  stornoInvoiceDocument: (
    token: string,
    siteId: number,
    recordId: number,
    reason?: string
  ) =>
    apiFetch<{
      originalRecord: RecordDto;
      stornoRecord: RecordDto;
      stornoDocNumber: string;
      stornoJournalEntry: JournalEntryDto | null;
    }>(`/api/sites/${siteId}/invoicing/documents/${recordId}/storno`, token, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  markInvoicePaid: (
    token: string,
    siteId: number,
    recordId: number,
    paidAt?: string
  ) =>
    apiFetch<{ record: RecordDto }>(
      `/api/sites/${siteId}/invoicing/documents/${recordId}/mark-paid`,
      token,
      { method: 'POST', body: JSON.stringify({ paidAt }) }
    ),
  createBookedExpense: (
    token: string,
    siteId: number,
    body: {
      vendor: string;
      expenseDate: string;
      category: string;
      grossAmount: number;
      vatRate: number;
      deductiblePercent?: number;
      paymentMethod?: string;
      receiptNumber?: string;
      description?: string;
      attachmentUrl?: string;
      aiExtracted?: boolean;
    }
  ) =>
    apiFetch<{
      record: RecordDto;
      docNumber: string;
      journalEntry: JournalEntryDto;
    }>(`/api/sites/${siteId}/expenses`, token, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  stornoBookedExpense: (
    token: string,
    siteId: number,
    recordId: number,
    reason?: string
  ) =>
    apiFetch<{
      originalRecord: RecordDto;
      stornoRecord: RecordDto;
      stornoDocNumber: string;
      stornoJournalEntry: JournalEntryDto | null;
    }>(`/api/sites/${siteId}/expenses/${recordId}/storno`, token, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  scanExpenseReceipt: (
    token: string,
    siteId: number,
    body: { fileName: string; mimeType: string; dataBase64: string }
  ) =>
    apiFetch<{
      extracted: {
        vendor: string;
        expenseDate: string;
        receiptNumber: string;
        grossAmount: number;
        vatRate: number;
        category: string;
        paymentMethod: string;
        description: string;
        confidence: number;
        notes: string;
      };
    }>(`/api/sites/${siteId}/expenses/scan-receipt`, token, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createInvoicePortalLink: (
    token: string,
    siteId: number,
    recordId: number,
    expiresInDays = 90
  ) =>
    apiFetch<{ token: string; portalPath: string; expiresAt: string }>(
      `/api/sites/${siteId}/invoicing/documents/${recordId}/portal-link`,
      token,
      { method: 'POST', body: JSON.stringify({ expiresInDays }) }
    ),
  revokeInvoicePortalLinks: (
    token: string,
    siteId: number,
    recordId: number
  ) =>
    apiFetch<{ revokedCount: number }>(
      `/api/sites/${siteId}/invoicing/documents/${recordId}/portal-link`,
      token,
      { method: 'DELETE' }
    ),
  getPublicPortalInvoice: async (portalToken: string) => {
    const res = await fetch(
      `/api/public/portal/invoice/${encodeURIComponent(portalToken)}`,
      { headers: { Accept: 'application/json' } }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        typeof data?.error === 'string'
          ? data.error
          : 'Rechnungs-Link konnte nicht geladen werden.'
      );
    }
    return data as {
      invoice: {
        docNumber: string;
        docType: string;
        docTypeLabel: string;
        status: string;
        taxRegime: string;
        statutoryTaxNotice: string;
        issueDate: string;
        dueDate: string;
        servicePeriod: string;
        paidAt: string;
        stornoDocNumber: string;
        company: {
          companyName: string;
          legalForm: string;
          street: string;
          zipCity: string;
          country: string;
          uidNumber: string;
          taxNumber: string;
          iban: string;
          bic: string;
          bankName: string;
          email: string;
          phone: string;
          footerNote: string;
        };
        customer: { name: string; address: string; uid: string };
        items: Array<{
          id: string;
          description: string;
          quantity: number;
          unit: string;
          unitPriceNet: number;
          vatRate: number;
          discountPercent?: number;
        }>;
        downPaymentDeductEur: number;
        skontoPercent: number;
        skontoDays: number;
        notes: string;
        epcQrPayload: string | null;
        stripeCheckoutUrl: string | null;
        expiresAt: string;
      };
    };
  },
};


export interface ModuleSnapshotDto {
  id: number;
  siteId: number;
  moduleId: number;
  stateJson: ModuleStateTree;
  latestMetaPrompt: string | null;
  source: string;
  note: string | null;
  createdByUserId: number | null;
  createdAt: string;
}

export interface AppJobDto {
  id: string;
  siteId: number;
  jobType: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  progressPercent: number;
  progressMessage: string;
  payloadJson: Record<string, unknown>;
  resultJson: Record<string, unknown> | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SiteRoleDto {
  id: number;
  siteId: number;
  slug: string;
  name: string;
  isSystem: boolean;
  canWriteRecords: boolean;
  canRunJobs: boolean;
  canPublish: boolean;
  defaultModuleSlugs: string[] | null;
  createdAt: string;
  updatedAt: string;
}

export interface SiteAccessDto {
  role: string;
  roleName?: string;
  canWriteRecords?: boolean;
  canRunJobs?: boolean;
  canPublish: boolean;
  isSuperAdmin: boolean;
  allowedModuleSlugs?: string[] | null;
  extraModuleSlugs?: string[];
  revokedModuleSlugs?: string[];
  email: string;
  displayName: string;
  customerRecordId?: number | null;
}

export interface TeamMemberDto {
  id: number;
  siteId: number;
  userId: number;
  email: string;
  displayName: string;
  role: string;
  customerRecordId?: number | null;
  canPublish: boolean;
  extraModuleSlugs?: string[];
  revokedModuleSlugs?: string[];
  active: boolean;
  createdAt: string;
}

export interface TeamInviteDto {
  id: number;
  siteId: number;
  email: string;
  displayName: string;
  role: string;
  customerRecordId?: number | null;
  canPublish: boolean;
  extraModuleSlugs?: string[];
  revokedModuleSlugs?: string[];
  active: boolean;
  invitedByUid: string;
  createdAt: string;
}

export interface AuditLogDto {
  id: string;
  siteId?: number;
  actorUid?: string;
  actorEmail: string;
  tenantId?: string | null;
  tenantName: string | null;
  action: string;
  targetType: string;
  targetId: string;
  beforeSummary: string;
  afterSummary: string;
  createdAt: string;
}

export interface ApiKeyItemDto {
  id: number;
  siteId: number | null;
  providerSlug: string;
  label: string;
  keyPreview: string;
  baseUrl: string;
  defaultModel: string;
  isDefault: boolean;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StripeStatusDto {
  hasEnvSecret: boolean;
  hasEnvWebhook: boolean;
  envSecretMode: 'live' | 'test' | 'unknown' | null;
  hasDbSecret: boolean;
  hasDbWebhook: boolean;
  recentWebhookCount: number;
  keys: Array<{
    id: number;
    siteId: number | null;
    providerSlug: string;
    label: string;
    keyPreview: string;
    isDefault: boolean;
    active: boolean;
    createdAt: string;
    updatedAt: string;
  }>;
}

export interface StripeCheckoutResponseDto {
  checkoutUrl: string;
  sessionId: string;
  amountCents: number;
  mode: 'payment' | 'subscription';
  record: RecordDto;
}

export interface ObjectStorageStatusDto {
  provider: 'postgres' | 's3' | 'supabase';
  label: string;
  configuredMode: 'auto' | 'postgres' | 's3' | 'supabase';
  bucket: string | null;
  region: string | null;
  hasCustomEndpoint: boolean;
  hasPublicBaseUrl: boolean;
  fallbackReason: string | null;
}

export interface CloudflareStatusDto {
  configured: boolean;
  mode: 'cloudflare_saas' | 'manual_dns';
  label: string;
  zoneIdPreview: string | null;
  fallbackReason?: string;
  cacheBackend?: 'redis' | 'memory';
  schedulerEnabled?: boolean;
}

export interface CsvExportDownloadDto {
  filename: string;
  exportedCount: number;
  limit: number;
  truncated: boolean;
}

export interface CsvImportRowErrorDto {
  row: number;
  field?: string;
  message: string;
}

export interface CsvImportDuplicateEntryDto {
  row: number;
  keyValue: string;
}

export interface CsvImportResultDto {
  importedCount: number;
  skippedDuplicatesCount: number;
  errorCount: number;
  totalRows: number;
  duplicateKeyField: string | null;
  errors: CsvImportRowErrorDto[];
  truncatedErrors: boolean;
  duplicates: CsvImportDuplicateEntryDto[];
  truncatedDuplicates: boolean;
}

export interface CalcTraceStepDto {
  ruleId: string;
  label: string;
  op: string;
  targetField: string;
  result: number | string | boolean;
}

export interface JournalEntryDto {
  id: number;
  siteId: number;
  moduleSlug: string;
  moduleName: string;
  domain: string;
  sourceCollection: string | null;
  sourceRecordId: number | null;
  entryType: 'normal' | 'storno';
  stornoOfId: number | null;
  reversedByStornoId: number | null;
  direction: 'plus' | 'minus';
  grossCents: number;
  netCents: number;
  vatCents: number;
  signedCents: number;
  vatRate: number;
  currency: string;
  bookingDate: string;
  docNumber: string;
  description: string;
  category: string;
  taxCode: string;
  ruleVersion: string;
  calcTrace: CalcTraceStepDto[];
  actorEmail: string;
  createdAt: string;
}

export interface JournalSummaryByModuleDto {
  moduleSlug: string;
  moduleName: string;
  domain: string;
  plusCents: number;
  minusCents: number;
  netCents: number;
  vatCollectedCents: number;
  vatInputCents: number;
  entryCount: number;
}

export interface JournalSummaryDto {
  totalPlusCents: number;
  totalMinusCents: number;
  netCashflowCents: number;
  vatCollectedCents: number;
  vatInputCents: number;
  vatBalanceCents: number;
  entryCount: number;
  byModule: JournalSummaryByModuleDto[];
}

export interface DocumentSequenceDto {
  id: number;
  siteId: number;
  companyKey: string;
  docType: string;
  fiscalYear: number;
  prefix: string;
  currentNumber: number;
  lastFormatted: string;
  updatedAt: string;
}

export interface ModuleDataflowNodeDto {
  moduleId: number;
  moduleName: string;
  moduleSlug: string;
  boundCollection: string | null;
  domain: string;
  ruleVersion: string;
  taxYear: number | null;
  legalBasis: string | null;
  hasAccountingConfig: boolean;
  journalEmitEnabled: boolean;
  journalDirection: 'plus' | 'minus' | 'from_field' | null;
  calcRulesCount: number;
  taxParametersCount: number;
  readsCollections: string[];
  writesCollections: string[];
  plusCents: number;
  minusCents: number;
  netCents: number;
  entryCount: number;
}

export interface SiteDataflowReportDto {
  appendOnlyProtected: boolean;
  journalTable: string;
  sequenceTable: string;
  collectionsCount: number;
  collections: Array<{
    id: number;
    name: string;
    fieldCount: number;
  }>;
  modules: ModuleDataflowNodeDto[];
  journalSummary: JournalSummaryDto;
  sequences: DocumentSequenceDto[];
}

export interface AccountingEvalResultDto {
  computedFields: Record<string, number | string | boolean>;
  trace: CalcTraceStepDto[];
  errors: string[];
  journalPreview: {
    moduleSlug: string;
    moduleName: string;
    domain: string;
    direction: 'plus' | 'minus';
    grossCents: number;
    netCents: number;
    vatCents: number;
    signedCents: number;
    vatRate: number;
    bookingDate: string;
    description: string;
    ruleVersion: string;
  } | null;
}

