import { and, desc, eq, sql } from 'drizzle-orm';
import { createPool, db } from '../db/index.ts';
import { appJobs, type ModuleJobRule } from '../db/schema.ts';
import { writeAuditLog } from './rbac.ts';
import { redactSecretPatterns } from './security.ts';

export interface JobExecutionContext {
  jobId: string;
  siteId: number;
  userId: number;
  userUid: string;
  userEmail: string;
  payload: Record<string, unknown>;
  updateProgress: (percent: number, message: string) => Promise<void>;
  heartbeat: () => Promise<void>;
}

export type JobHandler = (
  ctx: JobExecutionContext
) => Promise<Record<string, unknown>>;

const handlerRegistry = new Map<string, JobHandler>();
const DEFAULT_MAX_ATTEMPTS = 3;
const JOB_LEASE_DURATION_MINUTES = 5;
const LEASE_RECOVERY_INTERVAL_MS = 60_000;
const SCHEDULER_ACTOR = 'system:scheduler';

function computeRetryBackoffSeconds(attemptNumber: number): number {
  if (attemptNumber <= 1) return 30;
  if (attemptNumber === 2) return 120;
  return 300;
}

let jobBootstrapReady = false;
let jobBootstrapPromise: Promise<void> | null = null;
let workerActive = false;
let workerPollTimer: ReturnType<typeof setInterval> | null = null;
let leaseRecoveryTimer: ReturnType<typeof setInterval> | null = null;
let schedulerTickTimer: ReturnType<typeof setInterval> | null = null;
let schedulerRunning = false;

export function registerJobHandler(jobType: string, handler: JobHandler) {
  handlerRegistry.set(jobType, handler);
}

export function hasJobHandler(jobType: string): boolean {
  return handlerRegistry.has(jobType);
}

export function listRegisteredJobTypes(): string[] {
  return Array.from(handlerRegistry.keys());
}

/**
 * Idempotent PostgreSQL bootstrap for durable job retries, actor persistence,
 * and distributed cron-scheduler locks. Runs with await before app.listen
 * and acts as a self-healing fallback.
 */
export async function ensureJobQueueBootstrap(): Promise<void> {
  if (jobBootstrapReady) return;
  if (jobBootstrapPromise) return jobBootstrapPromise;

  jobBootstrapPromise = (async () => {
    const pool = createPool();
    const colRes = await pool.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'app_jobs'`
    );
    const existingCols = new Set(colRes.rows.map((r) => r.column_name));
    const appJobCols: Array<[string, string]> = [
      ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
      ['max_attempts', 'INTEGER NOT NULL DEFAULT 3'],
      ['locked_until', 'TIMESTAMP'],
      ['heartbeat_at', 'TIMESTAMP'],
      ['run_after', 'TIMESTAMP NOT NULL DEFAULT NOW()'],
      ['actor_uid', `TEXT NOT NULL DEFAULT 'system'`],
      ['actor_email', `TEXT NOT NULL DEFAULT 'system'`],
    ];
    for (const [colName, colDef] of appJobCols) {
      if (!existingCols.has(colName)) {
        await pool.query(
          `ALTER TABLE app_jobs ADD COLUMN IF NOT EXISTS "${colName}" ${colDef}`
        );
      }
    }

    const tblRes = await pool.query(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'scheduled_job_runs' LIMIT 1`
    );
    if (tblRes.rows.length === 0) {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS scheduled_job_runs (
          site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
          module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
          job_rule_id TEXT NOT NULL,
          schedule_interval TEXT NOT NULL,
          last_scheduled_run_at TIMESTAMP NOT NULL DEFAULT NOW(),
          last_job_id TEXT,
          PRIMARY KEY (site_id, module_id, job_rule_id)
        )
      `);
    }

    const idxRes = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename IN ('scheduled_job_runs', 'app_jobs')`
    );
    const existingIdx = new Set(idxRes.rows.map((r) => r.indexname));
    if (!existingIdx.has('idx_scheduled_job_runs_last_run')) {
      await pool.query(
        `CREATE INDEX IF NOT EXISTS idx_scheduled_job_runs_last_run ON scheduled_job_runs (last_scheduled_run_at DESC)`
      );
    }
    if (!existingIdx.has('idx_app_jobs_status_created_asc')) {
      await pool.query(
        `CREATE INDEX IF NOT EXISTS idx_app_jobs_status_created_asc ON app_jobs (status, created_at ASC)`
      );
    }
    if (!existingIdx.has('idx_app_jobs_status_run_after_created')) {
      await pool.query(
        `CREATE INDEX IF NOT EXISTS idx_app_jobs_status_run_after_created ON app_jobs (status, run_after ASC, created_at ASC)`
      );
    }
    if (!existingIdx.has('idx_app_jobs_status_locked_until')) {
      await pool.query(
        `CREATE INDEX IF NOT EXISTS idx_app_jobs_status_locked_until ON app_jobs (status, locked_until ASC)`
      );
    }
    jobBootstrapReady = true;
  })().finally(() => {
    jobBootstrapPromise = null;
  });

  return jobBootstrapPromise;
}

async function safeWriteJobAudit(input: {
  siteId: number;
  actorUid: string;
  actorEmail: string;
  tenantName?: string | null;
  action: string;
  jobId: string;
  beforeSummary?: unknown;
  afterSummary?: unknown;
}) {
  try {
    await writeAuditLog({
      siteId: input.siteId,
      actorUid: input.actorUid,
      actorEmail: input.actorEmail,
      tenantName: input.tenantName ?? null,
      action: input.action,
      targetType: 'appJob',
      targetId: input.jobId,
      beforeSummary: input.beforeSummary,
      afterSummary: input.afterSummary,
    });
  } catch (err) {
    console.error(`Audit log write failed for job ${input.jobId}:`, err);
  }
}

interface ClaimedJobRow {
  id: string;
  site_id: number;
  created_by_user_id: number | null;
  job_type: string;
  status: string;
  progress_percent: number;
  progress_message: string;
  payload_json: Record<string, unknown> | null;
  attempts: number;
  max_attempts: number;
  actor_uid: string | null;
  actor_email: string | null;
}

/**
 * Atomically claims the next due queued job using PostgreSQL FOR UPDATE SKIP LOCKED
 * and grants a renewable 5-minute execution lease (`locked_until`, `heartbeat_at`).
 * Safe across multiple concurrent server instances.
 */
async function claimNextQueuedJob(): Promise<ClaimedJobRow | null> {
  await ensureJobQueueBootstrap();
  const pool = createPool();
  const res = await pool.query<ClaimedJobRow>(
    `
    WITH next_job AS (
      SELECT id
      FROM app_jobs
      WHERE status = 'queued'
        AND (run_after IS NULL OR run_after <= NOW())
      ORDER BY COALESCE(run_after, created_at) ASC, created_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE app_jobs j
    SET
      status = 'running',
      attempts = COALESCE(j.attempts, 0) + 1,
      progress_percent = GREATEST(COALESCE(j.progress_percent, 0), 10),
      locked_until = NOW() + ($1::int * INTERVAL '1 minute'),
      heartbeat_at = NOW(),
      updated_at = NOW()
    FROM next_job
    WHERE j.id = next_job.id
    RETURNING
      j.id,
      j.site_id,
      j.created_by_user_id,
      j.job_type,
      j.status,
      j.progress_percent,
      j.progress_message,
      j.payload_json,
      j.attempts,
      j.max_attempts,
      j.actor_uid,
      j.actor_email
  `,
    [JOB_LEASE_DURATION_MINUTES]
  );
  return res.rows[0] ?? null;
}

async function executeClaimedJob(job: ClaimedJobRow): Promise<void> {
  const payload =
    job.payload_json && typeof job.payload_json === 'object'
      ? job.payload_json
      : {};
  const actorUid = String(job.actor_uid || 'system');
  const actorEmail = String(job.actor_email || 'system');
  const collectionTag =
    typeof payload?.collection === 'string' && payload.collection.trim()
      ? payload.collection.trim()
      : job.job_type;

  const leaseFence = and(
    eq(appJobs.id, job.id),
    eq(appJobs.status, 'running'),
    eq(appJobs.attempts, job.attempts)
  );

  const handler = handlerRegistry.get(job.job_type);
  if (!handler) {
    const errMsg = `Unbekannter Job-Typ: ${job.job_type}`;
    const updated = await db
      .update(appJobs)
      .set({
        status: 'failed',
        progressPercent: 100,
        progressMessage: 'Fehlgeschlagen',
        errorMessage: errMsg,
        lockedUntil: null,
        heartbeatAt: sql`NOW()`,
        updatedAt: sql`NOW()`,
      })
      .where(leaseFence)
      .returning({ id: appJobs.id });

    if (updated.length > 0) {
      await safeWriteJobAudit({
        siteId: job.site_id,
        actorUid,
        actorEmail,
        tenantName: collectionTag,
        action: 'job.failed',
        jobId: job.id,
        beforeSummary: { status: 'running', attempts: job.attempts },
        afterSummary: { jobType: job.job_type, status: 'failed', errorMessage: errMsg },
      });
    }
    return;
  }

  let loggedRunning = false;

  const heartbeat = async () => {
    await db
      .update(appJobs)
      .set({
        lockedUntil: sql`NOW() + (${JOB_LEASE_DURATION_MINUTES}::int * INTERVAL '1 minute')`,
        heartbeatAt: sql`NOW()`,
        updatedAt: sql`NOW()`,
      })
      .where(leaseFence);
  };

  const updateProgress = async (percent: number, message: string) => {
    const clamped = Math.max(0, Math.min(99, Math.round(percent)));
    const safeMsg = redactSecretPatterns(String(message || '')).slice(0, 400);
    await db
      .update(appJobs)
      .set({
        status: 'running',
        progressPercent: clamped,
        progressMessage: safeMsg,
        lockedUntil: sql`NOW() + (${JOB_LEASE_DURATION_MINUTES}::int * INTERVAL '1 minute')`,
        heartbeatAt: sql`NOW()`,
        updatedAt: sql`NOW()`,
      })
      .where(leaseFence);

    if (!loggedRunning) {
      loggedRunning = true;
      await safeWriteJobAudit({
        siteId: job.site_id,
        actorUid,
        actorEmail,
        tenantName: collectionTag,
        action: 'job.running',
        jobId: job.id,
        beforeSummary: { status: 'queued' },
        afterSummary: {
          jobType: job.job_type,
          status: 'running',
          attempt: job.attempts,
          message: safeMsg,
        },
      });
    }
  };

  try {
    await updateProgress(10, job.progress_message || 'Job läuft...');
    const result = await handler({
      jobId: job.id,
      siteId: job.site_id,
      userId: job.created_by_user_id ?? 0,
      userUid: actorUid,
      userEmail: actorEmail,
      payload,
      updateProgress,
      heartbeat,
    });

    const completedRows = await db
      .update(appJobs)
      .set({
        status: 'completed',
        progressPercent: 100,
        progressMessage: 'Abgeschlossen',
        resultJson: result,
        errorMessage: null,
        lockedUntil: null,
        heartbeatAt: sql`NOW()`,
        updatedAt: sql`NOW()`,
      })
      .where(leaseFence)
      .returning({ id: appJobs.id });

    if (completedRows.length > 0) {
      await safeWriteJobAudit({
        siteId: job.site_id,
        actorUid,
        actorEmail,
        tenantName: collectionTag,
        action: 'job.completed',
        jobId: job.id,
        beforeSummary: { status: 'running', attempt: job.attempts },
        afterSummary: {
          jobType: job.job_type,
          status: 'completed',
          attempt: job.attempts,
          result,
        },
      });
    }
  } catch (err: any) {
    const safeErrorMsg = redactSecretPatterns(
      String(err?.message || 'Hintergrund-Job fehlgeschlagen.')
    ).slice(0, 500);
    const maxAttempts = Math.max(
      1,
      Number(job.max_attempts) || DEFAULT_MAX_ATTEMPTS
    );
    const currentAttempts = Math.max(1, Number(job.attempts) || 1);

    if (currentAttempts < maxAttempts) {
      const backoffSeconds = computeRetryBackoffSeconds(currentAttempts);
      const retryMsg = `Fehler bei Versuch ${currentAttempts}/${maxAttempts} – erneuter Versuch in ${backoffSeconds}s...`;
      console.warn(
        `Background job ${job.id} (${job.job_type}) attempt ${currentAttempts}/${maxAttempts} failed; retrying in ${backoffSeconds}s:`,
        safeErrorMsg
      );

      const retriedRows = await db
        .update(appJobs)
        .set({
          status: 'queued',
          progressPercent: 5,
          progressMessage: retryMsg,
          errorMessage: safeErrorMsg,
          lockedUntil: null,
          heartbeatAt: sql`NOW()`,
          runAfter: sql`NOW() + (${backoffSeconds}::int * INTERVAL '1 second')`,
          updatedAt: sql`NOW()`,
        })
        .where(leaseFence)
        .returning({ id: appJobs.id });

      if (retriedRows.length > 0) {
        await safeWriteJobAudit({
          siteId: job.site_id,
          actorUid,
          actorEmail,
          tenantName: collectionTag,
          action: 'job.retry_scheduled',
          jobId: job.id,
          beforeSummary: { status: 'running', attempt: currentAttempts },
          afterSummary: {
            jobType: job.job_type,
            status: 'queued',
            attempt: currentAttempts,
            maxAttempts,
            backoffSeconds,
            errorMessage: safeErrorMsg,
          },
        });
      }
      return;
    }

    console.error(
      `Background job ${job.id} (${job.job_type}) failed permanently after ${currentAttempts}/${maxAttempts} attempts:`,
      safeErrorMsg
    );

    const failedRows = await db
      .update(appJobs)
      .set({
        status: 'failed',
        progressPercent: 100,
        progressMessage: 'Fehlgeschlagen',
        errorMessage: safeErrorMsg,
        lockedUntil: null,
        heartbeatAt: sql`NOW()`,
        updatedAt: sql`NOW()`,
      })
      .where(leaseFence)
      .returning({ id: appJobs.id });

    if (failedRows.length > 0) {
      await safeWriteJobAudit({
        siteId: job.site_id,
        actorUid,
        actorEmail,
        tenantName: collectionTag,
        action: 'job.failed',
        jobId: job.id,
        beforeSummary: { status: 'running', attempt: currentAttempts },
        afterSummary: {
          jobType: job.job_type,
          status: 'failed',
          attempt: currentAttempts,
          maxAttempts,
          errorMessage: safeErrorMsg,
        },
      });
    }
  }
}

/**
 * Drains due queued jobs sequentially via atomic PostgreSQL row locks.
 */
export async function drainQueuedJobs(): Promise<number> {
  if (workerActive) return 0;
  workerActive = true;
  let processed = 0;

  try {
    while (true) {
      const nextJob = await claimNextQueuedJob();
      if (!nextJob) break;
      await executeClaimedJob(nextJob);
      processed += 1;
    }
  } catch (err: any) {
    console.error(
      'Job queue worker cycle error:',
      redactSecretPatterns(err?.message || String(err))
    );
  } finally {
    workerActive = false;
  }

  return processed;
}

/**
 * Safe lease-based recovery for multi-instance deployments:
 * - ONLY touches "running" jobs whose lease is missing (legacy) or expired (`locked_until < NOW()`),
 *   so active running jobs on healthy instances are NEVER hijacked.
 * - Requeues jobs with `attempts < max_attempts` (with short backoff for expired leases).
 * - Marks jobs that exhausted `max_attempts` as "failed".
 */
export async function recoverExpiredJobLeases(): Promise<{
  requeued: number;
  exhausted: number;
}> {
  await ensureJobQueueBootstrap();
  const pool = createPool();

  const requeuedRes = await pool.query<{ id: string; site_id: number; job_type: string }>(`
    UPDATE app_jobs
    SET
      status = 'queued',
      locked_until = NULL,
      run_after = CASE
        WHEN locked_until IS NULL THEN NOW()
        ELSE NOW() + INTERVAL '30 seconds'
      END,
      progress_percent = 5,
      progress_message = 'Job-Lease abgelaufen – wird erneut eingereiht...',
      updated_at = NOW()
    WHERE status = 'running'
      AND (locked_until IS NULL OR locked_until < NOW())
      AND COALESCE(attempts, 0) < COALESCE(max_attempts, 3)
    RETURNING id, site_id, job_type
  `);

  const exhaustedRes = await pool.query<{ id: string; site_id: number; job_type: string }>(`
    UPDATE app_jobs
    SET
      status = 'failed',
      locked_until = NULL,
      progress_percent = 100,
      progress_message = 'Retry-Limit nach abgelaufenem Lease erreicht',
      error_message = 'Unterbrochener Job hat das maximale Retry-Limit erreicht (Lease abgelaufen).',
      updated_at = NOW()
    WHERE status = 'running'
      AND (locked_until IS NULL OR locked_until < NOW())
      AND COALESCE(attempts, 0) >= COALESCE(max_attempts, 3)
    RETURNING id, site_id, job_type
  `);

  for (const row of exhaustedRes.rows) {
    await safeWriteJobAudit({
      siteId: row.site_id,
      actorUid: SCHEDULER_ACTOR,
      actorEmail: SCHEDULER_ACTOR,
      tenantName: row.job_type,
      action: 'job.failed',
      jobId: row.id,
      beforeSummary: { status: 'running' },
      afterSummary: {
        status: 'failed',
        reason: 'max_attempts_exhausted_after_lease_expiry',
      },
    });
  }

  return {
    requeued: requeuedRes.rowCount ?? 0,
    exhausted: exhaustedRes.rowCount ?? 0,
  };
}

/**
 * Backward-compatible alias delegating to lease-safe recovery.
 */
export async function recoverInterruptedJobs(): Promise<{
  requeued: number;
  exhausted: number;
}> {
  return recoverExpiredJobLeases();
}

export async function enqueueAppJob(input: {
  siteId: number;
  userId: number | null;
  userUid: string;
  userEmail: string;
  jobType: string;
  initialMessage: string;
  payload: Record<string, unknown>;
  maxAttempts?: number;
}) {
  await ensureJobQueueBootstrap();
  const handler = handlerRegistry.get(input.jobType);
  if (!handler) {
    throw new Error(`Unbekannter Job-Typ: ${input.jobType}`);
  }

  const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const collectionTag =
    typeof input.payload?.collection === 'string' && input.payload.collection.trim()
      ? input.payload.collection.trim()
      : input.jobType;
  const maxAttempts = Math.min(
    10,
    Math.max(1, Math.floor(input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS))
  );

  const pool = createPool();
  await pool.query(
    `INSERT INTO app_jobs (
       id, site_id, created_by_user_id, job_type, status,
       progress_percent, progress_message, payload_json,
       result_json, error_message, attempts, max_attempts,
       locked_until, heartbeat_at, run_after,
       actor_uid, actor_email, created_at, updated_at
     )
     VALUES ($1, $2, $3, $4, 'queued', 5, $5, $6::jsonb, NULL, NULL, 0, $7, NULL, NULL, NOW(), $8, $9, NOW(), NOW())`,
    [
      jobId,
      input.siteId,
      input.userId && input.userId > 0 ? input.userId : null,
      input.jobType,
      redactSecretPatterns(input.initialMessage).slice(0, 400),
      JSON.stringify(input.payload ?? {}),
      maxAttempts,
      input.userUid,
      input.userEmail,
    ]
  );

  const [created] = await db
    .select()
    .from(appJobs)
    .where(eq(appJobs.id, jobId));

  await safeWriteJobAudit({
    siteId: input.siteId,
    actorUid: input.userUid,
    actorEmail: input.userEmail,
    tenantName: collectionTag,
    action: 'job.queued',
    jobId,
    beforeSummary: {},
    afterSummary: {
      jobType: input.jobType,
      status: 'queued',
      payload: input.payload,
    },
  });

  // Trigger durable worker immediately (claims row atomically via FOR UPDATE SKIP LOCKED)
  setImmediate(() => {
    void drainQueuedJobs();
  });

  return created;
}

/**
 * Evaluates all module job rules with schedule "hourly" | "daily".
 * Uses an atomic PostgreSQL upsert + interval guard on scheduled_job_runs
 * so parallel server instances never enqueue duplicate runs within the same interval.
 */
export async function runScheduledJobsTick(): Promise<{
  checkedRules: number;
  enqueuedCount: number;
}> {
  if (schedulerRunning) {
    return { checkedRules: 0, enqueuedCount: 0 };
  }
  schedulerRunning = true;

  let checkedRules = 0;
  let enqueuedCount = 0;

  try {
    await ensureJobQueueBootstrap();
    const pool = createPool();

    const modRows = await pool.query<{
      module_id: number;
      site_id: number;
      owner_id: number;
      state_json: {
        boundCollection?: string;
        jobs?: ModuleJobRule[];
      } | null;
    }>(`
      SELECT
        m.id AS module_id,
        m.site_id,
        s.owner_id,
        m.state_json
      FROM modules m
      INNER JOIN sites s ON s.id = m.site_id
      WHERE m.state_json IS NOT NULL
        AND jsonb_typeof(m.state_json -> 'jobs') = 'array'
        AND jsonb_array_length(m.state_json -> 'jobs') > 0
    `);

    for (const row of modRows.rows) {
      const jobs = Array.isArray(row.state_json?.jobs) ? row.state_json!.jobs! : [];
      for (const rule of jobs) {
        if (!rule || typeof rule !== 'object') continue;
        const schedule = rule.schedule;
        if (schedule !== 'hourly' && schedule !== 'daily') continue;
        if (
          typeof rule.id !== 'string' ||
          !rule.id.trim() ||
          typeof rule.jobType !== 'string' ||
          !hasJobHandler(rule.jobType)
        ) {
          continue;
        }
        const safeRuleId = rule.id.trim().slice(0, 120);

        checkedRules += 1;
        const intervalSql = schedule === 'hourly' ? '1 hour' : '24 hours';

        // Atomic DB lock: only inserts or updates if last_scheduled_run_at is older than the interval
        const lockRes = await pool.query<{ site_id: number }>(
          `INSERT INTO scheduled_job_runs (
             site_id, module_id, job_rule_id, schedule_interval, last_scheduled_run_at
           )
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (site_id, module_id, job_rule_id)
           DO UPDATE SET
             schedule_interval = EXCLUDED.schedule_interval,
             last_scheduled_run_at = NOW()
           WHERE scheduled_job_runs.last_scheduled_run_at <= NOW() - ($5::interval)
           RETURNING site_id`,
          [row.site_id, row.module_id, safeRuleId, schedule, intervalSql]
        );

        if ((lockRes.rowCount ?? 0) === 0) {
          continue;
        }

        const { siteId: _ignoredSiteId, ...safeRuleFields } = rule as unknown as Record<string, unknown>;
        const payload: Record<string, unknown> = {
          ...safeRuleFields,
          moduleId: row.module_id,
          jobRuleId: safeRuleId,
          scheduledInterval: schedule,
          triggeredBy: SCHEDULER_ACTOR,
        };
        if (!payload.collection && row.state_json?.boundCollection) {
          payload.collection = row.state_json.boundCollection;
        }

        try {
          const created = await enqueueAppJob({
            siteId: row.site_id,
            userId: row.owner_id,
            userUid: SCHEDULER_ACTOR,
            userEmail: SCHEDULER_ACTOR,
            jobType: rule.jobType,
            initialMessage: `Geplanter Job (${schedule}): ${rule.label || rule.id}`,
            payload,
          });

          await pool.query(
            `UPDATE scheduled_job_runs
             SET last_job_id = $1
             WHERE site_id = $2 AND module_id = $3 AND job_rule_id = $4`,
            [created.id, row.site_id, row.module_id, safeRuleId]
          );

          enqueuedCount += 1;
        } catch (enqueueErr: any) {
          try {
            await pool.query(
              `DELETE FROM scheduled_job_runs
               WHERE site_id = $1 AND module_id = $2 AND job_rule_id = $3 AND last_job_id IS NULL`,
              [row.site_id, row.module_id, safeRuleId]
            );
            await pool.query(
              `UPDATE scheduled_job_runs
               SET last_scheduled_run_at = NOW() - ($4::interval) - INTERVAL '1 second'
               WHERE site_id = $1 AND module_id = $2 AND job_rule_id = $3`,
              [row.site_id, row.module_id, safeRuleId, intervalSql]
            );
          } catch {
            // Best-effort lock rollback
          }
          console.error(
            `Scheduled job enqueue failed (site ${row.site_id}, rule ${safeRuleId}):`,
            redactSecretPatterns(enqueueErr?.message || String(enqueueErr))
          );
        }
      }
    }
  } catch (err: any) {
    console.error(
      'Scheduled job ticker error:',
      redactSecretPatterns(err?.message || String(err))
    );
  } finally {
    schedulerRunning = false;
  }

  return { checkedRules, enqueuedCount };
}

export function isJobSchedulerEnabled(): boolean {
  const raw = String(process.env.ENABLE_JOB_SCHEDULER ?? 'true')
    .trim()
    .toLowerCase();
  return raw !== 'false' && raw !== '0' && raw !== 'off';
}

/**
 * Initializes durable job queue recovery, background worker polling, and optional
 * cron scheduler ticker. Call after built-in job handlers are registered.
 */
export async function startJobQueueAndScheduler(): Promise<{
  requeued: number;
  exhausted: number;
  schedulerEnabled: boolean;
}> {
  await ensureJobQueueBootstrap();
  const recovery = await recoverExpiredJobLeases();

  // Start draining any recovered or already-queued jobs immediately
  setImmediate(() => {
    void drainQueuedJobs();
  });

  if (!workerPollTimer) {
    workerPollTimer = setInterval(() => {
      void drainQueuedJobs();
    }, 15_000);
    if (typeof workerPollTimer.unref === 'function') {
      workerPollTimer.unref();
    }
  }

  if (!leaseRecoveryTimer) {
    leaseRecoveryTimer = setInterval(() => {
      void recoverExpiredJobLeases()
        .then((res) => {
          if (res.requeued > 0) {
            void drainQueuedJobs();
          }
        })
        .catch((err) => {
          console.error(
            'Periodic job lease recovery error:',
            redactSecretPatterns(err?.message || String(err))
          );
        });
    }, LEASE_RECOVERY_INTERVAL_MS);
    if (typeof leaseRecoveryTimer.unref === 'function') {
      leaseRecoveryTimer.unref();
    }
  }

  const schedulerEnabled = isJobSchedulerEnabled();
  if (schedulerEnabled && !schedulerTickTimer) {
    const bootTimer = setTimeout(() => {
      void runScheduledJobsTick();
    }, 10_000);
    if (typeof bootTimer.unref === 'function') {
      bootTimer.unref();
    }

    schedulerTickTimer = setInterval(() => {
      void runScheduledJobsTick();
    }, 5 * 60 * 1000);
    if (typeof schedulerTickTimer.unref === 'function') {
      schedulerTickTimer.unref();
    }
  }

  return {
    ...recovery,
    schedulerEnabled,
  };
}

export function stopJobQueueAndScheduler(): void {
  if (workerPollTimer) {
    clearInterval(workerPollTimer);
    workerPollTimer = null;
  }
  if (leaseRecoveryTimer) {
    clearInterval(leaseRecoveryTimer);
    leaseRecoveryTimer = null;
  }
  if (schedulerTickTimer) {
    clearInterval(schedulerTickTimer);
    schedulerTickTimer = null;
  }
}

export async function getJobForSite(siteId: number, jobId: string) {
  const [job] = await db
    .select()
    .from(appJobs)
    .where(and(eq(appJobs.id, jobId), eq(appJobs.siteId, siteId)));
  return job ?? null;
}

export async function listJobsForSite(siteId: number, limit = 25) {
  return db
    .select()
    .from(appJobs)
    .where(eq(appJobs.siteId, siteId))
    .orderBy(desc(appJobs.createdAt))
    .limit(limit);
}
