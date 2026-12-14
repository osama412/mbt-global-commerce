import { z } from "zod";
import type { Channel } from "../../core/product.js";
import type { AiContext, AiServiceResult } from "../context.js";

const ListingSchema = z.object({
  title: z.string().min(10).max(150),
  descriptionHtml: z.string().min(50).max(5000),
  bulletPoints: z.array(z.string().max(250)).min(3).max(6),
  seoTitle: z.string().max(70),
  seoDescription: z.string().max(160),
  needsConfirmation: z.array(z.string()),
});
export type GeneratedListing = z.infer<typeof ListingSchema>;

/** Claims we never publish without legal review. */
const PROHIBITED = [/\bguarantee[ds]?\b/i, /\bcures?\b/i, /\bclinically\b/i, /\b(?:100%\s*)?authentic\s+(?:rolex|cartier|herm[eè]s|chanel|gucci|louis\s+vuitton)\b/i, /\bbest\s+in\s+the\s+world\b/i, /<script/i, /\bon\w+\s*=/i];

export function complianceFlags(l: GeneratedListing): string[] {
  const text = [l.title, l.descriptionHtml, ...l.bulletPoints, l.seoTitle, l.seoDescription].join("\n");
  return PROHIBITED.filter((re) => re.test(text)).map((re) => `Prohibited or risky content matched ${re}`);
}

/**
 * Drafts listing copy and raises a publish_listing approval. Price and quantity
 * come from the product record, never from the model.
 */
export async function generateListing(ctx: AiContext, sku: string, channel: Channel): Promise<AiServiceResult<unknown>> {
  const product = await ctx.store.getProduct(sku);
  if (!product) throw new Error(`Unknown SKU ${sku}`);

  const ai = await ctx.llm.generate({
    task: "listing_generation",
    system: "You write product listings for a luxury retailer. Style: refined, precise, sensory, understated.",
    prompt: `Write a ${channel} listing for this product. Use only these facts:
SKU: ${product.sku}
Title: ${product.title}
Category: ${product.category}
Fulfillment: ${product.fulfillmentMethod}
List anything a buyer would expect but that is missing (materials, dimensions, care) in needsConfirmation.`,
    schema: ListingSchema,
  });

  if (ai.status !== "ok") {
    return { service: "listing_generation", generatedAt: new Date().toISOString(), aiStatus: ai.status, aiNote: ai.reason, output: null, approvalsRequested: [] };
  }

  const flags = complianceFlags(ai.data);
  const listing = {
    sku: product.sku,
    channel,
    title: ai.data.title,
    descriptionHtml: ai.data.descriptionHtml,
    bulletPoints: ai.data.bulletPoints,
    seo: { title: ai.data.seoTitle, description: ai.data.seoDescription },
    priceCents: product.sellingPriceCents,
    quantity: product.availableInventory,
  };
  const approvals = flags.length
    ? [] // blocked content never reaches the approval queue; it must be regenerated or edited
    : [await ctx.approvals.request(ctx.agent, {
        action: "publish_listing",
        summary: `Publish ${channel} listing for ${product.sku}: ${listing.title}`,
        payload: listing,
        rationale: `AI-drafted listing. Items to confirm: ${ai.data.needsConfirmation.join("; ") || "none"}`,
      })];

  return {
    service: "listing_generation",
    generatedAt: (ctx.now?.() ?? new Date()).toISOString(),
    aiStatus: "ok",
    output: { listing, complianceFlags: flags, needsConfirmation: ai.data.needsConfirmation },
    approvalsRequested: approvals,
  };
}
