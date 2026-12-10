import type { AppContext } from "../appContext.js";
import { claimDueJobs, markJobDone, markJobFailed, resetStuckRunningJobs } from "./jobQueue.js";
import { onJobPermanentlyFailed, runJob } from "./jobHandlers.js";

export interface JobScheduler {
  /** Runs one polling pass. Returns how many jobs it handled. Exposed for tests and the simulator. */
  runOnce(): Promise<number>;
  wake(): void;
  stop(): Promise<void>;
}

const JOBS_PER_PASS = 5;

/** Polls the scheduled_jobs table. Each pass claims due jobs and runs them in parallel. */
export function createJobScheduler(app: AppContext, pollIntervalMilliseconds: number): JobScheduler {
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let currentPass: Promise<number> | null = null;
  let wakeRequested = false;

  async function processClaimedJobs(): Promise<number> {
    const jobs = await claimDueJobs(app.database, app.clock(), JOBS_PER_PASS);
    await Promise.allSettled(
      jobs.map(async (job) => {
        try {
          const note = await runJob(app, job);
          await markJobDone(app.database, job.id, note);
          app.logger.debug("Job finished", { jobId: job.id, jobType: job.jobType, note });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const state = await markJobFailed(app.database, job, message, app.clock());
          app.logger.warn("Job failed", { jobId: job.id, jobType: job.jobType, attempt: job.attempts, state, error: message });
          if (state === "failed") await onJobPermanentlyFailed(app, job, message);
        }
      }),
    );
    return jobs.length;
  }

  async function runOnce(): Promise<number> {
    if (currentPass) {
      wakeRequested = true;
      return currentPass;
    }
    currentPass = processClaimedJobs().finally(() => {
      currentPass = null;
    });
    return currentPass;
  }

  function scheduleNext(delay: number): void {
    if (stopped) return;
    timer = setTimeout(async () => {
      try {
        const handled = await runOnce();
        const again = wakeRequested || handled === JOBS_PER_PASS;
        wakeRequested = false;
        scheduleNext(again ? 0 : pollIntervalMilliseconds);
      } catch (error) {
        app.logger.error("Job scheduler pass failed", { error });
        scheduleNext(pollIntervalMilliseconds);
      }
    }, delay);
  }

  return {
    runOnce,
    wake() {
      if (stopped) return;
      if (currentPass) {
        wakeRequested = true;
        return;
      }
      if (timer) clearTimeout(timer);
      scheduleNext(0);
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (currentPass) await currentPass.catch(() => undefined);
    },
  };
}

/** Starts polling after recovering jobs a crash left half-done. */
export async function startJobScheduler(app: AppContext, pollIntervalMilliseconds: number): Promise<JobScheduler> {
  const recovered = await resetStuckRunningJobs(app.database, app.clock());
  if (recovered > 0) app.logger.warn("Recovered jobs interrupted by a restart", { recovered });
  const scheduler = createJobScheduler(app, pollIntervalMilliseconds);
  scheduler.wake();
  return scheduler;
}
