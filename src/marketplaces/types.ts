import type { Channel } from "../core/product.js";

/** Channel-neutral order as returned by any marketplace adapter. */
export interface ExternalOrder {
  channel: Channel;
  externalId: string;
  status: "pending" | "paid" | "fulfilled" | "partially_refunded" | "refunded" | "cancelled";
  placedAt: string;
  subtotalCents: number;
  /** Marketplace fees if the channel reports them; null = estimate from the fee schedule. */
  feesCents: number | null;
  shippingCostCents: number;
  refundedCents: number;
  lines: { sku: string; quantity: number; unitPriceCents: number }[];
}

export interface ListingDraft {
  sku: string;
  title: string;
  descriptionHtml: string;
  priceCents: number;
  quantity: number;
}

export type AdapterMode = "dry_run" | "live";

export interface WriteResult {
  mode: AdapterMode;
  channel: Channel;
  operation: string;
  /** In dry-run, what *would* have been sent. Never contains credentials. */
  request: unknown;
  externalId?: string;
}

/**
 * Every marketplace integration implements this. Reads are safe; writes are
 * dry-run unless the LiveModeGuard has been satisfied for that specific call.
 */
export interface MarketplaceAdapter {
  readonly channel: Channel;
  readonly configured: boolean;
  fetchOrders(sinceIso: string): Promise<ExternalOrder[]>;
  upsertListing(listing: ListingDraft, approvalId?: string): Promise<WriteResult>;
  setInventory(sku: string, quantity: number, approvalId?: string): Promise<WriteResult>;
}

export class MarketplaceNotConfiguredError extends Error {
  constructor(channel: Channel) {
    super(`${channel} is not configured. An approved seller account and credentials are required.`);
    this.name = "MarketplaceNotConfiguredError";
  }
}
