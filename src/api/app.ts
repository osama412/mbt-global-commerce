import { readFileSync } from "node:fs";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import { ApprovalError, ApprovalService } from "../core/approvals.js";
import { stockAlert } from "../core/inventory.js";
import { CHANNELS, PRODUCT_STATUSES, type Channel } from "../core/product.js";
import { profitReport, unitEconomics } from "../core/profit.js";
import { AccessDeniedError, PERMISSIONS, ROLES, can, type Permission, type Principal } from "../core/rbac.js";
import type { Repositories } from "../db/repositories.js";
import { DomainError } from "../db/product-rules.js";
import {
  AI_AGENT, DEFAULT_LIMITS, dailyFinancialReport, draftSupportReply, generateListing, marketingRecommendations,
  monitorInventory, monitorOrders, productResearch, type AiContext, type StructuredLlm,
} from "../ai/index.js";
import { orderToSaleLines } from "../ai/services/financial-report.js";
import type { MarketplaceAdapter } from "../marketplaces/types.js";
import type { LiveGuardConfig } from "../marketplaces/live-guard.js";
import { AuthError, type AuthService, type SessionContext } from "../auth/service.js";
import { RATE_RULES, RateLimiter, applyHeaders, rateLimit, tooMany, type RateRules } from "./rate-limit.js";

export interface AppDeps {
  repos: Repositories;
  approvals: ApprovalService;
  auth: AuthService;
  limiter: RateLimiter;
  rateRules?: RateRules;
  llm: StructuredLlm;
  adapters: MarketplaceAdapter[];
  liveConfig: LiveGuardConfig;
  dashboardHtml?: string | undefined;
  /** Allow-listed static files (path -> body + content type). No filesystem paths come from the request. */
  staticFiles?: Map<string, { body: Uint8Array | string; type: string }>;
  now?: () => Date;
  /** Secure cookies (default true). Only a local http:// development server turns this off. */
  cookieSecure?: boolean;
  /** If set, Origin on state-changing requests must equal this (e.g. https://admin.example.com). */
  publicOrigin?: string | undefined;
  /** Resolves the client IP (rate limiting, audit). Behind a proxy, configure via TRUST_PROXY. */
  clientIp?: (c: Context) => string;
}

type Auth =
  | { method: "session"; principal: Principal; ctx: SessionContext }
  | { method: "token"; principal: Principal };
type Env = { Variables: { auth: Auth; principal: Principal } };

class BadRequestError extends Error {}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function createApp(deps: AppDeps) {
  const app = new Hono<Env>();
  const rules = deps.rateRules ?? RATE_RULES;
  const secure = deps.cookieSecure ?? true;
  const COOKIE = secure ? "__Host-mbt_session" : "mbt_session";
  const clientIp = deps.clientIp ?? (() => "unknown");
  const ai: AiContext = { llm: deps.llm, store: deps.repos.commerce, approvals: deps.approvals, agent: AI_AGENT, limits: DEFAULT_LIMITS, ...(deps.now ? { now: deps.now } : {}) };
  const store = deps.repos.commerce;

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
    strictTransportSecurity: secure ? "max-age=31536000; includeSubDomains" : false,
  }));
  app.use("/api/*", bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "payload_too_large" }, 413) }));

  app.onError((err, c) => {
    if (err instanceof AccessDeniedError) return c.json({ error: "forbidden", permission: err.permission }, 403);
    if (err instanceof ApprovalError) return c.json({ error: err.code, message: err.message }, 409);
    if (err instanceof AuthError) return c.json({ error: err.code, message: err.message }, err.status);
    if (err instanceof DomainError) return c.json({ error: "conflict", message: err.message }, 409);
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

  // ---- 1. coarse per-IP limit on every API call, before any work
  app.use("/api/*", rateLimit(deps.limiter, rules.ipGlobal, (c) => clientIp(c)));

  // ---- 2. CSRF: state-changing requests must be same-origin JSON
  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (SAFE_METHODS.has(c.req.method)) return next();
    const site = c.req.header("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") return c.json({ error: "cross_site_request" }, 403);
    const origin = c.req.header("origin");
    if (origin) {
      let originHost: string | null = null;
      try { originHost = new URL(origin).host; } catch { /* malformed */ }
      const expected = deps.publicOrigin ? new URL(deps.publicOrigin).host : c.req.header("host");
      if (!originHost || originHost !== expected) return c.json({ error: "cross_site_request" }, 403);
    }
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) {
      return c.json({ error: "unsupported_media_type", message: "Send JSON (Content-Type: application/json)" }, 415);
    }
    await next();
  });

  const json = async <T extends z.ZodType>(c: Context<Env>, schema: T): Promise<z.infer<T>> => {
    let body: unknown;
    try { body = await c.req.json(); } catch { throw new BadRequestError("Body must be valid JSON"); }
    return schema.parse(body);
  };

  // ---- 3. login (public, rate limited per IP and per email; accounts also lock after repeated failures)
  const LoginBody = z.object({
    email: z.string().trim().toLowerCase().email().max(254),
    password: z.string().min(1).max(256),
    totp: z.string().regex(/^\d{6}$/).optional(),
  });
  app.post("/api/auth/login", async (c) => {
    const ip = clientIp(c);
    const byIp = await deps.limiter.check(rules.loginIp, ip);
    if (!byIp.allowed) return tooMany(c, byIp);
    const body = await json(c, LoginBody);
    const byEmail = await deps.limiter.check(rules.loginEmail, body.email);
    applyHeaders(c, byEmail.remaining < byIp.remaining ? byEmail : byIp, byEmail.remaining < byIp.remaining ? rules.loginEmail : rules.loginIp);
    if (!byEmail.allowed) return tooMany(c, byEmail);
    const r = await deps.auth.login({ email: body.email, password: body.password, totp: body.totp, ip, userAgent: c.req.header("user-agent") ?? null });
    if (!r.ok) {
      return r.reason === "mfa_required"
        ? c.json({ error: "mfa_required", message: "Enter the 6-digit code from your authenticator app." }, 401)
        : c.json({ error: "invalid_credentials", message: "Email or password is incorrect, or the account is temporarily locked." }, 401);
    }
    setCookie(c, COOKIE, r.sessionToken, {
      httpOnly: true, secure, sameSite: "Strict", path: "/", maxAge: Math.floor(deps.auth.config.absoluteTimeoutMs / 1000),
    });
    return c.json({ user: r.user });
  });

  // ---- 4. authentication for everything else under /api: session cookie (people) or bearer token (service accounts)
  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/auth/login") return next();
    const m = /^Bearer\s+(\S+)$/.exec(c.req.header("authorization") ?? "");
    if (m) {
      const t = await deps.auth.authenticateApiToken(m[1]);
      if (!t) return c.json({ error: "unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
      c.set("auth", { method: "token", principal: t.principal });
      c.set("principal", t.principal);
      return next();
    }
    const s = await deps.auth.authenticateSession(getCookie(c, COOKIE));
    if (!s) {
      if (getCookie(c, COOKIE)) deleteCookie(c, COOKIE, { path: "/", secure });
      return c.json({ error: "unauthorized" }, 401);
    }
    c.set("auth", { method: "session", principal: s.principal, ctx: s });
    c.set("principal", s.principal);
    await next();
  });

  // ---- 5. per-user limit
  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/auth/login") return next();
    return rateLimit(deps.limiter, rules.user, (cc) => (cc as Context<Env>).get("principal").id)(c, next);
  });

  const guard = (permission: Permission): MiddlewareHandler<Env> => async (c, next) => {
    if (!can(c.get("principal"), permission)) throw new AccessDeniedError(permission);
    await next();
  };
  const sessionCtx = (c: Context<Env>): SessionContext => {
    const a = c.get("auth");
    if (a.method !== "session") throw new AuthError("session_required", "This action needs a signed-in person, not an API token.", 403);
    return a.ctx;
  };
  /** Step-up: approvals and user management need a password check in the last few minutes. */
  const recentAuth: MiddlewareHandler<Env> = async (c, next) => {
    const s = sessionCtx(c);
    if (!deps.auth.isRecentlyAuthenticated(s.session)) return c.json({ error: "reauth_required", message: "Confirm your password to continue." }, 401);
    await next();
  };
  const limit = (rule: keyof RateRules): MiddlewareHandler<Env> => (c, next) =>
    rateLimit(deps.limiter, rules[rule], (cc) => (cc as Context<Env>).get("principal").id)(c, next);

  // ---- session & account
  app.get("/api/me", async (c) => {
    const a = c.get("auth");
    const p = a.principal;
    return c.json({
      id: p.id, role: p.role, displayName: p.displayName, authMethod: a.method,
      email: a.method === "session" ? a.ctx.user.email : null,
      mfaEnabled: a.method === "session" ? a.ctx.user.mfaEnabled : false,
      mfaAvailable: deps.auth.mfaAvailable,
      recentlyAuthenticated: a.method === "session" ? deps.auth.isRecentlyAuthenticated(a.ctx.session) : false,
      permissions: PERMISSIONS.filter((perm) => can(p, perm)),
    });
  });
  app.post("/api/auth/logout", async (c) => {
    await deps.auth.logout(sessionCtx(c));
    deleteCookie(c, COOKIE, { path: "/", secure });
    return c.json({ ok: true });
  });
  const Reauth = z.object({ password: z.string().min(1).max(256), totp: z.string().regex(/^\d{6}$/).optional() });
  app.post("/api/auth/reauth", limit("sensitive"), async (c) => {
    const b = await json(c, Reauth);
    await deps.auth.reauthenticate(sessionCtx(c), b.password, b.totp);
    return c.json({ ok: true });
  });
  const PasswordChange = z.object({ currentPassword: z.string().min(1).max(256), newPassword: z.string().min(1).max(256) });
  app.post("/api/me/password", limit("sensitive"), async (c) => {
    const b = await json(c, PasswordChange);
    await deps.auth.changePassword(sessionCtx(c), b.currentPassword, b.newPassword);
    return c.json({ ok: true });
  });
  app.post("/api/me/mfa/enroll", limit("sensitive"), recentAuth, async (c) => c.json(await deps.auth.beginMfaEnrolment(sessionCtx(c))));
  app.post("/api/me/mfa/confirm", limit("sensitive"), async (c) => {
    const { code } = await json(c, z.object({ code: z.string().regex(/^\d{6}$/) }));
    await deps.auth.confirmMfaEnrolment(sessionCtx(c), code);
    return c.json({ ok: true });
  });
  app.post("/api/me/mfa/disable", limit("sensitive"), recentAuth, async (c) => {
    await deps.auth.disableMfa(sessionCtx(c));
    return c.json({ ok: true });
  });

  // ---- user management (owner, signed in, recently re-authenticated)
  const userAdmin = [guard("users:manage"), recentAuth, limit("sensitive")] as const;
  app.get("/api/users", guard("users:manage"), async (c) => c.json({ items: await deps.auth.listUsers() }));
  const NewUserBody = z.object({
    email: z.string().trim().toLowerCase().email().max(254),
    displayName: z.string().trim().min(2).max(80),
    role: z.enum(["owner", "manager", "analyst"]),
    password: z.string().min(1).max(256).optional(),
  });
  app.post("/api/users", ...userAdmin, async (c) => {
    const b = await json(c, NewUserBody);
    return c.json(await deps.auth.createUser(c.get("principal"), b), 201);
  });
  const ServiceAccountBody = z.object({ displayName: z.string().trim().min(2).max(80), role: z.enum(["manager", "analyst", "ai_agent"]) });
  app.post("/api/service-accounts", ...userAdmin, async (c) => {
    const b = await json(c, ServiceAccountBody);
    return c.json(await deps.auth.createServiceAccount(c.get("principal"), b), 201);
  });
  const UserPatchBody = z.object({
    role: z.enum(ROLES).optional(),
    isActive: z.boolean().optional(),
    displayName: z.string().trim().min(2).max(80).optional(),
  }).refine((b) => Object.keys(b).length > 0, "Nothing to change");
  app.patch("/api/users/:id", ...userAdmin, async (c) => {
    const b = await json(c, UserPatchBody);
    return c.json(await deps.auth.updateUser(c.get("principal"), c.req.param("id") ?? "", b));
  });
  app.post("/api/users/:id/reset-password", ...userAdmin, async (c) =>
    c.json({ temporaryPassword: await deps.auth.resetPassword(c.get("principal"), c.req.param("id") ?? "") }));
  app.post("/api/users/:id/revoke-sessions", ...userAdmin, async (c) =>
    c.json({ revoked: await deps.auth.revokeSessions(c.get("principal"), c.req.param("id") ?? "") }));
  app.post("/api/users/:id/disable-mfa", ...userAdmin, async (c) => {
    await deps.auth.disableMfa(sessionCtx(c), c.req.param("id") ?? "");
    return c.json({ ok: true });
  });
  const TokenBody = z.object({ name: z.string().trim().min(1).max(80), expiresInDays: z.number().int().min(1).max(365).nullable().default(90) });
  app.post("/api/users/:id/tokens", ...userAdmin, async (c) => {
    const b = await json(c, TokenBody);
    return c.json(await deps.auth.issueApiToken(c.get("principal"), c.req.param("id") ?? "", b.name, b.expiresInDays), 201);
  });
  app.post("/api/users/:id/tokens/:tokenId/revoke", ...userAdmin, async (c) => {
    await deps.auth.revokeApiToken(c.get("principal"), c.req.param("id") ?? "", c.req.param("tokenId") ?? "");
    return c.json({ ok: true });
  });

  // ---- products
  const ProductQuery = z.object({ status: z.enum(PRODUCT_STATUSES).optional(), category: z.string().max(80).optional(), q: z.string().max(100).optional() });
  app.get("/api/products", guard("products:read"), async (c) => {
    const f = ProductQuery.parse(c.req.query());
    const showFinance = can(c.get("principal"), "finance:read");
    const items = (await store.listProducts(f)).map((p) => {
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
    return c.json(await store.upsertProduct(body), 201);
  });

  // ---- inventory
  app.get("/api/inventory", guard("inventory:read"), async (c) => {
    const products = new Map((await store.listProducts()).map((p) => [p.sku, p]));
    const items = [];
    for (const s of await store.listStock()) {
      const h = await store.getHistory(s.sku);
      items.push({ ...s, title: products.get(s.sku)?.title, avgDailySales: h.avgDailySales, ...stockAlert(s, h.avgDailySales, h.leadTimeDays) });
    }
    return c.json({ items });
  });

  // ---- orders & sales
  app.get("/api/orders", guard("orders:read"), async (c) => {
    const showFinance = can(c.get("principal"), "finance:read");
    const items = (await store.listOrders()).map((o) => showFinance ? o : { ...o, feesCents: undefined, lines: o.lines.map(({ unitLandedCostCents: _x, ...l }) => l) });
    return c.json({ items });
  });
  app.get("/api/sales/overview", guard("orders:read"), async (c) => {
    const orders = (await store.listOrders()).filter((o) => o.status !== "cancelled");
    const byChannel: Record<string, { orders: number; revenueCents: number }> = {};
    for (const o of orders) {
      const ch = (byChannel[o.channel] ??= { orders: 0, revenueCents: 0 });
      ch.orders++; ch.revenueCents += o.subtotalCents - o.refundedCents;
    }
    const revenueCents = orders.reduce((s, o) => s + o.subtotalCents - o.refundedCents, 0);
    return c.json({ orders: orders.length, revenueCents, averageOrderCents: orders.length ? Math.round(revenueCents / orders.length) : 0, byChannel });
  });

  // ---- finance
  app.get("/api/finance/profit", guard("finance:read"), async (c) => {
    const orders = (await store.listOrders()).filter((o) => o.status !== "cancelled");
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
  app.post("/api/ai/:service", guard("ai:run"), limit("ai"), async (c) => {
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
  app.get("/api/approvals", guard("approvals:read"), async (c) => {
    const { status } = StatusQuery.parse(c.req.query());
    return c.json({ items: await deps.approvals.list(status ? { status } : undefined) });
  });
  const Decision = z.object({ note: z.string().max(1000).default("") });
  app.post("/api/approvals/:id/approve", guard("approvals:decide"), recentAuth, limit("sensitive"), async (c) => {
    const { note } = await json(c, Decision);
    return c.json(await deps.approvals.approve(c.get("principal"), c.req.param("id") ?? "", note));
  });
  app.post("/api/approvals/:id/reject", guard("approvals:decide"), recentAuth, limit("sensitive"), async (c) => {
    const { note } = await json(c, Decision);
    return c.json(await deps.approvals.reject(c.get("principal"), c.req.param("id") ?? "", note));
  });

  // ---- audit
  app.get("/api/audit", guard("audit:read"), async (c) =>
    c.json({ verified: await deps.approvals.audit.verify(), events: await deps.approvals.audit.list(200) }));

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
