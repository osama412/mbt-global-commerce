import type { Channel } from "../../core/product.js";
import { LiveModeBlockedError } from "../live-guard.js";
import type { ExternalOrder, ListingDraft, MarketplaceAdapter, WriteResult } from "../types.js";
import { MarketplaceNotConfiguredError } from "../types.js";

/**
 * Shared write behaviour for Stage 1: every write is a dry run that returns the
 * request it would send. Supplying an approval id (i.e. asking for a live write)
 * is refused BEFORE the approval is consumed, because live writes ship in Stage 3.
 */
export abstract class BaseAdapter implements MarketplaceAdapter {
  abstract readonly channel: Channel;
  abstract readonly configured: boolean;
  abstract fetchOrders(sinceIso: string): Promise<ExternalOrder[]>;

  protected abstract listingRequest(listing: ListingDraft): unknown;
  protected abstract inventoryRequest(sku: string, quantity: number): unknown;

  async upsertListing(listing: ListingDraft, approvalId?: string): Promise<WriteResult> {
    this.refuseLive(approvalId);
    return { mode: "dry_run", channel: this.channel, operation: "upsertListing", request: this.listingRequest(listing) };
  }

  async setInventory(sku: string, quantity: number, approvalId?: string): Promise<WriteResult> {
    if (!Number.isInteger(quantity) || quantity < 0) throw new RangeError("quantity must be a non-negative integer");
    this.refuseLive(approvalId);
    return { mode: "dry_run", channel: this.channel, operation: "setInventory", request: this.inventoryRequest(sku, quantity) };
  }

  private refuseLive(approvalId?: string) {
    if (approvalId !== undefined) {
      throw new LiveModeBlockedError("live marketplace writes are not enabled in this build (planned for Stage 3)");
    }
  }

  protected notConfigured(): never {
    throw new MarketplaceNotConfiguredError(this.channel);
  }
}
