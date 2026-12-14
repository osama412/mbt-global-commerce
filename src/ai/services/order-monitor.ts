import type { AiContext, AiServiceResult } from "../context.js";

export interface OrderFlag {
  orderId: string;
  kind: "stuck_unfulfilled" | "high_value_review" | "refund" | "negative_margin";
  detail: string;
}

export const HIGH_VALUE_CENTS = 100_000;  // $1,000: manual fraud review before shipping
export const STUCK_AFTER_HOURS = 48;

/** Deterministic order health checks. Flags only; no customer contact, no refunds. */
export async function monitorOrders(ctx: AiContext): Promise<AiServiceResult<OrderFlag[]>> {
  const now = (ctx.now?.() ?? new Date()).getTime();
  const flags: OrderFlag[] = [];
  for (const o of await ctx.store.listOrders()) {
    const ageH = (now - Date.parse(o.placedAt)) / 3_600_000;
    if ((o.status === "paid" || o.status === "pending") && ageH > STUCK_AFTER_HOURS) {
      flags.push({ orderId: o.id, kind: "stuck_unfulfilled", detail: `Unfulfilled for ${Math.floor(ageH)}h` });
    }
    if (o.subtotalCents >= HIGH_VALUE_CENTS && o.status === "paid") {
      flags.push({ orderId: o.id, kind: "high_value_review", detail: "High-value order: verify before shipping" });
    }
    if (o.refundedCents > 0) flags.push({ orderId: o.id, kind: "refund", detail: `Refunded ${o.refundedCents} cents` });
    const cogs = o.lines.reduce((s, l) => s + l.unitLandedCostCents * l.quantity, 0);
    if (o.status !== "cancelled" && o.subtotalCents - o.refundedCents - cogs - o.feesCents - o.shippingCostCents < 0) {
      flags.push({ orderId: o.id, kind: "negative_margin", detail: "Order lost money after costs and fees" });
    }
  }
  return { service: "order_monitor", generatedAt: new Date(now).toISOString(), aiStatus: "not_used", output: flags, approvalsRequested: [] };
}
