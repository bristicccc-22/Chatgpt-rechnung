import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { createPool, db } from '../db/index.ts';
import {
  modules,
  siteCollections,
  siteMemberships,
  siteRecords,
  sites,
  type BlockMetricConfig,
  type CollectionFieldSchema,
  type MetricWhereCondition,
} from '../db/schema.ts';
import {
  parseNumericValue,
  resolveDynamicToken,
} from '../lib/moduleRuntime.ts';
import {
  buildCustomerScopeClassification,
  type CustomerScopeClassification,
} from '../db/queries.ts';
import {
  buildEmployeeAccessScope,
  isPrimaryOwnerEmail,
  normalizeEmail,
  sanitizeSiteForNonAdmin,
  type SiteAccessContext,
} from './rbac.ts';
import { redactSecretPatterns, sanitizeFieldIdentifier } from './security.ts';

export class AccessForbiddenError extends Error {
  statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = 'AccessForbiddenError';
  }
}

export interface PaginatedRecordsResult {
  items: Array<typeof siteRecords.$inferSelect>;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  refLabels: Record<string, Record<string, string>>;
  refRecords: Array<typeof siteRecords.$inferSelect>;
}

export type SanitizedSiteSummary = ReturnType<
  typeof sanitizeSiteForNonAdmin<typeof sites.$inferSelect>
>;

export interface PaginatedSitesResult {
  items: Array<typeof sites.$inferSelect | SanitizedSiteSummary>;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface ComputedSqlMetric {
  raw: number;
  formatted: string;
}

/**
 * Idempotent PostgreSQL index bootstrap for 1,000+ tenant websites and large collections.
 * Executed with await inside startServer() before app.listen().
 */
export async function ensureScalingIndexes(): Promise<void> {
  const pool = createPool();
  const tableDdls: string[] = [
    `CREATE TABLE IF NOT EXISTS "website_revisions" (
      "id" SERIAL PRIMARY KEY,
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "website_record_id" INTEGER NOT NULL,
      "version" INTEGER NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'clean',
      "sha256_hash" TEXT NOT NULL,
      "manifest_json" JSONB NOT NULL,
      "content_json" JSONB NOT NULL,
      "sections_json" JSONB NOT NULL,
      "styles_css" TEXT NOT NULL,
      "assets_json" JSONB NOT NULL,
      "storage_bundle_path" TEXT,
      "created_by_email" TEXT,
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,
    `CREATE TABLE IF NOT EXISTS "upload_security_scans" (
      "id" SERIAL PRIMARY KEY,
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "website_record_id" INTEGER,
      "revision_id" INTEGER,
      "input_type" TEXT NOT NULL,
      "status" TEXT NOT NULL,
      "findings_json" JSONB NOT NULL,
      "sha256_hash" TEXT,
      "actor_email" TEXT,
      "scanned_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,
  ];

  for (const ddl of tableDdls) {
    try {
      await pool.query(ddl);
    } catch (err: any) {
      console.warn(
        'Website upload tables bootstrap warning:',
        redactSecretPatterns(err?.message || String(err))
      );
    }
  }

  const indexes: Array<[string, string]> = [
    [
      'idx_site_records_site_col_id_desc',
      `CREATE INDEX IF NOT EXISTS "idx_site_records_site_col_id_desc" ON "site_records" ("site_id", "collection_id", "id" DESC);`,
    ],
    [
      'idx_site_records_data_json_gin',
      `CREATE INDEX IF NOT EXISTS "idx_site_records_data_json_gin" ON "site_records" USING GIN ("data_json");`,
    ],
    [
      'idx_site_collections_site_name',
      `CREATE INDEX IF NOT EXISTS "idx_site_collections_site_name" ON "site_collections" ("site_id", "name");`,
    ],
    [
      'idx_domain_routes_domain',
      `CREATE INDEX IF NOT EXISTS "idx_domain_routes_domain" ON "domain_routes" ("domain");`,
    ],
    [
      'idx_domain_routes_site_id',
      `CREATE INDEX IF NOT EXISTS "idx_domain_routes_site_id" ON "domain_routes" ("site_id");`,
    ],
    [
      'idx_audit_logs_site_created_desc',
      `CREATE INDEX IF NOT EXISTS "idx_audit_logs_site_created_desc" ON "audit_logs" ("site_id", "created_at" DESC);`,
    ],
    [
      'idx_app_jobs_site_status_created_desc',
      `CREATE INDEX IF NOT EXISTS "idx_app_jobs_site_status_created_desc" ON "app_jobs" ("site_id", "status", "created_at" DESC);`,
    ],
    [
      'idx_site_assets_site_id_id',
      `CREATE INDEX IF NOT EXISTS "idx_site_assets_site_id_id" ON "site_assets" ("site_id", "id");`,
    ],
    [
      'idx_sites_owner_id',
      `CREATE INDEX IF NOT EXISTS "idx_sites_owner_id" ON "sites" ("owner_id", "id");`,
    ],
    [
      'idx_site_memberships_user_site',
      `CREATE INDEX IF NOT EXISTS "idx_site_memberships_user_site" ON "site_memberships" ("user_id", "site_id");`,
    ],
    [
      'sites_slug_lower_uidx',
      `CREATE UNIQUE INDEX IF NOT EXISTS "sites_slug_lower_uidx" ON "sites" (LOWER("slug"));`,
    ],
    [
      'sites_domain_lower_uidx',
      `CREATE UNIQUE INDEX IF NOT EXISTS "sites_domain_lower_uidx" ON "sites" (LOWER("domain")) WHERE "domain" IS NOT NULL AND "domain" <> '';`,
    ],
    [
      'website_revisions_site_record_version_uidx',
      `CREATE UNIQUE INDEX IF NOT EXISTS "website_revisions_site_record_version_uidx" ON "website_revisions" ("site_id", "website_record_id", "version");`,
    ],
    [
      'idx_upload_security_scans_site_scanned_desc',
      `CREATE INDEX IF NOT EXISTS "idx_upload_security_scans_site_scanned_desc" ON "upload_security_scans" ("site_id", "scanned_at" DESC);`,
    ],
  ];

  let existingIndexes = new Set<string>();
  try {
    const res = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`
    );
    existingIndexes = new Set(res.rows.map((r) => r.indexname));
  } catch {
    // Fall back to executing idempotent statements directly
  }

  for (const [idxName, stmt] of indexes) {
    if (existingIndexes.has(idxName)) continue;
    try {
      await pool.query(stmt);
    } catch (err: any) {
      console.warn(
        'Scaling index bootstrap warning:',
        redactSecretPatterns(err?.message || String(err))
      );
    }
  }
}

type CustomerCollectionScope =
  | { allowed: false }
  | { allowed: true; mode: 'full' }
  | { allowed: true; mode: 'scopeField'; scopeField: string; customerIdStr: string }
  | { allowed: true; mode: 'selfRecordId'; customerRecordId: number };

type CustomerScopeMeta = CustomerScopeClassification;

function buildCustomerScopeMeta(
  allModules: Array<typeof modules.$inferSelect>,
  allCollections: Array<typeof siteCollections.$inferSelect>,
  preferredModule?: typeof modules.$inferSelect
): CustomerScopeMeta {
  return buildCustomerScopeClassification(
    allModules,
    allCollections,
    preferredModule
  );
}

/**
 * SEC-04: Strictly resolves display labels (and optional minimal refRecords) for refCollection
 * fields while enforcing fail-closed customer ownership on every referenced record.
 * Never exposes labels, names, or emails belonging to another customer.
 */
export async function resolveRefLabelsForRecords(params: {
  siteId: number;
  targetCol: typeof siteCollections.$inferSelect;
  items: Array<typeof siteRecords.$inferSelect>;
  allCollections: Array<typeof siteCollections.$inferSelect>;
  access: SiteAccessContext;
  scopeMeta: CustomerScopeMeta;
  empScope?: ReturnType<typeof buildEmployeeAccessScope>;
  includeRefRecords?: boolean;
}): Promise<{
  refLabels: Record<string, Record<string, string>>;
  refRecords: Array<typeof siteRecords.$inferSelect>;
}> {
  const {
    siteId,
    targetCol,
    items,
    allCollections,
    access,
    scopeMeta,
    empScope,
    includeRefRecords = false,
  } = params;

  const refLabels: Record<string, Record<string, string>> = {};
  const refRecordsMap = new Map<number, typeof siteRecords.$inferSelect>();
  const colByName = new Map(allCollections.map((c) => [c.name, c]));

  const refFields = (targetCol.schemaJson ?? []).filter((f) =>
    Boolean(f?.refCollection)
  );

  for (const rf of refFields) {
    const refCol = colByName.get(String(rf.refCollection));
    if (!refCol) continue;

    const isCustomer = access.role === 'customer';
    const customerRecordId = access.customerRecordId;
    const isCustomerTargetCol = scopeMeta.customerTargetColIds.has(refCol.id);
    const targetScopeField = scopeMeta.colScopeMap.get(refCol.id);

    const refScope = resolveCustomerCollectionScope(access, refCol.id, scopeMeta);
    const isMinimalRefOnlyForCustomer =
      isCustomer &&
      !refScope.allowed &&
      scopeMeta.refOnlyColIds.has(refCol.id) &&
      !isCustomerTargetCol &&
      !targetScopeField;
    const isMinimalRefOnlyForEmployee =
      Boolean(empScope?.isRestrictedEmployee) &&
      !empScope!.allowedCollectionIds.has(refCol.id);

    if (!refScope.allowed && !isMinimalRefOnlyForCustomer) continue;
    if (
      isCustomer &&
      (customerRecordId === null ||
        customerRecordId === undefined ||
        !Number.isInteger(Number(customerRecordId)) ||
        Number(customerRecordId) <= 0)
    ) {
      continue;
    }

    const neededIds = Array.from(
      new Set(
        items
          .map((item) => Number(item.dataJson?.[rf.name]))
          .filter((id) => Number.isInteger(id) && id > 0)
      )
    );
    if (neededIds.length === 0) continue;

    // For customer callers referencing the customer profile collection, ONLY allow their own ID
    const filteredIds =
      isCustomer && isCustomerTargetCol
        ? neededIds.filter((id) => id === Number(customerRecordId))
        : refScope.allowed && refScope.mode === 'selfRecordId'
          ? neededIds.filter((id) => id === refScope.customerRecordId)
          : neededIds;
    if (filteredIds.length === 0) continue;

    const labelKey = rf.refLabelField || 'title';
    const labelMap: Record<string, string> = {};
    const customerIdStr = String(customerRecordId ?? '');

    const CHUNK_SIZE = 500;
    for (let i = 0; i < filteredIds.length; i += CHUNK_SIZE) {
      const idChunk = filteredIds.slice(i, i + CHUNK_SIZE);
      const refRows = await db
        .select()
        .from(siteRecords)
        .where(
          and(
            eq(siteRecords.siteId, siteId),
            eq(siteRecords.collectionId, refCol.id),
            inArray(siteRecords.id, idChunk)
          )
        );

      // Fail-closed ownership filter for customer callers on EVERY customer-target or customer-scoped collection
      const safeRefRows = isCustomer
        ? refRows.filter((rr) => {
            if (isCustomerTargetCol) {
              return rr.id === Number(customerRecordId);
            }
            if (targetScopeField) {
              return String(rr.dataJson?.[targetScopeField] ?? '') === customerIdStr;
            }
            return true;
          })
        : refRows;

      for (const rr of safeRefRows) {
        const label =
          rr.dataJson?.[labelKey] ??
          rr.dataJson?.title ??
          rr.dataJson?.name ??
          `#${rr.id}`;
        labelMap[String(rr.id)] = String(label);

        if (includeRefRecords) {
          if (isMinimalRefOnlyForCustomer || isMinimalRefOnlyForEmployee) {
            refRecordsMap.set(rr.id, {
              ...rr,
              dataJson: { [labelKey]: String(label) },
            });
          } else {
            refRecordsMap.set(rr.id, rr);
          }
        }
      }
    }

    refLabels[rf.name] = labelMap;
  }

  return {
    refLabels,
    refRecords: Array.from(refRecordsMap.values()),
  };
}

function resolveCustomerCollectionScope(
  access: SiteAccessContext,
  collectionId: number,
  meta: CustomerScopeMeta
): CustomerCollectionScope {
  if (access.role !== 'customer') {
    return { allowed: true, mode: 'full' };
  }
  if (access.customerRecordId === null || access.customerRecordId === undefined) {
    return { allowed: false };
  }
  // Never allow direct queries or SQL aggregations against non-bound secondary refCollection tables
  // unless it is the customer's own profile collection (strictly filtered to id = customerRecordId).
  if (
    !meta.directVisibleColIds.has(collectionId) &&
    !meta.customerTargetColIds.has(collectionId)
  ) {
    return { allowed: false };
  }
  const scopeField = meta.colScopeMap.get(collectionId);
  if (scopeField) {
    return {
      allowed: true,
      mode: 'scopeField',
      scopeField,
      customerIdStr: String(access.customerRecordId),
    };
  }
  if (meta.customerTargetColIds.has(collectionId)) {
    return {
      allowed: true,
      mode: 'selfRecordId',
      customerRecordId: Number(access.customerRecordId),
    };
  }
  if (meta.publicReadColIds.has(collectionId)) {
    return { allowed: true, mode: 'full' };
  }
  // SEC-05: Fail-closed by default for frontendVisible modules without customerScopeField
  // unless explicit opt-in customerPublicRead: true is set on the module stateJson.
  return { allowed: false };
}

function buildAllowedFieldMap(
  schema: CollectionFieldSchema[]
): Map<string, CollectionFieldSchema> {
  const map = new Map<string, CollectionFieldSchema>();
  if (!Array.isArray(schema)) return map;
  for (const field of schema) {
    const safeName = sanitizeFieldIdentifier(field?.name);
    if (safeName) {
      map.set(safeName, field);
    }
  }
  return map;
}

function parseStrictNumericString(val: unknown): number | null {
  return parseNumericValue(val);
}

function escapeIlikePattern(val: string): string {
  return val.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Appends a strictly parameterized SQL predicate for a single allowlisted JSONB field condition.
 * Supports eq, neq, lt, lte, gt, gte and $TODAY / $TODAY±Nd dynamic tokens.
 */
function appendParameterizedCondition(
  clauses: string[],
  params: unknown[],
  cond: {
    field: string;
    op: MetricWhereCondition['op'];
    value: unknown;
  },
  fieldSchema: CollectionFieldSchema | undefined
) {
  const safeField = sanitizeFieldIdentifier(cond.field);
  if (!safeField) return;

  const target = resolveDynamicToken(cond.value);
  const op = cond.op || 'eq';

  const pushParam = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };

  const fieldParam = pushParam(safeField);
  const rawExpr = `COALESCE(data_json ->> ${fieldParam}, '')`;
  const trimmedExpr = `BTRIM(${rawExpr})`;
  const numRegex = `'^-?[0-9]+(\\.[0-9]+)?$'`;
  const numericExpr = `REPLACE(${trimmedExpr}, ',', '.')`;

  if (op === 'eq' || op === 'neq') {
    const boolTarget =
      typeof target === 'boolean'
        ? target
        : fieldSchema?.type === 'boolean' && !fieldSchema.refCollection
          ? target === 'true' || target === '1'
            ? true
            : target === 'false' || target === '0'
              ? false
              : null
          : null;

    if (boolTarget !== null) {
      const boolExpr = `(LOWER(${trimmedExpr}) IN ('true', '1'))`;
      const targetMatch = boolTarget ? boolExpr : `(NOT ${boolExpr})`;
      clauses.push(op === 'eq' ? targetMatch : `(NOT ${targetMatch})`);
      return;
    }

    const numTarget =
      fieldSchema?.type === 'number' ||
      fieldSchema?.type === 'currency' ||
      typeof target === 'number'
        ? parseStrictNumericString(target)
        : null;

    if (numTarget !== null) {
      const valParam = pushParam(numTarget);
      const eqNumExpr = `(${numericExpr} ~ ${numRegex} AND (${numericExpr})::numeric = (${valParam})::numeric)`;
      clauses.push(op === 'eq' ? eqNumExpr : `(NOT ${eqNumExpr})`);
      return;
    }

    const strValParam = pushParam(String(target ?? '').trim().toLowerCase());
    const eqTextExpr = `(LOWER(${trimmedExpr}) = ${strValParam})`;
    clauses.push(op === 'eq' ? eqTextExpr : `(NOT ${eqTextExpr})`);
    return;
  }

  // Relational comparisons: lt, lte, gt, gte
  if (target === null || target === undefined || String(target).trim() === '') {
    clauses.push('FALSE');
    return;
  }

  const sqlOp =
    op === 'lt' ? '<' : op === 'lte' ? '<=' : op === 'gt' ? '>' : '>=';

  const numTarget = parseStrictNumericString(target);
  if (
    numTarget !== null &&
    fieldSchema?.type !== 'date' &&
    fieldSchema?.type !== 'text'
  ) {
    const valParam = pushParam(numTarget);
    clauses.push(
      `(${trimmedExpr} <> '' AND ${numericExpr} ~ ${numRegex} AND (${numericExpr})::numeric ${sqlOp} (${valParam})::numeric)`
    );
    return;
  }

  // ISO date / lexicographical string comparison (YYYY-MM-DD sorts identically to UTC timestamps)
  const targetStr = String(target).trim();
  const strParam = pushParam(targetStr);
  clauses.push(`(${trimmedExpr} <> '' AND ${trimmedExpr} ${sqlOp} ${strParam})`);
}

function parseFilterValueExpression(
  fieldName: string,
  rawFilterVal: string
): { field: string; op: MetricWhereCondition['op']; value: string } {
  const trimmed = rawFilterVal.trim();
  const opMatch = /^(<=|>=|!=|<|>)(.+)$/.exec(trimmed);
  if (opMatch) {
    const map: Record<string, MetricWhereCondition['op']> = {
      '<=': 'lte',
      '>=': 'gte',
      '!=': 'neq',
      '<': 'lt',
      '>': 'gt',
    };
    return {
      field: fieldName,
      op: map[opMatch[1]],
      value: opMatch[2].trim(),
    };
  }
  return { field: fieldName, op: 'eq', value: trimmed };
}

/**
 * Executes a strictly parameterized, allowlisted, customer-isolated paginated query
 * on site_records for a single collection and resolves refLabelField values for the page.
 */
export async function queryPaginatedCollectionRecords(params: {
  siteId: number;
  collectionId: number;
  access: SiteAccessContext;
  page?: number;
  limit?: number;
  search?: string;
  sortField?: string;
  sortDir?: string;
  filters?: Record<string, string>;
}): Promise<PaginatedRecordsResult | null> {
  const { siteId, collectionId, access } = params;

  const [allModules, allCollections] = await Promise.all([
    db.select().from(modules).where(eq(modules.siteId, siteId)),
    db.select().from(siteCollections).where(eq(siteCollections.siteId, siteId)),
  ]);

  const targetCol = allCollections.find((c) => c.id === collectionId);
  if (!targetCol) {
    return null;
  }

  const empScope = buildEmployeeAccessScope(access, allModules, allCollections);
  if (
    empScope.isRestrictedEmployee &&
    !empScope.allowedCollectionIds.has(collectionId)
  ) {
    throw new AccessForbiddenError(
      'Kein Zugriff auf diese Collection (Modul nicht für deine Rolle freigegeben).'
    );
  }

  const scopeMeta = buildCustomerScopeMeta(allModules, allCollections);
  const scope = resolveCustomerCollectionScope(access, collectionId, scopeMeta);

  const rawPage = Number(params.page);
  const page = Number.isFinite(rawPage)
    ? Math.min(100_000, Math.max(1, Math.floor(rawPage)))
    : 1;
  const rawLimit = Number(params.limit);
  const limit = Number.isFinite(rawLimit)
    ? Math.min(200, Math.max(1, Math.floor(rawLimit)))
    : 50;

  if (!scope.allowed) {
    return {
      items: [],
      total: 0,
      page,
      limit,
      totalPages: 1,
      refLabels: {},
      refRecords: [],
    };
  }

  const allowedFields = buildAllowedFieldMap(targetCol.schemaJson);
  const whereClauses: string[] = ['site_id = $1', 'collection_id = $2'];
  const sqlParams: unknown[] = [siteId, collectionId];

  // Fail-closed customer row-level isolation directly in PostgreSQL
  if (scope.mode === 'scopeField') {
    sqlParams.push(scope.scopeField);
    const fIdx = sqlParams.length;
    sqlParams.push(scope.customerIdStr);
    const vIdx = sqlParams.length;
    whereClauses.push(`COALESCE(data_json ->> $${fIdx}, '') = $${vIdx}`);
  } else if (scope.mode === 'selfRecordId') {
    sqlParams.push(scope.customerRecordId);
    const idIdx = sqlParams.length;
    whereClauses.push(`id = $${idIdx}`);
  }

  // Apply allowlisted field filters
  if (params.filters && typeof params.filters === 'object') {
    for (const [rawKey, rawVal] of Object.entries(params.filters)) {
      if (rawVal === undefined || rawVal === null) continue;
      const valStr = String(rawVal).trim();
      if (!valStr) continue;
      const safeKey = sanitizeFieldIdentifier(rawKey);
      if (!safeKey || !allowedFields.has(safeKey)) continue;
      const parsedCond = parseFilterValueExpression(safeKey, valStr);
      appendParameterizedCondition(
        whereClauses,
        sqlParams,
        parsedCond,
        allowedFields.get(safeKey)
      );
    }
  }

  // Apply parameterized search across record ID and JSONB payload
  const searchStr = String(params.search ?? '').trim();
  if (searchStr) {
    sqlParams.push(`%${escapeIlikePattern(searchStr)}%`);
    const sIdx = sqlParams.length;
    whereClauses.push(
      `(CAST(id AS TEXT) ILIKE $${sIdx} ESCAPE '\\' OR data_json::text ILIKE $${sIdx} ESCAPE '\\')`
    );
  }

  const whereSql = whereClauses.join(' AND ');
  const pool = createPool();

  // Exact total count
  const countRes = await pool.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total FROM "site_records" WHERE ${whereSql}`,
    sqlParams
  );
  const total = Number(countRes.rows[0]?.total ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const clampedPage = Math.min(page, totalPages);
  const offset = (clampedPage - 1) * limit;

  // Build allowlisted ORDER BY clause
  const sortDirSql =
    String(params.sortDir ?? '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const rawSortField = String(params.sortField ?? '').trim();
  const dataParams = [...sqlParams];
  let orderBySql = `id ${rawSortField === '__id' ? sortDirSql : 'DESC'}`;

  if (rawSortField && rawSortField !== '__id') {
    const safeSortField = sanitizeFieldIdentifier(rawSortField);
    const sortSchema = safeSortField ? allowedFields.get(safeSortField) : undefined;
    if (safeSortField && sortSchema) {
      dataParams.push(safeSortField);
      const sortIdx = dataParams.length;
      if (
        (sortSchema.type === 'number' || sortSchema.type === 'currency') &&
        !sortSchema.refCollection
      ) {
        const expr = `REPLACE(BTRIM(COALESCE(data_json ->> $${sortIdx}, '')), ',', '.')`;
        orderBySql = `CASE WHEN ${expr} ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (${expr})::numeric ELSE NULL END ${sortDirSql} NULLS LAST, id DESC`;
      } else {
        orderBySql = `LOWER(COALESCE(data_json ->> $${sortIdx}, '')) ${sortDirSql}, id DESC`;
      }
    }
  }

  dataParams.push(limit);
  const limitIdx = dataParams.length;
  dataParams.push(offset);
  const offsetIdx = dataParams.length;

  const rowsRes = await pool.query<{
    id: number;
    site_id: number;
    collection_id: number;
    data_json: Record<string, unknown>;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT "id", "site_id", "collection_id", "data_json", "created_at", "updated_at"
     FROM "site_records"
     WHERE ${whereSql}
     ORDER BY ${orderBySql}
     LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    dataParams
  );

  const items: Array<typeof siteRecords.$inferSelect> = rowsRes.rows.map((r) => ({
    id: r.id,
    siteId: r.site_id,
    collectionId: r.collection_id,
    dataJson: r.data_json ?? {},
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));

  // Resolve refLabelField values strictly for the loaded page (respecting customer isolation!)
  const { refLabels, refRecords } = await resolveRefLabelsForRecords({
    siteId,
    targetCol,
    items,
    allCollections,
    access,
    scopeMeta,
    empScope,
    includeRefRecords: true,
  });

  return {
    items,
    total,
    page: clampedPage,
    limit,
    totalPages,
    refLabels,
    refRecords,
  };
}

export interface ExportCollectionRecordsResult {
  collection: typeof siteCollections.$inferSelect;
  items: Array<typeof siteRecords.$inferSelect>;
  truncated: boolean;
  refLabels: Record<string, Record<string, string>>;
}

/**
 * Queries up to maxRows (default 5,000) records for server-side CSV export using the EXACT
 * same allowlisted SQL filtering, search, sorting, 8A/8B employee module checks, and
 * fail-closed customer isolation as queryPaginatedCollectionRecords.
 * Throws AccessForbiddenError (HTTP 403) if the collection is not permitted for the caller.
 */
export async function queryCollectionRecordsForExport(params: {
  siteId: number;
  collectionId: number;
  access: SiteAccessContext;
  maxRows?: number;
  search?: string;
  sortField?: string;
  sortDir?: string;
  filters?: Record<string, string>;
}): Promise<ExportCollectionRecordsResult | null> {
  const { siteId, collectionId, access } = params;
  const maxRows = Math.min(
    10_000,
    Math.max(1, Math.floor(Number(params.maxRows) || 5000))
  );

  const [allModules, allCollections] = await Promise.all([
    db.select().from(modules).where(eq(modules.siteId, siteId)),
    db.select().from(siteCollections).where(eq(siteCollections.siteId, siteId)),
  ]);

  const targetCol = allCollections.find((c) => c.id === collectionId);
  if (!targetCol) {
    return null;
  }

  const empScope = buildEmployeeAccessScope(access, allModules, allCollections);
  if (
    empScope.isRestrictedEmployee &&
    !empScope.allowedCollectionIds.has(collectionId)
  ) {
    throw new AccessForbiddenError(
      'Kein Zugriff auf diese Collection (Modul nicht für deine Rolle freigegeben).'
    );
  }

  const scopeMeta = buildCustomerScopeMeta(allModules, allCollections);
  const scope = resolveCustomerCollectionScope(access, collectionId, scopeMeta);
  if (!scope.allowed) {
    throw new AccessForbiddenError(
      'Kein Zugriff auf den Export dieser Tabelle.'
    );
  }

  const allowedFields = buildAllowedFieldMap(targetCol.schemaJson);
  const whereClauses: string[] = ['site_id = $1', 'collection_id = $2'];
  const sqlParams: unknown[] = [siteId, collectionId];

  // Fail-closed customer row-level isolation directly in PostgreSQL
  if (scope.mode === 'scopeField') {
    sqlParams.push(scope.scopeField);
    const fIdx = sqlParams.length;
    sqlParams.push(scope.customerIdStr);
    const vIdx = sqlParams.length;
    whereClauses.push(`COALESCE(data_json ->> $${fIdx}, '') = $${vIdx}`);
  } else if (scope.mode === 'selfRecordId') {
    sqlParams.push(scope.customerRecordId);
    const idIdx = sqlParams.length;
    whereClauses.push(`id = $${idIdx}`);
  }

  // Apply allowlisted field filters (supports exact values, !=, <, <=, >, >= and $TODAY tokens)
  if (params.filters && typeof params.filters === 'object') {
    for (const [rawKey, rawVal] of Object.entries(params.filters)) {
      if (rawVal === undefined || rawVal === null) continue;
      const valStr = String(rawVal).trim();
      if (!valStr) continue;
      const safeKey = sanitizeFieldIdentifier(rawKey);
      if (!safeKey || !allowedFields.has(safeKey)) continue;
      const parsedCond = parseFilterValueExpression(safeKey, valStr);
      appendParameterizedCondition(
        whereClauses,
        sqlParams,
        parsedCond,
        allowedFields.get(safeKey)
      );
    }
  }

  // Apply parameterized search across record ID and JSONB payload
  const searchStr = String(params.search ?? '').trim();
  if (searchStr) {
    sqlParams.push(`%${escapeIlikePattern(searchStr)}%`);
    const sIdx = sqlParams.length;
    whereClauses.push(
      `(CAST(id AS TEXT) ILIKE $${sIdx} ESCAPE '\\' OR data_json::text ILIKE $${sIdx} ESCAPE '\\')`
    );
  }

  const whereSql = whereClauses.join(' AND ');
  const pool = createPool();

  // Build allowlisted ORDER BY clause
  const sortDirSql =
    String(params.sortDir ?? '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const rawSortField = String(params.sortField ?? '').trim();
  const dataParams = [...sqlParams];
  let orderBySql = `id ${rawSortField === '__id' ? sortDirSql : 'DESC'}`;

  if (rawSortField && rawSortField !== '__id') {
    const safeSortField = sanitizeFieldIdentifier(rawSortField);
    const sortSchema = safeSortField ? allowedFields.get(safeSortField) : undefined;
    if (safeSortField && sortSchema) {
      dataParams.push(safeSortField);
      const sortIdx = dataParams.length;
      if (
        (sortSchema.type === 'number' || sortSchema.type === 'currency') &&
        !sortSchema.refCollection
      ) {
        const expr = `REPLACE(BTRIM(COALESCE(data_json ->> $${sortIdx}, '')), ',', '.')`;
        orderBySql = `CASE WHEN ${expr} ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (${expr})::numeric ELSE NULL END ${sortDirSql} NULLS LAST, id DESC`;
      } else {
        orderBySql = `LOWER(COALESCE(data_json ->> $${sortIdx}, '')) ${sortDirSql}, id DESC`;
      }
    }
  }

  dataParams.push(maxRows + 1);
  const limitIdx = dataParams.length;

  const rowsRes = await pool.query<{
    id: number;
    site_id: number;
    collection_id: number;
    data_json: Record<string, unknown>;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT "id", "site_id", "collection_id", "data_json", "created_at", "updated_at"
     FROM "site_records"
     WHERE ${whereSql}
     ORDER BY ${orderBySql}
     LIMIT $${limitIdx}`,
    dataParams
  );

  const truncated = rowsRes.rows.length > maxRows;
  const slicedRows = truncated ? rowsRes.rows.slice(0, maxRows) : rowsRes.rows;

  const items: Array<typeof siteRecords.$inferSelect> = slicedRows.map((r) => ({
    id: r.id,
    siteId: r.site_id,
    collectionId: r.collection_id,
    dataJson: r.data_json ?? {},
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));

  // Resolve refLabelField values strictly for the exported rows (batching IDs & honoring isolation)
  const { refLabels } = await resolveRefLabelsForRecords({
    siteId,
    targetCol,
    items,
    allCollections,
    access,
    scopeMeta,
    empScope,
    includeRefRecords: false,
  });

  return {
    collection: targetCol,
    items,
    truncated,
    refLabels,
  };
}

/**
 * Computes exact collection record counts in PostgreSQL per site (respecting customer row isolation).
 */
export async function getSiteCollectionCounts(
  siteId: number,
  access: SiteAccessContext
): Promise<Record<number, number>> {
  const [allModules, allCollections] = await Promise.all([
    db.select().from(modules).where(eq(modules.siteId, siteId)),
    db.select().from(siteCollections).where(eq(siteCollections.siteId, siteId)),
  ]);

  const pool = createPool();

  if (access.role !== 'customer') {
    const empScope = buildEmployeeAccessScope(access, allModules, allCollections);
    if (empScope.isRestrictedEmployee && empScope.allowedCollectionIds.size === 0) {
      return {};
    }
    const res = await pool.query<{ collection_id: number; cnt: string }>(
      `SELECT "collection_id", COUNT(*)::text AS cnt
       FROM "site_records"
       WHERE "site_id" = $1
       GROUP BY "collection_id"`,
      [siteId]
    );
    const out: Record<number, number> = {};
    for (const row of res.rows) {
      const colId = Number(row.collection_id);
      if (
        empScope.isRestrictedEmployee &&
        !empScope.allowedCollectionIds.has(colId)
      ) {
        continue;
      }
      out[colId] = Number(row.cnt ?? 0);
    }
    return out;
  }

  // Customer role: count strictly per allowed collection with row-level scoping
  const scopeMeta = buildCustomerScopeMeta(allModules, allCollections);
  const out: Record<number, number> = {};

  for (const col of allCollections) {
    const scope = resolveCustomerCollectionScope(access, col.id, scopeMeta);
    if (!scope.allowed) continue;

    if (scope.mode === 'scopeField') {
      const r = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM "site_records"
         WHERE "site_id" = $1 AND "collection_id" = $2
           AND COALESCE(data_json ->> $3, '') = $4`,
        [siteId, col.id, scope.scopeField, scope.customerIdStr]
      );
      out[col.id] = Number(r.rows[0]?.cnt ?? 0);
    } else if (scope.mode === 'selfRecordId') {
      const r = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM "site_records"
         WHERE "site_id" = $1 AND "collection_id" = $2 AND "id" = $3`,
        [siteId, col.id, scope.customerRecordId]
      );
      out[col.id] = Number(r.rows[0]?.cnt ?? 0);
    } else {
      const r = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM "site_records"
         WHERE "site_id" = $1 AND "collection_id" = $2`,
        [siteId, col.id]
      );
      out[col.id] = Number(r.rows[0]?.cnt ?? 0);
    }
  }

  return out;
}

function formatMetricNumber(val: number, format?: 'number' | 'currency'): string {
  const safeVal = Number.isFinite(val) ? val : 0;
  if (format === 'currency') {
    return new Intl.NumberFormat('de-DE', {
      style: 'currency',
      currency: 'EUR',
    }).format(safeVal);
  }
  return new Intl.NumberFormat('de-DE', {
    maximumFractionDigits: 2,
  }).format(safeVal);
}

/**
 * Computes all dynamic metricConfig blocks of a module directly in PostgreSQL
 * (supports count, sum, where conditions including $TODAY / $TODAY±Nd, and customer isolation).
 */
export async function computeModuleSqlMetrics(params: {
  siteId: number;
  moduleId: number;
  access: SiteAccessContext;
}): Promise<{
  metrics: Record<string, ComputedSqlMetric>;
  collectionCounts: Record<number, number>;
} | null> {
  const { siteId, moduleId, access } = params;

  const [allModules, allCollections] = await Promise.all([
    db.select().from(modules).where(eq(modules.siteId, siteId)),
    db.select().from(siteCollections).where(eq(siteCollections.siteId, siteId)),
  ]);

  const targetMod = allModules.find((m) => m.id === moduleId);
  if (!targetMod) return null;
  if (access.role === 'customer' && !targetMod.frontendVisible) {
    throw new AccessForbiddenError('Kein Zugriff auf dieses Modul.');
  }

  const empScope = buildEmployeeAccessScope(access, allModules, allCollections);
  if (empScope.isRestrictedEmployee && !empScope.allowedModuleIds.has(moduleId)) {
    throw new AccessForbiddenError('Kein Zugriff auf dieses Modul.');
  }

  const colByName = new Map(allCollections.map((c) => [c.name, c]));
  const scopeMeta = buildCustomerScopeMeta(allModules, allCollections, targetMod);

  // SEC-05: Fail-closed HTTP 403 when a customer calls /metrics on a module whose
  // boundCollection lacks customerScopeField and explicit customerPublicRead: true.
  if (access.role === 'customer' && targetMod.stateJson?.boundCollection) {
    const boundCol = colByName.get(targetMod.stateJson.boundCollection);
    if (boundCol) {
      const boundScope = resolveCustomerCollectionScope(
        access,
        boundCol.id,
        scopeMeta
      );
      if (!boundScope.allowed) {
        throw new AccessForbiddenError(
          'Kein Zugriff auf die Kennzahlen dieser Collection.'
        );
      }
    }
  }

  const pool = createPool();
  const metricsOut: Record<string, ComputedSqlMetric> = {};

  const blocks = Array.isArray(targetMod.stateJson?.blocks)
    ? targetMod.stateJson.blocks
    : [];

  for (const blk of blocks) {
    if (blk.kind !== 'metric' || !blk.metricConfig) continue;
    const cfg: BlockMetricConfig = blk.metricConfig;
    const targetColName = cfg.collection || targetMod.stateJson?.boundCollection;
    const targetCol = targetColName ? colByName.get(targetColName) : undefined;

    if (!targetCol) {
      metricsOut[blk.id] = {
        raw: 0,
        formatted: formatMetricNumber(0, cfg.format),
      };
      continue;
    }

    if (
      empScope.isRestrictedEmployee &&
      !empScope.allowedCollectionIds.has(targetCol.id)
    ) {
      metricsOut[blk.id] = {
        raw: 0,
        formatted: formatMetricNumber(0, cfg.format),
      };
      continue;
    }

    // For customer role: fail closed with 403 on metricConfig.collection targeting collections
    // without customerScopeField, selfRecordId, or explicit customerPublicRead: true.
    const scope = resolveCustomerCollectionScope(access, targetCol.id, scopeMeta);
    if (!scope.allowed) {
      if (access.role === 'customer') {
        throw new AccessForbiddenError(
          'Kein Zugriff auf die Kennzahlen dieser Collection.'
        );
      }
      metricsOut[blk.id] = {
        raw: 0,
        formatted: formatMetricNumber(0, cfg.format),
      };
      continue;
    }

    const allowedFields = buildAllowedFieldMap(targetCol.schemaJson);
    const whereClauses: string[] = ['site_id = $1', 'collection_id = $2'];
    const sqlParams: unknown[] = [siteId, targetCol.id];

    if (scope.mode === 'scopeField') {
      sqlParams.push(scope.scopeField);
      const fIdx = sqlParams.length;
      sqlParams.push(scope.customerIdStr);
      const vIdx = sqlParams.length;
      whereClauses.push(`COALESCE(data_json ->> $${fIdx}, '') = $${vIdx}`);
    } else if (scope.mode === 'selfRecordId') {
      sqlParams.push(scope.customerRecordId);
      const idIdx = sqlParams.length;
      whereClauses.push(`id = $${idIdx}`);
    }

    let invalidWhereField = false;
    if (Array.isArray(cfg.where)) {
      for (const cond of cfg.where) {
        const safeField = sanitizeFieldIdentifier(cond?.field);
        if (!safeField || !allowedFields.has(safeField)) {
          invalidWhereField = true;
          break;
        }
        appendParameterizedCondition(
          whereClauses,
          sqlParams,
          { field: safeField, op: cond.op || 'eq', value: cond.value },
          allowedFields.get(safeField)
        );
      }
    }

    if (invalidWhereField) {
      metricsOut[blk.id] = {
        raw: 0,
        formatted: formatMetricNumber(0, cfg.format),
      };
      continue;
    }

    const whereSql = whereClauses.join(' AND ');
    let numericVal = 0;

    if (cfg.operation === 'count') {
      const res = await pool.query<{ val: string }>(
        `SELECT COUNT(*)::text AS val FROM "site_records" WHERE ${whereSql}`,
        sqlParams
      );
      numericVal = Number(res.rows[0]?.val ?? 0);
    } else if (cfg.operation === 'sum' && cfg.field) {
      const safeSumField = sanitizeFieldIdentifier(cfg.field);
      if (safeSumField && allowedFields.has(safeSumField)) {
        sqlParams.push(safeSumField);
        const fIdx = sqlParams.length;
        const numExpr = `REPLACE(BTRIM(COALESCE(data_json ->> $${fIdx}, '')), ',', '.')`;
        const res = await pool.query<{ val: string }>(
          `SELECT COALESCE(
             ROUND(
               SUM(
                 CASE
                   WHEN ${numExpr} ~ '^-?[0-9]+(\\.[0-9]+)?$'
                   THEN (${numExpr})::numeric
                   ELSE 0
                 END
               ),
               2
             ),
             0
           )::text AS val
           FROM "site_records"
           WHERE ${whereSql}`,
          sqlParams
        );
        numericVal = Number(res.rows[0]?.val ?? 0);
      }
    }

    const rounded = Math.round(numericVal * 100) / 100;
    metricsOut[blk.id] = {
      raw: rounded,
      formatted: formatMetricNumber(rounded, cfg.format),
    };
  }

  const collectionCounts = await getSiteCollectionCounts(siteId, access);
  return { metrics: metricsOut, collectionCounts };
}

/**
 * Server-side paginated & searchable sites listing for agencies managing 1,000+ tenant websites.
 */
export async function queryPaginatedAccessibleSites(params: {
  userId: number;
  email: string;
  search?: string;
  page?: number;
  limit?: number;
}): Promise<PaginatedSitesResult> {
  const { userId, email } = params;
  const normEmail = normalizeEmail(email);
  const page = Math.max(1, Math.floor(Number(params.page) || 1));
  const limit = Math.min(200, Math.max(1, Math.floor(Number(params.limit) || 25)));
  const searchStr = String(params.search ?? '').trim();

  // Gather all accessible site IDs (owned + active memberships) along with role for SEC-02 sanitization
  const [ownedRows, memberRows] = await Promise.all([
    db.select({ id: sites.id }).from(sites).where(eq(sites.ownerId, userId)),
    db
      .select({ siteId: siteMemberships.siteId, role: siteMemberships.role })
      .from(siteMemberships)
      .where(
        and(
          eq(siteMemberships.active, true),
          sql`(${siteMemberships.userId} = ${userId} OR LOWER(${siteMemberships.email}) = ${normEmail})`
        )
      ),
  ]);

  const ownedSiteIdSet = new Set(ownedRows.map((r) => r.id));
  const superAdminSiteIdSet = new Set(
    memberRows.filter((m) => m.role === 'super_admin').map((m) => m.siteId)
  );
  const isPrimaryOwner = isPrimaryOwnerEmail(normEmail);

  const accessibleIds = Array.from(
    new Set([...ownedRows.map((r) => r.id), ...memberRows.map((r) => r.siteId)])
  );

  if (accessibleIds.length === 0) {
    return { items: [], total: 0, page: 1, limit, totalPages: 1 };
  }

  const pool = createPool();
  const whereClauses: string[] = ['id = ANY($1::int[])'];
  const sqlParams: unknown[] = [accessibleIds];

  if (searchStr) {
    sqlParams.push(`%${escapeIlikePattern(searchStr)}%`);
    const sIdx = sqlParams.length;
    whereClauses.push(
      `(name ILIKE $${sIdx} ESCAPE '\\' OR domain ILIKE $${sIdx} ESCAPE '\\' OR slug ILIKE $${sIdx} ESCAPE '\\')`
    );
  }

  const whereSql = whereClauses.join(' AND ');
  const countRes = await pool.query<{ total: string }>(
    `SELECT COUNT(*)::text AS total FROM "sites" WHERE ${whereSql}`,
    sqlParams
  );
  const total = Number(countRes.rows[0]?.total ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const clampedPage = Math.min(page, totalPages);
  const offset = (clampedPage - 1) * limit;

  const dataParams = [...sqlParams, limit, offset];
  const rowsRes = await pool.query<any>(
    `SELECT * FROM "sites"
     WHERE ${whereSql}
     ORDER BY "id" ASC
     LIMIT $${sqlParams.length + 1} OFFSET $${sqlParams.length + 2}`,
    dataParams
  );

  const items: Array<typeof sites.$inferSelect | SanitizedSiteSummary> =
    rowsRes.rows.map((r) => {
      const fullSite: typeof sites.$inferSelect = {
        id: r.id,
        ownerId: r.owner_id,
        name: r.name,
        slug: r.slug,
        domain: r.domain,
        description: r.description,
        systemPrompt: r.system_prompt,
        defaultWindowSize: r.default_window_size,
        providerWindowConfig: r.provider_window_config,
        designTokens: r.design_tokens,
        gitRepoUrl: r.git_repo_url,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
      const isAdminForSite =
        isPrimaryOwner ||
        ownedSiteIdSet.has(fullSite.id) ||
        superAdminSiteIdSet.has(fullSite.id);
      return isAdminForSite ? fullSite : sanitizeSiteForNonAdmin(fullSite);
    });

  return {
    items,
    total,
    page: clampedPage,
    limit,
    totalPages,
  };
}
