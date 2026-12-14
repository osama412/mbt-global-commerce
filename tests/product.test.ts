import { describe, expect, it } from "vitest";
import { ProductSchema, canTransition, computeLandedCost, SKU_PATTERN } from "../src/core/product.js";
import { MemoryCommerce } from "../src/db/memory.js";
import { DEMO_PRODUCTS, seedDemoStore } from "../src/db/seed.js";

const base = { ...DEMO_PRODUCTS[0]!, status: "draft" as const };

describe("product data", () => {
  it("accepts every demo product", () => {
    for (const p of DEMO_PRODUCTS) expect(() => ProductSchema.parse(p)).not.toThrow();
  });

  it.each(["mbt-wat-1", "-MBT", "MBT-", "AB", "MBT WAT 1", "MBT_WAT", "A".repeat(41)])("rejects bad SKU %s", (sku) => {
    expect(SKU_PATTERN.test(sku)).toBe(false);
    expect(ProductSchema.safeParse({ ...base, sku }).success).toBe(false);
  });

  it("rejects negative or fractional money", () => {
    expect(ProductSchema.safeParse({ ...base, purchaseCostCents: -1 }).success).toBe(false);
    expect(ProductSchema.safeParse({ ...base, sellingPriceCents: 10.5 }).success).toBe(false);
  });

  it("rejects landed cost below purchase cost", () => {
    const r = ProductSchema.safeParse({ ...base, landedCostCents: base.purchaseCostCents - 1 });
    expect(r.success).toBe(false);
  });

  it("rejects duplicate channel fee entries and fee rates over 100%", () => {
    expect(ProductSchema.safeParse({ ...base, channelFees: [base.channelFees[0], base.channelFees[0]] }).success).toBe(false);
    expect(ProductSchema.safeParse({ ...base, channelFees: [{ channel: "amazon", feeRateBps: 10_001, fixedFeeCents: 0 }] }).success).toBe(false);
  });

  it("requires a price for active products", () => {
    expect(ProductSchema.safeParse({ ...base, status: "active", sellingPriceCents: 0 }).success).toBe(false);
  });

  it("computes landed cost from its components", () => {
    expect(computeLandedCost({ purchaseCostCents: 10_000, inboundFreightCents: 800, dutiesCents: 650, otherCostCents: 50 })).toBe(11_500);
    expect(computeLandedCost({ purchaseCostCents: 10_000 })).toBe(10_000);
  });

  it("only allows going live through pending_approval", () => {
    expect(canTransition("draft", "active")).toBe(false);
    expect(canTransition("research", "active")).toBe(false);
    expect(canTransition("pending_approval", "active")).toBe(true);
    expect(canTransition("paused", "active")).toBe(false);
    expect(canTransition("archived", "draft")).toBe(false);
  });

  it("store refuses new products created directly as active and invalid transitions", async () => {
    const store = new MemoryCommerce();
    await expect(store.upsertProduct({ ...base, status: "active" })).rejects.toThrow(/approval/);
    await store.upsertProduct(base);
    await expect(store.upsertProduct({ ...base, status: "active" })).rejects.toThrow(/Invalid status change/);
  });

  it("seeded store supports search and filtering", async () => {
    const store = await seedDemoStore();
    expect((await store.listProducts({ category: "Watches" })).map((p) => p.sku)).toEqual(["MBT-WAT-0001"]);
    expect(await store.listProducts({ q: "leather" })).toHaveLength(1);
    expect((await store.listProducts({ status: "draft" })).map((p) => p.sku)).toEqual(["MBT-JWL-0001"]);
  });
});
