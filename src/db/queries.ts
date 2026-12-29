import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from './index.ts';
import {
  frozenCoreSummaries,
  memoryTurns,
  modules,
  siteAssets,
  siteCollections,
  siteMemberships,
  siteRecords,
  sites,
  teamInvites,
  type CollectionFieldSchema,
  type CollectionFieldType,
  type DesignTokensConfig,
  type ModuleHandoffEntry,
  type ModuleStateTree,
  type ProviderWindowConfig,
} from './schema.ts';
import {
  DEFAULT_DESIGN_TOKENS,
  DEFAULT_PROVIDER_WINDOWS,
  REFINED_FROZEN_CORE_PROMPT,
} from '../lib/defaults.ts';
import { isPrimaryOwnerEmail, normalizeEmail } from '../server/rbac.ts';
import { sanitizeFieldIdentifier } from '../server/security.ts';
import { DEFAULT_OVERVIEW_TAX_CONFIG_2026 } from '../lib/overviewTaxEngine.ts';
import {
  COMPANY_MODULE_COLLECTIONS_SCHEMA,
  DEFAULT_COMPANY_TAX_CONFIG_2026,
} from '../lib/invoicingEngine.ts';

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '') || 'module'
  );
}

export async function getSitesForUser(ownerId: number, email?: string) {
  try {
    const existing = await db
      .select()
      .from(sites)
      .where(eq(sites.ownerId, ownerId))
      .orderBy(asc(sites.id));

    if (existing.length > 0) {
      return existing;
    }

    const normEmail = normalizeEmail(email);

    // SEC-02: Never auto-seed a new site for users who already hold an active membership or invite
    const [existingMemberships, existingInvites] = await Promise.all([
      db
        .select({ id: siteMemberships.id })
        .from(siteMemberships)
        .where(
          and(
            eq(siteMemberships.active, true),
            normEmail
              ? sql`(${siteMemberships.userId} = ${ownerId} OR LOWER(${siteMemberships.email}) = ${normEmail})`
              : eq(siteMemberships.userId, ownerId)
          )
        )
        .limit(1),
      normEmail
        ? db
            .select({ id: teamInvites.id })
            .from(teamInvites)
            .where(
              and(
                eq(teamInvites.active, true),
                sql`LOWER(${teamInvites.email}) = ${normEmail}`
              )
            )
            .limit(1)
        : Promise.resolve([]),
    ]);

    if (existingMemberships.length > 0 || existingInvites.length > 0) {
      return [];
    }

    // Only allow initial auto-seeding for configured PRIMARY_OWNER_EMAILS OR on a completely empty DB
    const isAuthorizedPrimaryOwner = isPrimaryOwnerEmail(normEmail);
    let isCompletelyEmptyDb = false;
    if (!isAuthorizedPrimaryOwner) {
      const anySite = await db.select({ id: sites.id }).from(sites).limit(1);
      isCompletelyEmptyDb = anySite.length === 0;
    }

    if (!isAuthorizedPrimaryOwner && !isCompletelyEmptyDb) {
      return [];
    }

    const seeded = await createSiteForUser(ownerId, {
      name: 'Meine Buchhaltung',
      domain: 'buchhaltung.local',
      description:
        'Modulare Buchhaltungs-Plattform – bereit für JSON-Module wie Übersicht, Unternehmen, Fahrzeuge, Honorar, Pension und AMS.',
    });
    return [seeded];
  } catch (error) {
    console.error('Database query getSitesForUser failed:', error);
    throw new Error('Websites konnten nicht geladen werden.', { cause: error });
  }
}

export async function createSiteForUser(
  ownerId: number,
  input: { name: string; domain?: string; description?: string }
) {
  try {
    const slug = slugify(input.name);
    const [createdSite] = await db
      .insert(sites)
      .values({
        ownerId,
        name: input.name.trim(),
        slug,
        domain: (input.domain ?? `${slug}.example.de`).trim(),
        description: (input.description ?? '').trim(),
        systemPrompt: REFINED_FROZEN_CORE_PROMPT,
        defaultWindowSize: 5,
        providerWindowConfig: DEFAULT_PROVIDER_WINDOWS,
        designTokens: DEFAULT_DESIGN_TOKENS,
        gitRepoUrl: '',
      })
      .returning();

    // Create default visible Übersicht + Unternehmen / EPU modules + hidden system modules
    await db.insert(modules).values([
      {
        siteId: createdSite.id,
        parentId: null,
        name: 'Übersicht',
        slug: 'uebersicht',
        moduleType: 'feature',
        executionLayer: 'frontend',
        frontendVisible: true,
        sortOrder: 0,
        aiProvider: 'gemini',
        aiModel: 'gemini-4-hydrogen',
        repoUrl: '',
        submodulePath: 'modules/uebersicht',
        branch: 'main',
        commitHash: 'fc-overview-2026',
        stateJson: {
          headline: 'Finanz- & Steuer-Übersicht',
          subtitle:
            'Gesamt-Plus/Minus aller aktiven Bereiche, Rücklagen (USt, SVS, ESt), Frei verfügbar und gesetzliche Grenzen.',
          layoutVariant: 'grid',
          appComponent: 'accounting_overview',
          accountingConfig: DEFAULT_OVERVIEW_TAX_CONFIG_2026,
          blocks: [],
        },
        handoffLog: [],
      },
      {
        siteId: createdSite.id,
        parentId: null,
        name: 'Unternehmen / EPU',
        slug: 'unternehmen',
        moduleType: 'feature',
        executionLayer: 'frontend',
        frontendVisible: true,
        sortOrder: 1,
        aiProvider: 'gemini',
        aiModel: 'gemini-4-hydrogen',
        repoUrl: '',
        submodulePath: 'modules/unternehmen',
        branch: 'main',
        commitHash: 'fc-company-2026',
        stateJson: {
          headline: 'Unternehmen & Fakturierung',
          subtitle:
            'Kunden, Artikel, Rechnungen, Angebote, Gutschriften, A4-PDF mit EPC-QR-Code und BAO-Storno.',
          layoutVariant: 'table',
          appComponent: 'accounting_company',
          boundCollection: 'rechnungen',
          accountingConfig: DEFAULT_COMPANY_TAX_CONFIG_2026,
          stripeConfig: {
            enabled: true,
            mode: 'payment',
            amountField: 'payable_total',
            titleField: 'doc_number',
            statusField: 'status',
            checkoutUrlField: 'stripe_checkout_url',
            paidAtField: 'paid_at',
            statusMap: {
              paid: 'bezahlt',
            },
          },
          blocks: [],
        },
        handoffLog: [],
      },
      {
        siteId: createdSite.id,
        parentId: null,
        name: 'Design-System & Tokens',
        slug: 'design-system',
        moduleType: 'design',
        executionLayer: 'shared',
        frontendVisible: false,
        sortOrder: 2,
        aiProvider: 'gemini',
        aiModel: 'gemini-4-hydrogen',
        repoUrl: '',
        submodulePath: 'modules/design-system',
        branch: 'main',
        commitHash: 'fc-design-01',
        stateJson: {
          headline: 'Globale Design-Tokens & Strukturvertrag',
          subtitle:
            'Definiert Farben, Abstände, Radien und den verbindlichen Aufbau aller Untermodule.',
          layoutVariant: 'grid',
          blocks: [],
        },
        handoffLog: [],
      },
      {
        siteId: createdSite.id,
        parentId: null,
        name: 'Zentrale Datenbank',
        slug: 'central-database',
        moduleType: 'database',
        executionLayer: 'backend',
        frontendVisible: false,
        sortOrder: 3,
        aiProvider: 'gemini',
        aiModel: 'gemini-4-hydrogen',
        repoUrl: '',
        submodulePath: 'modules/central-database',
        branch: 'main',
        commitHash: 'fc-db-01',
        stateJson: {
          headline: 'Zentrale Mandanten-Datenbank (Backend-only)',
          subtitle:
            'Verwaltet konsistente Collections für alle Module. Im Endnutzer-Frontend unsichtbar, für SuperAdmin einsehbar.',
          layoutVariant: 'table',
          blocks: [],
        },
        handoffLog: [],
      },
    ]);

    // Seed core append-only collections for Unternehmen / EPU invoicing
    await db.insert(siteCollections).values(
      COMPANY_MODULE_COLLECTIONS_SCHEMA.map((col) => ({
        siteId: createdSite.id,
        name: col.name,
        schemaJson: col.schemaJson,
      }))
    );

    return createdSite;
  } catch (error) {
    console.error('Database createSiteForUser failed:', error);
    throw new Error('Website konnte nicht angelegt werden.', { cause: error });
  }
}

export async function getSiteById(siteId: number) {
  try {
    const [site] = await db.select().from(sites).where(eq(sites.id, siteId));
    return site ?? null;
  } catch (error) {
    console.error('Database getSiteById failed:', error);
    throw new Error('Website konnte nicht geladen werden.', {
      cause: error,
    });
  }
}

export async function getOwnedSite(siteId: number, ownerId: number) {
  try {
    const [site] = await db
      .select()
      .from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.ownerId, ownerId)));
    return site ?? null;
  } catch (error) {
    console.error('Database getOwnedSite failed:', error);
    throw new Error('Website-Berechtigung konnte nicht geprüft werden.', {
      cause: error,
    });
  }
}

export async function getSiteBundle(
  siteId: number,
  ownerId: number,
  skipOwnerCheck = false,
  recordsLimit = 500
) {
  try {
    const site = skipOwnerCheck
      ? (await db.select().from(sites).where(eq(sites.id, siteId)))[0] ?? null
      : await getOwnedSite(siteId, ownerId);
    if (!site) return null;

    const safeLimit =
      Number.isFinite(recordsLimit) && recordsLimit > 0
        ? Math.min(2000, Math.floor(recordsLimit))
        : 500;

    const [
      siteModules,
      collections,
      rawRecords,
      turns,
      summaries,
    ] = await Promise.all([
      db
        .select()
        .from(modules)
        .where(eq(modules.siteId, siteId))
        .orderBy(asc(modules.sortOrder), asc(modules.id)),
      db
        .select()
        .from(siteCollections)
        .where(eq(siteCollections.siteId, siteId))
        .orderBy(asc(siteCollections.id)),
      db
        .select()
        .from(siteRecords)
        .where(eq(siteRecords.siteId, siteId))
        .orderBy(desc(siteRecords.id))
        .limit(safeLimit + 1),
      db
        .select()
        .from(memoryTurns)
        .where(eq(memoryTurns.siteId, siteId))
        .orderBy(desc(memoryTurns.id))
        .limit(200),
      db
        .select()
        .from(frozenCoreSummaries)
        .where(eq(frozenCoreSummaries.siteId, siteId))
        .orderBy(desc(frozenCoreSummaries.id))
        .limit(100),
    ]);

    const recordsTruncated = rawRecords.length > safeLimit;
    const records = recordsTruncated
      ? rawRecords.slice(0, safeLimit)
      : rawRecords;

    return {
      site,
      modules: siteModules,
      collections,
      records,
      recordsTruncated,
      memoryTurns: turns,
      frozenCoreSummaries: summaries,
    };
  } catch (error) {
    console.error('Database getSiteBundle failed:', error);
    throw new Error('Website-Daten konnten nicht geladen werden.', {
      cause: error,
    });
  }
}

export async function updateSiteConfig(
  siteId: number,
  ownerId: number,
  patch: {
    name?: string;
    domain?: string;
    description?: string;
    systemPrompt?: string;
    defaultWindowSize?: number;
    providerWindowConfig?: ProviderWindowConfig;
    designTokens?: DesignTokensConfig;
    gitRepoUrl?: string;
  },
  options?: { skipOwnerCheck?: boolean }
) {
  try {
    const site = options?.skipOwnerCheck
      ? await getSiteById(siteId)
      : await getOwnedSite(siteId, ownerId);
    if (!site) return null;

    const [updated] = await db
      .update(sites)
      .set({
        ...patch,
        updatedAt: new Date(),
      })
      .where(
        options?.skipOwnerCheck
          ? eq(sites.id, siteId)
          : and(eq(sites.id, siteId), eq(sites.ownerId, ownerId))
      )
      .returning();

    return updated;
  } catch (error) {
    console.error('Database updateSiteConfig failed:', error);
    throw new Error('Website-Konfiguration konnte nicht gespeichert werden.', {
      cause: error,
    });
  }
}

export async function deleteOwnedSite(
  siteId: number,
  ownerId: number,
  options?: { skipOwnerCheck?: boolean }
) {
  try {
    const deleted = await db
      .delete(sites)
      .where(
        options?.skipOwnerCheck
          ? eq(sites.id, siteId)
          : and(eq(sites.id, siteId), eq(sites.ownerId, ownerId))
      )
      .returning();
    return deleted[0] ?? null;
  } catch (error) {
    console.error('Database deleteOwnedSite failed:', error);
    throw new Error('Website konnte nicht gelöscht werden.', { cause: error });
  }
}

export async function createModuleForSite(
  siteId: number,
  ownerId: number,
  input: {
    parentId?: number | null;
    name: string;
    moduleType?: string;
    executionLayer?: string;
    frontendVisible?: boolean;
    aiProvider?: string;
    aiModel?: string;
    repoUrl?: string;
    externalAppUrl?: string;
    stateJson?: ModuleStateTree;
  },
  options?: { skipOwnerCheck?: boolean }
) {
  try {
    const site = options?.skipOwnerCheck
      ? await getSiteById(siteId)
      : await getOwnedSite(siteId, ownerId);
    if (!site) return null;

    const slug = slugify(input.name);
    const parentMod = input.parentId
      ? (
          await db
            .select()
            .from(modules)
            .where(
              and(eq(modules.id, input.parentId), eq(modules.siteId, siteId))
            )
        )[0]
      : null;

    const submodulePath = parentMod
      ? `${parentMod.submodulePath}/submodules/${slug}`
      : `modules/${slug}`;

    const [created] = await db
      .insert(modules)
      .values({
        siteId,
        parentId: parentMod ? parentMod.id : null,
        name: input.name.trim(),
        slug,
        moduleType: input.moduleType ?? 'feature',
        executionLayer: input.executionLayer ?? 'frontend',
        frontendVisible: input.frontendVisible ?? true,
        sortOrder: 99,
        aiProvider: input.aiProvider ?? 'gemini',
        aiModel: input.aiModel ?? 'gemini-4-hydrogen',
        repoUrl: input.repoUrl ?? '',
        externalAppUrl: input.externalAppUrl ?? '',
        submodulePath,
        branch: 'main',
        commitHash: `fc-${Date.now().toString(36).slice(-6)}`,
        stateJson: input.stateJson ?? {
          headline: input.name.trim(),
          subtitle: 'Neu angelegtes autarkes Modul im Design-System-Raster.',
          layoutVariant: 'grid',
          blocks: [
            {
              id: `blk-${Date.now()}`,
              kind: 'content',
              label: 'Initialer Zustand',
              value: 'Bereit für KI-Bearbeitung oder Handoff-Export.',
            },
          ],
        },
        handoffLog: [],
      })
      .returning();

    return created;
  } catch (error) {
    console.error('Database createModuleForSite failed:', error);
    throw new Error('Modul konnte nicht angelegt werden.', { cause: error });
  }
}

export async function updateModuleForSite(
  siteId: number,
  moduleId: number,
  ownerId: number,
  patch: {
    name?: string;
    parentId?: number | null;
    executionLayer?: string;
    frontendVisible?: boolean;
    aiProvider?: string;
    aiModel?: string;
    repoUrl?: string;
    externalAppUrl?: string;
    submodulePath?: string;
    branch?: string;
    commitHash?: string;
    stateJson?: ModuleStateTree;
    handoffLog?: ModuleHandoffEntry[];
  },
  options?: { skipOwnerCheck?: boolean }
) {
  try {
    const site = options?.skipOwnerCheck
      ? await getSiteById(siteId)
      : await getOwnedSite(siteId, ownerId);
    if (!site) return null;

    const [updated] = await db
      .update(modules)
      .set({
        ...patch,
        updatedAt: new Date(),
      })
      .where(and(eq(modules.id, moduleId), eq(modules.siteId, siteId)))
      .returning();

    return updated ?? null;
  } catch (error) {
    console.error('Database updateModuleForSite failed:', error);
    throw new Error('Modul konnte nicht aktualisiert werden.', {
      cause: error,
    });
  }
}

export async function deleteModuleForSite(
  siteId: number,
  moduleId: number,
  ownerId: number,
  options?: { skipOwnerCheck?: boolean }
) {
  try {
    const site = options?.skipOwnerCheck
      ? await getSiteById(siteId)
      : await getOwnedSite(siteId, ownerId);
    if (!site) return null;

    const allSiteModules = await db
      .select({ id: modules.id, parentId: modules.parentId })
      .from(modules)
      .where(eq(modules.siteId, siteId));

    const idsToDelete = new Set<number>([moduleId]);
    let added = true;
    while (added) {
      added = false;
      for (const m of allSiteModules) {
        if (m.parentId !== null && idsToDelete.has(m.parentId) && !idsToDelete.has(m.id)) {
          idsToDelete.add(m.id);
          added = true;
        }
      }
    }

    const deleted = await db
      .delete(modules)
      .where(
        and(
          eq(modules.siteId, siteId),
          inArray(modules.id, Array.from(idsToDelete))
        )
      )
      .returning();
    return deleted.find((d) => d.id === moduleId) ?? deleted[0] ?? null;
  } catch (error) {
    console.error('Database deleteModuleForSite failed:', error);
    throw new Error('Modul konnte nicht gelöscht werden.', { cause: error });
  }
}

const ALLOWED_FIELD_TYPES = new Set<CollectionFieldType>([
  'text',
  'number',
  'boolean',
  'date',
  'json',
  'select',
  'textarea',
  'url',
  'email',
  'currency',
  'image',
]);

function normalizeFieldSlug(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/(^_|_$)/g, '') || 'field'
  );
}

export function sanitizeCollectionSchemaFields(
  raw: unknown
): CollectionFieldSchema[] {
  if (!Array.isArray(raw)) return [];
  const out: CollectionFieldSchema[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, 40)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const name = normalizeFieldSlug(String(obj.name ?? '').slice(0, 60));
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const rawType = String(obj.type ?? 'text') as CollectionFieldType;
    const type: CollectionFieldType = ALLOWED_FIELD_TYPES.has(rawType)
      ? rawType
      : 'text';
    const rawRefCol =
      typeof obj.refCollection === 'string' && obj.refCollection.trim()
        ? normalizeFieldSlug(obj.refCollection.slice(0, 60))
        : undefined;
    const rawRefLabel =
      typeof obj.refLabelField === 'string' && obj.refLabelField.trim()
        ? normalizeFieldSlug(obj.refLabelField.slice(0, 60))
        : undefined;
    const rawOptions = Array.isArray(obj.options)
      ? Array.from(
          new Set(
            obj.options
              .map((o) => String(o ?? '').trim().slice(0, 120))
              .filter(Boolean)
          )
        ).slice(0, 50)
      : undefined;
    out.push({
      name,
      type,
      required: Boolean(obj.required),
      ...(rawOptions && rawOptions.length > 0 ? { options: rawOptions } : {}),
      ...(rawRefCol ? { refCollection: rawRefCol } : {}),
      ...(rawRefLabel ? { refLabelField: rawRefLabel } : {}),
    });
  }
  return out;
}

export async function createCollectionForSite(
  siteId: number,
  ownerId: number,
  name: string,
  schemaJson: CollectionFieldSchema[],
  options?: { skipOwnerCheck?: boolean }
) {
  try {
    if (!options?.skipOwnerCheck) {
      const site = await getOwnedSite(siteId, ownerId);
      if (!site) return null;
    }

    const sanitizedSchema = sanitizeCollectionSchemaFields(schemaJson);
    if (sanitizedSchema.length === 0) {
      throw new RecordValidationError(
        'Collection benötigt mindestens ein gültiges Schema-Feld.'
      );
    }

    const [created] = await db
      .insert(siteCollections)
      .values({
        siteId,
        name: slugify(name).replace(/-/g, '_'),
        schemaJson: sanitizedSchema,
      })
      .returning();

    return created;
  } catch (error) {
    if (error instanceof RecordValidationError) throw error;
    console.error('Database createCollectionForSite failed:', error);
    throw new Error('Collection konnte nicht erstellt werden.', {
      cause: error,
    });
  }
}

export async function createRecordForCollection(
  siteId: number,
  collectionId: number,
  ownerId: number,
  dataJson: Record<string, unknown>,
  options?: {
    skipOwnerCheck?: boolean;
    customerScope?: CustomerRecordValidationScope;
  }
) {
  if (!options?.skipOwnerCheck) {
    const site = await getOwnedSite(siteId, ownerId);
    if (!site) return null;
  }

  const [collection] = await db
    .select()
    .from(siteCollections)
    .where(
      and(
        eq(siteCollections.id, collectionId),
        eq(siteCollections.siteId, siteId)
      )
    );
  if (!collection) return null;

  const validatedData = await validateAndSanitizeRecordData({
    siteId,
    schemaJson: collection.schemaJson,
    incomingData: dataJson,
    isPatch: false,
    customerScope: options?.customerScope,
  });

  try {
    const [created] = await db
      .insert(siteRecords)
      .values({
        siteId,
        collectionId,
        dataJson: validatedData,
      })
      .returning();

    return created;
  } catch (error) {
    console.error('Database createRecordForCollection failed:', error);
    throw new Error('Datensatz konnte nicht gespeichert werden.', {
      cause: error,
    });
  }
}

export async function deleteRecordForSite(
  siteId: number,
  recordId: number,
  ownerId: number,
  options?: { skipOwnerCheck?: boolean }
) {
  try {
    if (!options?.skipOwnerCheck) {
      const site = await getOwnedSite(siteId, ownerId);
      if (!site) return null;
    }

    const deleted = await db
      .delete(siteRecords)
      .where(and(eq(siteRecords.id, recordId), eq(siteRecords.siteId, siteId)))
      .returning();
    return deleted[0] ?? null;
  } catch (error) {
    console.error('Database deleteRecordForSite failed:', error);
    throw new Error('Datensatz konnte nicht gelöscht werden.', {
      cause: error,
    });
  }
}

export class RecordValidationError extends Error {
  statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'RecordValidationError';
  }
}

export class RecordForbiddenError extends Error {
  statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = 'RecordForbiddenError';
  }
}

export interface CustomerScopeClassification {
  directVisibleColIds: Set<number>;
  refOnlyColIds: Set<number>;
  colScopeMap: Map<number, string>;
  customerTargetColIds: Set<number>;
  publicReadColIds: Set<number>;
}

/**
 * Shared SEC-04 customer-scope classifier used across record validation, bundle filtering,
 * and paginated/export refLabel resolution. Includes a 2nd pass so any secondary collection
 * referencing a customerTargetCol (e.g. `kunden`) is strictly customer-scoped as well.
 */
export function buildCustomerScopeClassification(
  allModules: Array<typeof modules.$inferSelect>,
  allCollections: Array<typeof siteCollections.$inferSelect>,
  preferredModule?: typeof modules.$inferSelect
): CustomerScopeClassification {
  const visibleModules = allModules.filter((m) => Boolean(m.frontendVisible));
  const colByName = new Map<string, typeof siteCollections.$inferSelect>();
  for (const c of allCollections) {
    colByName.set(String(c.name), c);
  }

  const colScopeMap = new Map<number, string>();
  const customerTargetColIds = new Set<number>();

  // Pass 1: Explicit customerScopeField on modules
  for (const c of allCollections) {
    const preferredScope =
      preferredModule &&
      preferredModule.stateJson?.boundCollection === c.name &&
      preferredModule.stateJson?.customerScopeField
        ? preferredModule.stateJson.customerScopeField
        : undefined;
    const rawScopeField =
      preferredScope ??
      allModules.find(
        (m) =>
          m.stateJson?.boundCollection === c.name &&
          m.stateJson?.customerScopeField
      )?.stateJson?.customerScopeField;
    const scopeField = sanitizeFieldIdentifier(rawScopeField);
    if (scopeField) {
      colScopeMap.set(c.id, scopeField);
      const fieldSchema = Array.isArray(c.schemaJson)
        ? c.schemaJson.find((f) => f.name === scopeField)
        : undefined;
      if (fieldSchema?.refCollection) {
        const refTarget = colByName.get(String(fieldSchema.refCollection));
        if (refTarget) {
          customerTargetColIds.add(refTarget.id);
        }
      }
    }
  }

  // Pass 2: Infer customer scope for any other collection whose schema directly references a customerTargetCol
  if (customerTargetColIds.size > 0) {
    for (const c of allCollections) {
      if (colScopeMap.has(c.id) || customerTargetColIds.has(c.id)) continue;
      if (!Array.isArray(c.schemaJson)) continue;
      for (const f of c.schemaJson) {
        if (!f?.refCollection) continue;
        const refTarget = colByName.get(String(f.refCollection));
        if (refTarget && customerTargetColIds.has(refTarget.id)) {
          const safeName = sanitizeFieldIdentifier(f.name);
          if (safeName) {
            colScopeMap.set(c.id, safeName);
            break;
          }
        }
      }
    }
  }

  const directVisibleColIds = new Set<number>();
  const publicReadColIds = new Set<number>();
  const refOnlyColIds = new Set<number>();
  for (const m of visibleModules) {
    const boundName = m.stateJson?.boundCollection;
    if (!boundName) continue;
    const col = colByName.get(String(boundName));
    if (!col) continue;
    directVisibleColIds.add(col.id);
    // SEC-05: Explicit opt-in public catalog read ONLY when customerPublicRead === true
    // and the collection is neither customer-scoped nor a customer profile collection.
    if (
      m.stateJson?.customerPublicRead === true &&
      !colScopeMap.has(col.id) &&
      !customerTargetColIds.has(col.id)
    ) {
      publicReadColIds.add(col.id);
    }
  }

  for (const colId of directVisibleColIds) {
    // Only extract refOnly targets from collections that customers are actually allowed to read
    if (
      !colScopeMap.has(colId) &&
      !customerTargetColIds.has(colId) &&
      !publicReadColIds.has(colId)
    ) {
      continue;
    }
    const col = allCollections.find((c) => c.id === colId);
    if (!col || !Array.isArray(col.schemaJson)) continue;
    for (const f of col.schemaJson) {
      if (f?.refCollection) {
        const refCol = colByName.get(String(f.refCollection));
        if (refCol && !directVisibleColIds.has(refCol.id)) {
          refOnlyColIds.add(refCol.id);
        }
      }
    }
  }

  return {
    directVisibleColIds,
    refOnlyColIds,
    colScopeMap,
    customerTargetColIds,
    publicReadColIds,
  };
}

export interface CustomerRecordValidationScope {
  isCustomer: boolean;
  customerRecordId: number | null;
  modules?: Array<typeof modules.$inferSelect>;
  collections?: Array<typeof siteCollections.$inferSelect>;
}

const UNSAFE_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepScrubUnsafeKeys(value: unknown, depth = 0): unknown {
  if (depth > 20) {
    throw new RecordValidationError(
      'JSON-Struktur überschreitet die maximal erlaubte Verschachtelungstiefe.'
    );
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepScrubUnsafeKeys(item, depth + 1));
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (UNSAFE_JSON_KEYS.has(k)) continue;
    clean[k] = deepScrubUnsafeKeys(v, depth + 1);
  }
  return clean;
}

export async function validateAndSanitizeRecordData(params: {
  siteId: number;
  schemaJson: CollectionFieldSchema[];
  incomingData: Record<string, unknown>;
  existingData?: Record<string, unknown>;
  isPatch: boolean;
  customerScope?: CustomerRecordValidationScope;
  dbClient?: Pick<typeof db, 'select'>;
}): Promise<Record<string, unknown>> {
  const {
    siteId,
    schemaJson,
    incomingData,
    existingData,
    isPatch,
    customerScope,
    dbClient,
  } = params;
  const queryDb = dbClient ?? db;
  // Preserve existing server-stored fields on PATCH while stripping prototype keys;
  // SEC-09: NEVER accept unschema'd keys from client incomingData (prevent mass assignment).
  const mergedData: Record<string, unknown> = {};
  if (existingData && typeof existingData === 'object') {
    for (const [k, v] of Object.entries(existingData)) {
      if (UNSAFE_JSON_KEYS.has(k)) continue;
      mergedData[k] = v;
    }
  }

  let cachedCustomerClassification: CustomerScopeClassification | null = null;
  let cachedSiteCollections: Array<typeof siteCollections.$inferSelect> | null =
    customerScope?.collections ?? null;

  async function ensureCustomerClassification(): Promise<CustomerScopeClassification> {
    if (cachedCustomerClassification) return cachedCustomerClassification;
    const [allModules, allCollections] = await Promise.all([
      customerScope?.modules
        ? Promise.resolve(customerScope.modules)
        : queryDb.select().from(modules).where(eq(modules.siteId, siteId)),
      cachedSiteCollections
        ? Promise.resolve(cachedSiteCollections)
        : queryDb
            .select()
            .from(siteCollections)
            .where(eq(siteCollections.siteId, siteId)),
    ]);
    cachedSiteCollections = allCollections;
    cachedCustomerClassification = buildCustomerScopeClassification(
      allModules,
      allCollections
    );
    return cachedCustomerClassification;
  }

  for (const field of schemaJson) {
    const hasProp = Object.prototype.hasOwnProperty.call(
      incomingData,
      field.name
    );
    if (isPatch && !hasProp) {
      continue;
    }

    const raw = hasProp ? incomingData[field.name] : undefined;
    const isEmpty =
      raw === undefined ||
      raw === null ||
      (typeof raw === 'string' && raw.trim() === '');

    if (field.required && isEmpty) {
      throw new RecordValidationError(
        `Pflichtfeld "${field.name}" darf nicht leer sein.`
      );
    }

    if (field.refCollection) {
      if (isEmpty) {
        mergedData[field.name] = '';
        continue;
      }
      const numId = Number(raw);
      if (!Number.isInteger(numId) || numId <= 0) {
        throw new RecordValidationError(
          `Referenzfeld "${field.name}" erwartet eine gültige Datensatz-ID.`
        );
      }

      if (customerScope?.isCustomer) {
        const custRecId = customerScope.customerRecordId;
        if (
          custRecId === null ||
          custRecId === undefined ||
          !Number.isInteger(Number(custRecId)) ||
          Number(custRecId) <= 0
        ) {
          throw new RecordForbiddenError(
            'Kein Zugriff auf diesen verknüpften Datensatz.'
          );
        }

        const classification = await ensureCustomerClassification();
        const targetCol = (cachedSiteCollections ?? []).find(
          (c) => c.name === field.refCollection
        );
        const isCustomerReadableTarget =
          Boolean(targetCol) &&
          (classification.customerTargetColIds.has(targetCol!.id) ||
            classification.colScopeMap.has(targetCol!.id) ||
            classification.publicReadColIds.has(targetCol!.id) ||
            classification.refOnlyColIds.has(targetCol!.id));
        if (!targetCol || !isCustomerReadableTarget) {
          throw new RecordForbiddenError(
            'Kein Zugriff auf diesen verknüpften Datensatz.'
          );
        }

        const isCustomerTargetCol = classification.customerTargetColIds.has(
          targetCol.id
        );
        const targetScopeField = classification.colScopeMap.get(targetCol.id);

        // SEC-04: No existence oracle — foreign and non-existent IDs return identical HTTP 403
        if (isCustomerTargetCol && numId !== Number(custRecId)) {
          throw new RecordForbiddenError(
            'Kein Zugriff auf diesen verknüpften Datensatz.'
          );
        }

        const [targetRec] = await queryDb
          .select({ id: siteRecords.id, dataJson: siteRecords.dataJson })
          .from(siteRecords)
          .where(
            and(
              eq(siteRecords.id, numId),
              eq(siteRecords.siteId, siteId),
              eq(siteRecords.collectionId, targetCol.id)
            )
          );

        if (isCustomerTargetCol) {
          if (!targetRec || targetRec.id !== Number(custRecId)) {
            throw new RecordForbiddenError(
              'Kein Zugriff auf diesen verknüpften Datensatz.'
            );
          }
        } else if (targetScopeField) {
          const recOwnerVal = String(
            (targetRec?.dataJson as Record<string, unknown> | undefined)?.[
              targetScopeField
            ] ?? ''
          );
          if (!targetRec || recOwnerVal !== String(custRecId)) {
            throw new RecordForbiddenError(
              'Kein Zugriff auf diesen verknüpften Datensatz.'
            );
          }
        } else if (!targetRec) {
          throw new RecordForbiddenError(
            'Kein Zugriff auf diesen verknüpften Datensatz.'
          );
        }

        mergedData[field.name] = numId;
        continue;
      }

      const [targetCol] = await queryDb
        .select()
        .from(siteCollections)
        .where(
          and(
            eq(siteCollections.siteId, siteId),
            eq(siteCollections.name, field.refCollection)
          )
        );
      if (!targetCol) {
        throw new RecordValidationError(
          `Ziel-Collection "${field.refCollection}" für Feld "${field.name}" nicht gefunden.`
        );
      }
      const [targetRec] = await queryDb
        .select({ id: siteRecords.id })
        .from(siteRecords)
        .where(
          and(
            eq(siteRecords.id, numId),
            eq(siteRecords.siteId, siteId),
            eq(siteRecords.collectionId, targetCol.id)
          )
        );
      if (!targetRec) {
        throw new RecordValidationError(
          `Verknüpfter Datensatz #${numId} in "${field.refCollection}" existiert nicht.`
        );
      }
      mergedData[field.name] = numId;
      continue;
    }

    if (field.type === 'number' || field.type === 'currency') {
      if (isEmpty) {
        mergedData[field.name] = 0;
        continue;
      }
      const normalizedRaw =
        typeof raw === 'string' ? raw.trim().replace(',', '.') : raw;
      const num = Number(normalizedRaw);
      if (!Number.isFinite(num)) {
        throw new RecordValidationError(
          `Feld "${field.name}" muss eine gültige Zahl sein.`
        );
      }
      mergedData[field.name] =
        field.type === 'currency' ? Math.round(num * 100) / 100 : num;
      continue;
    }

    if (field.type === 'boolean') {
      if (typeof raw === 'boolean') {
        mergedData[field.name] = raw;
      } else if (raw === 'true' || raw === '1' || raw === 1) {
        mergedData[field.name] = true;
      } else if (raw === 'false' || raw === '0' || raw === 0 || isEmpty) {
        mergedData[field.name] = false;
      } else {
        throw new RecordValidationError(
          `Feld "${field.name}" muss ein Wahrheitswert (true/false) sein.`
        );
      }
      continue;
    }

    if (field.type === 'date') {
      if (isEmpty) {
        mergedData[field.name] = '';
        continue;
      }
      const str = String(raw).trim();
      if (Number.isNaN(Date.parse(str))) {
        throw new RecordValidationError(
          `Feld "${field.name}" enthält kein gültiges Datum.`
        );
      }
      mergedData[field.name] = str.slice(0, 64);
      continue;
    }

    if (field.type === 'select') {
      if (isEmpty) {
        mergedData[field.name] = '';
        continue;
      }
      const strVal = String(raw).trim().slice(0, 200);
      if (
        Array.isArray(field.options) &&
        field.options.length > 0 &&
        !field.options.includes(strVal)
      ) {
        throw new RecordValidationError(
          `Feld "${field.name}": Wert "${strVal}" ist keine erlaubte Auswahl (${field.options.join(', ')}).`
        );
      }
      mergedData[field.name] = strVal;
      continue;
    }

    if (field.type === 'url') {
      if (isEmpty) {
        mergedData[field.name] = '';
        continue;
      }
      const str = String(raw).trim();
      if (str.length > 1000) {
        throw new RecordValidationError(
          `URL in Feld "${field.name}" ist zu lang (max. 1000 Zeichen).`
        );
      }
      let parsed: URL;
      try {
        parsed = new URL(str);
      } catch {
        throw new RecordValidationError(
          `Feld "${field.name}" enthält keine gültige URL (z. B. https://...).`
        );
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new RecordValidationError(
          `URL in Feld "${field.name}" muss mit https:// oder http:// beginnen.`
        );
      }
      mergedData[field.name] = parsed.toString();
      continue;
    }

    if (field.type === 'email') {
      if (isEmpty) {
        mergedData[field.name] = '';
        continue;
      }
      const str = String(raw).trim();
      if (str.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str)) {
        throw new RecordValidationError(
          `Feld "${field.name}" enthält keine gültige E-Mail-Adresse.`
        );
      }
      mergedData[field.name] = str;
      continue;
    }

    if (field.type === 'image') {
      if (isEmpty) {
        mergedData[field.name] = '';
        continue;
      }
      const str = String(raw).trim();
      if (str.length > 1000) {
        throw new RecordValidationError(
          `Bild-Referenz in Feld "${field.name}" ist zu lang.`
        );
      }
      const internalAssetPattern = new RegExp(
        `^/api/sites/${siteId}/assets/[a-zA-Z0-9_-]+$`
      );
      if (internalAssetPattern.test(str)) {
        mergedData[field.name] = str;
        continue;
      }
      let parsed: URL;
      try {
        parsed = new URL(str);
      } catch {
        throw new RecordValidationError(
          `Feld "${field.name}" erwartet ein hochgeladenes Bild oder eine gültige Bild-URL (https://...).`
        );
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new RecordValidationError(
          `Bild-URL in Feld "${field.name}" muss mit https:// oder http:// beginnen.`
        );
      }
      mergedData[field.name] = parsed.toString();
      continue;
    }

    if (field.type === 'json') {
      if (isEmpty) {
        mergedData[field.name] = '';
        continue;
      }
      let parsedValue: unknown;
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed.length > 50_000) {
          throw new RecordValidationError(
            `Feld "${field.name}" überschreitet die maximale JSON-Größe (50 KB).`
          );
        }
        try {
          parsedValue = JSON.parse(trimmed);
        } catch {
          throw new RecordValidationError(
            `Feld "${field.name}" enthält ungültiges JSON. Bitte gültiges JSON eingeben (z. B. {"key": "wert"}).`
          );
        }
      } else {
        parsedValue = raw;
      }
      const scrubbed = deepScrubUnsafeKeys(parsedValue);
      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(scrubbed);
      } catch {
        throw new RecordValidationError(
          `Feld "${field.name}" enthält nicht serialisierbares JSON.`
        );
      }
      if (serialized === undefined || serialized.length > 50_000) {
        throw new RecordValidationError(
          `Feld "${field.name}" überschreitet die maximale JSON-Größe (50 KB).`
        );
      }
      mergedData[field.name] = scrubbed;
      continue;
    }

    if (field.type === 'textarea') {
      mergedData[field.name] = isEmpty ? '' : String(raw).slice(0, 20_000);
      continue;
    }

    // Default: text
    mergedData[field.name] = isEmpty ? '' : String(raw).slice(0, 10_000);
  }

  return mergedData;
}

export async function updateRecordForSite(
  siteId: number,
  recordId: number,
  ownerId: number,
  patchDataJson: Record<string, unknown>,
  options?: {
    skipOwnerCheck?: boolean;
    customerScope?: CustomerRecordValidationScope;
  }
) {
  if (!options?.skipOwnerCheck) {
    const site = await getOwnedSite(siteId, ownerId);
    if (!site) return null;
  }

  const [existingRecord] = await db
    .select()
    .from(siteRecords)
    .where(and(eq(siteRecords.id, recordId), eq(siteRecords.siteId, siteId)));
  if (!existingRecord) return null;

  const [collection] = await db
    .select()
    .from(siteCollections)
    .where(
      and(
        eq(siteCollections.id, existingRecord.collectionId),
        eq(siteCollections.siteId, siteId)
      )
    );
  if (!collection) return null;

  const mergedData = await validateAndSanitizeRecordData({
    siteId,
    schemaJson: collection.schemaJson,
    incomingData: patchDataJson,
    existingData: existingRecord.dataJson ?? {},
    isPatch: true,
    customerScope: options?.customerScope,
  });

  try {
    const [updated] = await db
      .update(siteRecords)
      .set({
        dataJson: mergedData,
        updatedAt: new Date(),
      })
      .where(and(eq(siteRecords.id, recordId), eq(siteRecords.siteId, siteId)))
      .returning();

    return updated ?? null;
  } catch (error) {
    console.error('Database updateRecordForSite failed:', error);
    throw new Error('Datensatz konnte nicht aktualisiert werden.', {
      cause: error,
    });
  }
}

export async function createImageAssetForSite(params: {
  siteId: number;
  uploadedByUserId: number;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  dataBase64: string;
  storageProvider?: string;
  storageKey?: string | null;
  externalUrl?: string | null;
}) {
  const id = `ast-${crypto.randomBytes(12).toString('hex')}`;
  const row = {
    id,
    siteId: params.siteId,
    uploadedByUserId: params.uploadedByUserId,
    fileName: params.fileName,
    mimeType: params.mimeType,
    sizeBytes: params.sizeBytes,
    dataBase64: params.dataBase64,
    storageProvider: params.storageProvider ?? 'postgres',
    storageKey: params.storageKey ?? null,
    externalUrl: params.externalUrl ?? null,
  };
  try {
    const [created] = await db.insert(siteAssets).values(row).returning();
    return created;
  } catch (err: any) {
    // Self-healing fallback if storage metadata columns were not migrated yet
    if (
      String(err?.code ?? '') === '42703' ||
      /storage_provider|storage_key|external_url/i.test(String(err?.message ?? ''))
    ) {
      const { ensureSiteAssetsStorageColumns } = await import(
        '../server/storageAdapter.ts'
      );
      await ensureSiteAssetsStorageColumns();
      const [created] = await db.insert(siteAssets).values(row).returning();
      return created;
    }
    throw err;
  }
}

export async function getImageAssetForSite(siteId: number, assetId: string) {
  try {
    const [asset] = await db
      .select()
      .from(siteAssets)
      .where(and(eq(siteAssets.id, assetId), eq(siteAssets.siteId, siteId)));
    return asset ?? null;
  } catch (err: any) {
    if (
      String(err?.code ?? '') === '42703' ||
      /storage_provider|storage_key|external_url/i.test(String(err?.message ?? ''))
    ) {
      const { ensureSiteAssetsStorageColumns } = await import(
        '../server/storageAdapter.ts'
      );
      await ensureSiteAssetsStorageColumns();
      const [asset] = await db
        .select()
        .from(siteAssets)
        .where(and(eq(siteAssets.id, assetId), eq(siteAssets.siteId, siteId)));
      return asset ?? null;
    }
    throw err;
  }
}

export async function addMemoryTurn(input: {
  siteId: number;
  moduleId: number | null;
  aiProvider: string;
  aiModel: string;
  userPrompt: string;
  assistantSummary: string;
  stateDiffJson: Record<string, unknown>;
}) {
  try {
    const [created] = await db
      .insert(memoryTurns)
      .values({
        ...input,
        isDistilled: false,
      })
      .returning();
    return created;
  } catch (error) {
    console.error('Database addMemoryTurn failed:', error);
    throw new Error('Gesprächs-Turn konnte nicht protokolliert werden.', {
      cause: error,
    });
  }
}

export async function createPendingSummaryDraft(
  siteId: number,
  summaryText: string,
  sourceTurnIds: number[]
) {
  try {
    const [created] = await db
      .insert(frozenCoreSummaries)
      .values({
        siteId,
        summaryText,
        sourceTurnIds,
        status: 'pending',
      })
      .returning();
    return created;
  } catch (error) {
    console.error('Database createPendingSummaryDraft failed:', error);
    throw new Error('Aggregations-Entwurf konnte nicht erstellt werden.', {
      cause: error,
    });
  }
}

export async function reviewFrozenSummary(
  siteId: number,
  summaryId: number,
  ownerId: number,
  uid: string,
  decision: 'approved' | 'rejected',
  editedText?: string,
  options?: { skipOwnerCheck?: boolean }
) {
  try {
    const site = options?.skipOwnerCheck
      ? await getSiteById(siteId)
      : await getOwnedSite(siteId, ownerId);
    if (!site) return null;

    const [existing] = await db
      .select()
      .from(frozenCoreSummaries)
      .where(
        and(
          eq(frozenCoreSummaries.id, summaryId),
          eq(frozenCoreSummaries.siteId, siteId)
        )
      );
    if (!existing) return null;

    const [updated] = await db
      .update(frozenCoreSummaries)
      .set({
        status: decision,
        summaryText: editedText ? editedText.trim() : existing.summaryText,
        approvedByUid: uid,
        approvedAt: new Date(),
      })
      .where(
        and(
          eq(frozenCoreSummaries.id, summaryId),
          eq(frozenCoreSummaries.siteId, siteId)
        )
      )
      .returning();

    if (decision === 'approved' && existing.sourceTurnIds.length > 0) {
      await db
        .update(memoryTurns)
        .set({ isDistilled: true })
        .where(
          and(
            eq(memoryTurns.siteId, siteId),
            inArray(memoryTurns.id, existing.sourceTurnIds)
          )
        );
    }

    return updated;
  } catch (error) {
    console.error('Database reviewFrozenSummary failed:', error);
    throw new Error('Freigabe im Frozen Core fehlgeschlagen.', { cause: error });
  }
}
