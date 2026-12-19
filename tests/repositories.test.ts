import { afterEach, describe, expect, it } from "vitest";
import { memoryRepositories } from "../src/db/memory.js";
import { postgresRepositories } from "../src/db/postgres.js";
import { AI_AGENT_USER_ID, type Repositories } from "../src/db/repositories.js";
import { DEMO_PRODUCTS, seedDemoOrders, seedDemoStore } from "../src/db/seed.js";
import type { Db } from "../src/db/sql.js";
import { syncOrders } from "../src/marketplaces/order-sync.js";
import { profitReport } from "../src/core/profit.js";
import { orderToSaleLines } from "../src/ai/services/financial-report.js";
import { FakeAdapter, freshPostgres, order } from "./helpers.js";

/**
 * Contract suite: the in-memory repositories (used by unit tests) and the Postgres
 * repositories (used in development and production) must behave identically.
 */
let open: Db[] = [];
afterEach(async () => { for (const d of open) await d.close(); open = []; });

const backends: [string, () => Promise<Repositories>][] = [
  ["memory", async () => memoryRepositories()],
  ["postgres", async () => { const db = await freshPostgres(); open.push(db); return postgresRepositories(db); }],
];

async function demoState(repos: Repositories) {
  await seedDemoStore(repos.commerce);
  await seedDemoOrders(repos.commerce, new Date("2026-12-14T12:00:00Z"));
  const orders = await repos.commerce.listOrders();
  const live = orders.filter((o) => o.status !== "cancelled");
  return { orders, stock: await repos.commerce.listStock(), products: await repos.commerce.listProducts(), profit: profitReport(live.flatMap(orderToSaleLines), live.length) };
}

it("both backends agree to the cent on orders, stock, catalog and profit after the demo sync", async () => {
  const mem = await demoState(await backends[0]![1]());
  const pg = await demoState(await backends[1]![1]());
  expect(mem.orders).toHaveLength(10);
  expect(mem.orders[0]!.placedAt >= mem.orders.at(-1)!.placedAt).toBe(true);
  expect(pg).toEqual(mem);
  expect(mem.profit.revenueCents).toBeGreaterThan(0);
});

describe.each(backends)("repositories (%s)", (_name, fresh) => {
  it("round-trips the demo catalog exactly, including fees and derived availability", async () => {
    const { commerce } = await fresh();
    await seedDemoStore(commerce);
    const products = await commerce.listProducts();
    expect(products.map((p) => p.sku)).toEqual([...DEMO_PRODUCTS.map((p) => p.sku)].sort());
    const watch = (await commerce.getProduct("MBT-WAT-0001"))!;
    const demo = DEMO_PRODUCTS[0]!;
    expect({ ...watch, availableInventory: 0 }).toEqual({ ...demo, availableInventory: 0 });
    expect(watch.availableInventory).toBe(24); // 26 on hand - 2 reserved
    expect((await commerce.getProduct("MBT-LTH-0001"))!.availableInventory).toBe(6); // 8 - safety 2
  });

  it("filters and searches, treating LIKE wildcards literally", async () => {
    const { commerce } = await fresh();
    await seedDemoStore(commerce);
    expect((await commerce.listProducts({ category: "Watches" })).map((p) => p.sku)).toEqual(["MBT-WAT-0001"]);
    expect(await commerce.listProducts({ q: "LEATHER" })).toHaveLength(1);
    expect(await commerce.listProducts({ q: "%" })).toHaveLength(0);
    expect(await commerce.listProducts({ q: "_" })).toHaveLength(0);
    expect((await commerce.listProducts({ status: "draft" })).map((p) => p.sku)).toEqual(["MBT-JWL-0001"]);
  });

  it("enforces product status rules and keeps channel fees in sync on update", async () => {
    const { commerce } = await fresh();
    const p = { ...DEMO_PRODUCTS[4]!, sku: "MBT-TST-0001", status: "draft" as const };
    await expect(commerce.upsertProduct({ ...p, status: "active" })).rejects.toThrow(/approval/);
    await commerce.upsertProduct(p);
    await expect(commerce.upsertProduct({ ...p, status: "active" })).rejects.toThrow(/Invalid status change/);
    await commerce.upsertProduct({ ...p, channelFees: [{ channel: "ebay", feeRateBps: 1325, fixedFeeCents: 40 }], title: "Renamed Bracelet" });
    const back = (await commerce.getProduct("MBT-TST-0001"))!;
    expect(back.channelFees).toEqual([{ channel: "ebay", feeRateBps: 1325, fixedFeeCents: 40 }]);
    expect(back.title).toBe("Renamed Bracelet");
    await expect(commerce.upsertProduct({ ...p, sku: "bad sku" })).rejects.toThrow();
  });

  it("stock and demand history: validation and unknown SKUs", async () => {
    const { commerce } = await fresh();
    await seedDemoStore(commerce);
    await expect(commerce.setStock({ sku: "NOPE-1", onHand: 1, reserved: 0, safetyStock: 0, fulfillmentMethod: "merchant" })).rejects.toThrow();
    await expect(commerce.setStock({ sku: "MBT-WAT-0001", onHand: 1, reserved: 5, safetyStock: 0, fulfillmentMethod: "merchant" })).rejects.toThrow();
    expect(await commerce.getStock("MBT-WAT-0001")).toMatchObject({ onHand: 26, reserved: 2 }); // unchanged
    expect(await commerce.getHistory("MBT-WAT-0001")).toEqual({ sku: "MBT-WAT-0001", avgDailySales: 0.8, leadTimeDays: 21 });
    expect(await commerce.getHistory("MBT-JWL-0001")).toEqual({ sku: "MBT-JWL-0001", avgDailySales: 0, leadTimeDays: 14 });
  });

  it("transactions roll back every write on failure", async () => {
    const { commerce } = await fresh();
    await seedDemoStore(commerce);
    await expect(commerce.transaction(async (tx) => {
      await tx.setStock({ sku: "MBT-WAT-0001", onHand: 1, reserved: 0, safetyStock: 0, fulfillmentMethod: "merchant" });
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect(await commerce.getStock("MBT-WAT-0001")).toMatchObject({ onHand: 26, reserved: 2 });
  });

  it("concurrent syncs of the same order never double-reserve stock", async () => {
    const { commerce } = await fresh();
    await seedDemoStore(commerce);
    const adapter = new FakeAdapter([order({ externalId: "race-1", lines: [{ sku: "MBT-WAT-0001", quantity: 2, unitPriceCents: 54_900 }] })]);
    const results = await Promise.all([syncOrders(commerce, adapter, ""), syncOrders(commerce, adapter, ""), syncOrders(commerce, adapter, "")]);
    expect(results.reduce((n, r) => n + r.created, 0)).toBe(1);
    expect(await commerce.getStock("MBT-WAT-0001")).toMatchObject({ onHand: 26, reserved: 4 });
  });

  it("users: case-insensitive email, failed-login lockout, owner count", async () => {
    const { users } = await fresh();
    const u = await users.create({ email: "Person@Example.com", displayName: "P", role: "manager", passwordHash: "scrypt$x" });
    expect((await users.findByEmail("person@example.COM"))!.id).toBe(u.id);
    await expect(users.create({ email: "PERSON@example.com", displayName: "Q", role: "analyst" })).rejects.toThrow(/duplicate/);
    const lock = "2030-01-01T00:00:00.000Z";
    for (let i = 0; i < 2; i++) expect((await users.recordFailedLogin(u.id, 3, lock))!.lockedUntil).toBeNull();
    const locked = (await users.recordFailedLogin(u.id, 3, lock))!;
    expect(locked.lockedUntil).toBe(lock);
    expect(locked.failedLoginCount).toBe(0);
    expect((await users.findById(AI_AGENT_USER_ID))!.isServiceAccount).toBe(true);
    const owners = await users.countActiveOwners();
    const o = await users.create({ email: "o2@example.com", displayName: "O", role: "owner" });
    expect(await users.countActiveOwners()).toBe(owners + 1);
    await users.update(o.id, { isActive: false });
    expect(await users.countActiveOwners()).toBe(owners);
    expect(await users.findById("not-a-uuid")).toBeUndefined();
  });

  it("sessions and API tokens: revoke one, revoke all but current", async () => {
    const { users, sessions, apiTokens } = await fresh();
    const u = await users.create({ email: "s@example.com", displayName: "S", role: "analyst" });
    const base = { userId: u.id, createdAt: "2026-12-14T10:00:00.000Z", lastSeenAt: "2026-12-14T10:00:00.000Z", expiresAt: "2026-12-14T22:00:00.000Z", reauthenticatedAt: "2026-12-14T10:00:00.000Z", revokedAt: null, ip: "203.0.113.9", userAgent: "test" };
    await sessions.create({ ...base, idHash: "a".repeat(64) });
    await sessions.create({ ...base, idHash: "b".repeat(64) });
    await sessions.create({ ...base, idHash: "c".repeat(64) });
    expect(await sessions.get("a".repeat(64))).toEqual({ ...base, idHash: "a".repeat(64) });
    expect(await sessions.revokeAllForUser(u.id, "2026-12-14T11:00:00.000Z", "a".repeat(64))).toBe(2);
    expect((await sessions.get("a".repeat(64)))!.revokedAt).toBeNull();
    expect((await sessions.get("b".repeat(64)))!.revokedAt).toBe("2026-12-14T11:00:00.000Z");

    const t = await apiTokens.create({ userId: AI_AGENT_USER_ID, name: "sync", tokenHash: "d".repeat(64), expiresAt: null });
    expect((await apiTokens.findByHash("d".repeat(64)))!.id).toBe(t.id);
    await apiTokens.revoke(t.id, "2026-12-14T11:00:00.000Z");
    expect((await apiTokens.findByHash("d".repeat(64)))!.revokedAt).toBe("2026-12-14T11:00:00.000Z");
  });

  it("sessions: list only a user's live sessions, most recently active first", async () => {
    const { users, sessions } = await fresh();
    const u = await users.create({ email: "l@example.com", displayName: "L", role: "owner" });
    const other = await users.create({ email: "o@example.com", displayName: "O", role: "analyst" });
    const base = { userId: u.id, createdAt: "2026-12-14T10:00:00.000Z", lastSeenAt: "2026-12-14T10:00:00.000Z", expiresAt: "2026-12-14T22:00:00.000Z", reauthenticatedAt: "2026-12-14T10:00:00.000Z", revokedAt: null, ip: null, userAgent: null };
    await sessions.create({ ...base, idHash: "1".repeat(64) });
    await sessions.create({ ...base, idHash: "2".repeat(64), lastSeenAt: "2026-12-14T10:30:00.000Z" });
    await sessions.create({ ...base, idHash: "3".repeat(64), revokedAt: "2026-12-14T10:05:00.000Z" });
    await sessions.create({ ...base, idHash: "4".repeat(64), expiresAt: "2026-12-14T10:10:00.000Z" });
    await sessions.create({ ...base, idHash: "5".repeat(64), userId: other.id });
    const live = await sessions.listActiveForUser(u.id, "2026-12-14T11:00:00.000Z");
    expect(live.map((x) => x.idHash)).toEqual(["2".repeat(64), "1".repeat(64)]);
    expect(await sessions.listActiveForUser("not-a-uuid", "2026-12-14T11:00:00.000Z")).toEqual([]);
  });

  it("recovery codes: replace a set atomically, use each code once, revoke without deleting", async () => {
    const { users, recoveryCodes } = await fresh();
    const u = await users.create({ email: "r@example.com", displayName: "R", role: "owner" });
    const v = await users.create({ email: "v@example.com", displayName: "V", role: "manager" });
    const h = (c: string) => c.repeat(64);
    expect(await recoveryCodes.status(u.id)).toEqual({ remaining: 0, total: 0, createdAt: null });
    expect(await recoveryCodes.replaceForUser(u.id, ["a", "b", "c"].map(h), "2026-12-14T10:00:00.000Z", null))
      .toEqual({ ok: true, previousRevoked: 0, createdAt: "2026-12-14T10:00:00.000Z" });
    expect(await recoveryCodes.status(u.id)).toEqual({ remaining: 3, total: 3, createdAt: "2026-12-14T10:00:00.000Z" });
    expect(await recoveryCodes.consume(u.id, h("a"), "2026-12-14T10:05:00.000Z")).toBe(true);
    expect(await recoveryCodes.consume(u.id, h("a"), "2026-12-14T10:06:00.000Z")).toBe(false); // single use
    expect(await recoveryCodes.consume(v.id, h("b"), "2026-12-14T10:06:00.000Z")).toBe(false); // bound to its user
    expect(await recoveryCodes.consume(u.id, h("6"), "2026-12-14T10:06:00.000Z")).toBe(false);
    expect(await recoveryCodes.status(u.id)).toEqual({ remaining: 2, total: 3, createdAt: "2026-12-14T10:00:00.000Z" });

    // Regenerating revokes the two unused codes; the old codes stop working, the new set is current.
    expect(await recoveryCodes.replaceForUser(u.id, ["7", "d", "e"].map(h), "2026-12-14T11:00:00.000Z", "2026-12-14T10:00:00.000Z"))
      .toEqual({ ok: true, previousRevoked: 2, createdAt: "2026-12-14T11:00:00.000Z" });
    expect(await recoveryCodes.status(u.id)).toEqual({ remaining: 3, total: 3, createdAt: "2026-12-14T11:00:00.000Z" });
    expect(await recoveryCodes.consume(u.id, h("c"), "2026-12-14T11:01:00.000Z")).toBe(false);
    expect(await recoveryCodes.consume(u.id, h("b"), "2026-12-14T11:01:00.000Z")).toBe(false); // revoked with the old set
    expect(await recoveryCodes.consume(u.id, h("7"), "2026-12-14T11:01:00.000Z")).toBe(true);
    const current = "2026-12-14T11:00:00.000Z";
    await expect(recoveryCodes.replaceForUser(u.id, [h("8"), h("8")], "2026-12-14T12:00:00.000Z", current)).rejects.toThrow(/duplicate/);
    await expect(recoveryCodes.replaceForUser(u.id, [h("9"), h("a")], "2026-12-14T12:00:00.000Z", current)).rejects.toThrow(/duplicate/); // never reissue an old code
    expect(await recoveryCodes.status(u.id)).toEqual({ remaining: 2, total: 3, createdAt: "2026-12-14T11:00:00.000Z" }); // failed replace changed nothing

    // A request that saw an older set (or none) is refused and changes nothing: a later request already replaced it.
    expect(await recoveryCodes.replaceForUser(u.id, ["f"].map(h), "2026-12-14T12:30:00.000Z", "2026-12-14T10:00:00.000Z")).toEqual({ ok: false, current });
    expect(await recoveryCodes.replaceForUser(u.id, ["f"].map(h), "2026-12-14T12:30:00.000Z", null)).toEqual({ ok: false, current });
    expect(await recoveryCodes.status(u.id)).toEqual({ remaining: 2, total: 3, createdAt: current });
    expect(await recoveryCodes.consume(u.id, h("f"), "2026-12-14T12:31:00.000Z")).toBe(false);

    expect(await recoveryCodes.revokeAllForUser(u.id, "2026-12-14T13:00:00.000Z")).toBe(2);
    expect(await recoveryCodes.status(u.id)).toEqual({ remaining: 0, total: 0, createdAt: null });
    expect(await recoveryCodes.consume(u.id, h("d"), "2026-12-14T13:01:00.000Z")).toBe(false);
    expect(await recoveryCodes.status("not-a-uuid")).toEqual({ remaining: 0, total: 0, createdAt: null });
  });

  it("recovery codes: a clock that reads earlier than the latest set never dates a revocation or a use before a set", async () => {
    const { users, recoveryCodes } = await fresh();
    const u = await users.create({ email: "c@example.com", displayName: "C", role: "owner" });
    const h = (c: string) => c.repeat(64);
    const t2 = "2026-12-14T10:00:00.002Z", t1 = "2026-12-14T10:00:00.001Z";
    await recoveryCodes.replaceForUser(u.id, ["a", "b"].map(h), t2, null);
    // The next request read its time just before the first one: the new set is dated with the latest time instead.
    expect(await recoveryCodes.replaceForUser(u.id, ["c", "d"].map(h), t1, t2)).toEqual({ ok: true, previousRevoked: 2, createdAt: t2 });
    expect(await recoveryCodes.status(u.id)).toEqual({ remaining: 2, total: 2, createdAt: t2 });
    expect(await recoveryCodes.consume(u.id, h("c"), t1)).toBe(true); // a use is never dated before its set
    expect(await recoveryCodes.consume(u.id, h("a"), t2)).toBe(false); // the old set is revoked
    expect(await recoveryCodes.revokeAllForUser(u.id, t1)).toBe(1); // nor is a revocation
    expect(await recoveryCodes.status(u.id)).toEqual({ remaining: 0, total: 0, createdAt: null });
  });

  it("rate-limit counters are per key and per window", async () => {
    const { rateLimits } = await fresh();
    const w1 = "2026-12-14T10:00:00.000Z", w2 = "2026-12-14T10:01:00.000Z";
    expect(await rateLimits.hit("login:1.2.3.4", w1)).toBe(1);
    expect(await rateLimits.hit("login:1.2.3.4", w1)).toBe(2);
    expect(await rateLimits.hit("login:5.6.7.8", w1)).toBe(1);
    expect(await rateLimits.hit("login:1.2.3.4", w2)).toBe(1);
    await rateLimits.prune(w2);
    expect(await rateLimits.hit("login:1.2.3.4", w1)).toBe(1);
  });
  it("one-time tokens: single use, expiry, purpose and invalidation", async () => {
    const { oneTimeTokens, users } = await fresh();
    const u = await users.create({ email: "reset@x.test", displayName: "R", role: "manager" });
    const t0 = "2026-12-14T10:00:00.000Z", exp = "2026-12-14T10:30:00.000Z";
    await oneTimeTokens.create({ tokenHash: "a".repeat(64), purpose: "password_reset", userId: u.id, createdAt: t0, expiresAt: exp });
    await oneTimeTokens.create({ tokenHash: "b".repeat(64), purpose: "setup", userId: null, createdAt: t0, expiresAt: exp });
    expect(await oneTimeTokens.consume("a".repeat(64), "setup", t0)).toBeUndefined(); // wrong purpose
    expect(await oneTimeTokens.peek("a".repeat(64), "password_reset", t0)).toMatchObject({ userId: u.id, usedAt: null });
    expect(await oneTimeTokens.consume("a".repeat(64), "password_reset", exp)).toBeUndefined(); // expired at the boundary
    const used = await oneTimeTokens.consume("a".repeat(64), "password_reset", "2026-12-14T10:10:00.000Z");
    expect(used).toMatchObject({ userId: u.id, usedAt: "2026-12-14T10:10:00.000Z" });
    expect(await oneTimeTokens.consume("a".repeat(64), "password_reset", "2026-12-14T10:11:00.000Z")).toBeUndefined(); // single use
    expect(await oneTimeTokens.hasLive("setup", t0)).toBe(true);
    const results = await Promise.all([1, 2, 3].map(() => oneTimeTokens.consume("b".repeat(64), "setup", t0)));
    expect(results.filter(Boolean)).toHaveLength(1); // concurrent consumers: exactly one wins
    await oneTimeTokens.create({ tokenHash: "c".repeat(64), purpose: "password_reset", userId: u.id, createdAt: t0, expiresAt: exp });
    expect(await oneTimeTokens.invalidate("password_reset", u.id, t0)).toBe(1);
    expect(await oneTimeTokens.hasLive("password_reset", t0)).toBe(false);
  });

  it("AI usage: totals by window, breakdown by service and model, recent runs", async () => {
    const { aiUsage } = await fresh();
    const run = (service: string, model: string, cost: number, at: string) => aiUsage.record({
      service, model, status: "succeeded", inputTokens: 100, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 0,
      costMicroUsd: cost, priceKnown: true, note: null, createdAt: at,
    });
    await run("listing", "claude-opus-5-5", 1000, "2026-11-30T23:59:59.000Z");
    await run("listing", "claude-opus-5-5", 2000, "2026-12-01T00:00:00.000Z");
    await run("marketing", "claude-opus-4-8", 500, "2026-12-14T09:00:00.000Z");
    expect(await aiUsage.totals("2026-12-01T00:00:00.000Z")).toEqual({ runs: 2, inputTokens: 200, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 0, costMicroUsd: 2500 });
    expect((await aiUsage.totals("2026-12-01T00:00:00.000Z", "2026-12-14T00:00:00.000Z")).costMicroUsd).toBe(2000);
    const b = await aiUsage.breakdown("2026-12-01T00:00:00.000Z");
    expect(b.map((x) => [x.kind, x.key, x.totals.costMicroUsd])).toEqual([
      ["model", "claude-opus-5-5", 2000], ["model", "claude-opus-4-8", 500],
      ["service", "listing", 2000], ["service", "marketing", 500],
    ]);
    expect((await aiUsage.recent(2)).map((r) => r.service)).toEqual(["marketing", "listing"]);
  });

  it("webhook deliveries are recorded once per source", async () => {
    const { webhooks } = await fresh();
    const at = "2026-12-14T10:00:00.000Z";
    expect(await webhooks.recordOnce("shopify", "w1", "orders/create", at)).toBe(true);
    expect(await webhooks.recordOnce("shopify", "w1", "orders/create", at)).toBe(false);
    expect(await webhooks.recordOnce("other", "w1", "x", at)).toBe(true);
  });

  it("emergency stop switch and once-per-slot job claims", async () => {
    const { ops } = await fresh();
    expect(await ops.getStop()).toEqual({ active: false, reason: null, changedBy: null, changedAt: null });
    await ops.setStop({ active: true, reason: "check supplier", changedBy: "u1", changedAt: "2026-12-14T10:00:00.000Z" });
    expect(await ops.getStop()).toEqual({ active: true, reason: "check supplier", changedBy: "u1", changedAt: "2026-12-14T10:00:00.000Z" });
    await ops.setStop({ active: false, reason: null, changedBy: "u2", changedAt: "2026-12-14T11:00:00.000Z" });
    expect((await ops.getStop()).active).toBe(false);

    const [a, b] = await Promise.all([ops.claimJob("j", "daily:1", "2026-12-14T06:00:00.000Z"), ops.claimJob("j", "daily:1", "2026-12-14T06:00:00.000Z")]);
    expect([a, b].filter(Boolean)).toHaveLength(1); // concurrent claims: exactly one winner
    const id = (a ?? b)!;
    await ops.finishJob(id, "succeeded", "ok", "2026-12-14T06:01:00.000Z");
    expect(await ops.claimJob("j", "daily:2", "2026-12-15T06:00:00.000Z")).not.toBeNull();
    const recent = await ops.recentJobs(10);
    expect(recent.map((r) => r.slot)).toEqual(["daily:2", "daily:1"]);
    expect(recent[1]).toMatchObject({ job: "j", status: "succeeded", detail: "ok", finishedAt: "2026-12-14T06:01:00.000Z", attempts: 1 });
  });

  it("interrupted runs are marked failed, retried by exactly one caller, and a late finish cannot overwrite a newer attempt", async () => {
    const { ops } = await fresh();
    const id = (await ops.claimJob("j", "daily:1", "2026-12-14T07:00:00.000Z"))!;
    // Not stale yet: nothing changes.
    expect(await ops.failStaleJobs("j", "2026-12-14T07:00:00.000Z", "2026-12-14T07:20:00.000Z", "Interrupted")).toEqual([]);
    expect(await ops.failStaleJobs("j", "2026-12-14T07:10:00.000Z", "2026-12-14T07:40:00.000Z", "Interrupted")).toEqual([{ slot: "daily:1", attempts: 1 }]);
    expect((await ops.recentJobs(1))[0]).toMatchObject({ status: "failed", detail: "Interrupted", finishedAt: "2026-12-14T07:40:00.000Z" });
    // Too soon after the failure: not retried.
    expect(await ops.retryJob("j", "daily:1", "2026-12-14T07:50:00.000Z", { failedBefore: "2026-12-14T07:20:00.000Z", maxAttempts: 3 })).toBeNull();
    // Two callers at once: exactly one gets attempt 2.
    const opts = { failedBefore: "2026-12-14T08:10:00.000Z", maxAttempts: 3 };
    const [a, b] = await Promise.all([ops.retryJob("j", "daily:1", "2026-12-14T08:10:00.000Z", opts), ops.retryJob("j", "daily:1", "2026-12-14T08:10:00.000Z", opts)]);
    expect([a, b].filter(Boolean)).toEqual([{ id, attempt: 2 }]);
    expect((await ops.recentJobs(1))[0]).toMatchObject({ status: "running", attempts: 2, finishedAt: null, detail: null, startedAt: "2026-12-14T08:10:00.000Z" });
    // The interrupted first attempt finishing late cannot overwrite attempt 2.
    expect(await ops.finishJob(id, "succeeded", "late", "2026-12-14T08:11:00.000Z", 1)).toBe(false);
    expect(await ops.finishJob(id, "failed", "again", "2026-12-14T08:12:00.000Z", 2)).toBe(true);
    expect(await ops.retryJob("j", "daily:1", "2026-12-14T09:00:00.000Z", { failedBefore: "2026-12-14T09:00:00.000Z", maxAttempts: 3 })).toEqual({ id, attempt: 3 });
    expect(await ops.finishJob(id, "failed", "third", "2026-12-14T09:01:00.000Z", 3)).toBe(true);
    // Out of attempts.
    expect(await ops.retryJob("j", "daily:1", "2026-12-14T10:00:00.000Z", { failedBefore: "2026-12-14T10:00:00.000Z", maxAttempts: 3 })).toBeNull();
    // Succeeded and skipped runs are never retried.
    const ok = (await ops.claimJob("j", "daily:2", "2026-12-15T07:00:00.000Z"))!;
    await ops.finishJob(ok, "succeeded", "ok", "2026-12-15T07:01:00.000Z");
    expect(await ops.retryJob("j", "daily:2", "2026-12-15T09:00:00.000Z", { failedBefore: "2026-12-15T09:00:00.000Z", maxAttempts: 3 })).toBeNull();
  });
});
