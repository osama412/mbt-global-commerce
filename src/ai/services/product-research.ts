import { z } from "zod";
import { minimumPriceForMargin, unitEconomics } from "../../core/profit.js";
import { untrusted } from "../llm.js";
import type { AiContext, AiServiceResult } from "../context.js";

export interface ResearchCandidate {
  title: string;
  category: string;
  supplierNotes: string;          // untrusted supplier text
  estLandedCostCents: number;
  estShippingCents: number;
  targetPriceCents: number;
  channel: "shopify" | "amazon" | "walmart" | "ebay";
  feeRateBps: number;
  fixedFeeCents: number;
}

const ResearchSchema = z.object({
  assessments: z.array(z.object({
    title: z.string(),
    demandScore: z.number().int().min(0).max(100),
    brandFit: z.enum(["strong", "moderate", "weak"]),
    risks: z.array(z.string()),
    recommendation: z.enum(["shortlist", "investigate", "reject"]),
    reasoning: z.string(),
  })),
});

export const MIN_TARGET_MARGIN_BPS = 3000; // 30% net margin floor for luxury positioning

/** Scores candidates. Margin math is computed in code; Claude only assesses fit, demand and risk. */
export async function productResearch(ctx: AiContext, candidates: ResearchCandidate[]): Promise<AiServiceResult<unknown>> {
  const economics = candidates.map((c) => {
    const pricing = { landedCostCents: c.estLandedCostCents, shippingCostCents: c.estShippingCents, channelFees: [{ channel: c.channel, feeRateBps: c.feeRateBps, fixedFeeCents: c.fixedFeeCents }] };
    const econ = unitEconomics({ ...pricing, sellingPriceCents: c.targetPriceCents }, c.channel);
    return {
      title: c.title,
      netProfitCents: econ.netProfitCents,
      marginBps: econ.marginBps,
      minPriceFor30PctCents: minimumPriceForMargin(pricing, c.channel, MIN_TARGET_MARGIN_BPS),
      meetsMarginFloor: (econ.marginBps ?? -1) >= MIN_TARGET_MARGIN_BPS,
    };
  });

  const ai = await ctx.llm.generate({
    task: "product_research",
    system: "You evaluate product opportunities for a luxury multi-category store (watches, leather goods, fragrance, jewelry, home).",
    prompt: `Assess each candidate for demand, brand fit and risk (counterfeit/IP risk, regulatory limits, fragility, returns).
Margins are already computed; do not recompute them.
${candidates.map((c, i) => `Candidate ${i + 1}: ${c.title} (category: ${c.category}; margin ok: ${economics[i]!.meetsMarginFloor})\n${untrusted("supplier", c.supplierNotes)}`).join("\n\n")}`,
    schema: ResearchSchema,
    effort: "high",
  });

  const output = economics.map((e, i) => {
    const a = ai.status === "ok" ? ai.data.assessments[i] : undefined;
    // Code has the last word: a candidate below the margin floor is never shortlisted.
    const recommendation = !e.meetsMarginFloor ? "reject" : (a?.recommendation ?? "investigate");
    return { ...e, assessment: a ?? null, recommendation };
  });

  return {
    service: "product_research",
    generatedAt: (ctx.now?.() ?? new Date()).toISOString(),
    aiStatus: ai.status,
    ...(ai.status !== "ok" ? { aiNote: ai.reason } : {}),
    output,
    approvalsRequested: [], // research is advisory; buying stock is a separate purchase_order approval
  };
}
