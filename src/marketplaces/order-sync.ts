import { fulfil, release, reserve, type StockLevel } from "../core/inventory.js";
import { canonicalJson } from "../core/canonical.js";
import { orderKey } from "../core/order.js";
import type { Product } from "../core/product.js";
import { marketplaceFees } from "../core/profit.js";
import type { Order } from "../core/order.js";
import type { CommerceRepository } from "../db/repositories.js";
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
 * Each order is applied in its own transaction with its stock rows locked, so an
 * order is all-or-nothing and concurrent syncs cannot oversell.
 */
export async function syncOrders(store: CommerceRepository, adapter: MarketplaceAdapter, sinceIso: string): Promise<SyncResult> {
  return applyExternalOrders(store, adapter.channel, await adapter.fetchOrders(sinceIso));
}

/** Apply orders that arrived some other way (e.g. a verified webhook). Same rules as syncOrders. */
export async function applyExternalOrders(store: CommerceRepository, channel: string, external: ExternalOrder[]): Promise<SyncResult> {
  const result: SyncResult = { channel, fetched: external.length, created: 0, updated: 0, unchanged: 0, issues: [] };

  for (const ext of external) {
    const invalid = validate(ext);
    if (invalid) {
      result.issues.push({ externalId: ext.externalId, kind: "invalid_order", detail: invalid });
      continue;
    }
    const outcome = await store.transaction((tx) => applyOrder(tx, ext, result.issues));
    if (outcome) result[outcome]++;
  }
  return result;
}

async function applyOrder(tx: CommerceRepository, ext: ExternalOrder, issues: SyncIssue[]): Promise<"created" | "updated" | "unchanged" | null> {
  const products = new Map<string, Product>();
  for (const l of ext.lines) {
    const p = await tx.getProduct(l.sku);
    if (p) products.set(l.sku, p);
  }
  const unknown = ext.lines.filter((l) => !products.has(l.sku));
  if (unknown.length) {
    issues.push({ externalId: ext.externalId, kind: "unknown_sku", detail: unknown.map((l) => l.sku || "(blank)").join(", ") });
    return null;
  }

  const existing = await tx.getOrder(ext.channel, ext.externalId);
  const from: StockState = existing?.stockApplied ?? "none";
  const to = targetStockState(ext.status);
  const lines = ext.lines.map((l) => {
    const p = products.get(l.sku)!;
    // Cost snapshot is taken once, when the order is first seen.
    const prior = existing?.lines.find((x) => x.sku === l.sku);
    return { ...l, unitLandedCostCents: prior?.unitLandedCostCents ?? p.landedCostCents, fulfillmentMethod: prior?.fulfillmentMethod ?? p.fulfillmentMethod };
  });

  const applied = await applyStockTransition(tx, ext, lines, from, to, issues);
  const feesCents = ext.feesCents ?? estimateFees(products, ext);
  const order: Order = {
    id: orderKey(ext.channel, ext.externalId),
    channel: ext.channel,
    externalId: ext.externalId,
    status: ext.status,
    subtotalCents: ext.subtotalCents,
    feesCents,
    shippingCostCents: ext.shippingCostCents,
    refundedCents: ext.refundedCents,
    placedAt: new Date(ext.placedAt).toISOString(),
    lines,
    stockApplied: applied,
  };

  const outcome = !existing ? "created" : canonicalJson(existing) === canonicalJson(order) ? "unchanged" : "updated";
  if (outcome !== "unchanged") await tx.saveOrder(order);
  return outcome;
}

function estimateFees(products: Map<string, Product>, ext: ExternalOrder): number {
  let total = 0;
  let fixed = 0;
  for (const l of ext.lines) {
    const fee = products.get(l.sku)?.channelFees.find((f) => f.channel === ext.channel);
    if (!fee) continue;
    total += marketplaceFees(l.unitPriceCents * l.quantity, fee.feeRateBps, 0);
    fixed = Math.max(fixed, fee.fixedFeeCents); // fixed fee charged once per order
  }
  return total + fixed;
}

async function applyStockTransition(
  store: CommerceRepository,
  ext: ExternalOrder,
  lines: { sku: string; quantity: number; fulfillmentMethod: string }[],
  from: StockState,
  to: StockState,
  issues: SyncIssue[],
): Promise<StockState> {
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
      let s = next.get(l.sku) ?? (await store.getStock(l.sku));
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
  for (const s of next.values()) await store.setStock(s);
  return to === "released" && from === "none" ? "released" : to;
}
