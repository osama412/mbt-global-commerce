import { ProductSchema, canTransition, type Channel, type FulfillmentMethod, type Product, type ProductStatus } from "../core/product.js";
import type { StockLevel } from "../core/inventory.js";

/**
 * Stage 1 data layer: an in-memory store behind the same shape the Postgres
 * repository (Stage 2, db/migrations/001_initial_schema.sql) will implement.
 * Every write validates through the domain schemas.
 */
export interface OrderLine {
  sku: string;
  quantity: number;
  unitPriceCents: number;
  unitLandedCostCents: number;
  fulfillmentMethod: FulfillmentMethod;
}

export type OrderStatus = "pending" | "paid" | "fulfilled" | "partially_refunded" | "refunded" | "cancelled";

export interface Order {
  id: string;
  channel: Channel;
  externalId: string;
  status: OrderStatus;
  subtotalCents: number;
  feesCents: number;
  shippingCostCents: number;
  refundedCents: number;
  placedAt: string;
  lines: OrderLine[];
  /** Units currently held against stock for this order (for idempotent re-sync). */
  stockApplied: "none" | "reserved" | "fulfilled" | "released";
}

export interface SalesHistory {
  sku: string;
  avgDailySales: number;
  leadTimeDays: number;
}

export class Store {
  private products = new Map<string, Product>();
  private stock = new Map<string, StockLevel>();
  private orders = new Map<string, Order>();
  private history = new Map<string, SalesHistory>();

  // ----- products
  listProducts(filter: { status?: ProductStatus; category?: string; q?: string } = {}): Product[] {
    const q = filter.q?.toLowerCase();
    return [...this.products.values()].filter(
      (p) =>
        (!filter.status || p.status === filter.status) &&
        (!filter.category || p.category === filter.category) &&
        (!q || p.title.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q)),
    );
  }

  getProduct(sku: string): Product | undefined {
    const p = this.products.get(sku);
    return p ? structuredClone(p) : undefined;
  }

  upsertProduct(input: unknown): Product {
    const product = ProductSchema.parse(input);
    const existing = this.products.get(product.sku);
    if (existing && existing.status !== product.status && !canTransition(existing.status, product.status)) {
      throw new Error(`Invalid status change ${existing.status} -> ${product.status}`);
    }
    if (!existing && product.status === "active") {
      throw new Error("New products cannot be created active; they must go through approval");
    }
    this.products.set(product.sku, product);
    if (!this.stock.has(product.sku)) {
      this.stock.set(product.sku, { sku: product.sku, onHand: product.availableInventory, reserved: 0, safetyStock: 0, fulfillmentMethod: product.fulfillmentMethod });
    }
    return structuredClone(product);
  }

  // ----- inventory
  getStock(sku: string): StockLevel | undefined {
    const s = this.stock.get(sku);
    return s ? { ...s } : undefined;
  }

  setStock(level: StockLevel) {
    if (!this.products.has(level.sku)) throw new Error(`Unknown SKU ${level.sku}`);
    this.stock.set(level.sku, { ...level });
    const p = this.products.get(level.sku)!;
    p.availableInventory = Math.max(0, level.onHand - level.reserved - level.safetyStock);
  }

  listStock(): StockLevel[] {
    return [...this.stock.values()].map((s) => ({ ...s }));
  }

  getHistory(sku: string): SalesHistory {
    return this.history.get(sku) ?? { sku, avgDailySales: 0, leadTimeDays: 14 };
  }

  setHistory(h: SalesHistory) {
    this.history.set(h.sku, { ...h });
  }

  // ----- orders
  orderKey(channel: Channel, externalId: string) {
    return `${channel}:${externalId}`;
  }

  getOrder(channel: Channel, externalId: string): Order | undefined {
    const o = this.orders.get(this.orderKey(channel, externalId));
    return o ? structuredClone(o) : undefined;
  }

  saveOrder(order: Order) {
    this.orders.set(this.orderKey(order.channel, order.externalId), structuredClone(order));
  }

  listOrders(): Order[] {
    return [...this.orders.values()].map((o) => structuredClone(o)).sort((a, b) => b.placedAt.localeCompare(a.placedAt));
  }
}
