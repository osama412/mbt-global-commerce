import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { LlmRequest, LlmResult, StructuredLlm } from "../src/ai/llm.js";
import { MeteredLlm, worstCaseMicroUsd } from "../src/ai/usage.js";
import { EmergencyStop } from "../src/core/ops.js";
import { AuditLog } from "../src/core/audit.js";
import { MemoryAiUsage, MemoryAudit, MemoryOps } from "../src/db/memory.js";
import { Scheduler, describeSchedule, slotFor, type JobSpec } from "../src/ops/scheduler.js";
import { makeApp } from "./api-fixture.js";
import { AGENT } from "./helpers.js";

const T0 = new Date("2026-12-14T05:59:00Z");

describe("job schedules", () => {
  it("daily jobs are due from their UTC time until midnight, one slot per day", () => {
    expect(slotFor({ dailyAtUtc: "06:00" }, T0)).toBeNull();
    expect(slotFor({ dailyAtUtc: "06:00" }, new Date("2026-12-14T06:00:00Z"))).toBe("daily:2026-12-14");
    expect(slotFor({ dailyAtUtc: "06:00" }, new Date("2026-12-14T23:59:00Z"))).toBe("daily:2026-12-14");
    expect(() => slotFor({ dailyAtUtc: "6am" }, T0)).toThrow();
  });

  it("interval jobs get one slot per interval", () => {
    const a = slotFor({ everyMinutes: 15 }, new Date("2026-12-14T06:00:00Z"));
    expect(slotFor({ everyMinutes: 15 }, new Date("2026-12-14T06:14:59Z"))).toBe(a);
    expect(slotFor({ everyMinutes: 15 }, new Date("2026-12-14T06:15:00Z"))).not.toBe(a);
    expect(describeSchedule({ everyMinutes: 720 })).toBe("Every 12 h");
    expect(describeSchedule({ dailyAtUtc: "07:00" })).toBe("Daily at 07:00 UTC");
  });
});

function harness(jobs: JobSpec[], at = new Date("2026-12-14T06:01:00Z")) {
  let now = at;
  const ops = new MemoryOps();
  const stop = new EmergencyStop({ repo: ops, audit: new AuditLog(new MemoryAudit(), () => now), now: () => now });
  const scheduler = new Scheduler({ ops, stop, jobs, now: () => now });
  return { ops, stop, scheduler, setNow: (d: Date) => { now = d; } };
}

describe("scheduler", () => {
  it("runs each due job once per slot, records results, and survives failures", async () => {
    let runs = 0;
    const h = harness([
      { name: "ok", label: "OK", schedule: { dailyAtUtc: "06:00" }, usesAi: false, run: async () => { runs++; return "done"; } },
      { name: "boom", label: "Boom", schedule: { dailyAtUtc: "06:00" }, usesAi: false, run: async () => { throw new Error("supplier feed down"); } },
      { name: "off", label: "Off", schedule: { everyMinutes: 1 }, usesAi: false, enabled: () => false, run: async () => "never" },
    ]);
    expect((await h.scheduler.tick()).map((r) => `${r.job}:${r.status}`)).toEqual(["ok:succeeded", "boom:failed"]);
    expect(await h.scheduler.tick()).toEqual([]); // same slot: nothing runs twice
    expect(runs).toBe(1);
    const recent = await h.ops.recentJobs(10);
    expect(recent.find((r) => r.job === "boom")).toMatchObject({ status: "failed", detail: "supplier feed down" });
    h.setNow(new Date("2026-12-15T06:00:00Z"));
    await h.scheduler.tick();
    expect(runs).toBe(2);
  });

  it("skips every job while the emergency stop is on", async () => {
    let runs = 0;
    const h = harness([{ name: "ai", label: "AI", schedule: { dailyAtUtc: "06:00" }, usesAi: true, run: async () => { runs++; return "x"; } }]);
    await h.stop.stop("owner-1", "Investigating an odd purchase proposal");
    expect(await h.scheduler.tick()).toMatchObject([{ status: "skipped", detail: "Emergency stop is on." }]);
    expect(runs).toBe(0);
  });

  it("fails closed when the stop switch cannot be read", async () => {
    const stop = new EmergencyStop({ repo: { ...new MemoryOps(), getStop: async () => { throw new Error("db down"); } } as never, audit: new AuditLog(new MemoryAudit()) });
    expect(await stop.isActive()).toBe(true);
  });
});

/** Bills the maximum output on every call, and lets the test hold calls in flight. */
class SlowExpensiveLlm implements StructuredLlm {
  readonly model = "claude-opus-5-5";
  inFlight = 0; maxInFlight = 0; calls = 0;
  release: (() => void)[] = [];
  async generate<S extends z.ZodType>(_req: LlmRequest<S>): Promise<LlmResult<z.infer<S>>> {
    this.calls++; this.inFlight++; this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    await new Promise<void>((r) => this.release.push(r));
    this.inFlight--;
    const usage = { inputTokens: 4_000, outputTokens: 8_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
    return { status: "ok", data: {} as z.infer<S>, model: this.model, inputTokens: 4_000, outputTokens: 8_000, usage };
  }
}

describe("spending limits cannot be bypassed", () => {
  const req: LlmRequest<z.ZodType> = { task: "inventory_monitor", system: "s".repeat(1000), prompt: "p".repeat(3000), schema: z.object({}) };

  it("parallel calls reserve their worst-case cost, so the daily limit is never exceeded", async () => {
    const usage = new MemoryAiUsage();
    const inner = new SlowExpensiveLlm();
    const llm = new MeteredLlm(inner, { usage, budget: { monthlyCents: 2000, dailyCents: 100, alertAtBps: 8000 }, now: () => T0 });
    const pending = Array.from({ length: 10 }, () => llm.generate(req));
    await new Promise((r) => setTimeout(r, 20));
    const estimate = worstCaseMicroUsd(req, inner.model);
    expect(inner.inFlight).toBe(Math.floor(1_000_000 / estimate)); // only what fits under $1
    while (inner.release.length) { inner.release.shift()!(); await new Promise((r) => setTimeout(r, 5)); }
    const results = await Promise.all(pending);
    expect(results.filter((r) => r.status === "budget_exceeded").length).toBe(10 - inner.calls);
    expect((await usage.totals(T0.toISOString().slice(0, 10))).costMicroUsd).toBeLessThanOrEqual(1_000_000);
  });

  it("the emergency stop blocks Claude before any call is made, and the refusal is recorded", async () => {
    const usage = new MemoryAiUsage();
    const inner = new SlowExpensiveLlm();
    const llm = new MeteredLlm(inner, { usage, budget: { monthlyCents: 2000, dailyCents: 300, alertAtBps: 8000 }, now: () => T0, isStopped: async () => true });
    const r = await llm.generate(req);
    expect(r.status).toBe("stopped");
    expect(inner.calls).toBe(0);
    expect((await usage.recent(1))[0]).toMatchObject({ status: "stopped", costMicroUsd: 0 });
  });

  it("a zero budget turns Claude off entirely", async () => {
    const inner = new SlowExpensiveLlm();
    const llm = new MeteredLlm(inner, { usage: new MemoryAiUsage(), budget: { monthlyCents: 0, dailyCents: 0, alertAtBps: 8000 }, now: () => T0 });
    expect((await llm.generate(req)).status).toBe("budget_exceeded");
    expect(inner.calls).toBe(0);
  });
});

describe("emergency stop API", () => {
  it("a manager can stop in one tap; AI runs and approved actions are refused until an owner resumes", async () => {
    const f = await makeApp();
    const stop = await f.call("POST", "/api/ops/emergency-stop", "manager", { reason: "Unexpected ad proposal" });
    expect(stop.status).toBe(200);
    expect(await stop.json()).toMatchObject({ active: true, reason: "Unexpected ad proposal" });

    expect((await f.call("POST", "/api/ai/inventory-monitor", "manager", {})).status).toBe(423);
    expect((await (await f.call("GET", "/api/ops", "analyst")).json()).emergencyStop.active).toBe(true);

    // Approved actions cannot execute either.
    const req = await f.approvals.request(AGENT, { action: "ad_spend", summary: "Test", payload: { x: 1 }, rationale: "r", amountCents: 1000 });
    await f.approvals.approve({ id: f.users.owner, role: "owner", displayName: "o" }, req.id, "ok");
    await expect(f.approvals.consume({ id: "exec", role: "owner", displayName: "exec" }, req.id, "ad_spend", { x: 1 })).rejects.toMatchObject({ code: "emergency_stop" });

    // Managers cannot resume; the owner can, after a recent password check.
    expect((await f.call("POST", "/api/ops/resume", "manager")).status).toBe(403);
    expect((await f.call("POST", "/api/ops/resume", "owner")).status).toBe(200);
    expect((await f.call("POST", "/api/ai/inventory-monitor", "manager", {})).status).toBe(200);

    // Both changes are in the audit trail and emailed to the owners.
    const events = (await (await f.call("GET", "/api/activity", "owner")).json()).events.map((e: { action: string }) => e.action);
    expect(events).toEqual(expect.arrayContaining(["ops.emergency_stop", "ops.resumed"]));
    await new Promise((r) => setTimeout(r, 10));
    expect(f.mailer.sent.map((m) => m.subject)).toEqual(expect.arrayContaining(["Emergency stop turned on", "Operations resumed"]));
  });

  it("resuming needs a fresh password check", async () => {
    let now = new Date("2026-12-14T10:00:00Z");
    const f = await makeApp({ now: () => now });
    await f.call("POST", "/api/ops/emergency-stop", "owner", {});
    now = new Date(now.getTime() + 11 * 60_000);
    const r = await f.call("POST", "/api/ops/resume", "owner");
    expect(r.status).toBe(401);
    expect((await r.json()).error).toBe("reauth_required");
  });

  it("lists the scheduled jobs with their last run", async () => {
    const f = await makeApp({ now: () => new Date("2026-12-14T06:05:00Z"), jobs: [{ name: "inventory-monitor", label: "Stock check", schedule: { dailyAtUtc: "06:00" }, usesAi: true, run: async () => "2 requests" }] });
    await f.scheduler.tick();
    const body = await (await f.call("GET", "/api/ops", "owner")).json();
    expect(body.jobs).toEqual([expect.objectContaining({ name: "inventory-monitor", schedule: "Daily at 06:00 UTC", usesAi: true, lastRun: expect.objectContaining({ status: "succeeded", detail: "2 requests" }) })]);
  });
});
