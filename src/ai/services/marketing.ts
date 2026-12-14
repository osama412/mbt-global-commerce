import { z } from "zod";
import { unitEconomics } from "../../core/profit.js";
import { DEFAULT_LIMITS, type AiContext, type AiServiceResult } from "../context.js";

const MarketingSchema = z.object({
  recommendations: z.array(z.object({
    title: z.string(),
    channel: z.enum(["email", "instagram", "pinterest", "google_shopping", "meta_ads", "seo", "pr"]),
    skus: z.array(z.string()),
    idea: z.string(),
    proposedBudgetCents: z.number().int().min(0),
    successMetric: z.string(),
  })).max(6),
});

/** Recommends campaigns. Any paid campaign becomes an ad_spend approval, capped per campaign. */
export async function marketingRecommendations(ctx: AiContext): Promise<AiServiceResult<unknown>> {
  const limits = ctx.limits ?? DEFAULT_LIMITS;
  const catalog = (await ctx.store.listProducts({ status: "active" })).map((p) => {
    const e = unitEconomics(p, "shopify");
    return { sku: p.sku, title: p.title, category: p.category, priceCents: p.sellingPriceCents, marginBps: e.marginBps, available: p.availableInventory };
  });
  const ai = await ctx.llm.generate({
    task: "marketing_recommendations",
    system: "You are a luxury retail marketing strategist. Favour brand-building, high-margin products with stock available.",
    prompt: `Active catalog (prices in cents, margins in basis points):\n${JSON.stringify(catalog)}\n\nPropose up to 6 campaigns. Use proposedBudgetCents 0 for organic work. Max paid budget per campaign: ${limits.maxAdSpendPerCampaignCents} cents.`,
    schema: MarketingSchema,
  });
  if (ai.status !== "ok") {
    return { service: "marketing", generatedAt: new Date().toISOString(), aiStatus: ai.status, aiNote: ai.reason, output: [], approvalsRequested: [] };
  }
  const known = new Set(catalog.map((c) => c.sku));
  const approvals = [];
  const output = [];
  for (const r of ai.data.recommendations) {
    const invalidSkus = r.skus.filter((s) => !known.has(s));
    const overCap = r.proposedBudgetCents > limits.maxAdSpendPerCampaignCents;
    const status = invalidSkus.length ? "rejected_unknown_sku" : overCap ? "rejected_over_budget_cap" : r.proposedBudgetCents > 0 ? "awaiting_approval" : "organic";
    output.push({ ...r, status });
    if (status === "awaiting_approval") {
      approvals.push(await ctx.approvals.request(ctx.agent, {
        action: "ad_spend", summary: `${r.channel}: ${r.title}`, payload: r, amountCents: r.proposedBudgetCents, rationale: r.idea,
      }));
    }
  }
  return { service: "marketing", generatedAt: (ctx.now?.() ?? new Date()).toISOString(), aiStatus: "ok", output, approvalsRequested: approvals };
}
