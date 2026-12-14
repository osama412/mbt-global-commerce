import { BaseAdapter } from "./base.js";
import type { ExternalOrder, ListingDraft } from "../types.js";

export interface ShopifyConfig {
  storeDomain: string;      // e.g. mbt-dev.myshopify.com
  accessToken: string;      // Admin API access token (custom app). Never logged.
  apiVersion: string;       // e.g. 2026-10
}

type FetchFn = typeof fetch;

const ORDERS_QUERY = /* GraphQL */ `
  query Orders($query: String!, $after: String) {
    orders(first: 50, after: $after, query: $query, sortKey: UPDATED_AT) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        createdAt
        cancelledAt
        displayFinancialStatus
        displayFulfillmentStatus
        currentSubtotalPriceSet { shopMoney { amount } }
        totalRefundedSet { shopMoney { amount } }
        lineItems(first: 100) {
          nodes { sku quantity originalUnitPriceSet { shopMoney { amount } } }
        }
      }
    }
  }`;

/** "12.34" -> 1234 without float error. */
export function moneyToCents(amount: string): number {
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(amount.trim());
  if (!m) throw new Error(`Unparseable money amount: ${amount}`);
  const cents = Number(m[2]) * 100 + Number((m[3] ?? "0").padEnd(2, "0"));
  return m[1] ? -cents : cents;
}

interface ShopifyOrderNode {
  id: string;
  createdAt: string;
  cancelledAt: string | null;
  displayFinancialStatus: string | null;
  displayFulfillmentStatus: string | null;
  currentSubtotalPriceSet: { shopMoney: { amount: string } };
  totalRefundedSet: { shopMoney: { amount: string } };
  lineItems: { nodes: { sku: string | null; quantity: number; originalUnitPriceSet: { shopMoney: { amount: string } } }[] };
}

export function mapShopifyStatus(n: Pick<ShopifyOrderNode, "cancelledAt" | "displayFinancialStatus" | "displayFulfillmentStatus">): ExternalOrder["status"] {
  if (n.cancelledAt) return "cancelled";
  if (n.displayFinancialStatus === "REFUNDED") return "refunded";
  if (n.displayFinancialStatus === "PARTIALLY_REFUNDED") return "partially_refunded";
  if (n.displayFulfillmentStatus === "FULFILLED") return "fulfilled";
  if (n.displayFinancialStatus === "PAID") return "paid";
  return "pending";
}

export function mapShopifyOrder(n: ShopifyOrderNode): ExternalOrder {
  return {
    channel: "shopify",
    externalId: n.id,
    status: mapShopifyStatus(n),
    placedAt: n.createdAt,
    subtotalCents: moneyToCents(n.currentSubtotalPriceSet.shopMoney.amount),
    feesCents: null, // payment fees are not on the order object; estimated from the fee schedule
    shippingCostCents: 0,
    refundedCents: moneyToCents(n.totalRefundedSet.shopMoney.amount),
    lines: n.lineItems.nodes.map((li) => ({
      sku: li.sku ?? "",
      quantity: li.quantity,
      unitPriceCents: moneyToCents(li.originalUnitPriceSet.shopMoney.amount),
    })),
  };
}

export class ShopifyAdapter extends BaseAdapter {
  readonly channel = "shopify" as const;

  constructor(private readonly config: ShopifyConfig | null, private readonly fetchFn: FetchFn = fetch) {
    super();
  }

  get configured() {
    return !!this.config?.accessToken && !!this.config.storeDomain;
  }

  async fetchOrders(sinceIso: string): Promise<ExternalOrder[]> {
    if (!this.configured) this.notConfigured();
    const out: ExternalOrder[] = [];
    let after: string | null = null;
    for (let page = 0; page < 100; page++) {
      const data: { orders: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: ShopifyOrderNode[] } } =
        await this.graphql(ORDERS_QUERY, { query: `updated_at:>='${sinceIso}'`, after });
      out.push(...data.orders.nodes.map(mapShopifyOrder));
      if (!data.orders.pageInfo.hasNextPage) break;
      after = data.orders.pageInfo.endCursor;
    }
    return out;
  }

  protected listingRequest(l: ListingDraft) {
    return { mutation: "productSet", input: { title: l.title, descriptionHtml: l.descriptionHtml, status: "DRAFT", variants: [{ sku: l.sku, price: (l.priceCents / 100).toFixed(2) }] } };
  }

  protected inventoryRequest(sku: string, quantity: number) {
    return { mutation: "inventorySetQuantities", input: { sku, quantity, reason: "correction" } };
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const cfg = this.config!;
    const res = await this.fetchFn(`https://${cfg.storeDomain}/admin/api/${cfg.apiVersion}/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": cfg.accessToken },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`Shopify API error ${res.status}`);
    const body = (await res.json()) as { data?: T; errors?: unknown };
    if (body.errors || !body.data) throw new Error("Shopify GraphQL returned errors");
    return body.data;
  }
}
