import { z } from "zod";
import { profitReport, type ProfitReport, type SaleLine } from "../../core/profit.js";
import type { Order } from "../../core/order.js";
import type { AiContext, AiServiceResult } from "../context.js";

const NarrativeSchema = z.object({
  headline: z.string().max(140),
  observations: z.array(z.string()).max(6),
  watchItems: z.array(z.string()).max(5),
});

/** Split order-level fees/shipping/refunds across lines by revenue share so totals reconcile exactly. */
export function orderToSaleLines(o: Order): SaleLine[] {
  const revenue = o.lines.reduce((s, l) => s + l.unitPriceCents * l.quantity, 0);
  let feesLeft = o.feesCents, shipLeft = o.shippingCostCents, refundLeft = o.refundedCents;
  return o.lines.map((l, i) => {
    const last = i === o.lines.length - 1;
    const share = revenue ? (l.unitPriceCents * l.quantity) / revenue : 1 / o.lines.length;
    const fees = last ? feesLeft : Math.round(o.feesCents * share);
    const ship = last ? shipLeft : Math.round(o.shippingCostCents * share);
    const refund = last ? refundLeft : Math.round(o.refundedCents * share);
    feesLeft -= fees; shipLeft -= ship; refundLeft -= refund;
    return { channel: o.channel, quantity: l.quantity, unitPriceCents: l.unitPriceCents, unitLandedCostCents: l.unitLandedCostCents, feesCents: fees, shippingCostCents: ship, refundedCents: refund };
  });
}

/**
 * Daily P&L. Every figure is computed in code. Claude only writes commentary
 * from those figures; its text is labelled as commentary in the output.
 */
export async function dailyFinancialReport(ctx: AiContext, dayIso: string): Promise<AiServiceResult<{ date: string; figures: ProfitReport; commentary: z.infer<typeof NarrativeSchema> | null }>> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dayIso)) throw new Error("dayIso must be YYYY-MM-DD");
  const orders = (await ctx.store.listOrders()).filter((o) => o.placedAt.startsWith(dayIso) && o.status !== "cancelled");
  const figures = profitReport(orders.flatMap(orderToSaleLines), orders.length);

  const ai = orders.length
    ? await ctx.llm.generate({
        task: "daily_financial_report",
        system: "You are a retail finance analyst writing a brief daily note for the owner. Quote only the figures provided; do not compute new totals.",
        prompt: `Figures for ${dayIso} (cents; margin in basis points):\n${JSON.stringify(figures)}`,
        schema: NarrativeSchema,
        effort: "low",
      })
    : ({ status: "offline", reason: "No orders that day" } as const);

  return {
    service: "daily_financial_report",
    generatedAt: (ctx.now?.() ?? new Date()).toISOString(),
    aiStatus: ai.status,
    ...(ai.status !== "ok" ? { aiNote: ai.reason } : {}),
    output: { date: dayIso, figures, commentary: ai.status === "ok" ? ai.data : null },
    approvalsRequested: [],
  };
}
