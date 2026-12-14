import type { Product } from "../core/product.js";
import type { CommerceRepository } from "./repositories.js";
import { MemoryCommerce } from "./memory.js";

/**
 * DEMO DATA ONLY. These are illustrative placeholder products, suppliers and costs
 * for development and the dashboard prototype. They are not real offers or real suppliers.
 */
const shopifyFee = { channel: "shopify" as const, feeRateBps: 290, fixedFeeCents: 30 }; // Shopify Payments-style 2.9% + 30c (verify for your plan)
const amazonFee = { channel: "amazon" as const, feeRateBps: 1500, fixedFeeCents: 0 };
const walmartFee = { channel: "walmart" as const, feeRateBps: 1500, fixedFeeCents: 0 };
const ebayFee = { channel: "ebay" as const, feeRateBps: 1325, fixedFeeCents: 40 };

export const DEMO_PRODUCTS: Product[] = [
  { sku: "MBT-WAT-0001", title: "Meridian Automatic Watch, 40mm Champagne Dial", category: "Watches", supplier: "Demo Supplier A",
    purchaseCostCents: 18_500, landedCostCents: 21_200, sellingPriceCents: 54_900, shippingCostCents: 1_200,
    channelFees: [shopifyFee, amazonFee], availableInventory: 24, fulfillmentMethod: "merchant", status: "active" },
  { sku: "MBT-LTH-0001", title: "Atelier Full-Grain Leather Weekender", category: "Leather Goods", supplier: "Demo Supplier B",
    purchaseCostCents: 14_000, landedCostCents: 16_900, sellingPriceCents: 42_500, shippingCostCents: 1_800,
    channelFees: [shopifyFee, ebayFee], availableInventory: 6, fulfillmentMethod: "merchant", status: "active" },
  { sku: "MBT-FRG-0001", title: "Noir Amber Eau de Parfum, 100ml", category: "Fragrance", supplier: "Demo Supplier C",
    purchaseCostCents: 3_800, landedCostCents: 4_600, sellingPriceCents: 16_500, shippingCostCents: 700,
    channelFees: [shopifyFee, amazonFee, walmartFee], availableInventory: 0, fulfillmentMethod: "3pl", status: "active" },
  { sku: "MBT-HOM-0001", title: "Gilded Rim Crystal Tumblers, Set of 4", category: "Home", supplier: "Demo Supplier D",
    purchaseCostCents: 2_900, landedCostCents: 3_700, sellingPriceCents: 12_000, shippingCostCents: 1_100,
    channelFees: [shopifyFee, walmartFee], availableInventory: 40, fulfillmentMethod: "dropship", status: "active" },
  { sku: "MBT-JWL-0001", title: "Vermeil Link Bracelet", category: "Jewelry", supplier: "Demo Supplier A",
    purchaseCostCents: 6_200, landedCostCents: 7_000, sellingPriceCents: 9_900, shippingCostCents: 600,
    channelFees: [shopifyFee, amazonFee], availableInventory: 15, fulfillmentMethod: "merchant", status: "draft" },
];

/** Idempotent: does nothing if the catalog already has products. */
export async function seedDemoStore(store: CommerceRepository = new MemoryCommerce()): Promise<CommerceRepository> {
  if ((await store.listProducts()).length > 0) return store;
  for (const p of DEMO_PRODUCTS) {
    // Products are created as draft and promoted, mirroring the real approval path.
    const target = p.status;
    await store.upsertProduct({ ...p, status: "draft" });
    if (target === "active") {
      await store.upsertProduct({ ...p, status: "pending_approval" });
      await store.upsertProduct(p);
    }
  }
  await store.setStock({ sku: "MBT-WAT-0001", onHand: 26, reserved: 2, safetyStock: 0, fulfillmentMethod: "merchant" });
  await store.setStock({ sku: "MBT-LTH-0001", onHand: 8, reserved: 0, safetyStock: 2, fulfillmentMethod: "merchant" });
  await store.setStock({ sku: "MBT-FRG-0001", onHand: 0, reserved: 0, safetyStock: 0, fulfillmentMethod: "3pl" });
  await store.setHistory({ sku: "MBT-WAT-0001", avgDailySales: 0.8, leadTimeDays: 21 });
  await store.setHistory({ sku: "MBT-LTH-0001", avgDailySales: 0.5, leadTimeDays: 30 });
  await store.setHistory({ sku: "MBT-FRG-0001", avgDailySales: 1.5, leadTimeDays: 10 });
  await store.setHistory({ sku: "MBT-HOM-0001", avgDailySales: 0.6, leadTimeDays: 7 });
  return store;
}

/** DEMO orders, applied through the real order-sync path so stock moves exactly as in production. */
export async function seedDemoOrders(store: CommerceRepository, now = new Date()): Promise<void> {
  const { syncOrders } = await import("../marketplaces/order-sync.js");
  const day = (d: number, h = 10) => new Date(now.getTime() - d * 86_400_000 - h * 3_600_000).toISOString();
  type Line = { sku: string; quantity: number; unitPriceCents: number };
  const shipping = new Map((await store.listProducts()).map((p) => [p.sku, p.shippingCostCents]));
  const mk = (channel: "shopify" | "amazon" | "walmart" | "ebay", id: string, d: number, status: "paid" | "fulfilled" | "partially_refunded" | "cancelled", lines: Line[], refundedCents = 0) => ({
    channel, externalId: `DEMO-${id}`, status, placedAt: day(d), feesCents: null, shippingCostCents: lines.reduce((s, l) => s + (shipping.get(l.sku) ?? 0) * l.quantity, 0),
    refundedCents, subtotalCents: lines.reduce((s, l) => s + l.unitPriceCents * l.quantity, 0), lines,
  });
  const W = { sku: "MBT-WAT-0001", unitPriceCents: 54_900 }, L = { sku: "MBT-LTH-0001", unitPriceCents: 42_500 }, H = { sku: "MBT-HOM-0001", unitPriceCents: 12_000 };
  const byChannel = {
    shopify: [mk("shopify", "1001", 0, "paid", [{ ...W, quantity: 1 }]), mk("shopify", "1002", 1, "fulfilled", [{ ...L, quantity: 1 }, { ...H, quantity: 1 }]),
      mk("shopify", "1003", 3, "fulfilled", [{ ...W, quantity: 2 }]), mk("shopify", "1004", 4, "paid", [{ ...H, quantity: 2 }]),
      mk("shopify", "1005", 5, "partially_refunded", [{ ...L, quantity: 1 }], 5_000), mk("shopify", "1006", 6, "cancelled", [{ ...H, quantity: 1 }])],
    amazon: [mk("amazon", "A-201", 1, "fulfilled", [{ ...W, quantity: 1 }]), mk("amazon", "A-202", 2, "fulfilled", [{ ...W, quantity: 1 }])],
    walmart: [mk("walmart", "W-301", 2, "fulfilled", [{ ...H, quantity: 3 }])],
    ebay: [mk("ebay", "E-401", 3, "fulfilled", [{ ...L, quantity: 1 }])],
  };
  for (const [channel, orders] of Object.entries(byChannel)) {
    await syncOrders(store, { channel: channel as "shopify", configured: true, fetchOrders: async () => orders as never, upsertListing: async () => { throw new Error("demo"); }, setInventory: async () => { throw new Error("demo"); } }, "");
  }
}
