import { stockAlert, suggestedReorderQty, type StockAlert } from "../../core/inventory.js";
import { DEFAULT_LIMITS, type AiContext, type AiServiceResult } from "../context.js";

/**
 * Deterministic stock monitoring. For SKUs at or below their reorder point it
 * raises a purchase_order approval; it never places an order itself.
 */
export async function monitorInventory(ctx: AiContext, opts: { targetCoverDays?: number } = {}): Promise<AiServiceResult<StockAlert[]>> {
  const limits = ctx.limits ?? DEFAULT_LIMITS;
  const alerts: StockAlert[] = [];
  const approvals = [];
  const openPoSkus = new Set(
    (await ctx.approvals.list({ status: "pending" })).filter((a) => a.action === "purchase_order").map((a) => (a.payload as { sku: string }).sku),
  );

  for (const s of await ctx.store.listStock()) {
    const product = await ctx.store.getProduct(s.sku);
    if (!product || product.status !== "active") continue;
    const h = await ctx.store.getHistory(s.sku);
    const alert = stockAlert(s, h.avgDailySales, h.leadTimeDays);
    alerts.push(alert);
    if (s.fulfillmentMethod === "dropship" || (alert.level !== "reorder" && alert.level !== "out_of_stock")) continue;
    if (openPoSkus.has(s.sku)) continue; // don't stack duplicate requests

    const qty = suggestedReorderQty({ onHand: s.onHand, reserved: s.reserved, avgDailySales: h.avgDailySales, leadTimeDays: h.leadTimeDays, targetCoverDays: opts.targetCoverDays ?? 30, safetyStock: s.safetyStock });
    if (qty === 0) continue;
    const amountCents = qty * product.purchaseCostCents;
    if (amountCents > limits.maxPurchaseOrderCents) {
      alert.level = "reorder"; // surfaced, but over the AI's request limit: the owner must raise it manually
      continue;
    }
    approvals.push(await ctx.approvals.request(ctx.agent, {
      action: "purchase_order",
      summary: `Reorder ${qty} × ${s.sku} from ${product.supplier}`,
      payload: { sku: s.sku, supplier: product.supplier, quantity: qty, unitCostCents: product.purchaseCostCents },
      amountCents,
      rationale: `Stock ${alert.level.replace(/_/g, " ")}: ${s.onHand - s.reserved} sellable, reorder point ${alert.reorderPoint}, ${alert.daysOfCover} days of cover, ${h.leadTimeDays}-day lead time.`,
    }));
  }

  return { service: "inventory_monitor", generatedAt: (ctx.now?.() ?? new Date()).toISOString(), aiStatus: "not_used", output: alerts, approvalsRequested: approvals };
}
