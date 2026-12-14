import type { Product } from "../core/product.js";
import { Store } from "./store.js";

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

export function seedDemoStore(store = new Store()): Store {
  for (const p of DEMO_PRODUCTS) {
    // Products are created as draft and promoted, mirroring the real approval path.
    const target = p.status;
    store.upsertProduct({ ...p, status: "draft" });
    if (target === "active") {
      store.upsertProduct({ ...p, status: "pending_approval" });
      store.upsertProduct(p);
    }
  }
  store.setStock({ sku: "MBT-WAT-0001", onHand: 26, reserved: 2, safetyStock: 0, fulfillmentMethod: "merchant" });
  store.setStock({ sku: "MBT-LTH-0001", onHand: 8, reserved: 0, safetyStock: 2, fulfillmentMethod: "merchant" });
  store.setStock({ sku: "MBT-FRG-0001", onHand: 0, reserved: 0, safetyStock: 0, fulfillmentMethod: "3pl" });
  store.setHistory({ sku: "MBT-WAT-0001", avgDailySales: 0.8, leadTimeDays: 21 });
  store.setHistory({ sku: "MBT-LTH-0001", avgDailySales: 0.5, leadTimeDays: 30 });
  store.setHistory({ sku: "MBT-FRG-0001", avgDailySales: 1.5, leadTimeDays: 10 });
  store.setHistory({ sku: "MBT-HOM-0001", avgDailySales: 0.6, leadTimeDays: 7 });
  return store;
}
