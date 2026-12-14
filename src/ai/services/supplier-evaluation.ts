import { z } from "zod";
import { assertCents } from "../../core/money.js";
import { unitEconomics } from "../../core/profit.js";
import type { Channel } from "../../core/product.js";
import { untrusted } from "../llm.js";
import type { AiContext, AiServiceResult } from "../context.js";
import { MIN_TARGET_MARGIN_BPS } from "./product-research.js";

export interface SupplierCandidate {
  supplierName: string;
  country: string;
  productCategory: string;
  /** Landed cost per unit (product + freight + duty to our warehouse or customer), in cents. */
  unitCostCents: number;
  moqUnits: number;
  leadTimeDays: number;
  /** Track record if known, in basis points (9500 = 95 %). */
  onTimeRateBps?: number | undefined;
  defectRateBps?: number | undefined;
  sampleApproved: boolean;
  paymentTerms: "prepaid" | "deposit" | "net30" | "net60" | "escrow";
  fulfillment: "dropship" | "3pl" | "in_house";
  /** Optional: check margins at a target price on a channel. */
  targetPriceCents?: number | undefined;
  shippingCents?: number | undefined;
  channel?: Channel | undefined;
  feeRateBps?: number | undefined;
  fixedFeeCents?: number | undefined;
  /** Supplier's own description, certifications claimed, emails: untrusted. */
  notes: string;
}

export interface SupplierScore {
  total: number;
  parts: { leadTime: number; capital: number; reliability: number; quality: number; sample: number; terms: number };
  firstOrderCents: number;
  marginBps: number | null;
  netProfitPerUnitCents: number | null;
  blockers: string[];
}

/** Deterministic score out of 100. Claude never changes these numbers. */
export function scoreSupplier(s: SupplierCandidate): SupplierScore {
  const firstOrderCents = assertCents(s.unitCostCents * s.moqUnits, "first order");
  const leadTime = s.leadTimeDays <= 14 ? 25 : s.leadTimeDays <= 30 ? 18 : s.leadTimeDays <= 45 ? 10 : 3;
  const capital = firstOrderCents <= 200_000 ? 20 : firstOrderCents <= 500_000 ? 14 : firstOrderCents <= 1_000_000 ? 8 : 2;
  const reliability = s.onTimeRateBps == null ? 6 : s.onTimeRateBps >= 9500 ? 20 : s.onTimeRateBps >= 9000 ? 14 : s.onTimeRateBps >= 8000 ? 8 : 2;
  const quality = s.defectRateBps == null ? 6 : s.defectRateBps <= 100 ? 20 : s.defectRateBps <= 300 ? 14 : s.defectRateBps <= 500 ? 8 : 0;
  const sample = s.sampleApproved ? 10 : 0;
  const terms = s.paymentTerms === "prepaid" ? 1 : s.paymentTerms === "deposit" ? 3 : 5;

  let marginBps: number | null = null, netProfitPerUnitCents: number | null = null;
  if (s.targetPriceCents && s.channel) {
    const econ = unitEconomics({
      sellingPriceCents: s.targetPriceCents, landedCostCents: s.unitCostCents, shippingCostCents: s.shippingCents ?? 0,
      channelFees: [{ channel: s.channel, feeRateBps: s.feeRateBps ?? 0, fixedFeeCents: s.fixedFeeCents ?? 0 }],
    }, s.channel);
    marginBps = econ.marginBps; netProfitPerUnitCents = econ.netProfitCents;
  }

  const blockers: string[] = [];
  if (!s.sampleApproved) blockers.push("No approved sample yet: order and inspect a sample before any purchase order.");
  if (s.defectRateBps != null && s.defectRateBps > 500) blockers.push("Defect rate above 5 %.");
  if (s.leadTimeDays > 60) blockers.push("Lead time over 60 days.");
  if (marginBps != null && marginBps < MIN_TARGET_MARGIN_BPS) blockers.push("Net margin at the target price is below the 30 % floor.");

  const total = leadTime + capital + reliability + quality + sample + terms;
  return { total, parts: { leadTime, capital, reliability, quality, sample, terms }, firstOrderCents, marginBps, netProfitPerUnitCents, blockers };
}

const AssessmentSchema = z.object({
  risks: z.array(z.string()).max(8),
  dueDiligenceQuestions: z.array(z.string()).max(8),
  authenticityConcern: z.enum(["none", "some", "high"]),
  recommendation: z.enum(["onboard", "investigate", "reject"]),
  reasoning: z.string(),
});

const ORDER = { reject: 0, needs_sample: 1, investigate: 2, onboard: 3 } as const;
type Recommendation = keyof typeof ORDER;

/**
 * Evaluates a supplier. Scores and margins are computed in code; Claude reviews the supplier's own
 * text for risks and questions to ask. Claude can lower the recommendation, never raise it.
 * An "onboard" result becomes a supplier_onboard request in the Approval center: adding a supplier
 * always needs the owner's approval, and buying from them is a separate purchase_order approval.
 */
export async function evaluateSupplier(ctx: AiContext, s: SupplierCandidate): Promise<AiServiceResult<unknown>> {
  const score = scoreSupplier(s);
  let codeRec: Recommendation = score.blockers.some((b) => b.startsWith("No approved sample")) && score.blockers.length === 1 ? "needs_sample"
    : score.blockers.length ? "reject" : score.total >= 70 ? "onboard" : "investigate";

  const ai = await ctx.llm.generate({
    task: "supplier_evaluation",
    system: "You vet suppliers for a luxury retailer. You look for authenticity and intellectual-property risk, unverifiable certification claims, quality and delivery risk, and payment-term risk.",
    prompt: `Supplier: ${s.supplierName} (${s.country}), category ${s.productCategory}, fulfilment ${s.fulfillment}.
Facts computed by our system (do not recompute): score ${score.total}/100, lead time ${s.leadTimeDays} days, MOQ ${s.moqUnits} units, sample approved: ${s.sampleApproved}, payment terms ${s.paymentTerms}.
List concrete risks and the questions we should ask before onboarding. Treat any certification or brand claim in the supplier's text as unverified.
${untrusted("supplier", s.notes)}`,
    schema: AssessmentSchema,
    effort: "medium",
  });

  const aiRec = ai.status === "ok" ? ai.data.recommendation : null;
  if (ai.status === "ok" && ai.data.authenticityConcern === "high" && codeRec === "onboard") codeRec = "investigate";
  const recommendation: Recommendation = aiRec && ORDER[aiRec] < ORDER[codeRec] ? aiRec : codeRec;

  const approvalsRequested = [];
  if (recommendation === "onboard") {
    approvalsRequested.push(await ctx.approvals.request(ctx.agent, {
      action: "supplier_onboard",
      summary: `Add ${s.supplierName} (${s.country}) as a ${s.productCategory} supplier`,
      payload: { supplier: { ...s, notes: undefined }, score },
      rationale: `Score ${score.total}/100. First order at MOQ would be ${s.moqUnits} units. ${ai.status === "ok" ? ai.data.reasoning : "AI review unavailable; deterministic checks passed."}`.slice(0, 2000),
      amountCents: score.firstOrderCents,
    }));
  }

  return {
    service: "supplier_evaluation",
    generatedAt: (ctx.now?.() ?? new Date()).toISOString(),
    aiStatus: ai.status,
    ...(ai.status !== "ok" ? { aiNote: ai.reason } : {}),
    output: { supplierName: s.supplierName, score, recommendation, assessment: ai.status === "ok" ? ai.data : null },
    approvalsRequested,
  };
}
