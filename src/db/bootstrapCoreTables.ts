import { createPool } from './index.ts';

const REQUIRED_CORE_TABLES = [
  'users',
  'sites',
  'modules',
  'site_collections',
  'site_records',
  'memory_turns',
  'frozen_core_summaries',
  'site_memberships',
  'team_invites',
  'site_roles',
  'app_jobs',
  'scheduled_job_runs',
  'domain_routes',
  'audit_logs',
  'site_assets',
  'ai_provider_keys',
  'stripe_webhook_events',
  'module_snapshots',
  'website_revisions',
  'upload_security_scans',
] as const;

/**
 * Idempotent bootstrap of all Frozen Core PostgreSQL tables on a fresh database
 * (e.g. Supabase PostgreSQL). Fast-paths with a single information_schema lookup
 * once all tables exist.
 */
export async function ensureCoreBaseTables(): Promise<{
  created: boolean;
  existingCount: number;
}> {
  const pool = createPool();

  const existingRes = await pool.query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public'
       AND table_name = ANY($1::text[])`,
    [REQUIRED_CORE_TABLES]
  );

  const existingSet = new Set(existingRes.rows.map((r) => r.table_name));
  if (existingSet.size === REQUIRED_CORE_TABLES.length) {
    return { created: false, existingCount: existingSet.size };
  }

  const statements: string[] = [
    `CREATE TABLE IF NOT EXISTS "users" (
      "id" SERIAL PRIMARY KEY,
      "uid" TEXT NOT NULL UNIQUE,
      "email" TEXT NOT NULL,
      "role" TEXT NOT NULL DEFAULT 'superadmin',
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "sites" (
      "id" SERIAL PRIMARY KEY,
      "owner_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
      "name" TEXT NOT NULL,
      "slug" TEXT NOT NULL,
      "domain" TEXT NOT NULL DEFAULT '',
      "description" TEXT NOT NULL DEFAULT '',
      "system_prompt" TEXT NOT NULL,
      "default_window_size" INTEGER NOT NULL DEFAULT 5,
      "provider_window_config" JSONB NOT NULL,
      "design_tokens" JSONB NOT NULL,
      "git_repo_url" TEXT NOT NULL DEFAULT '',
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW(),
      "updated_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "modules" (
      "id" SERIAL PRIMARY KEY,
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "parent_id" INTEGER,
      "name" TEXT NOT NULL,
      "slug" TEXT NOT NULL,
      "module_type" TEXT NOT NULL DEFAULT 'feature',
      "execution_layer" TEXT NOT NULL DEFAULT 'frontend',
      "frontend_visible" BOOLEAN NOT NULL DEFAULT true,
      "sort_order" INTEGER NOT NULL DEFAULT 0,
      "ai_provider" TEXT NOT NULL DEFAULT 'gemini',
      "ai_model" TEXT NOT NULL DEFAULT 'gemini-4-hydrogen',
      "repo_url" TEXT NOT NULL DEFAULT '',
      "external_app_url" TEXT NOT NULL DEFAULT '',
      "submodule_path" TEXT NOT NULL DEFAULT '',
      "branch" TEXT NOT NULL DEFAULT 'main',
      "commit_hash" TEXT NOT NULL DEFAULT 'init-0001',
      "state_json" JSONB NOT NULL,
      "handoff_log" JSONB NOT NULL,
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW(),
      "updated_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "site_collections" (
      "id" SERIAL PRIMARY KEY,
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "name" TEXT NOT NULL,
      "schema_json" JSONB NOT NULL,
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "site_records" (
      "id" SERIAL PRIMARY KEY,
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "collection_id" INTEGER NOT NULL REFERENCES "site_collections"("id") ON DELETE CASCADE,
      "data_json" JSONB NOT NULL,
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW(),
      "updated_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "memory_turns" (
      "id" SERIAL PRIMARY KEY,
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "module_id" INTEGER REFERENCES "modules"("id") ON DELETE SET NULL,
      "ai_provider" TEXT NOT NULL DEFAULT 'gemini',
      "ai_model" TEXT NOT NULL DEFAULT 'gemini-4-hydrogen',
      "user_prompt" TEXT NOT NULL,
      "assistant_summary" TEXT NOT NULL,
      "state_diff_json" JSONB NOT NULL,
      "is_distilled" BOOLEAN NOT NULL DEFAULT false,
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "frozen_core_summaries" (
      "id" SERIAL PRIMARY KEY,
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "summary_text" TEXT NOT NULL,
      "source_turn_ids" JSONB NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'pending',
      "approved_by_uid" TEXT,
      "approved_at" TIMESTAMP,
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "site_memberships" (
      "id" SERIAL PRIMARY KEY,
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
      "email" TEXT NOT NULL,
      "display_name" TEXT NOT NULL DEFAULT '',
      "role" TEXT NOT NULL DEFAULT 'viewer',
      "customer_record_id" INTEGER,
      "can_publish" BOOLEAN NOT NULL DEFAULT false,
      "extra_module_slugs" JSONB NOT NULL DEFAULT '[]'::jsonb,
      "revoked_module_slugs" JSONB NOT NULL DEFAULT '[]'::jsonb,
      "active" BOOLEAN NOT NULL DEFAULT true,
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW(),
      "updated_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "team_invites" (
      "id" SERIAL PRIMARY KEY,
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "email" TEXT NOT NULL,
      "display_name" TEXT NOT NULL DEFAULT '',
      "role" TEXT NOT NULL DEFAULT 'designer',
      "customer_record_id" INTEGER,
      "can_publish" BOOLEAN NOT NULL DEFAULT false,
      "extra_module_slugs" JSONB NOT NULL DEFAULT '[]'::jsonb,
      "revoked_module_slugs" JSONB NOT NULL DEFAULT '[]'::jsonb,
      "active" BOOLEAN NOT NULL DEFAULT true,
      "invited_by_uid" TEXT NOT NULL DEFAULT '',
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW(),
      "updated_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "site_roles" (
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
    );`,

    `CREATE TABLE IF NOT EXISTS "app_jobs" (
      "id" TEXT PRIMARY KEY,
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "created_by_user_id" INTEGER REFERENCES "users"("id") ON DELETE SET NULL,
      "job_type" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'queued',
      "progress_percent" INTEGER NOT NULL DEFAULT 0,
      "progress_message" TEXT NOT NULL DEFAULT '',
      "payload_json" JSONB NOT NULL,
      "result_json" JSONB,
      "error_message" TEXT,
      "attempts" INTEGER NOT NULL DEFAULT 0,
      "max_attempts" INTEGER NOT NULL DEFAULT 3,
      "locked_until" TIMESTAMP,
      "heartbeat_at" TIMESTAMP,
      "run_after" TIMESTAMP NOT NULL DEFAULT NOW(),
      "actor_uid" TEXT NOT NULL DEFAULT 'system',
      "actor_email" TEXT NOT NULL DEFAULT 'system',
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW(),
      "updated_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "scheduled_job_runs" (
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "module_id" INTEGER NOT NULL REFERENCES "modules"("id") ON DELETE CASCADE,
      "job_rule_id" TEXT NOT NULL,
      "schedule_interval" TEXT NOT NULL,
      "last_scheduled_run_at" TIMESTAMP NOT NULL DEFAULT NOW(),
      "last_job_id" TEXT,
      PRIMARY KEY ("site_id", "module_id", "job_rule_id")
    );`,

    `CREATE TABLE IF NOT EXISTS "domain_routes" (
      "domain" TEXT PRIMARY KEY,
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "tenant_id" TEXT NOT NULL,
      "slug" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'pending_dns',
      "updated_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "audit_logs" (
      "id" TEXT PRIMARY KEY,
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "actor_uid" TEXT NOT NULL,
      "actor_email" TEXT NOT NULL,
      "tenant_id" TEXT,
      "tenant_name" TEXT,
      "action" TEXT NOT NULL,
      "target_type" TEXT NOT NULL,
      "target_id" TEXT NOT NULL,
      "before_summary" TEXT NOT NULL DEFAULT '{}',
      "after_summary" TEXT NOT NULL DEFAULT '{}',
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "site_assets" (
      "id" TEXT PRIMARY KEY,
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "uploaded_by_user_id" INTEGER REFERENCES "users"("id") ON DELETE SET NULL,
      "file_name" TEXT NOT NULL,
      "mime_type" TEXT NOT NULL,
      "size_bytes" INTEGER NOT NULL,
      "data_base64" TEXT NOT NULL,
      "storage_provider" TEXT NOT NULL DEFAULT 'postgres',
      "storage_key" TEXT,
      "external_url" TEXT,
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "ai_provider_keys" (
      "id" SERIAL PRIMARY KEY,
      "site_id" INTEGER REFERENCES "sites"("id") ON DELETE CASCADE,
      "owner_user_id" INTEGER REFERENCES "users"("id") ON DELETE CASCADE,
      "provider_slug" TEXT NOT NULL,
      "label" TEXT NOT NULL DEFAULT '',
      "encrypted_api_key" TEXT NOT NULL,
      "key_preview" TEXT NOT NULL,
      "base_url" TEXT NOT NULL DEFAULT '',
      "default_model" TEXT NOT NULL DEFAULT '',
      "is_default" BOOLEAN NOT NULL DEFAULT false,
      "active" BOOLEAN NOT NULL DEFAULT true,
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW(),
      "updated_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "stripe_webhook_events" (
      "event_id" TEXT PRIMARY KEY,
      "site_id" INTEGER REFERENCES "sites"("id") ON DELETE CASCADE,
      "event_type" TEXT NOT NULL,
      "processed_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

    `CREATE TABLE IF NOT EXISTS "module_snapshots" (
      "id" SERIAL PRIMARY KEY,
      "site_id" INTEGER NOT NULL REFERENCES "sites"("id") ON DELETE CASCADE,
      "module_id" INTEGER NOT NULL REFERENCES "modules"("id") ON DELETE CASCADE,
      "state_json" JSONB NOT NULL,
      "latest_meta_prompt" TEXT,
      "source" TEXT NOT NULL DEFAULT 'Manuell',
      "note" TEXT,
      "created_by_user_id" INTEGER REFERENCES "users"("id") ON DELETE SET NULL,
      "created_at" TIMESTAMP NOT NULL DEFAULT NOW()
    );`,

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

    // Core unique constraints matching schema.ts
    `CREATE UNIQUE INDEX IF NOT EXISTS "sites_slug_lower_uidx" ON "sites" (LOWER("slug"));`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "sites_domain_lower_uidx" ON "sites" (LOWER("domain")) WHERE "domain" IS NOT NULL AND "domain" <> '';`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "site_memberships_site_user_uidx" ON "site_memberships" ("site_id", "user_id");`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "idx_site_roles_site_slug" ON "site_roles" ("site_id", "slug");`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "website_revisions_site_record_version_uidx" ON "website_revisions" ("site_id", "website_record_id", "version");`,
  ];

  for (const stmt of statements) {
    await pool.query(stmt);
  }

  return { created: true, existingCount: existingSet.size };
}
