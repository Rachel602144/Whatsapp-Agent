import type { DatabaseExecutor } from "../db/database.js";
import { queryOneRow } from "../db/database.js";

export type JobType = "agent_reply" | "follow_up" | "hold_expiry" | "check_in_reminder" | "visit_reminder";

export interface ScheduledJob {
  id: number;
  jobType: JobType;
  contactId: number | null;
  referenceId: number | null;
  runAt: Date;
  payload: Record<string, unknown>;
  status: "pending" | "running" | "done" | "failed" | "cancelled";
  attempts: number;
  lastError: string | null;
  createdAt: Date;
}

interface ScheduledJobRow {
  id: number;
  job_type: JobType;
  contact_id: number | null;
  reference_id: number | null;
  run_at: Date;
  payload: Record<string, unknown>;
  status: ScheduledJob["status"];
  attempts: number;
  last_error: string | null;
  created_at: Date;
}

function mapJobRow(row: ScheduledJobRow): ScheduledJob {
  return {
    id: row.id,
    jobType: row.job_type,
    contactId: row.contact_id,
    referenceId: row.reference_id,
    runAt: row.run_at,
    payload: row.payload ?? {},
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

export async function enqueueJob(
  database: DatabaseExecutor,
  input: { jobType: Exclude<JobType, "agent_reply">; contactId: number | null; referenceId?: number | null; runAt: Date; payload?: Record<string, unknown> },
): Promise<ScheduledJob> {
  const row = await queryOneRow<ScheduledJobRow>(
    database,
    `insert into scheduled_jobs (job_type, contact_id, reference_id, run_at, payload)
     values ($1, $2, $3, $4, $5) returning *`,
    [input.jobType, input.contactId, input.referenceId ?? null, input.runAt, JSON.stringify(input.payload ?? {})],
  );
  return mapJobRow(row);
}

/**
 * Schedules (or pushes back) the bot's reply to a guest. There is at most one pending reply job
 * per guest, so a burst of messages gets one answer once the guest pauses.
 */
export async function scheduleAgentReply(database: DatabaseExecutor, contactId: number, runAt: Date): Promise<void> {
  await database.query(
    `insert into scheduled_jobs (job_type, contact_id, run_at)
     values ('agent_reply', $1, $2)
     on conflict (contact_id) where job_type = 'agent_reply' and status = 'pending'
     do update set run_at = excluded.run_at, updated_at = now()`,
    [contactId, runAt],
  );
}

export async function cancelPendingJobs(
  database: DatabaseExecutor,
  filter: { jobType: JobType; contactId?: number; referenceId?: number },
): Promise<number> {
  const result = await database.query(
    `update scheduled_jobs set status = 'cancelled', updated_at = now()
     where status = 'pending' and job_type = $1
       and ($2::integer is null or contact_id = $2)
       and ($3::integer is null or reference_id = $3)`,
    [filter.jobType, filter.contactId ?? null, filter.referenceId ?? null],
  );
  return result.rowCount ?? 0;
}

/**
 * Claims due jobs. SKIP LOCKED makes this safe even if two server processes poll at once.
 * A guest's next reply job waits while their previous one is still running. Otherwise a second
 * message sent mid-reply would start a parallel run, and the guest would get two answers.
 */
export async function claimDueJobs(database: DatabaseExecutor, now: Date, limit: number): Promise<ScheduledJob[]> {
  const result = await database.query<ScheduledJobRow>(
    `update scheduled_jobs set status = 'running', attempts = attempts + 1, updated_at = now()
     where id in (
       select candidate.id from scheduled_jobs candidate
       where candidate.status = 'pending' and candidate.run_at <= $1
         and not (
           candidate.job_type in ('agent_reply', 'follow_up')
           and exists (
             select 1 from scheduled_jobs running_job
             where running_job.status = 'running'
               and running_job.job_type in ('agent_reply', 'follow_up')
               and running_job.contact_id = candidate.contact_id
           )
         )
       order by candidate.run_at, candidate.id
       limit $2
       for update skip locked
     )
     returning *`,
    [now, limit],
  );
  return result.rows.map(mapJobRow).sort((first, second) => first.runAt.getTime() - second.runAt.getTime());
}

export async function markJobDone(database: DatabaseExecutor, jobId: number, note?: string): Promise<void> {
  await database.query("update scheduled_jobs set status = 'done', last_error = $2, updated_at = now() where id = $1", [jobId, note ?? null]);
}

export const MAXIMUM_JOB_ATTEMPTS = 3;

/** Retries with exponential backoff (30s, 60s, ...) until the attempt limit, then gives up. */
export async function markJobFailed(database: DatabaseExecutor, job: ScheduledJob, errorMessage: string, now: Date): Promise<"retrying" | "failed"> {
  if (job.attempts < MAXIMUM_JOB_ATTEMPTS) {
    const retryAt = new Date(now.getTime() + 30_000 * 2 ** (job.attempts - 1));
    await database.query(
      "update scheduled_jobs set status = 'pending', run_at = $2, last_error = $3, updated_at = now() where id = $1",
      [job.id, retryAt, errorMessage.slice(0, 2000)],
    );
    return "retrying";
  }
  await database.query("update scheduled_jobs set status = 'failed', last_error = $2, updated_at = now() where id = $1", [
    job.id,
    errorMessage.slice(0, 2000),
  ]);
  return "failed";
}

/**
 * After a crash, jobs left "running" go back to "pending" so they run again.
 * A job that crashed after sending a message may send it twice. That is the trade-off for never losing a job.
 */
export async function resetStuckRunningJobs(database: DatabaseExecutor, now: Date): Promise<number> {
  // Reply jobs are re-created (one per guest) instead of reset, because only one may be pending per guest.
  const stuckReplies = await database.query<{ contact_id: number }>(
    `update scheduled_jobs set status = 'cancelled', last_error = 'Interrupted by a restart', updated_at = now()
     where status = 'running' and job_type = 'agent_reply'
     returning contact_id`,
  );
  const contactIds = [...new Set(stuckReplies.rows.map((row) => row.contact_id))];
  for (const contactId of contactIds) {
    await scheduleAgentReply(database, contactId, now);
  }
  const otherJobs = await database.query(
    "update scheduled_jobs set status = 'pending', updated_at = now() where status = 'running' and job_type <> 'agent_reply'",
  );
  return contactIds.length + (otherJobs.rowCount ?? 0);
}

export async function runPendingJobsNow(database: DatabaseExecutor, now: Date, contactId: number | null): Promise<number> {
  const result = await database.query(
    `update scheduled_jobs set run_at = $1, updated_at = now()
     where status = 'pending' and run_at > $1 and ($2::integer is null or contact_id = $2)`,
    [now, contactId],
  );
  return result.rowCount ?? 0;
}
