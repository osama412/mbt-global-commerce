import type { OpsRepository } from "../db/repositories.js";
import type { EmergencyStop } from "../core/ops.js";

export type Schedule = { everyMinutes: number } | { dailyAtUtc: string };

export interface JobSpec {
  name: string;
  /** Shown in the dashboard. */
  label: string;
  schedule: Schedule;
  /** Uses Claude (and therefore the AI budget). */
  usesAi: boolean;
  /** False skips the job silently, e.g. when an integration is not configured. */
  enabled?: () => boolean;
  /** Does the work and returns a one-line summary for the activity log. */
  run: () => Promise<string>;
  /**
   * What running the job twice could do. Only "none" (reads, or writes this app's own records idempotently) and
   * "email" (an owner email) may ever be retried automatically. "spend" (Claude or other paid calls) and
   * "marketplace" (anything that could change listings, orders or money) never are. Defaults to "spend".
   */
  sideEffects?: "none" | "email" | "spend" | "marketplace";
  /** Automatic retries of a failed or interrupted run, within the same slot. Off unless set. */
  retry?: { maxAttempts: number; afterMinutes: number };
  /** A run still marked running after this long is treated as interrupted (server restart). Default 30. */
  timeoutMinutes?: number;
}

/** Retries allowed for a job, or a reason they are not. Checked when the scheduler is built. */
export function retryProblem(job: JobSpec): string | null {
  if (!job.retry) return null;
  const effects = job.sideEffects ?? "spend";
  if (job.usesAi || (effects !== "none" && effects !== "email")) {
    return `${job.name}: only jobs without AI whose side effects are "none" or "email" may be retried automatically`;
  }
  const { maxAttempts, afterMinutes } = job.retry;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 2 || maxAttempts > 5) return `${job.name}: retry.maxAttempts must be 2 to 5`;
  if (!(afterMinutes >= 5)) return `${job.name}: retry.afterMinutes must be at least 5`;
  return null;
}

export const INTERRUPTED = "Interrupted: the server stopped or restarted while this job was running.";

/**
 * The period a job is due for at `now`, or null if a daily job's time has not come yet today.
 * Every slot runs at most once (the database enforces it), so restarts never repeat work.
 */
export function slotFor(schedule: Schedule, now: Date): string | null {
  if ("everyMinutes" in schedule) {
    const n = Math.max(1, Math.floor(schedule.everyMinutes));
    return `every${n}m:${Math.floor(now.getTime() / 60_000 / n)}`;
  }
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(schedule.dailyAtUtc);
  if (!m) throw new Error(`Invalid daily time ${schedule.dailyAtUtc}`);
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (minutes < Number(m[1]) * 60 + Number(m[2])) return null;
  return `daily:${now.toISOString().slice(0, 10)}`;
}

export const describeSchedule = (s: Schedule) =>
  "everyMinutes" in s ? (s.everyMinutes % 60 === 0 ? `Every ${s.everyMinutes / 60} h` : `Every ${s.everyMinutes} min`) : `Daily at ${s.dailyAtUtc} UTC`;

export interface SchedulerDeps {
  ops: OpsRepository;
  stop: EmergencyStop;
  jobs: JobSpec[];
  now?: () => Date;
  log?: (line: string) => void;
  /** A daily job failed (or was interrupted) and will not be retried again: tell the owners. Never throws into the scheduler. */
  onFinalFailure?: (job: JobSpec, slot: string, detail: string) => void | Promise<void>;
}

export interface TickResult { job: string; slot: string; status: "succeeded" | "failed" | "skipped"; detail: string }

/** Runs due jobs once a minute inside the server process. */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly now: () => Date;

  constructor(private readonly deps: SchedulerDeps) {
    this.now = deps.now ?? (() => new Date());
    for (const job of deps.jobs) {
      const problem = retryProblem(job);
      if (problem) throw new Error(problem);
    }
  }

  get jobs(): readonly JobSpec[] { return this.deps.jobs; }

  async tick(): Promise<TickResult[]> {
    if (this.running) return []; // a slow job never overlaps the next tick
    this.running = true;
    const results: TickResult[] = [];
    try {
      for (const job of this.deps.jobs) {
        if (job.enabled && !job.enabled()) continue;
        const at = this.now();
        const max = job.retry?.maxAttempts ?? 1;
        // Runs left 'running' by a restart: record them as interrupted, so they are visible and (if allowed) retried.
        const staleBefore = new Date(at.getTime() - (job.timeoutMinutes ?? 30) * 60_000).toISOString();
        for (const s of await this.deps.ops.failStaleJobs(job.name, staleBefore, at.toISOString(), INTERRUPTED)) {
          this.deps.log?.(`[scheduler] ${job.name} ${s.slot}: failed (${INTERRUPTED})`);
          if (s.attempts >= max) this.finalFailure(job, s.slot, INTERRUPTED);
        }
        const slot = slotFor(job.schedule, at);
        if (!slot) continue;
        const claimed = await this.deps.ops.claimJob(job.name, slot, at.toISOString());
        let run: { id: string; attempt: number } | null = claimed ? { id: claimed, attempt: 1 } : null;
        if (!run && job.retry) {
          // Retries never run during an emergency stop, and never use up an attempt while it is on.
          if (await this.deps.stop.isActive()) continue;
          const failedBefore = new Date(at.getTime() - job.retry.afterMinutes * 60_000).toISOString();
          run = await this.deps.ops.retryJob(job.name, slot, at.toISOString(), { failedBefore, maxAttempts: max });
        }
        if (!run) continue; // already ran, is running, or has no attempts left for this slot
        let status: TickResult["status"], detail: string;
        if (await this.deps.stop.isActive()) {
          status = "skipped"; detail = "Emergency stop is on.";
        } else {
          try { detail = (await job.run()).slice(0, 2000); status = "succeeded"; }
          catch (err) { status = "failed"; detail = err instanceof Error ? err.message.slice(0, 500) : "Job failed"; }
        }
        if (max > 1 && (run.attempt > 1 || status === "failed")) detail = `Attempt ${run.attempt} of ${max}: ${detail}`.slice(0, 2000);
        const recorded = await this.deps.ops.finishJob(run.id, status, detail, this.now().toISOString(), run.attempt);
        if (!recorded) {
          // Took longer than its timeout and was already marked interrupted: the newer record stands.
          this.deps.log?.(`[scheduler] ${job.name} ${slot}: finished after it was marked interrupted; result (${status}) not recorded`);
          continue;
        }
        this.deps.log?.(`[scheduler] ${job.name} ${slot}: ${status}${status === "succeeded" ? "" : ` (${detail})`}`);
        if (status === "failed") {
          if (run.attempt >= max) this.finalFailure(job, slot, detail);
          else this.deps.log?.(`[scheduler] ${job.name} ${slot}: will retry in ${job.retry!.afterMinutes} min`);
        }
        results.push({ job: job.name, slot, status, detail });
      }
    } finally {
      this.running = false;
    }
    return results;
  }

  private finalFailure(job: JobSpec, slot: string, detail: string) {
    if (!("dailyAtUtc" in job.schedule) || !this.deps.onFinalFailure) return; // frequent jobs: the next slot runs soon
    try { void Promise.resolve(this.deps.onFinalFailure(job, slot, detail)).catch(() => undefined); } catch { /* never breaks the scheduler */ }
  }

  start(intervalMs = 60_000) {
    if (this.timer) return;
    const run = () => { this.tick().catch((e) => this.deps.log?.(`[scheduler] tick failed: ${e instanceof Error ? e.message : "unknown"}`)); };
    this.timer = setInterval(run, intervalMs);
    this.timer.unref();
    setTimeout(run, 5_000).unref();
  }

  stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
