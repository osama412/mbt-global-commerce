import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApprovalService, ACTION_POLICY, canonicalJson, hashPayload } from "../src/core/approvals.js";
import { AuditLog } from "../src/core/audit.js";
import { AccessDeniedError } from "../src/core/rbac.js";
import { MemoryApprovals, MemoryAudit } from "../src/db/memory.js";
import { PostgresApprovals, PostgresAudit } from "../src/db/postgres.js";
import type { Db } from "../src/db/sql.js";
import { AGENT, ANALYST, MANAGER, OWNER, freshPostgres } from "./helpers.js";

let db: Db;
beforeAll(async () => { db = await freshPostgres(); });
afterAll(async () => { await db.close(); });

type Backend = "memory" | "postgres";
function setup(backend: Backend, start = "2026-12-14T00:00:00Z") {
  let now = new Date(start);
  const clock = () => now;
  const audit = new AuditLog(backend === "memory" ? new MemoryAudit() : new PostgresAudit(db), clock);
  const repo = backend === "memory" ? new MemoryApprovals() : new PostgresApprovals(db);
  const svc = new ApprovalService({ now: clock, ttlHours: 72, audit, repo });
  return { svc, advance: (h: number) => (now = new Date(now.getTime() + h * 3_600_000)) };
}
const po = { sku: "MBT-WAT-0001", quantity: 10, unitCostCents: 18_500 };

it("every financial and sensitive action is approval-gated", () => {
  for (const p of Object.values(ACTION_POLICY)) expect(["financial", "sensitive"]).toContain(p.category);
  for (const a of ["purchase_order", "refund", "ad_spend", "price_change"] as const) expect(ACTION_POLICY[a].category).toBe("financial");
  for (const a of ["publish_listing", "enable_live_checkout", "marketplace_connect", "credential_change"] as const) expect(ACTION_POLICY[a].category).toBe("sensitive");
});

it("canonical JSON hashing is key-order independent", () => {
  expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
  expect(hashPayload("x", { a: 1, b: 2 })).toBe(hashPayload("x", { b: 2, a: 1 }));
  expect(hashPayload("x", { a: 1 })).not.toBe(hashPayload("y", { a: 1 }));
});

describe.each<Backend>(["memory", "postgres"])("approval workflow (%s)", (backend) => {
  it("happy path: AI requests, owner approves, executor consumes once", async () => {
    const { svc } = setup(backend);
    const r = await svc.request(AGENT, { action: "purchase_order", summary: "PO", payload: po, rationale: "low stock", amountCents: 185_000 });
    expect(r.status).toBe("pending");
    expect((await svc.approve(OWNER, r.id, "ok")).status).toBe("approved");
    expect((await svc.consume(OWNER, r.id, "purchase_order", po)).status).toBe("executed");
    await expect(svc.consume(OWNER, r.id, "purchase_order", po)).rejects.toThrow(/already used/);
  });

  it("concurrent consumers: exactly one succeeds", async () => {
    const { svc } = setup(backend);
    const r = await svc.request(AGENT, { action: "purchase_order", summary: "PO", payload: po, rationale: "x" });
    await svc.approve(OWNER, r.id);
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => svc.consume(OWNER, r.id, "purchase_order", po)));
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  });

  it("nothing can be executed without approval", async () => {
    const { svc } = setup(backend);
    const r = await svc.request(AGENT, { action: "refund", summary: "refund", payload: { orderId: "1", amountCents: 100 }, rationale: "x" });
    await expect(svc.consume(OWNER, r.id, "refund", { orderId: "1", amountCents: 100 })).rejects.toThrow(/pending/);
    await svc.reject(OWNER, r.id, "no");
    await expect(svc.consume(OWNER, r.id, "refund", { orderId: "1", amountCents: 100 })).rejects.toThrow(/rejected/);
  });

  it("only the owner can decide; the AI, managers and analysts cannot", async () => {
    const { svc } = setup(backend);
    const r = await svc.request(AGENT, { action: "ad_spend", summary: "ads", payload: { budget: 1 }, rationale: "x" });
    for (const p of [AGENT, MANAGER, ANALYST]) {
      await expect(svc.approve(p, r.id)).rejects.toThrow(AccessDeniedError);
      await expect(svc.reject(p, r.id)).rejects.toThrow(AccessDeniedError);
    }
    expect((await svc.get(r.id))!.status).toBe("pending");
  });

  it("only the owner can execute an approved action", async () => {
    const { svc } = setup(backend);
    const r = await svc.request(MANAGER, { action: "price_change", summary: "p", payload: { sku: "A", priceCents: 1 }, rationale: "x" });
    await svc.approve(OWNER, r.id);
    await expect(svc.consume(MANAGER, r.id, "price_change", { sku: "A", priceCents: 1 })).rejects.toThrow(AccessDeniedError);
    await expect(svc.consume(AGENT, r.id, "price_change", { sku: "A", priceCents: 1 })).rejects.toThrow(AccessDeniedError);
  });

  it("analysts cannot even raise requests", async () => {
    const { svc } = setup(backend);
    await expect(svc.request(ANALYST, { action: "refund", summary: "x", payload: {}, rationale: "x" })).rejects.toThrow(AccessDeniedError);
  });

  it("binds approval to the exact payload: any change is rejected as tampering", async () => {
    const { svc } = setup(backend);
    const r = await svc.request(AGENT, { action: "purchase_order", summary: "PO", payload: po, rationale: "x", amountCents: 185_000 });
    await svc.approve(OWNER, r.id);
    await expect(svc.consume(OWNER, r.id, "purchase_order", { ...po, quantity: 100 })).rejects.toThrow(/differs/);
    await expect(svc.consume(OWNER, r.id, "refund", po)).rejects.toThrow(/different action/);
    // key order does not matter
    expect((await svc.consume(OWNER, r.id, "purchase_order", { unitCostCents: 18_500, quantity: 10, sku: "MBT-WAT-0001" })).status).toBe("executed");
    expect((await svc.audit.list()).some((e) => e.action === "approval.tamper_detected" && e.target === r.id)).toBe(true);
  });

  it("mutating the caller's payload object after requesting changes nothing", async () => {
    const { svc } = setup(backend);
    const payload = { ...po };
    const r = await svc.request(AGENT, { action: "purchase_order", summary: "PO", payload, rationale: "x" });
    payload.quantity = 999;
    expect(((await svc.get(r.id))!.payload as typeof po).quantity).toBe(10);
  });

  it("returned objects are copies: callers cannot flip status directly", async () => {
    const { svc } = setup(backend);
    const r = await svc.request(AGENT, { action: "refund", summary: "x", payload: {}, rationale: "x" });
    r.status = "approved";
    (await svc.get(r.id))!.status = "approved";
    expect((await svc.get(r.id))!.status).toBe("pending");
  });

  it("requests expire, pending or approved-but-unused", async () => {
    const { svc, advance } = setup(backend);
    const a = await svc.request(AGENT, { action: "refund", summary: "x", payload: { n: 1 }, rationale: "x" });
    const b = await svc.request(AGENT, { action: "refund", summary: "x", payload: { n: 2 }, rationale: "x" });
    await svc.approve(OWNER, b.id);
    advance(73);
    expect((await svc.get(a.id))!.status).toBe("expired");
    await expect(svc.approve(OWNER, a.id)).rejects.toThrow(/expired/);
    await expect(svc.consume(OWNER, b.id, "refund", { n: 2 })).rejects.toThrow(/expired/);
  });

  it("decisions are final", async () => {
    const { svc } = setup(backend);
    const r = await svc.request(AGENT, { action: "refund", summary: "x", payload: {}, rationale: "x" });
    await svc.reject(OWNER, r.id);
    await expect(svc.approve(OWNER, r.id)).rejects.toThrow(/already rejected/);
  });

  it("the owner may confirm their own request; others never can", async () => {
    const { svc } = setup(backend);
    const r = await svc.request(MANAGER, { action: "price_change", summary: "x", payload: {}, rationale: "x" });
    await expect(svc.approve(MANAGER, r.id)).rejects.toThrow(AccessDeniedError);
    const own = await svc.request(OWNER, { action: "price_change", summary: "x", payload: {}, rationale: "x" });
    expect((await svc.approve(OWNER, own.id)).status).toBe("approved");
  });

  it("rejects invalid amounts, unknown actions and unknown ids", async () => {
    const { svc } = setup(backend);
    await expect(svc.request(AGENT, { action: "refund", summary: "x", payload: {}, rationale: "x", amountCents: -5 })).rejects.toThrow(/amountCents/);
    await expect(svc.request(AGENT, { action: "wire_money" as never, summary: "x", payload: {}, rationale: "x" })).rejects.toThrow(/Unknown action/);
    await expect(svc.approve(OWNER, "not-a-uuid")).rejects.toThrow(/not found/);
    await expect(svc.approve(OWNER, "00000000-0000-4000-8000-0000000000ff")).rejects.toThrow(/not found/);
  });

  it("records every step in a verifiable audit trail", async () => {
    const { svc } = setup(backend);
    const r = await svc.request(AGENT, { action: "refund", summary: "x", payload: {}, rationale: "x" });
    await svc.approve(OWNER, r.id);
    await svc.consume(OWNER, r.id, "refund", {});
    const mine = (await svc.audit.list()).filter((e) => e.target === r.id).map((e) => e.action);
    expect(mine).toEqual(["approval.executed", "approval.approved", "approval.requested"]);
    expect(await svc.audit.verify()).toBe(true);
  });
});

describe("approval storage guarantees (postgres)", () => {
  it("the database itself refuses a non-owner deciding their own request", async () => {
    const id = "00000000-0000-4000-8000-0000000000aa";
    await db.query(
      `INSERT INTO approval_requests (id, action, category, risk, summary, payload, payload_hash, rationale, requested_by, requested_by_role, expires_at)
       VALUES ($1, 'refund', 'financial', 'high', 's', '{}', $2, 'r', $3, 'manager', now() + interval '1 day')`,
      [id, "0".repeat(64), MANAGER.id],
    );
    await expect(db.query("UPDATE approval_requests SET status = 'approved', decided_by = $2 WHERE id = $1", [id, MANAGER.id])).rejects.toThrow(/approvals_no_self_decision/);
  });

  it("the audit log cannot be edited or deleted, and verify() catches tampering in memory", async () => {
    await db.query("UPDATE audit_log SET action = 'x'");
    await db.query("DELETE FROM audit_log");
    const rows = await db.query<{ action: string }>("SELECT action FROM audit_log WHERE action = 'x'");
    expect(rows).toHaveLength(0);
    expect(await new AuditLog(new PostgresAudit(db)).verify()).toBe(true);

    const mem = new MemoryAudit();
    const log = new AuditLog(mem);
    await log.record("a", "one", "t", { n: 1 });
    await log.record("a", "two", "t", { n: 2 });
    expect(await log.verify()).toBe(true);
    (mem._unsafeEvents() as unknown as { details: unknown }[])[0] = { ...mem._unsafeEvents()[0]!, details: { n: 9 } };
    expect(await log.verify()).toBe(false);
  });

  it("redacts secrets before they reach the log", async () => {
    const log = new AuditLog(new MemoryAudit());
    const e = await log.record("a", "x", "t", { apiKey: "sk-123", nested: { password: "p", ok: 1 }, sessionId: "abc" });
    expect(JSON.stringify(e.details)).not.toMatch(/sk-123|"p"|abc/);
    expect((e.details.nested as { ok: number }).ok).toBe(1);
  });
});
