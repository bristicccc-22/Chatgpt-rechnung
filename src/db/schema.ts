import { relations, sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { ModuleAccountingConfig } from '../lib/accountingEngine.ts';

export interface DesignTokensConfig {
  colors: {
    background: string;
    surface: string;
    border: string;
    text: string;
    mutedText: string;
    primary: string;
    accent: string;
  };
  spacing: {
    unit: string;
    containerPadding: string;
    sectionGap: string;
    cardPadding: string;
  };
  radii: {
    sm: string;
    md: string;
    lg: string;
  };
  typography: {
    displayFont: string;
    bodyFont: string;
    monoFont: string;
  };
  themeMode: 'dark' | 'light';
  moduleContract: string;
}

export interface ProviderWindowConfig {
  gemini: number;
  openai: number;
  anthropic: number;
  openrouter: number;
}

export interface ModuleHandoffEntry {
  id: string;
  timestamp: string;
  aiProvider: string;
  aiModel: string;
  summary: string;
  commitHash: string;
  metaPromptPreview: string;
}

export interface MetricWhereCondition {
  field: string;
  op: 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte';
  value: string | number | boolean;
}

export interface BlockMetricConfig {
  operation: 'count' | 'sum';
  collection?: string;
  field?: string;
  format?: 'number' | 'currency';
  where?: MetricWhereCondition[];
}

export interface BlockActionConfig {
  actionType: 'open_create_form' | 'apply_filter' | 'reset_filters' | 'run_job';
  filterField?: string;
  filterValue?: string;
  jobId?: string;
}

export interface ModuleJobRule {
  id: string;
  label?: string;
  jobType: 'collection_status_sync' | 'dns_verify' | 'cloudflare_ssl_sync';
  schedule?: 'hourly' | 'daily';
  collection?: string;
  targetField?: string;
  targetValue?: string | number | boolean;
  where?: MetricWhereCondition[];
  domainField?: string;
  statusField?: string;
  sslStatusField?: string;
  checkedAtField?: string;
  expectedHost?: string;
  recordId?: number;
}

export interface StripeStatusMap {
  processing?: string;
  paid?: string;
  failed?: string;
  disputed?: string;
}

export interface StripeModuleConfig {
  enabled: boolean;
  mode?: 'payment' | 'subscription';
  amountField?: string;
  titleField?: string;
  customerRefField?: string;
  statusField?: string;
  checkoutUrlField?: string;
  sessionIdField?: string;
  paymentIntentField?: string;
  paidAtField?: string;
  intervalField?: string;
  statusMap?: StripeStatusMap;
}

export interface ModuleRowAction {
  id: string;
  label: string;
  actionType?: 'patch' | 'stripe_checkout';
  patch?: Record<string, string | number | boolean | null>;
  showIf?: {
    field: string;
    op?: 'eq' | 'neq';
    value: string | number | boolean;
  };
}

export interface ModuleStateTree {
  headline: string;
  subtitle: string;
  layoutVariant: 'grid' | 'split' | 'table' | 'form' | 'custom';
  appComponent?: string;
  boundCollection?: string;
  latestMetaPrompt?: string;
  aiNotes?: string;
  blocks: Array<{
    id: string;
    kind: 'metric' | 'action' | 'content' | 'data-table' | 'form-field';
    label: string;
    value: string;
    description?: string;
    metricConfig?: BlockMetricConfig;
    actionConfig?: BlockActionConfig;
  }>;
  rowActions?: ModuleRowAction[];
  jobs?: ModuleJobRule[];
  stripeConfig?: StripeModuleConfig;
  accountingConfig?: ModuleAccountingConfig;
  customRules?: string;
  customCssVars?: Record<string, string>;
  customerScopeField?: string;
  customerPublicRead?: boolean;
}

export type CollectionFieldType =
  | 'text'
  | 'number'
  | 'boolean'
  | 'date'
  | 'json'
  | 'select'
  | 'textarea'
  | 'url'
  | 'email'
  | 'currency'
  | 'image';

export interface CollectionFieldSchema {
  name: string;
  type: CollectionFieldType;
  required: boolean;
  options?: string[];
  refCollection?: string;
  refLabelField?: string;
}

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  role: text('role').notNull().default('superadmin'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const sites = pgTable(
  'sites',
  {
    id: serial('id').primaryKey(),
    ownerId: integer('owner_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    domain: text('domain').notNull().default(''),
    description: text('description').notNull().default(''),
    systemPrompt: text('system_prompt').notNull(),
    defaultWindowSize: integer('default_window_size').notNull().default(5),
    providerWindowConfig: jsonb('provider_window_config')
      .$type<ProviderWindowConfig>()
      .notNull(),
    designTokens: jsonb('design_tokens').$type<DesignTokensConfig>().notNull(),
    gitRepoUrl: text('git_repo_url').notNull().default(''),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_sites_owner_id').on(table.ownerId, table.id),
    uniqueIndex('sites_slug_lower_uidx').on(sql`lower(${table.slug})`),
    uniqueIndex('sites_domain_lower_uidx')
      .on(sql`lower(${table.domain})`)
      .where(sql`${table.domain} IS NOT NULL AND ${table.domain} <> ''`),
  ]
);

export const modules = pgTable('modules', {
  id: serial('id').primaryKey(),
  siteId: integer('site_id')
    .references(() => sites.id, { onDelete: 'cascade' })
    .notNull(),
  parentId: integer('parent_id'),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  moduleType: text('module_type').notNull().default('feature'),
  executionLayer: text('execution_layer').notNull().default('frontend'),
  frontendVisible: boolean('frontend_visible').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  aiProvider: text('ai_provider').notNull().default('gemini'),
  aiModel: text('ai_model').notNull().default('gemini-4-hydrogen'),
  repoUrl: text('repo_url').notNull().default(''),
  externalAppUrl: text('external_app_url').notNull().default(''),
  submodulePath: text('submodule_path').notNull().default(''),
  branch: text('branch').notNull().default('main'),
  commitHash: text('commit_hash').notNull().default('init-0001'),
  stateJson: jsonb('state_json').$type<ModuleStateTree>().notNull(),
  handoffLog: jsonb('handoff_log').$type<ModuleHandoffEntry[]>().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const siteCollections = pgTable(
  'site_collections',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .references(() => sites.id, { onDelete: 'cascade' })
      .notNull(),
    name: text('name').notNull(),
    schemaJson: jsonb('schema_json').$type<CollectionFieldSchema[]>().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('idx_site_collections_site_name').on(table.siteId, table.name)]
);

export const siteRecords = pgTable(
  'site_records',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .references(() => sites.id, { onDelete: 'cascade' })
      .notNull(),
    collectionId: integer('collection_id')
      .references(() => siteCollections.id, { onDelete: 'cascade' })
      .notNull(),
    dataJson: jsonb('data_json').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_site_records_site_col_id_desc').on(
      table.siteId,
      table.collectionId,
      table.id
    ),
    index('idx_site_records_data_json_gin').using('gin', table.dataJson),
  ]
);

export const memoryTurns = pgTable('memory_turns', {
  id: serial('id').primaryKey(),
  siteId: integer('site_id')
    .references(() => sites.id, { onDelete: 'cascade' })
    .notNull(),
  moduleId: integer('module_id').references(() => modules.id, {
    onDelete: 'set null',
  }),
  aiProvider: text('ai_provider').notNull().default('gemini'),
  aiModel: text('ai_model').notNull().default('gemini-4-hydrogen'),
  userPrompt: text('user_prompt').notNull(),
  assistantSummary: text('assistant_summary').notNull(),
  stateDiffJson: jsonb('state_diff_json')
    .$type<Record<string, unknown>>()
    .notNull(),
  isDistilled: boolean('is_distilled').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const frozenCoreSummaries = pgTable('frozen_core_summaries', {
  id: serial('id').primaryKey(),
  siteId: integer('site_id')
    .references(() => sites.id, { onDelete: 'cascade' })
    .notNull(),
  summaryText: text('summary_text').notNull(),
  sourceTurnIds: jsonb('source_turn_ids').$type<number[]>().notNull(),
  status: text('status').notNull().default('pending'),
  approvedByUid: text('approved_by_uid'),
  approvedAt: timestamp('approved_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const usersRelations = relations(users, ({ many }) => ({
  sites: many(sites),
}));

export const sitesRelations = relations(sites, ({ one, many }) => ({
  owner: one(users, {
    fields: [sites.ownerId],
    references: [users.id],
  }),
  modules: many(modules),
  collections: many(siteCollections),
  memoryTurns: many(memoryTurns),
  frozenCoreSummaries: many(frozenCoreSummaries),
}));

export const modulesRelations = relations(modules, ({ one, many }) => ({
  site: one(sites, {
    fields: [modules.siteId],
    references: [sites.id],
  }),
  memoryTurns: many(memoryTurns),
}));

export const siteCollectionsRelations = relations(
  siteCollections,
  ({ one, many }) => ({
    site: one(sites, {
      fields: [siteCollections.siteId],
      references: [sites.id],
    }),
    records: many(siteRecords),
  })
);

export const siteRecordsRelations = relations(siteRecords, ({ one }) => ({
  site: one(sites, {
    fields: [siteRecords.siteId],
    references: [sites.id],
  }),
  collection: one(siteCollections, {
    fields: [siteRecords.collectionId],
    references: [siteCollections.id],
  }),
}));

// ============================================================================
// CORE UPGRADE TABLES (Multi-User RBAC, Async Job Queue, Domain Routing, Audit)
// ============================================================================

export const siteMemberships = pgTable(
  'site_memberships',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .references(() => sites.id, { onDelete: 'cascade' })
      .notNull(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    email: text('email').notNull(),
    displayName: text('display_name').notNull().default(''),
    role: text('role').notNull().default('viewer'),
    customerRecordId: integer('customer_record_id'),
    canPublish: boolean('can_publish').notNull().default(false),
    extraModuleSlugs: jsonb('extra_module_slugs')
      .$type<string[]>()
      .notNull()
      .default([]),
    revokedModuleSlugs: jsonb('revoked_module_slugs')
      .$type<string[]>()
      .notNull()
      .default([]),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('site_memberships_site_user_uidx').on(
      table.siteId,
      table.userId
    ),
    index('idx_site_memberships_user_site').on(table.userId, table.siteId),
  ]
);

export const teamInvites = pgTable('team_invites', {
  id: serial('id').primaryKey(),
  siteId: integer('site_id')
    .references(() => sites.id, { onDelete: 'cascade' })
    .notNull(),
  email: text('email').notNull(),
  displayName: text('display_name').notNull().default(''),
  role: text('role').notNull().default('designer'),
  customerRecordId: integer('customer_record_id'),
  canPublish: boolean('can_publish').notNull().default(false),
  extraModuleSlugs: jsonb('extra_module_slugs')
    .$type<string[]>()
    .notNull()
    .default([]),
  revokedModuleSlugs: jsonb('revoked_module_slugs')
    .$type<string[]>()
    .notNull()
    .default([]),
  active: boolean('active').notNull().default(true),
  invitedByUid: text('invited_by_uid').notNull().default(''),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const siteRoles = pgTable(
  'site_roles',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .references(() => sites.id, { onDelete: 'cascade' })
      .notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    isSystem: boolean('is_system').notNull().default(false),
    canWriteRecords: boolean('can_write_records').notNull().default(true),
    canRunJobs: boolean('can_run_jobs').notNull().default(false),
    canPublish: boolean('can_publish').notNull().default(false),
    defaultModuleSlugs: jsonb('default_module_slugs').$type<string[] | null>(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('idx_site_roles_site_slug').on(table.siteId, table.slug),
    index('idx_site_roles_site_id').on(table.siteId),
  ]
);

export const appJobs = pgTable(
  'app_jobs',
  {
    id: text('id').primaryKey(),
    siteId: integer('site_id')
      .references(() => sites.id, { onDelete: 'cascade' })
      .notNull(),
    createdByUserId: integer('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    jobType: text('job_type').notNull(),
    status: text('status').notNull().default('queued'),
    progressPercent: integer('progress_percent').notNull().default(0),
    progressMessage: text('progress_message').notNull().default(''),
    payloadJson: jsonb('payload_json')
      .$type<Record<string, unknown>>()
      .notNull(),
    resultJson: jsonb('result_json').$type<Record<string, unknown> | null>(),
    errorMessage: text('error_message'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    lockedUntil: timestamp('locked_until'),
    heartbeatAt: timestamp('heartbeat_at'),
    runAfter: timestamp('run_after').defaultNow().notNull(),
    actorUid: text('actor_uid').notNull().default('system'),
    actorEmail: text('actor_email').notNull().default('system'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_app_jobs_site_status_created_desc').on(
      table.siteId,
      table.status,
      table.createdAt
    ),
    index('idx_app_jobs_status_created_asc').on(table.status, table.createdAt),
    index('idx_app_jobs_status_run_after_created').on(
      table.status,
      table.runAfter,
      table.createdAt
    ),
    index('idx_app_jobs_status_locked_until').on(
      table.status,
      table.lockedUntil
    ),
  ]
);

export const scheduledJobRuns = pgTable(
  'scheduled_job_runs',
  {
    siteId: integer('site_id')
      .references(() => sites.id, { onDelete: 'cascade' })
      .notNull(),
    moduleId: integer('module_id')
      .references(() => modules.id, { onDelete: 'cascade' })
      .notNull(),
    jobRuleId: text('job_rule_id').notNull(),
    scheduleInterval: text('schedule_interval').notNull(),
    lastScheduledRunAt: timestamp('last_scheduled_run_at')
      .defaultNow()
      .notNull(),
    lastJobId: text('last_job_id'),
  },
  (table) => [
    primaryKey({ columns: [table.siteId, table.moduleId, table.jobRuleId] }),
    index('idx_scheduled_job_runs_last_run').on(table.lastScheduledRunAt),
  ]
);

export const domainRoutes = pgTable(
  'domain_routes',
  {
    domain: text('domain').primaryKey(),
    siteId: integer('site_id')
      .references(() => sites.id, { onDelete: 'cascade' })
      .notNull(),
    tenantId: text('tenant_id').notNull(),
    slug: text('slug').notNull(),
    status: text('status').notNull().default('pending_dns'),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_domain_routes_domain').on(table.domain),
    index('idx_domain_routes_site_id').on(table.siteId),
  ]
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: text('id').primaryKey(),
    siteId: integer('site_id')
      .references(() => sites.id, { onDelete: 'cascade' })
      .notNull(),
    actorUid: text('actor_uid').notNull(),
    actorEmail: text('actor_email').notNull(),
    tenantId: text('tenant_id'),
    tenantName: text('tenant_name'),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    beforeSummary: text('before_summary').notNull().default('{}'),
    afterSummary: text('after_summary').notNull().default('{}'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_audit_logs_site_created_desc').on(table.siteId, table.createdAt),
  ]
);

export const siteAssets = pgTable(
  'site_assets',
  {
    id: text('id').primaryKey(),
    siteId: integer('site_id')
      .references(() => sites.id, { onDelete: 'cascade' })
      .notNull(),
    uploadedByUserId: integer('uploaded_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    fileName: text('file_name').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    dataBase64: text('data_base64').notNull(),
    storageProvider: text('storage_provider').notNull().default('postgres'),
    storageKey: text('storage_key'),
    externalUrl: text('external_url'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('idx_site_assets_site_id_id').on(table.siteId, table.id)]
);

export const aiProviderKeys = pgTable('ai_provider_keys', {
  id: serial('id').primaryKey(),
  siteId: integer('site_id').references(() => sites.id, { onDelete: 'cascade' }),
  ownerUserId: integer('owner_user_id').references(() => users.id, { onDelete: 'cascade' }),
  providerSlug: text('provider_slug').notNull(),
  label: text('label').notNull().default(''),
  encryptedApiKey: text('encrypted_api_key').notNull(),
  keyPreview: text('key_preview').notNull(),
  baseUrl: text('base_url').notNull().default(''),
  defaultModel: text('default_model').notNull().default(''),
  isDefault: boolean('is_default').notNull().default(false),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const stripeWebhookEvents = pgTable('stripe_webhook_events', {
  eventId: text('event_id').primaryKey(),
  siteId: integer('site_id').references(() => sites.id, { onDelete: 'cascade' }),
  eventType: text('event_type').notNull(),
  processedAt: timestamp('processed_at').defaultNow().notNull(),
});

export const moduleSnapshots = pgTable(
  'module_snapshots',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .references(() => sites.id, { onDelete: 'cascade' })
      .notNull(),
    moduleId: integer('module_id')
      .references(() => modules.id, { onDelete: 'cascade' })
      .notNull(),
    stateJson: jsonb('state_json').$type<ModuleStateTree>().notNull(),
    latestMetaPrompt: text('latest_meta_prompt'),
    source: text('source').notNull().default('Manuell'),
    note: text('note'),
    createdByUserId: integer('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_module_snapshots_site_module_created').on(
      table.siteId,
      table.moduleId,
      table.createdAt
    ),
  ]
);

export interface WebsiteRevisionSection {
  id: string;
  filename: string;
  sectionType: string;
  html: string;
}

export interface WebsiteRevisionAsset {
  originalName: string;
  storageUrl: string;
  sha256: string;
  mimeType: string;
  bytes: number;
}

export interface UploadSecurityFinding {
  stage: number;
  severity: 'error' | 'warning' | 'info';
  code: string;
  path?: string;
  message: string;
}

export const websiteRevisions = pgTable(
  'website_revisions',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .references(() => sites.id, { onDelete: 'cascade' })
      .notNull(),
    websiteRecordId: integer('website_record_id').notNull(),
    version: integer('version').notNull(),
    status: text('status').notNull().default('clean'),
    sha256Hash: text('sha256_hash').notNull(),
    manifestJson: jsonb('manifest_json')
      .$type<Record<string, unknown>>()
      .notNull(),
    contentJson: jsonb('content_json')
      .$type<Record<string, unknown>>()
      .notNull(),
    sectionsJson: jsonb('sections_json')
      .$type<WebsiteRevisionSection[]>()
      .notNull(),
    stylesCss: text('styles_css').notNull(),
    assetsJson: jsonb('assets_json')
      .$type<WebsiteRevisionAsset[]>()
      .notNull(),
    storageBundlePath: text('storage_bundle_path'),
    createdByEmail: text('created_by_email'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('website_revisions_site_record_version_uidx').on(
      table.siteId,
      table.websiteRecordId,
      table.version
    ),
  ]
);

export const uploadSecurityScans = pgTable(
  'upload_security_scans',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .references(() => sites.id, { onDelete: 'cascade' })
      .notNull(),
    websiteRecordId: integer('website_record_id'),
    revisionId: integer('revision_id'),
    inputType: text('input_type').notNull(),
    status: text('status').notNull(),
    findingsJson: jsonb('findings_json')
      .$type<UploadSecurityFinding[]>()
      .notNull(),
    sha256Hash: text('sha256_hash'),
    actorEmail: text('actor_email'),
    scannedAt: timestamp('scanned_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_upload_security_scans_site_scanned_desc').on(
      table.siteId,
      table.scannedAt
    ),
  ]
);
