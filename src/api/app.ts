import { readFileSync } from "node:fs";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import { ApprovalError, ApprovalService, type ApprovalStatus } from "../core/approvals.js";
import { stockAlert } from "../core/inventory.js";
import { CHANNELS, PRODUCT_STATUSES, type Channel } from "../core/product.js";
import { profitReport, unitEconomics } from "../core/profit.js";
import { AccessDeniedError, can, type Permission, type Principal } from "../core/rbac.js";
import type { Store } from "../db/store.js";
import {
  AI_AGENT, DEFAULT_LIMITS, dailyFinancialReport, draftSupportReply, generateListing, marketingRecommendations,
  monitorInventory, monitorOrders, productResearch, type AiContext, type StructuredLlm,
} from "../ai/index.js";
import { orderToSaleLines } from "../ai/services/financial-report.js";
import type { MarketplaceAdapter } from "../marketplaces/types.js";
import type { LiveGuardConfig } from "../marketplaces/live-guard.js";
import type { TokenRegistry } from "./auth.js";

export interface AppDeps {
  store: Store;
  approvals: ApprovalService;
  llm: StructuredLlm;
  tokens: TokenRegistry;
  adapters: MarketplaceAdapter[];
  liveConfig: LiveGuardConfig;
  dashboardHtml?: string;
  /** Allow-listed static files (path -> body + content type). No filesystem paths come from the request. */
  staticFiles?: Map<string, { body: Uint8Array | string; type: string }>;
  now?: () => Date;
}

type Env = { Variables: { principal: Principal } };

class BadRequestError extends Error {}

export function createApp(deps: AppDeps) {
  const app = new Hono<Env>();
  const ai: AiContext = { llm: deps.llm, store: deps.store, approvals: deps.approvals, agent: AI_AGENT, limits: DEFAULT_LIMITS, ...(deps.now ? { now: deps.now } : {}) };

  app.use("*", secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'"],
      fontSrc: ["'self'"],
      scriptSrc: ["'self'"],
      formAction: ["'self'"],
      baseUri: ["'none'"],
      imgSrc: ["'self'", "data:"],
      connectSrc: ["'self'"],
      frameAncestors: ["'none'"],
    },
    referrerPolicy: "no-referrer",
  }));
  app.use("/api/*", bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "payload_too_large" }, 413) }));

  app.onError((err, c) => {
    if (err instanceof AccessDeniedError) return c.json({ error: "forbidden", permission: err.permission }, 403);
    if (err instanceof ApprovalError) return c.json({ error: err.code, message: err.message }, 409);
    if (err instanceof BadRequestError) return c.json({ error: "validation_failed", issues: [{ path: "", message: err.message }] }, 400);
    if (err instanceof z.ZodError) return c.json({ error: "validation_failed", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
    console.error("Unhandled error:", err instanceof Error ? err.message : "unknown");
    return c.json({ error: "internal_error" }, 500); // never leak stack traces or internals
  });

  app.get("/health", (c) => c.json({ ok: true }));
  if (deps.dashboardHtml) app.get("/", (c) => c.html(deps.dashboardHtml!));
  app.get("/static/*", (c) => {
    const file = deps.staticFiles?.get(c.req.path.slice("/static/".length));
    if (!file) return c.json({ error: "not_found" }, 404);
    return c.body(file.body as never, 200, { "Content-Type": file.type, "Cache-Control": "public, max-age=300" });
  });

  // ---- authentication: every /api route requires a valid bearer token
  app.use("/api/*", async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const m = /^Bearer\s+(\S+)$/.exec(header);
    const principal = deps.tokens.resolve(m?.[1]);
    if (!principal) return c.json({ error: "unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
    c.set("principal", principal);
    c.header("Cache-Control", "no-store");
    await next();
  });

  const guard = (permission: Permission) => async (c: Context<Env>, next: () => Promise<void>) => {
    if (!can(c.get("principal"), permission)) throw new AccessDeniedError(permission);
    await next();
  };
  const json = async <T extends z.ZodType>(c: Context<Env>, schema: T): Promise<z.infer<T>> => {
    let body: unknown;
    try { body = await c.req.json(); } catch { throw new BadRequestError("Body must be valid JSON"); }
    return schema.parse(body);
  };

  app.get("/api/me", (c) => {
    const p = c.get("principal");
    return c.json({ id: p.id, role: p.role, displayName: p.displayName });
  });

  // ---- products
  const ProductQuery = z.object({ status: z.enum(PRODUCT_STATUSES).optional(), category: z.string().max(80).optional(), q: z.string().max(100).optional() });
  app.get("/api/products", guard("products:read"), (c) => {
    const f = ProductQuery.parse(c.req.query());
    const showFinance = can(c.get("principal"), "finance:read");
    const items = deps.store.listProducts(f).map((p) => {
      if (showFinance) return { ...p, economics: p.channelFees.map((f) => unitEconomics(p, f.channel)) };
      // Cost data is finance-restricted.
      const { purchaseCostCents: _a, landedCostCents: _b, channelFees: _c, ...pub } = p;
      return pub;
    });
    return c.json({ items });
  });
  app.post("/api/products", guard("products:write"), async (c) => {
    const body = await json(c, z.record(z.string(), z.unknown()));
    if (body.status === "active") throw new AccessDeniedError("approvals:execute"); // activation goes through approvals
    return c.json(deps.store.upsertProduct(body), 201);
  });

  // ---- inventory
  app.get("/api/inventory", guard("inventory:read"), (c) => {
    const items = deps.store.listStock().map((s) => {
      const h = deps.store.getHistory(s.sku);
      return { ...s, title: deps.store.getProduct(s.sku)?.title, avgDailySales: h.avgDailySales, ...stockAlert(s, h.avgDailySales, h.leadTimeDays) };
    });
    return c.json({ items });
  });

  // ---- orders & sales
  app.get("/api/orders", guard("orders:read"), (c) => {
    const showFinance = can(c.get("principal"), "finance:read");
    const items = deps.store.listOrders().map((o) => showFinance ? o : { ...o, feesCents: undefined, lines: o.lines.map(({ unitLandedCostCents: _x, ...l }) => l) });
    return c.json({ items });
  });
  app.get("/api/sales/overview", guard("orders:read"), (c) => {
    const orders = deps.store.listOrders().filter((o) => o.status !== "cancelled");
    const byChannel: Record<string, { orders: number; revenueCents: number }> = {};
    for (const o of orders) {
      const ch = (byChannel[o.channel] ??= { orders: 0, revenueCents: 0 });
      ch.orders++; ch.revenueCents += o.subtotalCents - o.refundedCents;
    }
    const revenueCents = orders.reduce((s, o) => s + o.subtotalCents - o.refundedCents, 0);
    return c.json({ orders: orders.length, revenueCents, averageOrderCents: orders.length ? Math.round(revenueCents / orders.length) : 0, byChannel });
  });

  // ---- finance
  app.get("/api/finance/profit", guard("finance:read"), (c) => {
    const orders = deps.store.listOrders().filter((o) => o.status !== "cancelled");
    return c.json(profitReport(orders.flatMap(orderToSaleLines), orders.length));
  });

  // ---- marketplaces
  app.get("/api/marketplaces", guard("marketplaces:read"), (c) =>
    c.json({
      liveModeEnabled: deps.liveConfig.liveModeEnabled,
      channels: CHANNELS.map((ch) => ({
        channel: ch,
        configured: deps.adapters.find((a) => a.channel === ch)?.configured ?? false,
        sellerApproved: deps.liveConfig.approvedChannels.has(ch),
        route: ch === "shopify" ? "direct (Admin API)" : "Shopify Marketplace Connect (phase 1)",
      })),
    }),
  );

  // ---- AI operations (runs as the AI agent identity, never as the caller)
  const AiBody = {
    "product-research": z.object({ candidates: z.array(z.object({
      title: z.string().max(200), category: z.string().max(80), supplierNotes: z.string().max(4000),
      estLandedCostCents: z.number().int().nonnegative(), estShippingCents: z.number().int().nonnegative(),
      targetPriceCents: z.number().int().positive(), channel: z.enum(CHANNELS),
      feeRateBps: z.number().int().min(0).max(9000), fixedFeeCents: z.number().int().nonnegative(),
    })).min(1).max(20) }),
    "listing": z.object({ sku: z.string().max(40), channel: z.enum(CHANNELS) }),
    "support-draft": z.object({ ticketId: z.string().max(64), orderId: z.string().max(128).optional(), customerMessage: z.string().min(1).max(5000) }),
    "financial-report": z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  };
  app.post("/api/ai/:service", guard("ai:run"), async (c) => {
    const service = c.req.param("service");
    switch (service) {
      case "inventory-monitor": return c.json(await monitorInventory(ai));
      case "order-monitor": return c.json(await monitorOrders(ai));
      case "marketing": return c.json(await marketingRecommendations(ai));
      case "product-research": return c.json(await productResearch(ai, (await json(c, AiBody["product-research"])).candidates));
      case "listing": { const b = await json(c, AiBody.listing); return c.json(await generateListing(ai, b.sku, b.channel as Channel)); }
      case "support-draft": { const b = await json(c, AiBody["support-draft"]); return c.json(await draftSupportReply(ai, b)); }
      case "financial-report": {
        if (!can(c.get("principal"), "finance:read")) throw new AccessDeniedError("finance:read");
        return c.json(await dailyFinancialReport(ai, (await json(c, AiBody["financial-report"])).date));
      }
      default: return c.json({ error: "unknown_service" }, 404);
    }
  });

  // ---- approval center
  const StatusQuery = z.object({ status: z.enum(["pending", "approved", "rejected", "expired", "executed"]).optional() });
  app.get("/api/approvals", guard("approvals:read"), (c) => {
    const { status } = StatusQuery.parse(c.req.query());
    return c.json({ items: deps.approvals.list(status ? { status: status as ApprovalStatus } : undefined) });
  });
  const Decision = z.object({ note: z.string().max(1000).default("") });
  app.post("/api/approvals/:id/approve", guard("approvals:decide"), async (c) => {
    const { note } = await json(c, Decision);
    return c.json(deps.approvals.approve(c.get("principal"), c.req.param("id") ?? "", note));
  });
  app.post("/api/approvals/:id/reject", guard("approvals:decide"), async (c) => {
    const { note } = await json(c, Decision);
    return c.json(deps.approvals.reject(c.get("principal"), c.req.param("id") ?? "", note));
  });

  // ---- audit
  app.get("/api/audit", guard("audit:read"), (c) => c.json({ verified: deps.approvals.audit.verify(), events: deps.approvals.audit.list() }));

  return app;
}

export function loadDashboardHtml(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

const STATIC_ALLOWLIST: Record<string, [string, string]> = {
  "dashboard.js": ["apps/dashboard/dashboard.js", "text/javascript; charset=utf-8"],
  "dashboard.css": ["apps/dashboard/dashboard.css", "text/css; charset=utf-8"],
  "tokens.css": ["brand/tokens.css", "text/css; charset=utf-8"],
  "components.css": ["brand/components.css", "text/css; charset=utf-8"],
  "fonts.css": ["brand/fonts.css", "text/css; charset=utf-8"],
  "jost-var.woff2": ["brand/fonts/jost-var.woff2", "font/woff2"],
  "cormorant-garamond-var.woff2": ["brand/fonts/cormorant-garamond-var.woff2", "font/woff2"],
  "cormorant-garamond-italic-var.woff2": ["brand/fonts/cormorant-garamond-italic-var.woff2", "font/woff2"],
};

export function loadStaticFiles(): Map<string, { body: Uint8Array; type: string }> {
  const files = new Map<string, { body: Uint8Array; type: string }>();
  for (const [name, [path, type]] of Object.entries(STATIC_ALLOWLIST)) {
    try { files.set(name, { body: readFileSync(path), type }); } catch { /* optional */ }
  }
  return files;
}
