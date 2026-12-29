import { and, asc, eq, inArray } from 'drizzle-orm';
import { createPool, db } from '../db/index.ts';
import {
  auditLogs,
  modules,
  siteCollections,
  siteMemberships,
  siteRoles,
  sites,
  teamInvites,
} from '../db/schema.ts';
import { redactSecretPatterns, redactSensitiveObject } from './security.ts';

export type BuiltinAgencyRole =
  | 'super_admin'
  | 'designer'
  | 'support'
  | 'viewer'
  | 'accounting'
  | 'customer';

export type AgencyRole = BuiltinAgencyRole | (string & {});

export const RESERVED_ROLE_SLUGS = new Set([
  'super_admin',
  'customer',
  'owner',
  'admin',
  'system',
  'root',
]);

export interface SystemRoleTemplate {
  slug: string;
  name: string;
  canWriteRecords: boolean;
  canRunJobs: boolean;
  canPublish: boolean;
  defaultModuleSlugs: string[] | null;
}

export const DEFAULT_SYSTEM_ROLE_TEMPLATES: SystemRoleTemplate[] = [
  {
    slug: 'designer',
    name: 'Designer',
    canWriteRecords: true,
    canRunJobs: true,
    canPublish: false,
    defaultModuleSlugs: null,
  },
  {
    slug: 'support',
    name: 'Support',
    canWriteRecords: true,
    canRunJobs: true,
    canPublish: false,
    defaultModuleSlugs: null,
  },
  {
    slug: 'viewer',
    name: 'Viewer (Nur Lesen)',
    canWriteRecords: false,
    canRunJobs: false,
    canPublish: false,
    defaultModuleSlugs: null,
  },
  {
    slug: 'accounting',
    name: 'Buchhaltung',
    canWriteRecords: true,
    canRunJobs: true,
    canPublish: false,
    defaultModuleSlugs: null,
  },
];

export function getPrimaryOwnerEmails(): Set<string> {
  const rawList = [
    process.env.PRIMARY_OWNER_EMAILS ?? '',
    process.env.PRIMARY_OWNER_EMAIL ?? '',
  ]
    .join(',')
    .split(',')
    .map((e) => normalizeEmail(e))
    .filter((e) => Boolean(e) && e.includes('@'));

  return new Set(rawList);
}

export function isPrimaryOwnerEmail(email: string | undefined | null): boolean {
  const norm = normalizeEmail(email);
  if (!norm) return false;
  return getPrimaryOwnerEmails().has(norm);
}

export function sanitizeSiteForNonAdmin<T extends Record<string, unknown>>(
  site: T
): Omit<
  T,
  | 'systemPrompt'
  | 'providerWindowConfig'
  | 'gitRepoUrl'
  | 'activeProvider'
  | 'activeModel'
> {
  const {
    systemPrompt: _sp,
    providerWindowConfig: _pwc,
    gitRepoUrl: _gru,
    activeProvider: _ap,
    activeModel: _am,
    ...safe
  } = site;
  return safe;
}

export function isCustomerAccessibleModule(mod: {
  frontendVisible?: boolean | null;
  executionLayer?: string | null;
}): boolean {
  return mod.frontendVisible === true && mod.executionLayer !== 'backend';
}

export interface SiteAccessContext {
  site: typeof sites.$inferSelect;
  role: AgencyRole;
  roleName: string;
  canWriteRecords: boolean;
  canRunJobs: boolean;
  canPublish: boolean;
  isSuperAdmin: boolean;
  active: boolean;
  email: string;
  displayName: string;
  customerRecordId?: number | null;
  defaultModuleSlugs: string[] | null;
  extraModuleSlugs: string[];
  revokedModuleSlugs: string[];
  /**
   * Effective allowed module slugs for restricted employees.
   * - null for Site-Owner / super_admin (unrestricted)
   * - null for customer (isolated by dedicated fail-closed customer portal rules)
   * - string[] for all employee roles (system & custom roles from site_roles)
   */
  allowedModuleSlugs: string[] | null;
}

export function normalizeEmail(email: string | undefined | null): string {
  return String(email ?? '').trim().toLowerCase();
}

export function normalizeRoleSlug(raw: unknown): string {
  const s = String(raw ?? '')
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
  return /^[a-z0-9][a-z0-9_]{0,63}$/.test(s) ? s : '';
}

export function normalizeModuleSlugList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw.slice(0, 200)) {
    if (typeof item !== 'string') continue;
    const slug = item.trim().toLowerCase();
    if (!slug || !/^[a-z0-9][a-z0-9_-]{0,119}$/.test(slug)) continue;
    if (!seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

export function normalizeNullableModuleSlugList(raw: unknown): string[] | null {
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw)) return null;
  return normalizeModuleSlugList(raw);
}

// ============================================================================
// IDEMPOTENT POSTGRESQL SCHEMA MIGRATION & SELF-HEALING BOOTSTRAP (Stage 8A)
// ============================================================================

let rbacSchemaBootstrapped = false;
let rbacSchemaPromise: Promise<void> | null = null;
const seededRoleSiteIds = new Set<number>();

export async function ensureSiteRolesSchema(): Promise<void> {
  if (rbacSchemaBootstrapped) return;
  if (rbacSchemaPromise) return rbacSchemaPromise;

  rbacSchemaPromise = (async () => {
    const pool = createPool();

    // 1. Ensure role columns in site_memberships and team_invites are TEXT (migrate from PostgreSQL ENUM if needed)
    for (const tableName of ['site_memberships', 'team_invites'] as const) {
      try {
        const colInfo = await pool.query<{
          data_type: string;
          udt_name: string;
        }>(
          `SELECT data_type, udt_name
           FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name = $1
             AND column_name = 'role'`,
          [tableName]
        );
        const col = colInfo.rows[0];
        if (col && col.data_type === 'USER-DEFINED') {
          await pool.query(
            `ALTER TABLE "${tableName}" ALTER COLUMN "role" TYPE TEXT USING "role"::TEXT;`
          );
        }
      } catch (err: any) {
        console.warn(
          `RBAC role TEXT migration warning (${tableName}):`,
          redactSecretPatterns(err?.message || String(err))
        );
      }
    }

    // Helper: check if column exists before attempting ALTER TABLE (prevents 42501 when runtime app user is not table owner)
    const hasColumn = async (tableName: string, columnName: string): Promise<boolean> => {
      const r = await pool.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2
         LIMIT 1`,
        [tableName, columnName]
      );
      return r.rows.length > 0;
    };

    // 2. Ensure extra_module_slugs and revoked_module_slugs JSONB columns on site_memberships & team_invites (+ customer_record_id on team_invites)
    for (const tableName of ['site_memberships', 'team_invites'] as const) {
      for (const colName of ['extra_module_slugs', 'revoked_module_slugs'] as const) {
        try {
          if (!(await hasColumn(tableName, colName))) {
            await pool.query(
              `ALTER TABLE "${tableName}" ADD COLUMN IF NOT EXISTS "${colName}" JSONB NOT NULL DEFAULT '[]'::jsonb;`
            );
          }
        } catch (err: any) {
          console.warn(
            `RBAC column bootstrap warning (${tableName}.${colName}):`,
            redactSecretPatterns(err?.message || String(err))
          );
        }
      }
    }
    try {
      if (!(await hasColumn('team_invites', 'customer_record_id'))) {
        await pool.query(
          `ALTER TABLE "team_invites" ADD COLUMN IF NOT EXISTS "customer_record_id" INTEGER;`
        );
      }
    } catch (err: any) {
      console.warn(
        'RBAC column bootstrap warning (team_invites.customer_record_id):',
        redactSecretPatterns(err?.message || String(err))
      );
    }

    // 3. Create site_roles table and indexes idempotently (pre-check to avoid 42501 noise on non-owner runtime users)
    try {
      const tbl = await pool.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'site_roles' LIMIT 1;`
      );
      if (tbl.rows.length === 0) {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS "site_roles" (
            "id" SERIAL PRIMARY KEY,
            "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
            "slug" TEXT NOT NULL,
            "name" TEXT NOT NULL,
            "is_system" BOOLEAN NOT NULL DEFAULT false,
            "can_write_records" BOOLEAN NOT NULL DEFAULT true,
            "can_run_jobs" BOOLEAN NOT NULL DEFAULT false,
            "can_publish" BOOLEAN NOT NULL DEFAULT false,
            "default_module_slugs" JSONB,
            "created_at" TIMESTAMP NOT NULL DEFAULT NOW(),
            "updated_at" TIMESTAMP NOT NULL DEFAULT NOW()
          );
        `);
      }
    } catch (err: any) {
      console.warn(
        'RBAC site_roles bootstrap warning:',
        redactSecretPatterns(err?.message || String(err))
      );
    }

    const roleIndexes: Array<[string, string]> = [
      [
        'idx_site_roles_site_slug',
        `CREATE UNIQUE INDEX IF NOT EXISTS "idx_site_roles_site_slug" ON "site_roles" ("site_id", "slug");`,
      ],
      [
        'idx_site_roles_site_id',
        `CREATE INDEX IF NOT EXISTS "idx_site_roles_site_id" ON "site_roles" ("site_id");`,
      ],
    ];
    for (const [idxName, stmt] of roleIndexes) {
      try {
        const idx = await pool.query(
          `SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'site_roles' AND indexname = $1 LIMIT 1;`,
          [idxName]
        );
        if (idx.rows.length === 0) {
          await pool.query(stmt);
        }
      } catch (err: any) {
        console.warn(
          `RBAC site_roles index bootstrap warning (${idxName}):`,
          redactSecretPatterns(err?.message || String(err))
        );
      }
    }

    const roleColumns: Array<[string, string]> = [
      ['is_system', 'BOOLEAN NOT NULL DEFAULT false'],
      ['can_write_records', 'BOOLEAN NOT NULL DEFAULT true'],
      ['can_run_jobs', 'BOOLEAN NOT NULL DEFAULT false'],
      ['can_publish', 'BOOLEAN NOT NULL DEFAULT false'],
      ['default_module_slugs', 'JSONB'],
      ['created_at', 'TIMESTAMP NOT NULL DEFAULT NOW()'],
      ['updated_at', 'TIMESTAMP NOT NULL DEFAULT NOW()'],
    ];
    for (const [colName, colDef] of roleColumns) {
      try {
        if (!(await hasColumn('site_roles', colName))) {
          await pool.query(
            `ALTER TABLE "site_roles" ADD COLUMN IF NOT EXISTS "${colName}" ${colDef};`
          );
        }
      } catch (err: any) {
        console.warn(
          `RBAC site_roles column bootstrap warning (${colName}):`,
          redactSecretPatterns(err?.message || String(err))
        );
      }
    }

    // 4. CONC-04: Deduplicate any legacy duplicate (site_id, user_id) memberships
    //    and enforce UNIQUE INDEX (site_id, user_id) idempotently.
    try {
      const uidx = await pool.query(
        `SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'site_memberships' AND indexname = 'site_memberships_site_user_uidx' LIMIT 1;`
      );
      if (uidx.rows.length === 0) {
        await pool.query(`
          DELETE FROM "site_memberships"
          WHERE "id" IN (
            SELECT "id" FROM (
              SELECT "id",
                ROW_NUMBER() OVER (
                  PARTITION BY "site_id", "user_id"
                  ORDER BY "active" DESC,
                           CASE WHEN LOWER("role") = 'super_admin' THEN 0 ELSE 1 END ASC,
                           "id" ASC
                ) AS rn
              FROM "site_memberships"
            ) sub
            WHERE sub.rn > 1
          );
        `);
        await pool.query(
          `CREATE UNIQUE INDEX IF NOT EXISTS "site_memberships_site_user_uidx" ON "site_memberships" ("site_id", "user_id");`
        );
      }
    } catch (err: any) {
      console.warn(
        'RBAC site_memberships unique index bootstrap warning:',
        redactSecretPatterns(err?.message || String(err))
      );
    }

    rbacSchemaBootstrapped = true;
  })().catch((err) => {
    rbacSchemaPromise = null;
    throw err;
  });

  return rbacSchemaPromise;
}

/**
 * Idempotently seeds the 4 system role templates (designer, support, viewer, accounting)
 * for a site on first access using ON CONFLICT DO NOTHING.
 */
export async function ensureDefaultSiteRoles(siteId: number): Promise<void> {
  await ensureSiteRolesSchema();
  if (seededRoleSiteIds.has(siteId)) return;

  const pool = createPool();
  for (const tpl of DEFAULT_SYSTEM_ROLE_TEMPLATES) {
    await pool.query(
      `INSERT INTO "site_roles" (
         "site_id", "slug", "name", "is_system",
         "can_write_records", "can_run_jobs", "can_publish",
         "default_module_slugs", "created_at", "updated_at"
       )
       VALUES ($1, $2, $3, true, $4, $5, $6, $7::jsonb, NOW(), NOW())
       ON CONFLICT ("site_id", "slug") DO NOTHING`,
      [
        siteId,
        tpl.slug,
        tpl.name,
        tpl.canWriteRecords,
        tpl.canRunJobs,
        tpl.canPublish,
        tpl.defaultModuleSlugs === null
          ? null
          : JSON.stringify(tpl.defaultModuleSlugs),
      ]
    );
  }
  seededRoleSiteIds.add(siteId);
}

export async function listRolesForSite(siteId: number) {
  await ensureDefaultSiteRoles(siteId);
  return db
    .select()
    .from(siteRoles)
    .where(eq(siteRoles.siteId, siteId))
    .orderBy(asc(siteRoles.id));
}

export async function isValidAssignableRoleForSite(
  siteId: number,
  rawRole: unknown,
  options?: { allowCustomer?: boolean }
): Promise<string | null> {
  const roleStr = String(rawRole ?? '').trim().toLowerCase();
  if (!roleStr) return null;
  if (roleStr === 'super_admin') return 'super_admin';
  if (options?.allowCustomer && roleStr === 'customer') return 'customer';

  const normalized = normalizeRoleSlug(roleStr);
  if (!normalized) return null;

  await ensureDefaultSiteRoles(siteId);
  const [found] = await db
    .select({ slug: siteRoles.slug })
    .from(siteRoles)
    .where(and(eq(siteRoles.siteId, siteId), eq(siteRoles.slug, normalized)));

  return found ? found.slug : null;
}

// ============================================================================
// PERMISSION CHECK HELPERS (Context-aware + backward-compatible string fallback)
// ============================================================================

export function canWriteSiteRecords(
  accessOrRole: SiteAccessContext | AgencyRole | string
): boolean {
  if (typeof accessOrRole === 'object' && accessOrRole !== null) {
    return accessOrRole.isSuperAdmin || accessOrRole.canWriteRecords;
  }
  return (
    accessOrRole === 'super_admin' ||
    accessOrRole === 'designer' ||
    accessOrRole === 'support' ||
    accessOrRole === 'accounting' ||
    accessOrRole === 'customer'
  );
}

export function canRunSiteJobs(
  accessOrRole: SiteAccessContext | AgencyRole | string
): boolean {
  if (typeof accessOrRole === 'object' && accessOrRole !== null) {
    return accessOrRole.isSuperAdmin || accessOrRole.canRunJobs;
  }
  return (
    accessOrRole === 'super_admin' ||
    accessOrRole === 'designer' ||
    accessOrRole === 'support' ||
    accessOrRole === 'accounting'
  );
}

export function canViewAuditLogs(
  accessOrRole: SiteAccessContext | AgencyRole | string
): boolean {
  if (typeof accessOrRole === 'object' && accessOrRole !== null) {
    return accessOrRole.isSuperAdmin;
  }
  return accessOrRole === 'super_admin';
}

export function canViewSiteTeam(
  accessOrRole: SiteAccessContext | AgencyRole | string
): boolean {
  if (typeof accessOrRole === 'object' && accessOrRole !== null) {
    return (
      accessOrRole.isSuperAdmin ||
      (accessOrRole.role !== 'customer' && accessOrRole.canWriteRecords)
    );
  }
  return (
    accessOrRole === 'super_admin' ||
    accessOrRole === 'designer' ||
    accessOrRole === 'support' ||
    accessOrRole === 'accounting'
  );
}

// ============================================================================
// EFFECTIVE MODULE & COLLECTION SCOPE CALCULATION (Stage 8A)
// ============================================================================

/**
 * Exact effective module slug calculation for employee roles:
 *   1) Basis = default_module_slugs from site_roles (if null -> all frontendVisible modules of the site)
 *   2) PLUS extra_module_slugs of site_membership
 *   3) MINUS revoked_module_slugs of site_membership (revocation ALWAYS wins over basis & extra!)
 */
export function computeEffectiveEmployeeModuleSlugs(params: {
  defaultModuleSlugs: string[] | null;
  extraModuleSlugs: string[];
  revokedModuleSlugs: string[];
  siteModules: Array<{
    slug: string;
    frontendVisible: boolean;
    moduleType?: string;
  }>;
}): Set<string> {
  const { defaultModuleSlugs, extraModuleSlugs, revokedModuleSlugs, siteModules } =
    params;

  const grantableSlugs = new Set<string>();
  const frontendVisibleSlugs = new Set<string>();
  for (const m of siteModules) {
    const slug = String(m.slug ?? '').trim().toLowerCase();
    if (!slug) continue;
    const isCoreSystemStudio =
      m.moduleType === 'design' || m.moduleType === 'database';
    if (Boolean(m.frontendVisible)) {
      frontendVisibleSlugs.add(slug);
    }
    if (Boolean(m.frontendVisible) || !isCoreSystemStudio) {
      grantableSlugs.add(slug);
    }
  }

  // 1) Basis
  const result = new Set<string>();
  if (defaultModuleSlugs === null) {
    for (const s of frontendVisibleSlugs) {
      result.add(s);
    }
  } else {
    for (const raw of defaultModuleSlugs) {
      const s = raw.trim().toLowerCase();
      if (grantableSlugs.has(s)) {
        result.add(s);
      }
    }
  }

  // 2) PLUS extra_module_slugs
  for (const raw of extraModuleSlugs) {
    const s = raw.trim().toLowerCase();
    if (grantableSlugs.has(s)) {
      result.add(s);
    }
  }

  // 3) MINUS revoked_module_slugs (always wins!)
  for (const raw of revokedModuleSlugs) {
    const s = raw.trim().toLowerCase();
    result.delete(s);
  }

  return result;
}

export interface EmployeeAccessScope {
  isRestrictedEmployee: boolean;
  allowedModuleSlugs: Set<string>;
  allowedModuleIds: Set<number>;
  /**
   * Modules shown in GET /api/sites/:siteId:
   * allowed modules + non-revoked ancestor container modules (without blocked children).
   */
  visibleModuleIds: Set<number>;
  /**
   * Ancestor modules included strictly as navigation containers (not themselves allowed);
   * their boundCollection/data must NOT be exposed.
   */
  containerOnlyModuleIds: Set<number>;
  allowedCollectionIds: Set<number>;
  refOnlyCollectionIds: Set<number>;
  refLabelKeyByColId: Map<number, string>;
}

export function buildEmployeeAccessScope(
  access: SiteAccessContext,
  allModules: Array<typeof modules.$inferSelect>,
  allCollections: Array<typeof siteCollections.$inferSelect>
): EmployeeAccessScope {
  if (access.isSuperAdmin || access.role === 'customer') {
    return {
      isRestrictedEmployee: false,
      allowedModuleSlugs: new Set(
        allModules.map((m) => String(m.slug).trim().toLowerCase())
      ),
      allowedModuleIds: new Set(allModules.map((m) => m.id)),
      visibleModuleIds: new Set(allModules.map((m) => m.id)),
      containerOnlyModuleIds: new Set(),
      allowedCollectionIds: new Set(allCollections.map((c) => c.id)),
      refOnlyCollectionIds: new Set(),
      refLabelKeyByColId: new Map(),
    };
  }

  const allowedModuleSlugs = computeEffectiveEmployeeModuleSlugs({
    defaultModuleSlugs: access.defaultModuleSlugs,
    extraModuleSlugs: access.extraModuleSlugs,
    revokedModuleSlugs: access.revokedModuleSlugs,
    siteModules: allModules,
  });

  const revokedSet = new Set(
    access.revokedModuleSlugs.map((s) => s.trim().toLowerCase())
  );

  const modById = new Map<number, typeof modules.$inferSelect>();
  for (const m of allModules) {
    modById.set(m.id, m);
  }

  const allowedModuleIds = new Set<number>();
  for (const m of allModules) {
    if (allowedModuleSlugs.has(String(m.slug).trim().toLowerCase())) {
      allowedModuleIds.add(m.id);
    }
  }

  // Include non-revoked parent containers for allowed child modules (never including revoked parents or blocked siblings)
  const visibleModuleIds = new Set<number>(allowedModuleIds);
  const containerOnlyModuleIds = new Set<number>();
  for (const modId of allowedModuleIds) {
    let curr = modById.get(modId);
    const visited = new Set<number>([modId]);
    while (curr && curr.parentId !== null && curr.parentId !== undefined) {
      if (visited.has(curr.parentId)) break;
      visited.add(curr.parentId);
      const parent = modById.get(curr.parentId);
      if (!parent) break;
      const parentSlug = String(parent.slug).trim().toLowerCase();
      if (revokedSet.has(parentSlug) || !parent.frontendVisible) {
        break;
      }
      if (!allowedModuleIds.has(parent.id)) {
        visibleModuleIds.add(parent.id);
        containerOnlyModuleIds.add(parent.id);
      }
      curr = parent;
    }
  }

  // Only collections directly bound to ALLOWED modules (never container-only parents or blocked modules)
  const colByName = new Map<string, typeof siteCollections.$inferSelect>();
  for (const c of allCollections) {
    colByName.set(String(c.name), c);
  }

  const allowedCollectionIds = new Set<number>();
  for (const m of allModules) {
    if (!allowedModuleIds.has(m.id)) continue;
    const boundName = m.stateJson?.boundCollection;
    if (!boundName) continue;
    const col = colByName.get(String(boundName));
    if (col) {
      allowedCollectionIds.add(col.id);
    }
  }

  // Secondary refCollection targets referenced by allowed collections (label-only, never directly queryable!)
  const refOnlyCollectionIds = new Set<number>();
  const refLabelKeyByColId = new Map<number, string>();
  for (const colId of allowedCollectionIds) {
    const col = allCollections.find((c) => c.id === colId);
    if (!col || !Array.isArray(col.schemaJson)) continue;
    for (const f of col.schemaJson) {
      if (!f?.refCollection) continue;
      const refCol = colByName.get(String(f.refCollection));
      if (refCol && !allowedCollectionIds.has(refCol.id)) {
        refOnlyCollectionIds.add(refCol.id);
        if (!refLabelKeyByColId.has(refCol.id)) {
          refLabelKeyByColId.set(refCol.id, f.refLabelField || 'title');
        }
      }
    }
  }

  return {
    isRestrictedEmployee: true,
    allowedModuleSlugs,
    allowedModuleIds,
    visibleModuleIds,
    containerOnlyModuleIds,
    allowedCollectionIds,
    refOnlyCollectionIds,
    refLabelKeyByColId,
  };
}

export function isModuleAllowedForEmployee(
  access: SiteAccessContext,
  mod: { slug: string }
): boolean {
  if (access.isSuperAdmin) return true;
  if (access.role === 'customer') return false;
  if (!Array.isArray(access.allowedModuleSlugs)) return false;
  const slug = String(mod.slug ?? '').trim().toLowerCase();
  return access.allowedModuleSlugs.includes(slug);
}

export async function checkEmployeeCollectionAccess(
  siteId: number,
  access: SiteAccessContext,
  collectionId: number
): Promise<boolean> {
  if (access.isSuperAdmin || access.role === 'customer') {
    return true;
  }
  const [allModules, allCollections] = await Promise.all([
    db.select().from(modules).where(eq(modules.siteId, siteId)),
    db.select().from(siteCollections).where(eq(siteCollections.siteId, siteId)),
  ]);
  const scope = buildEmployeeAccessScope(access, allModules, allCollections);
  return scope.allowedCollectionIds.has(collectionId);
}

// ============================================================================
// SITE ACCESS RESOLUTION
// ============================================================================

export async function getAccessibleSitesForUser(
  dbUserId: number,
  email: string
) {
  await ensureSiteRolesSchema();
  const normEmail = normalizeEmail(email);
  const isPrimaryOwner = isPrimaryOwnerEmail(normEmail);

  const owned = await db
    .select()
    .from(sites)
    .where(eq(sites.ownerId, dbUserId))
    .orderBy(asc(sites.id));

  const memberships = await db
    .select()
    .from(siteMemberships)
    .where(
      and(
        eq(siteMemberships.userId, dbUserId),
        eq(siteMemberships.active, true)
      )
    );

  const invites = normEmail
    ? await db
        .select()
        .from(teamInvites)
        .where(
          and(
            eq(teamInvites.email, normEmail),
            eq(teamInvites.active, true)
          )
        )
    : [];

  const superAdminSiteIds = new Set<number>();
  for (const m of memberships) {
    if (String(m.role).trim().toLowerCase() === 'super_admin') {
      superAdminSiteIds.add(m.siteId);
    }
  }
  for (const inv of invites) {
    if (String(inv.role).trim().toLowerCase() === 'super_admin') {
      superAdminSiteIds.add(inv.siteId);
    }
  }

  const extraSiteIds = Array.from(
    new Set([
      ...memberships.map((m) => m.siteId),
      ...invites.map((i) => i.siteId),
    ])
  ).filter((id) => !owned.some((s) => s.id === id));

  if (extraSiteIds.length === 0) {
    return owned;
  }

  const extraSites = await db
    .select()
    .from(sites)
    .where(inArray(sites.id, extraSiteIds))
    .orderBy(asc(sites.id));

  const sanitizedExtraSites = extraSites.map((s) =>
    isPrimaryOwner || superAdminSiteIds.has(s.id)
      ? s
      : sanitizeSiteForNonAdmin(s)
  );

  return [...owned, ...sanitizedExtraSites];
}

async function buildResolvedMemberAccess(
  site: typeof sites.$inferSelect,
  member: typeof siteMemberships.$inferSelect
): Promise<SiteAccessContext> {
  const roleSlug = String(member.role || 'viewer').trim().toLowerCase();

  // super_admin: always unrestricted (cannot be overwritten by site_roles)
  if (roleSlug === 'super_admin') {
    return {
      site,
      role: 'super_admin',
      roleName: 'Super-Admin',
      canWriteRecords: true,
      canRunJobs: true,
      canPublish: true,
      isSuperAdmin: true,
      active: member.active,
      email: member.email,
      displayName: member.displayName || member.email.split('@')[0],
      customerRecordId: null,
      defaultModuleSlugs: null,
      extraModuleSlugs: [],
      revokedModuleSlugs: [],
      allowedModuleSlugs: null,
    };
  }

  // customer: strictly isolated by existing fail-closed customer portal rules
  if (roleSlug === 'customer') {
    return {
      site,
      role: 'customer',
      roleName: 'Kundenportal',
      canWriteRecords: true,
      canRunJobs: false,
      canPublish: false,
      isSuperAdmin: false,
      active: member.active,
      email: member.email,
      displayName: member.displayName || member.email.split('@')[0],
      customerRecordId: member.customerRecordId ?? null,
      defaultModuleSlugs: null,
      extraModuleSlugs: [],
      revokedModuleSlugs: [],
      allowedModuleSlugs: null,
    };
  }

  // Employee roles (system templates + custom roles from site_roles)
  await ensureDefaultSiteRoles(site.id);

  const [roleRows, siteMods] = await Promise.all([
    db
      .select()
      .from(siteRoles)
      .where(and(eq(siteRoles.siteId, site.id), eq(siteRoles.slug, roleSlug))),
    db
      .select({
        slug: modules.slug,
        frontendVisible: modules.frontendVisible,
        moduleType: modules.moduleType,
      })
      .from(modules)
      .where(eq(modules.siteId, site.id)),
  ]);

  const roleRow = roleRows[0];
  const extraModuleSlugs = normalizeModuleSlugList(member.extraModuleSlugs);
  const revokedModuleSlugs = normalizeModuleSlugList(member.revokedModuleSlugs);

  // Unknown or deleted role -> fail-closed safe read-only fallback
  const roleName = roleRow ? roleRow.name : roleSlug;
  const canWriteRecords = roleRow ? Boolean(roleRow.canWriteRecords) : false;
  const canRunJobs = roleRow ? Boolean(roleRow.canRunJobs) : false;
  const canPublish = roleRow
    ? Boolean(member.canPublish) || Boolean(roleRow.canPublish)
    : false;
  const defaultModuleSlugs = roleRow
    ? normalizeNullableModuleSlugList(roleRow.defaultModuleSlugs)
    : [];

  const allowedSet = computeEffectiveEmployeeModuleSlugs({
    defaultModuleSlugs,
    extraModuleSlugs,
    revokedModuleSlugs,
    siteModules: siteMods,
  });

  return {
    site,
    role: roleSlug,
    roleName,
    canWriteRecords,
    canRunJobs,
    canPublish,
    isSuperAdmin: false,
    active: member.active,
    email: member.email,
    displayName: member.displayName || member.email.split('@')[0],
    customerRecordId: null,
    defaultModuleSlugs,
    extraModuleSlugs,
    revokedModuleSlugs,
    allowedModuleSlugs: Array.from(allowedSet),
  };
}

export async function resolveSiteAccess(
  siteId: number,
  dbUserId: number,
  email: string
): Promise<SiteAccessContext | null> {
  await ensureSiteRolesSchema();

  const [site] = await db.select().from(sites).where(eq(sites.id, siteId));
  if (!site) return null;

  const normEmail = normalizeEmail(email);
  const primaryOwners = getPrimaryOwnerEmails();
  const isOwnerOrPrimary =
    site.ownerId === dbUserId ||
    (Boolean(normEmail) && primaryOwners.has(normEmail));

  const [existingMember] = await db
    .select()
    .from(siteMemberships)
    .where(
      and(
        eq(siteMemberships.siteId, siteId),
        eq(siteMemberships.userId, dbUserId)
      )
    );

  if (isOwnerOrPrimary) {
    if (!existingMember) {
      await db
        .insert(siteMemberships)
        .values({
          siteId,
          userId: dbUserId,
          email: normEmail || `user-${dbUserId}@local`,
          displayName: normEmail.split('@')[0] || 'Admin',
          role: 'super_admin',
          canPublish: true,
          extraModuleSlugs: [],
          revokedModuleSlugs: [],
          active: true,
        })
        .onConflictDoUpdate({
          target: [siteMemberships.siteId, siteMemberships.userId],
          set: {
            role: 'super_admin',
            canPublish: true,
            active: true,
            updatedAt: new Date(),
          },
        });
    } else if (existingMember.role !== 'super_admin' || !existingMember.active) {
      await db
        .update(siteMemberships)
        .set({
          role: 'super_admin',
          canPublish: true,
          active: true,
          updatedAt: new Date(),
        })
        .where(eq(siteMemberships.id, existingMember.id));
    }

    return {
      site,
      role: 'super_admin',
      roleName: 'Super-Admin',
      canWriteRecords: true,
      canRunJobs: true,
      canPublish: true,
      isSuperAdmin: true,
      active: true,
      email: normEmail,
      displayName:
        existingMember?.displayName || normEmail.split('@')[0] || 'Admin',
      customerRecordId: null,
      defaultModuleSlugs: null,
      extraModuleSlugs: [],
      revokedModuleSlugs: [],
      allowedModuleSlugs: null,
    };
  }

  if (existingMember) {
    if (!existingMember.active) return null;
    return buildResolvedMemberAccess(site, existingMember);
  }

  if (normEmail) {
    // CONC-04: Atomic transactional invite redemption with row lock + ON CONFLICT DO NOTHING
    // prevents duplicate site_memberships on concurrent first-login requests.
    const redeemedMember = await db.transaction(async (tx) => {
      const [invite] = await tx
        .select()
        .from(teamInvites)
        .where(
          and(
            eq(teamInvites.siteId, siteId),
            eq(teamInvites.email, normEmail),
            eq(teamInvites.active, true)
          )
        )
        .for('update');

      if (!invite) {
        // Another concurrent request may have just redeemed this invite; check live membership
        const [concurrentMember] = await tx
          .select()
          .from(siteMemberships)
          .where(
            and(
              eq(siteMemberships.siteId, siteId),
              eq(siteMemberships.userId, dbUserId)
            )
          );
        return concurrentMember ?? null;
      }

      const role = String(invite.role || 'designer').trim().toLowerCase();
      const extraModuleSlugs = normalizeModuleSlugList(invite.extraModuleSlugs);
      const revokedModuleSlugs = normalizeModuleSlugList(
        invite.revokedModuleSlugs
      );

      const inserted = await tx
        .insert(siteMemberships)
        .values({
          siteId,
          userId: dbUserId,
          email: normEmail,
          displayName: invite.displayName || normEmail.split('@')[0],
          role,
          customerRecordId:
            role === 'customer' ? (invite.customerRecordId ?? null) : null,
          canPublish: invite.canPublish || role === 'super_admin',
          extraModuleSlugs,
          revokedModuleSlugs,
          active: true,
        })
        .onConflictDoNothing({
          target: [siteMemberships.siteId, siteMemberships.userId],
        })
        .returning();

      await tx
        .update(teamInvites)
        .set({ active: false, updatedAt: new Date() })
        .where(eq(teamInvites.id, invite.id));

      if (inserted[0]) {
        return inserted[0];
      }

      const [existingAfterConflict] = await tx
        .select()
        .from(siteMemberships)
        .where(
          and(
            eq(siteMemberships.siteId, siteId),
            eq(siteMemberships.userId, dbUserId)
          )
        );
      return existingAfterConflict ?? null;
    });

    if (redeemedMember && redeemedMember.active) {
      return buildResolvedMemberAccess(site, redeemedMember);
    }
  }

  return null;
}

function compactSummary(val: unknown): string {
  if (val === undefined || val === null) return '{}';
  try {
    if (typeof val === 'string') {
      return redactSecretPatterns(val).slice(0, 600);
    }
    const redacted = redactSensitiveObject(val);
    return redactSecretPatterns(JSON.stringify(redacted)).slice(0, 600);
  } catch {
    return '{}';
  }
}

export async function writeAuditLog(input: {
  siteId: number;
  actorUid: string;
  actorEmail: string;
  tenantId?: string | null;
  tenantName?: string | null;
  action: string;
  targetType: string;
  targetId: string;
  beforeSummary?: unknown;
  afterSummary?: unknown;
}) {
  const id = `aud-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await db.insert(auditLogs).values({
    id,
    siteId: input.siteId,
    actorUid: input.actorUid,
    actorEmail: input.actorEmail,
    tenantId: input.tenantId ?? null,
    tenantName: input.tenantName ?? null,
    action: input.action,
    targetType: input.targetType,
    targetId: input.targetId,
    beforeSummary: compactSummary(input.beforeSummary),
    afterSummary: compactSummary(input.afterSummary),
  });
}
