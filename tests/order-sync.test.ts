import { describe, expect, it, vi } from "vitest";
import { seedDemoStore } from "../src/db/seed.js";
import { syncOrders, targetStockState } from "../src/marketplaces/order-sync.js";
import { ShopifyAdapter, mapShopifyStatus, moneyToCents } from "../src/marketplaces/adapters/shopify.js";
import { createAmazonAdapter } from "../src/marketplaces/adapters/stubs.js";
import { MarketplaceNotConfiguredError } from "../src/marketplaces/types.js";
import { FakeAdapter, order } from "./helpers.js";

// Seed: MBT-WAT-0001 onHand 26, reserved 2.
describe("order synchronization", () => {
  it("creates an order once and reserves stock once (idempotent)", async () => {
    const store = await seedDemoStore();
    const adapter = new FakeAdapter([order({ externalId: "gid://shopify/Order/1" })]);
    const first = await syncOrders(store, adapter, "2026-12-01");
    expect(first).toMatchObject({ fetched: 1, created: 1, updated: 0, issues: [] });
    expect((await store.getStock("MBT-WAT-0001"))).toMatchObject({ onHand: 26, reserved: 3 });
    const second = await syncOrders(store, adapter, "2026-12-01");
    expect(second).toMatchObject({ created: 0, updated: 0, unchanged: 1 });
    expect((await store.getStock("MBT-WAT-0001"))).toMatchObject({ onHand: 26, reserved: 3 });
  });

  it("moves reserved stock out on fulfilment", async () => {
    const store = await seedDemoStore();
    const adapter = new FakeAdapter([order({ externalId: "1" })]);
    await syncOrders(store, adapter, "x");
    adapter.orders[0]!.status = "fulfilled";
    const r = await syncOrders(store, adapter, "x");
    expect(r.updated).toBe(1);
    expect((await store.getStock("MBT-WAT-0001"))).toMatchObject({ onHand: 25, reserved: 2 });
    await syncOrders(store, adapter, "x");
    expect((await store.getStock("MBT-WAT-0001"))).toMatchObject({ onHand: 25, reserved: 2 });
  });

  it("an order first seen as fulfilled decrements on-hand directly", async () => {
    const store = await seedDemoStore();
    await syncOrders(store, new FakeAdapter([order({ externalId: "1", status: "fulfilled" })]), "x");
    expect((await store.getStock("MBT-WAT-0001"))).toMatchObject({ onHand: 25, reserved: 2 });
  });

  it("cancellation before shipping releases the reservation and never re-reserves", async () => {
    const store = await seedDemoStore();
    const adapter = new FakeAdapter([order({ externalId: "1", lines: [{ sku: "MBT-WAT-0001", quantity: 3, unitPriceCents: 54_900 }] })]);
    await syncOrders(store, adapter, "x");
    expect((await store.getStock("MBT-WAT-0001"))!.reserved).toBe(5);
    adapter.orders[0]!.status = "cancelled";
    await syncOrders(store, adapter, "x");
    expect((await store.getStock("MBT-WAT-0001"))).toMatchObject({ onHand: 26, reserved: 2 });
    adapter.orders[0]!.status = "paid"; // bogus resurrection from the channel
    await syncOrders(store, adapter, "x");
    expect((await store.getStock("MBT-WAT-0001"))!.reserved).toBe(2);
  });

  it("cancellation after fulfilment is flagged, not auto-restocked", async () => {
    const store = await seedDemoStore();
    const adapter = new FakeAdapter([order({ externalId: "1", status: "fulfilled" })]);
    await syncOrders(store, adapter, "x");
    adapter.orders[0]!.status = "cancelled";
    const r = await syncOrders(store, adapter, "x");
    expect(r.issues.map((i) => i.kind)).toEqual(["cancel_after_fulfilment"]);
    expect((await store.getStock("MBT-WAT-0001"))!.onHand).toBe(25);
  });

  it("flags oversells without changing stock (all-or-nothing per order)", async () => {
    const store = await seedDemoStore();
    const adapter = new FakeAdapter([order({ externalId: "1", lines: [
      { sku: "MBT-WAT-0001", quantity: 1, unitPriceCents: 54_900 },
      { sku: "MBT-LTH-0001", quantity: 50, unitPriceCents: 42_500 },
    ] })]);
    const r = await syncOrders(store, adapter, "x");
    expect(r.issues[0]!.kind).toBe("oversell");
    expect((await store.getStock("MBT-WAT-0001"))!.reserved).toBe(2); // watch line NOT reserved
    expect((await store.getOrder("shopify", "1"))!.stockApplied).toBe("none");
  });

  it("skips unknown SKUs and invalid orders with an issue instead of crashing", async () => {
    const store = await seedDemoStore();
    const r = await syncOrders(store, new FakeAdapter([
      order({ externalId: "1", lines: [{ sku: "NOPE-1", quantity: 1, unitPriceCents: 100 }] }),
      order({ externalId: "2", lines: [{ sku: "MBT-WAT-0001", quantity: 0, unitPriceCents: 100 }] }),
      order({ externalId: "3", lines: [] }),
    ]), "x");
    expect(r.issues.map((i) => i.kind)).toEqual(["unknown_sku", "invalid_order", "invalid_order"]);
    expect((await store.listOrders())).toHaveLength(0);
  });

  it("does not decrement local stock for dropship items", async () => {
    const store = await seedDemoStore();
    const before = (await store.getStock("MBT-HOM-0001"))!;
    await syncOrders(store, new FakeAdapter([order({ externalId: "1", lines: [{ sku: "MBT-HOM-0001", quantity: 2, unitPriceCents: 12_000 }] })]), "x");
    expect((await store.getStock("MBT-HOM-0001"))).toEqual(before);
  });

  it("estimates fees from the fee schedule and snapshots landed cost", async () => {
    const store = await seedDemoStore();
    await syncOrders(store, new FakeAdapter([order({ externalId: "1" })]), "x");
    const o = (await store.getOrder("shopify", "1"))!;
    expect(o.feesCents).toBe(1_592 + 30);
    expect(o.lines[0]!.unitLandedCostCents).toBe(21_200);
  });

  it("maps order statuses to stock states", () => {
    expect(targetStockState("paid")).toBe("reserved");
    expect(targetStockState("refunded")).toBe("fulfilled");
    expect(targetStockState("cancelled")).toBe("released");
  });
});

describe("Shopify adapter", () => {
  it("parses money strings exactly", () => {
    expect(moneyToCents("549.00")).toBe(54_900);
    expect(moneyToCents("0.1")).toBe(10);
    expect(moneyToCents("19.99")).toBe(1_999);
    expect(() => moneyToCents("1.234")).toThrow();
  });

  it("maps Shopify statuses", () => {
    expect(mapShopifyStatus({ cancelledAt: "2026-01-01", displayFinancialStatus: "PAID", displayFulfillmentStatus: "FULFILLED" })).toBe("cancelled");
    expect(mapShopifyStatus({ cancelledAt: null, displayFinancialStatus: "PARTIALLY_REFUNDED", displayFulfillmentStatus: "FULFILLED" })).toBe("partially_refunded");
    expect(mapShopifyStatus({ cancelledAt: null, displayFinancialStatus: "PAID", displayFulfillmentStatus: "FULFILLED" })).toBe("fulfilled");
    expect(mapShopifyStatus({ cancelledAt: null, displayFinancialStatus: "PAID", displayFulfillmentStatus: "UNFULFILLED" })).toBe("paid");
    expect(mapShopifyStatus({ cancelledAt: null, displayFinancialStatus: "PENDING", displayFulfillmentStatus: null })).toBe("pending");
  });

  it("paginates the Admin GraphQL orders query and sends the token only in the header", async () => {
    const node = (id: string) => ({ id, createdAt: "2026-12-14T00:00:00Z", cancelledAt: null, displayFinancialStatus: "PAID", displayFulfillmentStatus: "UNFULFILLED",
      currentSubtotalPriceSet: { shopMoney: { amount: "549.00" } }, totalRefundedSet: { shopMoney: { amount: "0.00" } },
      lineItems: { nodes: [{ sku: "MBT-WAT-0001", quantity: 1, originalUnitPriceSet: { shopMoney: { amount: "549.00" } } }] } });
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { orders: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [node("A")] } } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node("B")] } } })));
    const a = new ShopifyAdapter({ storeDomain: "dev.myshopify.com", accessToken: "shpat_test_token", apiVersion: "2026-10" }, fetchFn as unknown as typeof fetch);
    const orders = await a.fetchOrders("2026-12-01");
    expect(orders.map((o) => o.externalId)).toEqual(["A", "B"]);
    expect(orders[0]!.subtotalCents).toBe(54_900);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://dev.myshopify.com/admin/api/2026-10/graphql.json");
    expect(init.headers["X-Shopify-Access-Token"]).toBe("shpat_test_token");
    expect(init.body).not.toContain("shpat_test_token");
    expect(JSON.parse(fetchFn.mock.calls[1]![1].body).variables.after).toBe("c1");
  });

  it("refuses to fetch when not configured", async () => {
    await expect(new ShopifyAdapter(null).fetchOrders("x")).rejects.toBeInstanceOf(MarketplaceNotConfiguredError);
    await expect(createAmazonAdapter().fetchOrders("x")).rejects.toBeInstanceOf(MarketplaceNotConfiguredError);
  });
});
