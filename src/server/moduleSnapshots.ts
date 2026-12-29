import { and, desc, eq, sql } from 'drizzle-orm';
import { createPool, db } from '../db/index.ts';
import {
  moduleSnapshots,
  type ModuleStateTree,
} from '../db/schema.ts';
import { redactSecretPatterns } from './security.ts';

export const MAX_MODULE_SNAPSHOTS = 10;

export interface ModuleSnapshotRecord {
  id: number;
  siteId: number;
  moduleId: number;
  stateJson: ModuleStateTree;
  latestMetaPrompt: string | null;
  source: string;
  note: string | null;
  createdByUserId: number | null;
  createdAt: Date;
}

let tableEnsured = false;

export function sanitizeSnapshotNote(raw?: string | null): string | null {
  if (!raw || !raw.trim()) return null;
  const cleaned = redactSecretPatterns(raw).replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 200);
}

export function sanitizeSnapshotSource(raw?: string | null): string {
  const cleaned = String(raw ?? 'Manuell')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return cleaned || 'Manuell';
}

export async function ensureModuleSnapshotsTable(): Promise<void> {
  const pool = createPool();
  const tableCheck = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'module_snapshots' LIMIT 1;`
  );
  if (tableCheck.rows.length === 0) {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS "module_snapshots" (
        "id" SERIAL PRIMARY KEY,
        "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
        "module_id" INTEGER NOT NULL REFERENCES "modules"("id") ON DELETE CASCADE,
        "state_json" JSONB NOT NULL,
        "latest_meta_prompt" TEXT,
        "source" TEXT NOT NULL DEFAULT 'Manuell',
        "note" TEXT,
        "created_by_user_id" INTEGER REFERENCES "users"("id") ON DELETE SET NULL,
        "created_at" TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
  }

  const colCheck = await pool.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'module_snapshots';`
  );
  const existingCols = new Set(
    colCheck.rows.map((r: any) => String(r.column_name))
  );

  const alterations: Array<[string, string]> = [
    ['site_id', `ALTER TABLE "module_snapshots" ADD COLUMN IF NOT EXISTS "site_id" INTEGER NOT NULL DEFAULT 0;`],
    ['module_id', `ALTER TABLE "module_snapshots" ADD COLUMN IF NOT EXISTS "module_id" INTEGER NOT NULL DEFAULT 0;`],
    ['state_json', `ALTER TABLE "module_snapshots" ADD COLUMN IF NOT EXISTS "state_json" JSONB NOT NULL DEFAULT '{}'::jsonb;`],
    ['latest_meta_prompt', `ALTER TABLE "module_snapshots" ADD COLUMN IF NOT EXISTS "latest_meta_prompt" TEXT;`],
    ['source', `ALTER TABLE "module_snapshots" ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'Manuell';`],
    ['note', `ALTER TABLE "module_snapshots" ADD COLUMN IF NOT EXISTS "note" TEXT;`],
    ['created_by_user_id', `ALTER TABLE "module_snapshots" ADD COLUMN IF NOT EXISTS "created_by_user_id" INTEGER;`],
    ['created_at', `ALTER TABLE "module_snapshots" ADD COLUMN IF NOT EXISTS "created_at" TIMESTAMP NOT NULL DEFAULT NOW();`],
  ];

  for (const [col, alt] of alterations) {
    if (existingCols.has(col)) continue;
    try {
      await pool.query(alt);
    } catch (err: any) {
      console.warn(
        '[moduleSnapshots] ALTER TABLE warning:',
        alt,
        err?.message
      );
    }
  }

  const idxCheck = await pool.query(
    `SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'module_snapshots' AND indexname = 'idx_module_snapshots_site_module_created' LIMIT 1;`
  );
  if (idxCheck.rows.length === 0) {
    try {
      await pool.query(`
        CREATE INDEX IF NOT EXISTS "idx_module_snapshots_site_module_created"
        ON "module_snapshots" ("site_id", "module_id", "created_at" DESC);
      `);
    } catch (err: any) {
      console.warn('[moduleSnapshots] CREATE INDEX warning:', err?.message);
    }
  }

  tableEnsured = true;
}

function isMissingSchemaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const errObj = err as { code?: unknown; cause?: { code?: unknown } };
  const code = errObj.code ?? errObj.cause?.code;
  return code === '42P01' || code === '42703';
}

async function withSnapshotTableFallback<T>(op: () => Promise<T>): Promise<T> {
  try {
    if (!tableEnsured) {
      await ensureModuleSnapshotsTable();
    }
    return await op();
  } catch (err) {
    if (isMissingSchemaError(err)) {
      tableEnsured = false;
      await ensureModuleSnapshotsTable();
      return await op();
    }
    throw err;
  }
}

export async function pruneModuleSnapshots(
  siteId: number,
  moduleId: number,
  executor: Pick<typeof db, 'execute'> = db
): Promise<void> {
  await executor.execute(sql`
    DELETE FROM "module_snapshots"
    WHERE "site_id" = ${siteId}
      AND "module_id" = ${moduleId}
      AND "id" NOT IN (
        SELECT "id"
        FROM "module_snapshots"
        WHERE "site_id" = ${siteId} AND "module_id" = ${moduleId}
        ORDER BY "created_at" DESC, "id" DESC
        LIMIT ${MAX_MODULE_SNAPSHOTS}
      )
  `);
}

export async function saveModuleSnapshot(
  input: {
    siteId: number;
    moduleId: number;
    stateJson: ModuleStateTree;
    latestMetaPrompt?: string | null;
    source: string;
    note?: string | null;
    createdByUserId?: number | null;
  },
  txExecutor?: Pick<typeof db, 'insert' | 'execute'>
): Promise<ModuleSnapshotRecord> {
  const safeSource = sanitizeSnapshotSource(input.source);
  const safeNote = sanitizeSnapshotNote(input.note);
  const safeMetaPrompt =
    typeof input.latestMetaPrompt === 'string' && input.latestMetaPrompt.trim()
      ? redactSecretPatterns(input.latestMetaPrompt)
      : typeof input.stateJson?.latestMetaPrompt === 'string' &&
          input.stateJson.latestMetaPrompt.trim()
        ? redactSecretPatterns(input.stateJson.latestMetaPrompt)
        : null;

  const insertAndPrune = async (
    exec: Pick<typeof db, 'insert' | 'execute'>
  ): Promise<ModuleSnapshotRecord> => {
    const [created] = await exec
      .insert(moduleSnapshots)
      .values({
        siteId: input.siteId,
        moduleId: input.moduleId,
        stateJson: input.stateJson,
        latestMetaPrompt: safeMetaPrompt,
        source: safeSource,
        note: safeNote,
        createdByUserId: input.createdByUserId ?? null,
      })
      .returning();

    await pruneModuleSnapshots(input.siteId, input.moduleId, exec);
    return created;
  };

  if (txExecutor) {
    return insertAndPrune(txExecutor);
  }

  return withSnapshotTableFallback(() => insertAndPrune(db));
}

export async function listModuleSnapshots(
  siteId: number,
  moduleId: number
): Promise<ModuleSnapshotRecord[]> {
  return withSnapshotTableFallback(async () => {
    return db
      .select()
      .from(moduleSnapshots)
      .where(
        and(
          eq(moduleSnapshots.siteId, siteId),
          eq(moduleSnapshots.moduleId, moduleId)
        )
      )
      .orderBy(desc(moduleSnapshots.createdAt), desc(moduleSnapshots.id))
      .limit(MAX_MODULE_SNAPSHOTS);
  });
}

export async function getModuleSnapshotById(
  siteId: number,
  moduleId: number,
  snapshotId: number
): Promise<ModuleSnapshotRecord | null> {
  return withSnapshotTableFallback(async () => {
    const [row] = await db
      .select()
      .from(moduleSnapshots)
      .where(
        and(
          eq(moduleSnapshots.id, snapshotId),
          eq(moduleSnapshots.siteId, siteId),
          eq(moduleSnapshots.moduleId, moduleId)
        )
      );
    return row ?? null;
  });
}

export async function deleteModuleSnapshotById(
  siteId: number,
  moduleId: number,
  snapshotId: number
): Promise<ModuleSnapshotRecord | null> {
  return withSnapshotTableFallback(async () => {
    const [deleted] = await db
      .delete(moduleSnapshots)
      .where(
        and(
          eq(moduleSnapshots.id, snapshotId),
          eq(moduleSnapshots.siteId, siteId),
          eq(moduleSnapshots.moduleId, moduleId)
        )
      )
      .returning();
    return deleted ?? null;
  });
}
