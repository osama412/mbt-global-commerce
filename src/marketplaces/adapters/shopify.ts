import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { BaseAdapter } from "./base.js";
import type { ExternalOrder, ListingDraft } from "../types.js";

/**
 * Shopify Admin API access. Two ways to authenticate, both read from the environment:
 *  - accessToken: a fixed Admin API token (apps created in the Shopify admin before 2026), or
 *  - clientId + clientSecret: an app from the Shopify Dev Dashboard installed on our own store.
 *    The adapter exchanges them for a short-lived token (client credentials grant) and renews it.
 * Credentials are never logged or returned by the API.
 */
export interface ShopifyConfig {
  storeDomain: string;      // e.g. mbt-dev.myshopify.com
  apiVersion: string;       // e.g. 2026-10
  accessToken?: string | undefined;
  clientId?: string | undefined;
  clientSecret?: string | undefined;
}

const DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export function shopifyConfigFromEnv(env: NodeJS.ProcessEnv): ShopifyConfig | null {
  const storeDomain = (env.SHOPIFY_STORE_DOMAIN ?? "").trim().toLowerCase();
  const accessToken = env.SHOPIFY_ADMIN_ACCESS_TOKEN || undefined;
  const clientId = env.SHOPIFY_CLIENT_ID || undefined;
  const clientSecret = env.SHOPIFY_CLIENT_SECRET || undefined;
  if (!storeDomain || storeDomain === "your-dev-store.myshopify.com" || (!accessToken && !(clientId && clientSecret))) return null;
  if (!DOMAIN.test(storeDomain)) throw new Error("SHOPIFY_STORE_DOMAIN must look like your-store.myshopify.com");
  return { storeDomain, apiVersion: env.SHOPIFY_API_VERSION || "2026-10", accessToken, clientId, clientSecret };
}

/**
 * Verify a webhook: base64 HMAC-SHA256 of the raw request body, keyed with the app's client
 * secret, compared in constant time with the X-Shopify-Hmac-SHA256 header.
 */
export function verifyShopifyHmac(rawBody: Uint8Array, header: string | undefined | null, secret: string): boolean {
  if (!header || !secret) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  let given: Buffer;
  try { given = Buffer.from(header.trim(), "base64"); } catch { return false; }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Order webhook payload (REST shape). Only the fields we use; everything else is ignored. */
const Money = z.union([z.string(), z.number()]).transform((v) => String(v));
export const ShopifyOrderWebhook = z.object({
  admin_graphql_api_id: z.string().min(1).max(200),
  created_at: z.string(),
  cancelled_at: z.string().nullable().optional(),
  financial_status: z.string().nullable().optional(),
  fulfillment_status: z.string().nullable().optional(),
  current_subtotal_price: Money,
  refunds: z.array(z.object({
    transactions: z.array(z.object({ kind: z.string().optional(), status: z.string().optional(), amount: Money })).default([]),
  })).default([]),
  line_items: z.array(z.object({ sku: z.string().nullable().optional(), quantity: z.number().int(), price: Money })).max(500),
});

export function mapShopifyWebhookOrder(raw: unknown): ExternalOrder {
  const o = ShopifyOrderWebhook.parse(raw);
  const refunded = o.refunds.flatMap((r) => r.transactions)
    .filter((t) => t.kind === "refund" && (t.status ?? "success") === "success")
    .reduce((sum, t) => sum + moneyToCents(t.amount), 0);
  return {
    channel: "shopify",
    externalId: o.admin_graphql_api_id, // same id the GraphQL sync uses, so both paths update one order
    status: mapShopifyStatus({
      cancelledAt: o.cancelled_at ?? null,
      displayFinancialStatus: o.financial_status ? o.financial_status.toUpperCase() : null,
      displayFulfillmentStatus: o.fulfillment_status ? o.fulfillment_status.toUpperCase() : null,
    }),
    placedAt: o.created_at,
    subtotalCents: moneyToCents(o.current_subtotal_price),
    feesCents: null,
    shippingCostCents: 0,
    refundedCents: refunded,
    lines: o.line_items.map((li) => ({ sku: li.sku ?? "", quantity: li.quantity, unitPriceCents: moneyToCents(li.price) })),
  };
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

  private token: { value: string; expiresAt: number } | null = null;

  constructor(private readonly config: ShopifyConfig | null, private readonly fetchFn: FetchFn = fetch, private readonly now: () => Date = () => new Date()) {
    super();
  }

  get configured() {
    return !!this.config?.storeDomain && (!!this.config.accessToken || (!!this.config.clientId && !!this.config.clientSecret));
  }

  get authMode(): "access_token" | "client_credentials" | "none" {
    if (!this.configured) return "none";
    return this.config!.accessToken ? "access_token" : "client_credentials";
  }

  get storeDomain(): string | null { return this.config?.storeDomain ?? null; }

  /** Admin API token: the fixed one, or a cached client-credentials token renewed 5 minutes early. */
  private async accessToken(): Promise<string> {
    const cfg = this.config!;
    if (cfg.accessToken) return cfg.accessToken;
    if (this.token && this.token.expiresAt - 300_000 > this.now().getTime()) return this.token.value;
    const res = await this.fetchFn(`https://${cfg.storeDomain}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ grant_type: "client_credentials", client_id: cfg.clientId, client_secret: cfg.clientSecret }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Shopify token request failed (${res.status}). Check the app is installed on this store and the client ID and secret.`);
    const body = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof body.access_token !== "string") throw new Error("Shopify token response did not include an access token");
    const ttl = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 3600;
    this.token = { value: body.access_token, expiresAt: this.now().getTime() + ttl * 1000 };
    return this.token.value;
  }

  /** Read-only check: can we reach the store with these credentials? Returns public shop details only. */
  async checkConnection(): Promise<{ ok: true; shopName: string; domain: string; currency: string; plan: string | null } | { ok: false; error: string }> {
    if (!this.configured) return { ok: false, error: "Shopify is not configured." };
    try {
      const d = await this.graphql<{ shop: { name: string; myshopifyDomain: string; currencyCode: string; plan: { displayName: string | null } | null } }>(
        "query { shop { name myshopifyDomain currencyCode plan { displayName } } }", {});
      return { ok: true, shopName: d.shop.name, domain: d.shop.myshopifyDomain, currency: d.shop.currencyCode, plan: d.shop.plan?.displayName ?? null };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Connection failed" };
    }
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
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": await this.accessToken() },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Shopify API error ${res.status}`);
    const body = (await res.json()) as { data?: T; errors?: unknown };
    if (body.errors || !body.data) throw new Error("Shopify GraphQL returned errors");
    return body.data;
  }
}
