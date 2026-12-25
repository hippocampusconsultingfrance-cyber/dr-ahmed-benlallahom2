import { sql } from "drizzle-orm";
import {
  JOB_MAX_ATTEMPTS,
  type JobType,
} from "../../../shared/prospection/constants";
import { mutationRowCount } from "../../dbMutation";
import { raiseAlertQuery } from "./alerts";
import { rowsOf, type RobotDb } from "./client";

/**
 * La file de travail du robot (design § 6.1) :
 *  - `enqueueJob` dédoublonne par clé (import:<IMP>, read:<ETAB>:<aaaa-mm>,
 *    extract:<ETAB>:<empreinte>) ;
 *  - `claimJob` prend une tâche due en une instruction (FOR UPDATE SKIP
 *    LOCKED) : deux instances ne prennent jamais la même ;
 *  - `completeJob`, `releaseJob` (rendue sans compter de tentative),
 *    `failJob` avec un délai de min(1 h, 60 s × 2^(tentative-1)) ;
 *  - au bout de max_attempts, la tâche est mise en quarantaine avec l'alerte
 *    job_quarantined ;
 *  - `recoverStaleJobs` reprend les tâches prises depuis plus de 15 minutes
 *    (instance coupée) comme un échec.
 */

export const JOB_STALE_MINUTES = 15;
export const JOB_BACKOFF_BASE_SECONDS = 60;
export const JOB_BACKOFF_MAX_SECONDS = 3600;

export type JobPayload = Readonly<
  Record<string, string | number | boolean | null>
>;

export type ClaimedJob = {
  id: number;
  jobType: JobType;
  dedupeKey: string;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
};

/** Le délai avant la tentative suivante, en secondes. */
export function jobBackoffSeconds(attempts: number): number {
  return Math.min(
    JOB_BACKOFF_MAX_SECONDS,
    JOB_BACKOFF_BASE_SECONDS * 2 ** Math.max(0, attempts - 1)
  );
}

const ERROR_CODE = /^[a-z0-9_:.-]{1,80}$/;

export async function enqueueJob(
  db: RobotDb,
  job: {
    jobType: JobType;
    dedupeKey: string;
    payload?: JobPayload;
    scheduledFor?: Date;
  }
): Promise<{ enqueued: boolean }> {
  const payload = JSON.stringify(job.payload ?? {});
  if (payload.includes("@")) throw new Error("job_refused:address");
  const rows = rowsOf<{ id: number }>(
    await db.execute(sql`
      INSERT INTO prospection.prosp_jobs (job_type, dedupe_key, payload, max_attempts, scheduled_for)
      VALUES (${job.jobType}, ${job.dedupeKey}, ${payload}::jsonb, ${JOB_MAX_ATTEMPTS},
        coalesce(${job.scheduledFor?.toISOString() ?? null}::timestamptz, now()))
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING id`)
  );
  return { enqueued: rows.length === 1 };
}

type JobRow = {
  id: string | number;
  job_type: JobType;
  dedupe_key: string;
  payload: Record<string, unknown> | string;
  attempts: string | number;
  max_attempts: string | number;
};

function claimed(row: JobRow): ClaimedJob {
  return {
    id: Number(row.id),
    jobType: row.job_type,
    dedupeKey: row.dedupe_key,
    payload:
      typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
  };
}

/** Prend la plus ancienne tâche due (des types donnés) ; null s'il n'y en a pas. */
export async function claimJob(
  db: RobotDb,
  jobTypes: readonly JobType[]
): Promise<ClaimedJob | null> {
  if (jobTypes.length === 0) return null;
  const [row] = rowsOf<JobRow>(
    await db.execute(sql`
      UPDATE prospection.prosp_jobs
      SET status = 'running', claimed_at = now(), attempts = attempts + 1, finished_at = NULL
      WHERE status = 'pending' AND id = (
        SELECT id FROM prospection.prosp_jobs
        WHERE status = 'pending' AND scheduled_for <= now()
          AND job_type IN (${sql.join(
            jobTypes.map(type => sql`${type}`),
            sql`, `
          )})
        ORDER BY scheduled_for, id
        FOR UPDATE SKIP LOCKED
        LIMIT 1)
      RETURNING id, job_type, dedupe_key, payload, attempts, max_attempts`)
  );
  return row ? claimed(row) : null;
}

export async function completeJob(
  db: RobotDb,
  job: ClaimedJob
): Promise<boolean> {
  return (
    mutationRowCount(
      await db.execute(sql`
        UPDATE prospection.prosp_jobs
        SET status = 'done', finished_at = now(), last_error = NULL
        WHERE id = ${job.id} AND status = 'running'`)
    ) === 1
  );
}

/** Rendue à la file sans compter de tentative (fenêtre fermée, plafond atteint). */
export async function releaseJob(
  db: RobotDb,
  job: ClaimedJob,
  options: { delaySeconds?: number } = {}
): Promise<boolean> {
  return (
    mutationRowCount(
      await db.execute(sql`
        UPDATE prospection.prosp_jobs
        SET status = 'pending', attempts = greatest(attempts - 1, 0), claimed_at = NULL,
            scheduled_for = now() + make_interval(secs => ${options.delaySeconds ?? 0})
        WHERE id = ${job.id} AND status = 'running'`)
    ) === 1
  );
}

/** Un échec : nouvelle tentative plus tard, ou quarantaine avec alerte au bout de max_attempts. */
export async function failJob(
  db: RobotDb,
  job: ClaimedJob,
  errorCode: string
): Promise<"retry" | "quarantined" | "lost"> {
  const code = ERROR_CODE.test(errorCode) ? errorCode : "error";
  if (job.attempts >= job.maxAttempts) {
    const [result] = await db.batch([
      db.execute(sql`
        UPDATE prospection.prosp_jobs
        SET status = 'quarantined', finished_at = now(), claimed_at = NULL, last_error = ${code}
        WHERE id = ${job.id} AND status = 'running'`),
      raiseAlertQuery(db, {
        kind: "job_quarantined",
        dedupeKey: `job_quarantined:${job.id}`,
        entityRef: `job:${job.id}`,
        details: { job_type: job.jobType, attempts: job.attempts, error: code },
      }),
    ]);
    return mutationRowCount(result) === 1 ? "quarantined" : "lost";
  }
  return mutationRowCount(
    await db.execute(sql`
      UPDATE prospection.prosp_jobs
      SET status = 'pending', claimed_at = NULL, last_error = ${code},
          scheduled_for = now() + make_interval(secs => ${jobBackoffSeconds(job.attempts)})
      WHERE id = ${job.id} AND status = 'running'`)
  ) === 1
    ? "retry"
    : "lost";
}

/**
 * Les tâches restées « running » plus de 15 minutes (des types donnés, ou
 * toutes) : échec « stale », avec le même délai ou la quarantaine.
 */
export async function recoverStaleJobs(
  db: RobotDb,
  jobTypes?: readonly JobType[]
): Promise<{ retried: number; quarantined: number }> {
  if (jobTypes?.length === 0) return { retried: 0, quarantined: 0 };
  const stale = rowsOf<JobRow>(
    await db.execute(sql`
      SELECT id, job_type, dedupe_key, payload, attempts, max_attempts FROM prospection.prosp_jobs
      WHERE status = 'running' AND claimed_at < now() - make_interval(mins => ${JOB_STALE_MINUTES})
        ${
          jobTypes
            ? sql`AND job_type IN (${sql.join(
                jobTypes.map(type => sql`${type}`),
                sql`, `
              )})`
            : sql``
        }
      ORDER BY id`)
  );
  let retried = 0;
  let quarantined = 0;
  for (const row of stale) {
    const outcome = await failJob(db, claimed(row), "stale");
    if (outcome === "retry") retried += 1;
    if (outcome === "quarantined") quarantined += 1;
  }
  return { retried, quarantined };
}
