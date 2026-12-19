import type { OpsRepository } from "../db/repositories.js";
import type { EmergencyStop } from "../core/ops.js";

export type Schedule = { everyMinutes: number } | { dailyAtUtc: string };

/** Thrown by a job that deliberately did nothing (e.g. email not configured): recorded as "skipped", not "succeeded". */
export class JobSkipped extends Error {
  constructor(message: string) { super(message); this.name = "JobSkipped"; }
}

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
}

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
}

export interface TickResult { job: string; slot: string; status: "succeeded" | "failed" | "skipped"; detail: string }

/** Runs due jobs once a minute inside the server process. */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly now: () => Date;

  constructor(private readonly deps: SchedulerDeps) {
    this.now = deps.now ?? (() => new Date());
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
        const slot = slotFor(job.schedule, at);
        if (!slot) continue;
        const id = await this.deps.ops.claimJob(job.name, slot, at.toISOString());
        if (!id) continue; // already ran (or is running) for this slot
        let status: TickResult["status"], detail: string;
        if (await this.deps.stop.isActive()) {
          status = "skipped"; detail = "Emergency stop is on.";
        } else {
          try { detail = (await job.run()).slice(0, 2000); status = "succeeded"; }
          catch (err) {
            status = err instanceof JobSkipped ? "skipped" : "failed";
            detail = err instanceof Error ? err.message.slice(0, 500) : "Job failed";
          }
        }
        await this.deps.ops.finishJob(id, status, detail, this.now().toISOString());
        this.deps.log?.(`[scheduler] ${job.name} ${slot}: ${status}${status === "succeeded" ? "" : ` (${detail})`}`);
        results.push({ job: job.name, slot, status, detail });
      }
    } finally {
      this.running = false;
    }
    return results;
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
