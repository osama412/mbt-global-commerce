import type { Channel, FulfillmentMethod } from "./product.js";

export interface OrderLine {
  sku: string;
  quantity: number;
  unitPriceCents: number;
  /** Landed cost snapshot taken when the order was first seen. */
  unitLandedCostCents: number;
  fulfillmentMethod: FulfillmentMethod;
}

export type OrderStatus = "pending" | "paid" | "fulfilled" | "partially_refunded" | "refunded" | "cancelled";
export type StockApplied = "none" | "reserved" | "fulfilled" | "released";

export interface Order {
  /** Stable natural key: `${channel}:${externalId}`. */
  id: string;
  channel: Channel;
  externalId: string;
  status: OrderStatus;
  subtotalCents: number;
  feesCents: number;
  /** Our outbound shipping cost (not the amount charged to the customer). */
  shippingCostCents: number;
  refundedCents: number;
  placedAt: string;
  lines: OrderLine[];
  /** Stock currently held against this order (for idempotent re-sync). */
  stockApplied: StockApplied;
}

export interface SalesHistory {
  sku: string;
  avgDailySales: number;
  leadTimeDays: number;
}

export const orderKey = (channel: Channel, externalId: string) => `${channel}:${externalId}`;
