import { describe, expect, it } from "vitest";
import { AuditLog } from "../src/core/audit.js";
import { EmergencyStop } from "../src/core/ops.js";
import { MemoryAudit, MemoryOps, memoryRepositories } from "../src/db/memory.js";
import { undeliveredSummaries } from "../src/notify/daily.js";
import type { Mailer, SendResult } from "../src/notify/email.js";
import { Notifier } from "../src/notify/notifier.js";
import { dailySummaryOutcome } from "../src/ops/jobs.js";
import { JobSkipped, Scheduler } from "../src/ops/scheduler.js";
import { makeApp } from "./api-fixture.js";

/**
 * F5: a daily summary email that was not delivered must never be recorded as a success. The job's status,
 * detail and log line say what happened; the next delivered summary names the days that were missed.
 */
const SENT: SendResult = { status: "sent", id: "re_123", attempts: 1 };
const FAILED: SendResult = { status: "failed", reason: "Resend 403: domain is not verified", attempts: 3 };
const LOGGED: SendResult = { status: "logged" };

function schedulerWith(result: SendResult, at = new Date("2026-12-19T07:00:30Z")) {
  const ops = new MemoryOps();
  const stop = new EmergencyStop({ repo: ops, audit: new AuditLog(new MemoryAudit(), () => at), now: () => at });
  const log: string[] = [];
  const scheduler = new Scheduler({
    ops, stop, now: () => at, log: (l) => log.push(l),
    jobs: [{ name: "daily-summary", label: "Daily summary email", schedule: { dailyAtUtc: "07:00" }, usesAi: false, run: async () => dailySummaryOutcome("2026-12-18", result) }],
  });
  return { ops, scheduler, log };
}

describe("F5: daily summary reporting", () => {
  it("only an email Resend accepted is recorded as succeeded", async () => {
    const { ops, scheduler, log } = schedulerWith(SENT);
    expect((await scheduler.tick())[0]).toMatchObject({ status: "succeeded", detail: "Summary for 2026-12-18 accepted by Resend (id re_123)." });
    expect((await ops.recentJobs(5))[0]!.status).toBe("succeeded");
    expect(log).toEqual(["[scheduler] daily-summary daily:2026-12-19: succeeded"]);
  });

  it("a failed email fails the job, with Resend's reason and the number of attempts, in the record and the log", async () => {
    const { ops, scheduler, log } = schedulerWith(FAILED);
    const [r] = await scheduler.tick();
    expect(r).toMatchObject({ status: "failed", detail: "Summary for 2026-12-18 not delivered after 3 attempts: Resend 403: domain is not verified" });
    const [run] = await ops.recentJobs(5);
    expect(run!.status).toBe("failed");
    expect(run!.detail).toMatch(/not delivered after 3 attempts: Resend 403/);
    expect(log[0]).toBe("[scheduler] daily-summary daily:2026-12-19: failed (Summary for 2026-12-18 not delivered after 3 attempts: Resend 403: domain is not verified)");
  });

  it("no email configured is recorded as skipped, never as sent", async () => {
    const { ops, scheduler } = schedulerWith(LOGGED);
    expect((await scheduler.tick())[0]).toMatchObject({ status: "skipped", detail: expect.stringMatching(/email is not configured/) });
    expect((await ops.recentJobs(5))[0]!.status).toBe("skipped");
    expect(() => dailySummaryOutcome("2026-12-18", LOGGED)).toThrow(JobSkipped);
  });

  it("the next delivered summary lists the days that were not delivered since the last success", async () => {
    const repos = memoryRepositories(() => new Date("2026-12-19T07:00:00Z"));
    const run = async (day: string, status: "succeeded" | "failed" | "skipped") => {
      const id = await repos.ops.claimJob("daily-summary", `daily:${day}`, `${day}T07:00:00Z`);
      await repos.ops.finishJob(id!, status, null, `${day}T07:00:05Z`);
    };
    await run("2026-12-14", "failed"); // before the last success: already reported
    await run("2026-12-15", "succeeded");
    await run("2026-12-16", "failed");
    await run("2026-12-17", "skipped"); // not configured that day: not a delivery failure
    await run("2026-12-18", "failed");
    expect(await undeliveredSummaries(repos)).toEqual(["2026-12-16", "2026-12-18"]);

    const sent: { text: string }[] = [];
    const mailer: Mailer = { kind: "resend", send: async (m) => { sent.push(m); return SENT; } } as Mailer;
    await repos.users.create({ email: "owner@mbt.test", displayName: "Owner", role: "owner", passwordHash: null });
    await new Notifier({ mailer, users: repos.users, publicOrigin: undefined }).dailySummary({
      date: "2026-12-18", orders: 0, revenueCents: 0, pendingApprovals: 0, lowStock: [], aiSpentMicroUsd: 0, aiMonthMicroUsd: 0, aiMonthLimitMicroUsd: 0,
      undelivered: await undeliveredSummaries(repos),
    });
    expect(sent[0]!.text).toContain("Not delivered earlier: the summary for 2026-12-16, 2026-12-18.");
  });

  it("“Send today's summary now” reports a failed email as a failure (502 with the reason), not as sent", async () => {
    const f = await makeApp();
    f.mailer.send = async () => FAILED;
    const res = await f.call("POST", "/api/notifications/daily-summary", "owner");
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "email_failed", result: "failed", message: "Summary not delivered: Resend 403: domain is not verified" });
    f.mailer.send = async () => SENT;
    expect(await (await f.call("POST", "/api/notifications/daily-summary", "owner")).json()).toEqual({ result: "sent" });
  });
});
