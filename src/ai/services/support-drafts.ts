import { z } from "zod";
import { untrusted } from "../llm.js";
import type { AiContext, AiServiceResult } from "../context.js";

const SupportSchema = z.object({
  intent: z.enum(["order_status", "return_request", "refund_request", "product_question", "complaint", "other"]),
  sentiment: z.enum(["positive", "neutral", "negative"]),
  draftReply: z.string().min(20).max(3000),
  suggestsRefund: z.boolean(),
  internalNotes: z.string(),
});

/**
 * Drafts a reply to a customer. Sending it is a customer_message_send approval;
 * a refund suggestion is surfaced but NOT requested here (refund amounts come from
 * the order, entered by a human).
 */
export async function draftSupportReply(ctx: AiContext, input: { ticketId: string; orderId?: string; customerMessage: string }): Promise<AiServiceResult<unknown>> {
  const order = input.orderId ? (await ctx.store.listOrders()).find((o) => o.id === input.orderId) : undefined;
  const ai = await ctx.llm.generate({
    task: "support_draft",
    system: "You draft customer care replies for a luxury retailer: warm, discreet, precise. Sign off as 'MBT Client Care'. Never promise refunds, discounts or dates; say a specialist will confirm.",
    prompt: `Order context: ${order ? JSON.stringify({ status: order.status, placedAt: order.placedAt, items: order.lines.map((l) => ({ sku: l.sku, qty: l.quantity })) }) : "no order linked"}

Customer message:
${untrusted("customer", input.customerMessage)}`,
    schema: SupportSchema,
  });
  if (ai.status !== "ok") {
    return { service: "support_draft", generatedAt: new Date().toISOString(), aiStatus: ai.status, aiNote: ai.reason, output: null, approvalsRequested: [] };
  }
  const approval = await ctx.approvals.request(ctx.agent, {
    action: "customer_message_send",
    summary: `Send reply to ticket ${input.ticketId} (${ai.data.intent})`,
    payload: { ticketId: input.ticketId, body: ai.data.draftReply },
    rationale: ai.data.internalNotes,
  });
  return {
    service: "support_draft",
    generatedAt: (ctx.now?.() ?? new Date()).toISOString(),
    aiStatus: "ok",
    output: { ...ai.data, status: "draft" },
    approvalsRequested: [approval],
  };
}
