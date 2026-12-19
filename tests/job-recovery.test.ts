import { describe, expect, it } from "vitest";
import { AuditLog } from "../src/core/audit.js";
import { EmergencyStop } from "../src/core/ops.js";
import { MemoryAudit, MemoryOps } from "../src/db/memory.js";
import { migrate } from "../src/db/migrate.js";
import { postgresRepositories } from "../src/db/postgres.js";
import type { OpsRepository } from "../src/db/repositories.js";
import { pgliteDb } from "../src/db/sql.js";
import { INTERRUPTED, Scheduler, retryProblem, type JobSpec } from "../src/ops/scheduler.js";

/**
 * F4: scheduled-job recovery. A run interrupted by a restart no longer stays "running" forever. Jobs that are
 * safe to repeat (owner emails, reads) are retried a bounded number of times, by exactly one server; jobs that
 * spend money or could touch a marketplace are never retried automatically, and the owners are told.
 */
const DAY = "2026-12-19";
const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00Z`);

function harness(ops: OpsRepository = new MemoryOps()) {
  let now = at("07:00");
  const stop = new EmergencyStop({ repo: ops, audit: new AuditLog(new MemoryAudit(), () => now), now: () => now });
  const log: string[] = [];
  const finals: string[] = [];
  const make = (jobs: JobSpec[]) => new Scheduler({
    ops, stop, jobs, now: () => now, log: (l) => log.push(l),
    onFinalFailure: (job, slot, detail) => { finals.push(`${job.name} ${slot}: ${detail}`); },
  });
  return { ops, stop, log, finals, make, setNow: (d: Date) => { now = d; } };
}

/** A job whose outcome is scripted per attempt; counts how often it really ran. */
function scripted(name: string, outcomes: ("ok" | "fail")[], extra: Partial<JobSpec> = {}) {
  let calls = 0;
  const job: JobSpec = {
    name, label: name, schedule: { dailyAtUtc: "07:00" }, usesAi: false, sideEffects: "email", retry: { maxAttempts: 3, afterMinutes: 30 },
    run: async () => {
      const o = outcomes[calls++] ?? "ok";
      if (o === "fail") throw new Error(`Resend 503 on call ${calls}`);
      return `done on call ${calls}`;
    },
    ...extra,
  };
  return { job, calls: () => calls };
}

describe("F4: scheduled-job recovery", () => {
  it("refuses retries for anything that uses AI, spends money or could touch a marketplace", () => {
    const base: JobSpec = { name: "x", label: "x", schedule: { dailyAtUtc: "06:00" }, usesAi: false, run: async () => "" };
    const retry = { maxAttempts: 3, afterMinutes: 30 };
    expect(retryProblem({ ...base, retry })).toMatch(/only jobs without AI/); // undeclared side effects count as spending
    expect(retryProblem({ ...base, retry, sideEffects: "spend" })).toMatch(/only jobs without AI/);
    expect(retryProblem({ ...base, retry, sideEffects: "marketplace" })).toMatch(/only jobs without AI/);
    expect(retryProblem({ ...base, retry, sideEffects: "email", usesAi: true })).toMatch(/only jobs without AI/);
    expect(retryProblem({ ...base, retry: { maxAttempts: 9, afterMinutes: 30 }, sideEffects: "email" })).toMatch(/2 to 5/);
    expect(retryProblem({ ...base, retry: { maxAttempts: 3, afterMinutes: 1 }, sideEffects: "email" })).toMatch(/at least 5/);
    expect(retryProblem({ ...base, retry, sideEffects: "email" })).toBeNull();
    expect(() => harness().make([{ ...base, retry, sideEffects: "marketplace" }])).toThrow(/only jobs without AI/);
  });

  it("the real job list is valid: only the daily summary may retry, and no AI job can", async () => {
    const { standardJobs } = await import("../src/ops/jobs.js");
    const jobs = standardJobs({ repos: {} as never, approvals: {} as never, ai: {} as never, notifier: {} as never });
    for (const j of jobs) expect(retryProblem(j)).toBeNull();
    expect(jobs.filter((j) => j.retry).map((j) => j.name)).toEqual(["daily-summary"]);
    for (const j of jobs.filter((x) => x.usesAi)) expect(j.sideEffects).toBe("spend");
  });

  it("an email job interrupted by a restart is marked interrupted, then retried once by the next tick after the wait", async () => {
    const h = harness();
    const { job, calls } = scripted("daily-summary", ["ok"]);
    // The previous server claimed the slot at 07:00 and was restarted before it finished.
    await h.ops.claimJob("daily-summary", `daily:${DAY}`, at("07:00").toISOString());
    const s = h.make([job]);
    h.setNow(at("07:20"));
    expect(await s.tick()).toEqual([]); // still within its 30-minute timeout
    h.setNow(at("07:31"));
    expect(await s.tick()).toEqual([]); // now marked interrupted; retry waits 30 minutes
    expect((await h.ops.recentJobs(1))[0]).toMatchObject({ status: "failed", detail: INTERRUPTED, attempts: 1 });
    expect(h.log).toContain(`[scheduler] daily-summary daily:${DAY}: failed (${INTERRUPTED})`);
    h.setNow(at("08:02"));
    expect(await s.tick()).toEqual([{ job: "daily-summary", slot: `daily:${DAY}`, status: "succeeded", detail: "Attempt 2 of 3: done on call 1" }]);
    expect(await s.tick()).toEqual([]);
    expect(calls()).toBe(1);
    expect((await h.ops.recentJobs(1))[0]).toMatchObject({ status: "succeeded", attempts: 2 });
    expect(h.finals).toEqual([]);
  });

  it("a failing email job is retried at most twice more, then the owners are told once", async () => {
    const h = harness();
    const { job, calls } = scripted("daily-summary", ["fail", "fail", "fail", "ok"]);
    const s = h.make([job]);
    for (const t of ["07:00", "07:10", "07:31", "07:45", "08:02", "08:40", "09:30", "12:00"]) { h.setNow(at(t)); await s.tick(); }
    expect(calls()).toBe(3);
    expect((await h.ops.recentJobs(1))[0]).toMatchObject({ status: "failed", attempts: 3, detail: "Attempt 3 of 3: Resend 503 on call 3" });
    expect(h.finals).toEqual([`daily-summary daily:${DAY}: Attempt 3 of 3: Resend 503 on call 3`]);
    expect(h.log.filter((l) => l.includes("will retry in 30 min"))).toHaveLength(2);
  });

  it("an interrupted AI job is never run again automatically, and the owners are told", async () => {
    const h = harness();
    let runs = 0;
    const ai: JobSpec = { name: "inventory-monitor", label: "Stock check", schedule: { dailyAtUtc: "06:00" }, usesAi: true, sideEffects: "spend", run: async () => { runs++; return "ok"; } };
    await h.ops.claimJob("inventory-monitor", `daily:${DAY}`, at("06:00").toISOString());
    const s = h.make([ai]);
    for (const t of ["06:31", "07:30", "12:00", "23:59"]) { h.setNow(at(t)); await s.tick(); }
    expect(runs).toBe(0);
    expect((await h.ops.recentJobs(1))[0]).toMatchObject({ status: "failed", detail: INTERRUPTED, attempts: 1 });
    expect(h.finals).toEqual([`inventory-monitor daily:${DAY}: ${INTERRUPTED}`]);
  });

  it("a failed job that may not retry stays failed: no second run, no repeated spending", async () => {
    const h = harness();
    let runs = 0;
    const ai: JobSpec = { name: "financial-report", label: "Report", schedule: { dailyAtUtc: "06:30" }, usesAi: true, sideEffects: "spend", run: async () => { runs++; throw new Error("model timeout"); } };
    const s = h.make([ai]);
    for (const t of ["06:30", "07:30", "09:00", "20:00"]) { h.setNow(at(t)); await s.tick(); }
    expect(runs).toBe(1);
    expect(h.finals).toEqual([`financial-report daily:${DAY}: model timeout`]);
  });

  it("no retry runs, and no attempt is used up, during an emergency stop", async () => {
    const h = harness();
    const { job, calls } = scripted("daily-summary", ["fail", "ok"]);
    const s = h.make([job]);
    await s.tick(); // 07:00: attempt 1 fails
    await h.stop.stop("u1", "check");
    for (const t of ["07:31", "08:30", "09:30"]) { h.setNow(at(t)); await s.tick(); }
    expect(calls()).toBe(1);
    expect((await h.ops.recentJobs(1))[0]).toMatchObject({ status: "failed", attempts: 1 });
    await h.stop.resume("u1");
    h.setNow(at("10:00"));
    expect((await s.tick())[0]).toMatchObject({ status: "succeeded", detail: "Attempt 2 of 3: done on call 2" });
  });

  it("a frequent job that is interrupted is marked, not retried, and does not email the owners", async () => {
    const h = harness();
    let runs = 0;
    const sync: JobSpec = { name: "shopify-order-sync", label: "Import", schedule: { everyMinutes: 15 }, usesAi: false, sideEffects: "none", run: async () => { runs++; return "ok"; } };
    const slot = `every15m:${Math.floor(at("06:45").getTime() / 60_000 / 15)}`;
    await h.ops.claimJob("shopify-order-sync", slot, at("06:45").toISOString());
    h.setNow(at("07:16"));
    await h.make([sync]).tick();
    expect(runs).toBe(1); // the current slot runs as normal
    expect((await h.ops.recentJobs(5)).find((r) => r.slot === slot)).toMatchObject({ status: "failed", detail: INTERRUPTED });
    expect(h.finals).toEqual([]);
  });

  it("on real PostgreSQL (PGlite), two servers ticking at once run each attempt exactly once", async () => {
    const db = await pgliteDb(); await migrate(db);
    const ops = postgresRepositories(db).ops;
    const h1 = harness(ops), h2 = harness(ops);
    let runs = 0;
    const job = (): JobSpec => ({
      name: "daily-summary", label: "Daily summary", schedule: { dailyAtUtc: "07:00" }, usesAi: false, sideEffects: "email", retry: { maxAttempts: 3, afterMinutes: 30 },
      run: async () => { runs++; await new Promise((r) => setTimeout(r, 20)); if (runs === 1) throw new Error("Resend 503"); return "sent"; },
    });
    const s1 = h1.make([job()]), s2 = h2.make([job()]);
    for (const t of ["07:00", "07:31", "08:05", "09:00"]) {
      h1.setNow(at(t)); h2.setNow(at(t));
      await Promise.all([s1.tick(), s2.tick()]);
    }
    expect(runs).toBe(2);
    const [r] = await ops.recentJobs(1);
    expect(r).toMatchObject({ status: "succeeded", attempts: 2, detail: "Attempt 2 of 3: sent" });
    await db.close();
  });

  it("a run that outlives its timeout cannot overwrite the record of the retry that replaced it", async () => {
    const h = harness();
    let release!: () => void;
    const slow: JobSpec = {
      name: "daily-summary", label: "Daily summary", schedule: { dailyAtUtc: "07:00" }, usesAi: false, sideEffects: "email",
      retry: { maxAttempts: 3, afterMinutes: 5 }, timeoutMinutes: 10,
      run: () => new Promise((r) => { release = () => r("late result"); }),
    };
    const s = h.make([slow]);
    const first = s.tick(); // attempt 1 hangs
    await new Promise((r) => setTimeout(r, 5));
    // Meanwhile another server marks it interrupted.
    await h.ops.failStaleJobs("daily-summary", at("07:11").toISOString(), at("07:11").toISOString(), INTERRUPTED);
    release();
    expect(await first).toEqual([]);
    expect((await h.ops.recentJobs(1))[0]).toMatchObject({ status: "failed", detail: INTERRUPTED });
    expect(h.log.at(-1)).toMatch(/finished after it was marked interrupted; result \(succeeded\) not recorded/);
  });
});
