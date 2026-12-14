import { fulfil, release, reserve, type StockLevel } from "../core/inventory.js";
import { marketplaceFees } from "../core/profit.js";
import type { Order, Store } from "../db/store.js";
import type { ExternalOrder, MarketplaceAdapter } from "./types.js";

type StockState = Order["stockApplied"];

export interface SyncIssue {
  externalId: string;
  kind: "unknown_sku" | "oversell" | "cancel_after_fulfilment" | "invalid_order";
  detail: string;
}

export interface SyncResult {
  channel: string;
  fetched: number;
  created: number;
  updated: number;
  unchanged: number;
  issues: SyncIssue[];
}

/** Stock state an order should hold given its status. */
export function targetStockState(status: ExternalOrder["status"]): StockState {
  switch (status) {
    case "pending":
    case "paid":
      return "reserved";
    case "fulfilled":
    case "partially_refunded":
    case "refunded": // refunds do not restock automatically; returns are received separately
      return "fulfilled";
    case "cancelled":
      return "released";
  }
}

/** Stock held by suppliers or marketplaces is not decremented locally. */
const EXTERNALLY_HELD = new Set(["dropship", "fba", "wfs"]);

function validate(o: ExternalOrder): string | null {
  if (!o.externalId) return "missing external id";
  if (o.lines.length === 0) return "order has no lines";
  for (const l of o.lines) {
    if (!Number.isInteger(l.quantity) || l.quantity <= 0) return `bad quantity for ${l.sku}`;
    if (!Number.isInteger(l.unitPriceCents) || l.unitPriceCents < 0) return `bad price for ${l.sku}`;
  }
  return null;
}

/**
 * Pull orders from a channel and apply them to the store. Idempotent: running
 * the same sync twice changes nothing. Stock moves only on state transitions.
 */
export async function syncOrders(store: Store, adapter: MarketplaceAdapter, sinceIso: string): Promise<SyncResult> {
  const external = await adapter.fetchOrders(sinceIso);
  const result: SyncResult = { channel: adapter.channel, fetched: external.length, created: 0, updated: 0, unchanged: 0, issues: [] };

  for (const ext of external) {
    const invalid = validate(ext);
    if (invalid) {
      result.issues.push({ externalId: ext.externalId, kind: "invalid_order", detail: invalid });
      continue;
    }
    const unknown = ext.lines.filter((l) => !store.getProduct(l.sku));
    if (unknown.length) {
      result.issues.push({ externalId: ext.externalId, kind: "unknown_sku", detail: unknown.map((l) => l.sku || "(blank)").join(", ") });
      continue;
    }

    const existing = store.getOrder(ext.channel, ext.externalId);
    const from: StockState = existing?.stockApplied ?? "none";
    const to = targetStockState(ext.status);
    const lines = ext.lines.map((l) => {
      const p = store.getProduct(l.sku)!;
      // Cost snapshot is taken once, when the order is first seen.
      const prior = existing?.lines.find((x) => x.sku === l.sku);
      return { ...l, unitLandedCostCents: prior?.unitLandedCostCents ?? p.landedCostCents, fulfillmentMethod: p.fulfillmentMethod };
    });

    const applied = applyStockTransition(store, ext, lines, from, to, result.issues);
    const feesCents = ext.feesCents ?? estimateFees(store, ext);
    const order: Order = {
      id: existing?.id ?? `${ext.channel}:${ext.externalId}`,
      channel: ext.channel,
      externalId: ext.externalId,
      status: ext.status,
      subtotalCents: ext.subtotalCents,
      feesCents,
      shippingCostCents: ext.shippingCostCents,
      refundedCents: ext.refundedCents,
      placedAt: ext.placedAt,
      lines,
      stockApplied: applied,
    };

    if (!existing) result.created++;
    else if (JSON.stringify({ ...existing }) === JSON.stringify(order)) result.unchanged++;
    else result.updated++;
    store.saveOrder(order);
  }
  return result;
}

function estimateFees(store: Store, ext: ExternalOrder): number {
  let total = 0;
  let fixed = 0;
  for (const l of ext.lines) {
    const fee = store.getProduct(l.sku)?.channelFees.find((f) => f.channel === ext.channel);
    if (!fee) continue;
    total += marketplaceFees(l.unitPriceCents * l.quantity, fee.feeRateBps, 0);
    fixed = Math.max(fixed, fee.fixedFeeCents); // fixed fee charged once per order
  }
  return total + fixed;
}

function applyStockTransition(
  store: Store,
  ext: ExternalOrder,
  lines: { sku: string; quantity: number; fulfillmentMethod: string }[],
  from: StockState,
  to: StockState,
  issues: SyncIssue[],
): StockState {
  if (from === to) return from;
  if (from === "fulfilled" && to === "released") {
    issues.push({ externalId: ext.externalId, kind: "cancel_after_fulfilment", detail: "Order cancelled after shipping; stock not restored automatically" });
    return from;
  }
  if (from === "released") return from; // a cancelled order never re-reserves stock

  // Compute every line's new level first, then commit, so an order is all-or-nothing.
  const next = new Map<string, StockLevel>();
  try {
    for (const l of lines) {
      if (EXTERNALLY_HELD.has(l.fulfillmentMethod)) continue;
      let s = next.get(l.sku) ?? store.getStock(l.sku);
      if (!s) continue;
      if (from === "none" && (to === "reserved" || to === "fulfilled")) s = reserve(s, l.quantity);
      if (to === "fulfilled") s = fulfil(s, l.quantity);
      if (to === "released" && from === "reserved") s = release(s, l.quantity);
      next.set(l.sku, s);
    }
  } catch (err) {
    issues.push({ externalId: ext.externalId, kind: "oversell", detail: (err as Error).message });
    return from;
  }
  for (const s of next.values()) store.setStock(s);
  return to === "released" && from === "none" ? "released" : to;
}
