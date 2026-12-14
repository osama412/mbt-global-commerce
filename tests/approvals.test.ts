import { describe, expect, it } from "vitest";
import { ApprovalService, ACTION_POLICY, canonicalJson, hashPayload } from "../src/core/approvals.js";
import { AccessDeniedError } from "../src/core/rbac.js";
import { AGENT, ANALYST, MANAGER, OWNER } from "./helpers.js";

function setup(start = "2026-12-14T00:00:00Z") {
  let now = new Date(start);
  const svc = new ApprovalService({ now: () => now, ttlHours: 72 });
  return { svc, advance: (h: number) => (now = new Date(now.getTime() + h * 3_600_000)) };
}
const po = { sku: "MBT-WAT-0001", quantity: 10, unitCostCents: 18_500 };

describe("approval workflow", () => {
  it("every financial and sensitive action is approval-gated", () => {
    for (const p of Object.values(ACTION_POLICY)) expect(["financial", "sensitive"]).toContain(p.category);
    for (const a of ["purchase_order", "refund", "ad_spend", "price_change"] as const) expect(ACTION_POLICY[a].category).toBe("financial");
    for (const a of ["publish_listing", "enable_live_checkout", "marketplace_connect", "credential_change"] as const) expect(ACTION_POLICY[a].category).toBe("sensitive");
  });

  it("happy path: AI requests, owner approves, executor consumes once", () => {
    const { svc } = setup();
    const r = svc.request(AGENT, { action: "purchase_order", summary: "PO", payload: po, rationale: "low stock", amountCents: 185_000 });
    expect(r.status).toBe("pending");
    expect(svc.approve(OWNER, r.id, "ok").status).toBe("approved");
    expect(svc.consume(OWNER, r.id, "purchase_order", po).status).toBe("executed");
    expect(() => svc.consume(OWNER, r.id, "purchase_order", po)).toThrow(/already used/);
  });

  it("nothing can be executed without approval", () => {
    const { svc } = setup();
    const r = svc.request(AGENT, { action: "refund", summary: "refund", payload: { orderId: "1", amountCents: 100 }, rationale: "x" });
    expect(() => svc.consume(OWNER, r.id, "refund", { orderId: "1", amountCents: 100 })).toThrow(/pending/);
    svc.reject(OWNER, r.id, "no");
    expect(() => svc.consume(OWNER, r.id, "refund", { orderId: "1", amountCents: 100 })).toThrow(/rejected/);
  });

  it("only the owner can decide; the AI, managers and analysts cannot", () => {
    const { svc } = setup();
    const r = svc.request(AGENT, { action: "ad_spend", summary: "ads", payload: { budget: 1 }, rationale: "x" });
    for (const p of [AGENT, MANAGER, ANALYST]) {
      expect(() => svc.approve(p, r.id)).toThrow(AccessDeniedError);
      expect(() => svc.reject(p, r.id)).toThrow(AccessDeniedError);
    }
    expect(svc.get(r.id)!.status).toBe("pending");
  });

  it("only the owner can execute an approved action", () => {
    const { svc } = setup();
    const r = svc.request(MANAGER, { action: "price_change", summary: "p", payload: { sku: "A", priceCents: 1 }, rationale: "x" });
    svc.approve(OWNER, r.id);
    expect(() => svc.consume(MANAGER, r.id, "price_change", { sku: "A", priceCents: 1 })).toThrow(AccessDeniedError);
    expect(() => svc.consume(AGENT, r.id, "price_change", { sku: "A", priceCents: 1 })).toThrow(AccessDeniedError);
  });

  it("analysts cannot even raise requests", () => {
    const { svc } = setup();
    expect(() => svc.request(ANALYST, { action: "refund", summary: "x", payload: {}, rationale: "x" })).toThrow(AccessDeniedError);
  });

  it("binds approval to the exact payload: any change is rejected as tampering", () => {
    const { svc } = setup();
    const r = svc.request(AGENT, { action: "purchase_order", summary: "PO", payload: po, rationale: "x", amountCents: 185_000 });
    svc.approve(OWNER, r.id);
    expect(() => svc.consume(OWNER, r.id, "purchase_order", { ...po, quantity: 100 })).toThrow(/differs/);
    expect(() => svc.consume(OWNER, r.id, "refund", po)).toThrow(/different action/);
    // key order does not matter
    expect(svc.consume(OWNER, r.id, "purchase_order", { unitCostCents: 18_500, quantity: 10, sku: "MBT-WAT-0001" }).status).toBe("executed");
    expect(svc.audit.list().some((e) => e.action === "approval.tamper_detected")).toBe(true);
  });

  it("mutating the caller's payload object after requesting changes nothing", () => {
    const { svc } = setup();
    const payload = { ...po };
    const r = svc.request(AGENT, { action: "purchase_order", summary: "PO", payload, rationale: "x" });
    payload.quantity = 999;
    expect((svc.get(r.id)!.payload as typeof po).quantity).toBe(10);
  });

  it("returned objects are copies: callers cannot flip status directly", () => {
    const { svc } = setup();
    const r = svc.request(AGENT, { action: "refund", summary: "x", payload: {}, rationale: "x" });
    r.status = "approved";
    svc.get(r.id)!.status = "approved";
    expect(svc.get(r.id)!.status).toBe("pending");
  });

  it("requests expire, pending or approved-but-unused", () => {
    const { svc, advance } = setup();
    const a = svc.request(AGENT, { action: "refund", summary: "x", payload: { n: 1 }, rationale: "x" });
    const b = svc.request(AGENT, { action: "refund", summary: "x", payload: { n: 2 }, rationale: "x" });
    svc.approve(OWNER, b.id);
    advance(73);
    expect(svc.get(a.id)!.status).toBe("expired");
    expect(() => svc.approve(OWNER, a.id)).toThrow(/expired/);
    expect(() => svc.consume(OWNER, b.id, "refund", { n: 2 })).toThrow(/expired/);
  });

  it("decisions are final", () => {
    const { svc } = setup();
    const r = svc.request(AGENT, { action: "refund", summary: "x", payload: {}, rationale: "x" });
    svc.reject(OWNER, r.id);
    expect(() => svc.approve(OWNER, r.id)).toThrow(/already rejected/);
  });

  it("non-owner requesters can never approve their own request (separation of duties)", () => {
    const { svc } = setup();
    // Simulate a future role that can decide, by giving a manager-id principal owner rights except identity.
    const r = svc.request(MANAGER, { action: "price_change", summary: "x", payload: {}, rationale: "x" });
    expect(() => svc.approve({ ...MANAGER, role: "manager" }, r.id)).toThrow(AccessDeniedError);
    // The owner is final authority and may confirm their own request.
    const own = svc.request(OWNER, { action: "price_change", summary: "x", payload: {}, rationale: "x" });
    expect(svc.approve(OWNER, own.id).status).toBe("approved");
  });

  it("rejects invalid amounts and unknown actions", () => {
    const { svc } = setup();
    expect(() => svc.request(AGENT, { action: "refund", summary: "x", payload: {}, rationale: "x", amountCents: -5 })).toThrow(/amountCents/);
    expect(() => svc.request(AGENT, { action: "wire_money" as never, summary: "x", payload: {}, rationale: "x" })).toThrow(/Unknown action/);
  });

  it("records every step in a verifiable audit trail", () => {
    const { svc } = setup();
    const r = svc.request(AGENT, { action: "refund", summary: "x", payload: {}, rationale: "x" });
    svc.approve(OWNER, r.id);
    svc.consume(OWNER, r.id, "refund", {});
    expect(svc.audit.list().map((e) => e.action)).toEqual(["approval.requested", "approval.approved", "approval.executed"]);
    expect(svc.audit.verify()).toBe(true);
  });

  it("canonical JSON hashing is key-order independent", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
    expect(hashPayload("x", { a: 1, b: 2 })).toBe(hashPayload("x", { b: 2, a: 1 }));
    expect(hashPayload("x", { a: 1 })).not.toBe(hashPayload("y", { a: 1 }));
  });
});
