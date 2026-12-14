import { describe, expect, it } from "vitest";
import { can, PERMISSIONS, ROLES, type Role } from "../src/core/rbac.js";
import { makeApp } from "./api-fixture.js";
import { AGENT } from "./helpers.js";

describe("RBAC matrix", () => {
  it("owner has every permission", () => {
    for (const p of PERMISSIONS) expect(can({ id: "o", role: "owner", displayName: "" }, p)).toBe(true);
  });

  it("only the owner can decide, execute, configure marketplaces or read the audit log", () => {
    for (const role of ROLES.filter((r) => r !== "owner")) {
      for (const p of ["approvals:decide", "approvals:execute", "marketplaces:configure", "audit:read"] as const) {
        expect(can({ id: "x", role, displayName: "" }, p), `${role} ${p}`).toBe(false);
      }
    }
  });

  it("AI agent cannot see finances, write products or run other AI jobs", () => {
    for (const p of ["finance:read", "products:write", "inventory:write", "ai:run"] as const) expect(can(AGENT, p)).toBe(false);
  });

  it("denies unknown roles and missing principals", () => {
    expect(can(null, "products:read")).toBe(false);
    expect(can({ id: "x", role: "superuser" as Role, displayName: "" }, "products:read")).toBe(false);
  });
});

describe("API access control", () => {
  const routes: [string, string][] = [
    ["GET", "/api/me"], ["GET", "/api/products"], ["GET", "/api/inventory"], ["GET", "/api/orders"],
    ["GET", "/api/sales/overview"], ["GET", "/api/finance/profit"], ["GET", "/api/marketplaces"],
    ["GET", "/api/approvals"], ["GET", "/api/audit"], ["POST", "/api/ai/inventory-monitor"],
    ["GET", "/api/ai/usage"], ["GET", "/api/integrations"], ["POST", "/api/integrations/shopify/check"],
    ["POST", "/api/integrations/shopify/sync"], ["POST", "/api/notifications/daily-summary"],
    ["GET", "/api/ops"], ["POST", "/api/ops/emergency-stop"], ["POST", "/api/ops/resume"], ["GET", "/api/activity"],
    ["POST", "/api/backups/download"],
  ];

  it.each(routes)("%s %s requires authentication", async (method, path) => {
    const { call } = await makeApp();
    const res = await call(method, path);
    expect(res.status).toBe(401);
  });

  it("rejects wrong, malformed and non-bearer credentials", async () => {
    const { call, aiToken } = await makeApp();
    for (const h of ["Bearer wrong-token-wrong-token-wrong-token", "Basic b3duZXI6cGFzcw==", "Bearer", `bearer${aiToken}`, `Bearer ${aiToken}x`, ""]) {
      expect((await call("GET", "/api/me", undefined, undefined, { Authorization: h })).status).toBe(401);
    }
    for (const cookie of ["__Host-mbt_session=forged-forged-forged-forged-forged-forged", "mbt_session=x", "__Host-mbt_session="]) {
      expect((await call("GET", "/api/me", undefined, undefined, { Cookie: cookie })).status).toBe(401);
    }
  });

  const expectations: [Role, string, string, number][] = [
    ["owner", "GET", "/api/finance/profit", 200],
    ["analyst", "GET", "/api/finance/profit", 200],
    ["manager", "GET", "/api/finance/profit", 403],
    ["ai_agent", "GET", "/api/finance/profit", 403],
    ["owner", "GET", "/api/audit", 200],
    ["manager", "GET", "/api/audit", 403],
    ["analyst", "POST", "/api/ai/inventory-monitor", 403],
    ["ai_agent", "POST", "/api/ai/inventory-monitor", 403],
    ["manager", "POST", "/api/ai/inventory-monitor", 200],
    ["ai_agent", "GET", "/api/marketplaces", 403],
    ["analyst", "GET", "/api/approvals", 200],
    ["owner", "GET", "/api/activity", 200],
    ["manager", "GET", "/api/activity", 403],
    ["analyst", "GET", "/api/activity", 403],
    ["ai_agent", "GET", "/api/activity", 403],
    ["analyst", "GET", "/api/ops", 200],
    ["ai_agent", "GET", "/api/ops", 403],
    ["analyst", "POST", "/api/ops/emergency-stop", 403],
    ["ai_agent", "POST", "/api/ops/emergency-stop", 403],
    ["manager", "POST", "/api/ops/resume", 403],
    ["analyst", "POST", "/api/ops/resume", 403],
    ["ai_agent", "POST", "/api/ops/resume", 403],
    ["owner", "GET", "/api/ai/usage", 200],
    ["analyst", "GET", "/api/ai/usage", 200],
    ["manager", "GET", "/api/ai/usage", 403],
    ["ai_agent", "GET", "/api/ai/usage", 403],
    ["manager", "GET", "/api/integrations", 200],
    ["ai_agent", "GET", "/api/integrations", 403],
    ["owner", "POST", "/api/integrations/shopify/check", 200],
    ["manager", "POST", "/api/integrations/shopify/check", 403],
    ["manager", "POST", "/api/integrations/shopify/sync", 403],
    ["ai_agent", "POST", "/api/integrations/shopify/sync", 403],
    ["owner", "POST", "/api/integrations/shopify/sync", 409], // allowed, but Shopify is not configured
    ["owner", "POST", "/api/notifications/daily-summary", 200],
    ["manager", "POST", "/api/notifications/daily-summary", 403],
    ["ai_agent", "POST", "/api/notifications/daily-summary", 403],
  ];
  it.each(expectations)("%s %s %s -> %i", async (role, method, path, status) => {
    const { call } = await makeApp();
    expect((await call(method, path, role as never)).status).toBe(status);
  });

  it("cost data is hidden from roles without finance:read", async () => {
    const { call } = await makeApp();
    const mgr = await (await call("GET", "/api/products", "manager")).json();
    expect(mgr.items[0]).not.toHaveProperty("landedCostCents");
    expect(mgr.items[0]).not.toHaveProperty("purchaseCostCents");
    const owner = await (await call("GET", "/api/products", "owner")).json();
    expect(owner.items[0]).toHaveProperty("landedCostCents");
    expect(owner.items[0].economics.length).toBeGreaterThan(0);
  });

  it("the daily financial report needs finance:read even with ai:run", async () => {
    const { call } = await makeApp();
    expect((await call("POST", "/api/ai/financial-report", "manager", { date: "2026-12-14" })).status).toBe(403);
    expect((await call("POST", "/api/ai/financial-report", "owner", { date: "2026-12-14" })).status).toBe(200);
  });

  it("only the owner can approve via the API; AI-run jobs act as the AI agent, not the caller", async () => {
    const { call, approvals } = await makeApp();
    const run = await (await call("POST", "/api/ai/inventory-monitor", "manager")).json();
    expect(run.approvalsRequested.length).toBeGreaterThan(0);
    const id = run.approvalsRequested[0].id;
    expect((await approvals.get(id))!.requestedBy).toBe(AGENT.id);
    expect((await call("POST", `/api/approvals/${id}/approve`, "manager", {})).status).toBe(403);
    expect((await call("POST", `/api/approvals/${id}/approve`, "ai_agent", {})).status).toBe(403);
    const ok = await call("POST", `/api/approvals/${id}/approve`, "owner", { note: "approved" });
    expect(ok.status).toBe(200);
    expect((await ok.json()).status).toBe("approved");
    expect((await call("POST", `/api/approvals/${id}/approve`, "owner", {})).status).toBe(409);
  });

  it("products cannot be created active through the API", async () => {
    const { call } = await makeApp();
    const body = { sku: "MBT-NEW-0001", title: "New Piece", category: "Watches", supplier: "Demo", purchaseCostCents: 100, landedCostCents: 100, sellingPriceCents: 500, shippingCostCents: 0, channelFees: [{ channel: "shopify", feeRateBps: 290, fixedFeeCents: 30 }], availableInventory: 1, fulfillmentMethod: "merchant", status: "active" };
    expect((await call("POST", "/api/products", "manager", body)).status).toBe(403);
    expect((await call("POST", "/api/products", "manager", { ...body, status: "draft" })).status).toBe(201);
    expect((await call("POST", "/api/products", "analyst", { ...body, status: "draft" })).status).toBe(403);
  });
});
