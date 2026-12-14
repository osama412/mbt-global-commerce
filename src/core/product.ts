import { z } from "zod";

export const CHANNELS = ["shopify", "amazon", "walmart", "ebay"] as const;
export type Channel = (typeof CHANNELS)[number];

export const FULFILLMENT_METHODS = [
  "merchant",      // shipped by MBT from own stock
  "dropship",      // shipped by supplier
  "fba",           // Fulfilled by Amazon
  "wfs",           // Walmart Fulfillment Services
  "3pl",           // third-party logistics warehouse
] as const;
export type FulfillmentMethod = (typeof FULFILLMENT_METHODS)[number];

export const PRODUCT_STATUSES = ["research", "draft", "pending_approval", "active", "paused", "archived"] as const;
export type ProductStatus = (typeof PRODUCT_STATUSES)[number];

/** SKU: uppercase letters, digits and dashes, 3-40 chars, e.g. MBT-WAT-0001. */
export const SKU_PATTERN = /^[A-Z0-9](?:[A-Z0-9-]{1,38})[A-Z0-9]$/;

const cents = z.number().int().nonnegative();
const bps = z.number().int().min(0).max(10_000);

export const LandedCostSchema = z.object({
  purchaseCostCents: cents,
  inboundFreightCents: cents.default(0),
  dutiesCents: cents.default(0),
  otherCostCents: cents.default(0),
});

export const ChannelFeeSchema = z.object({
  channel: z.enum(CHANNELS),
  /** Referral / commission rate in basis points (e.g. 1500 = 15%). */
  feeRateBps: bps,
  /** Fixed per-order fee in cents (e.g. payment processing 30c, closing fee). */
  fixedFeeCents: cents.default(0),
});
export type ChannelFee = z.infer<typeof ChannelFeeSchema>;

export const ProductSchema = z
  .object({
    sku: z.string().regex(SKU_PATTERN, "SKU must be 3-40 chars of A-Z, 0-9 and dashes"),
    title: z.string().trim().min(3).max(255),
    category: z.string().trim().min(2).max(80),
    supplier: z.string().trim().min(2).max(120),
    purchaseCostCents: cents,
    landedCostCents: cents,
    sellingPriceCents: cents,
    shippingCostCents: cents,
    channelFees: z.array(ChannelFeeSchema).min(1),
    availableInventory: z.number().int().nonnegative(),
    fulfillmentMethod: z.enum(FULFILLMENT_METHODS),
    status: z.enum(PRODUCT_STATUSES),
  })
  .superRefine((p, ctx) => {
    if (p.landedCostCents < p.purchaseCostCents) {
      ctx.addIssue({ code: "custom", path: ["landedCostCents"], message: "Landed cost cannot be lower than purchase cost" });
    }
    const channels = p.channelFees.map((f) => f.channel);
    if (new Set(channels).size !== channels.length) {
      ctx.addIssue({ code: "custom", path: ["channelFees"], message: "Each channel may appear only once" });
    }
    if (p.status === "active" && p.sellingPriceCents === 0) {
      ctx.addIssue({ code: "custom", path: ["sellingPriceCents"], message: "Active products need a selling price" });
    }
  });
export type Product = z.infer<typeof ProductSchema>;

export function computeLandedCost(input: z.input<typeof LandedCostSchema>): number {
  const c = LandedCostSchema.parse(input);
  return c.purchaseCostCents + c.inboundFreightCents + c.dutiesCents + c.otherCostCents;
}

/** Status transitions. Going live always passes through pending_approval. */
const TRANSITIONS: Record<ProductStatus, ProductStatus[]> = {
  research: ["draft", "archived"],
  draft: ["pending_approval", "archived"],
  pending_approval: ["active", "draft", "archived"],
  active: ["paused", "archived"],
  paused: ["pending_approval", "archived"],
  archived: [],
};

export function canTransition(from: ProductStatus, to: ProductStatus): boolean {
  return TRANSITIONS[from].includes(to);
}
