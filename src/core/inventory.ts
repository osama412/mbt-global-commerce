import type { FulfillmentMethod } from "./product.js";

export interface StockLevel {
  sku: string;
  onHand: number;
  reserved: number;
  safetyStock: number;
  fulfillmentMethod: FulfillmentMethod;
}

function assertCount(n: number, label: string) {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`${label} must be a non-negative integer`);
}

/** Units that can be promised to new orders. Never negative. */
export function availableToSell(s: Pick<StockLevel, "onHand" | "reserved" | "safetyStock">): number {
  assertCount(s.onHand, "onHand");
  assertCount(s.reserved, "reserved");
  assertCount(s.safetyStock, "safetyStock");
  return Math.max(0, s.onHand - s.reserved - s.safetyStock);
}

/** Reorder point = expected demand over the lead time + safety stock. */
export function reorderPoint(avgDailySales: number, leadTimeDays: number, safetyStock: number): number {
  if (avgDailySales < 0 || leadTimeDays < 0) throw new RangeError("sales and lead time must be >= 0");
  assertCount(safetyStock, "safetyStock");
  return Math.ceil(avgDailySales * leadTimeDays) + safetyStock;
}

/** Days until stock-out at the current sales rate. Infinity when nothing sells. */
export function daysOfCover(onHand: number, avgDailySales: number): number {
  assertCount(onHand, "onHand");
  if (avgDailySales <= 0) return Number.POSITIVE_INFINITY;
  return Math.floor((onHand / avgDailySales) * 10) / 10;
}

/** Suggested order quantity to cover lead time + target days, rounded up to the case pack. */
export function suggestedReorderQty(params: {
  onHand: number; reserved: number; avgDailySales: number; leadTimeDays: number;
  targetCoverDays: number; safetyStock: number; casePack?: number;
}): number {
  const { onHand, reserved, avgDailySales, leadTimeDays, targetCoverDays, safetyStock } = params;
  const casePack = params.casePack ?? 1;
  if (!Number.isInteger(casePack) || casePack < 1) throw new RangeError("casePack must be a positive integer");
  const need = Math.ceil(avgDailySales * (leadTimeDays + targetCoverDays)) + safetyStock;
  const shortfall = need - (onHand - reserved);
  if (shortfall <= 0) return 0;
  return Math.ceil(shortfall / casePack) * casePack;
}

export type StockAlertLevel = "ok" | "low" | "reorder" | "out_of_stock";

export interface StockAlert {
  sku: string;
  level: StockAlertLevel;
  available: number;
  reorderPoint: number;
  daysOfCover: number;
}

/** Supplier-held stock (dropship) is not monitored for reorder; only availability. */
export function stockAlert(s: StockLevel, avgDailySales: number, leadTimeDays: number): StockAlert {
  const available = availableToSell(s);
  const rop = s.fulfillmentMethod === "dropship" ? 0 : reorderPoint(avgDailySales, leadTimeDays, s.safetyStock);
  const cover = daysOfCover(Math.max(0, s.onHand - s.reserved), avgDailySales);
  let level: StockAlertLevel = "ok";
  if (available === 0) level = "out_of_stock";
  else if (s.onHand - s.reserved <= rop) level = "reorder";
  else if (cover < leadTimeDays * 2) level = "low";
  return { sku: s.sku, level, available, reorderPoint: rop, daysOfCover: cover };
}

/** Reserve units for an order. Throws instead of overselling. */
export function reserve(s: StockLevel, qty: number): StockLevel {
  assertCount(qty, "qty");
  if (qty > s.onHand - s.reserved) throw new Error(`Insufficient stock for ${s.sku}: requested ${qty}`);
  return { ...s, reserved: s.reserved + qty };
}

/** Ship reserved units: decrements both on-hand and reserved. */
export function fulfil(s: StockLevel, qty: number): StockLevel {
  assertCount(qty, "qty");
  if (qty > s.reserved) throw new Error(`Cannot fulfil ${qty} of ${s.sku}: only ${s.reserved} reserved`);
  return { ...s, onHand: s.onHand - qty, reserved: s.reserved - qty };
}

/** Release a reservation (e.g. order cancelled before shipping). */
export function release(s: StockLevel, qty: number): StockLevel {
  assertCount(qty, "qty");
  return { ...s, reserved: Math.max(0, s.reserved - qty) };
}
