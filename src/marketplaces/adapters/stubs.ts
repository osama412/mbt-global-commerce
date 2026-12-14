import { BaseAdapter } from "./base.js";
import type { Channel } from "../../core/product.js";
import type { ExternalOrder, ListingDraft } from "../types.js";

/**
 * Amazon (SP-API), Walmart (Marketplace API) and eBay (Sell APIs) are prepared but
 * intentionally not connected. Phase 1 reaches these marketplaces through
 * Shopify Marketplace Connect, which syncs the Shopify catalog and orders; direct
 * adapters replace these stubs only after seller accounts are approved.
 */
class UnconnectedAdapter extends BaseAdapter {
  readonly configured = false;
  constructor(readonly channel: Exclude<Channel, "shopify">) {
    super();
  }
  async fetchOrders(_sinceIso: string): Promise<ExternalOrder[]> {
    return this.notConfigured();
  }
  protected listingRequest(l: ListingDraft) {
    return { channel: this.channel, sku: l.sku, title: l.title, priceCents: l.priceCents, quantity: l.quantity };
  }
  protected inventoryRequest(sku: string, quantity: number) {
    return { channel: this.channel, sku, quantity };
  }
}

export const createAmazonAdapter = () => new UnconnectedAdapter("amazon");
export const createWalmartAdapter = () => new UnconnectedAdapter("walmart");
export const createEbayAdapter = () => new UnconnectedAdapter("ebay");
