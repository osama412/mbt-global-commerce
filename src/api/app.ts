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
  AI_AGENT, DEFAULT_LIMITS, dailyFinancialReport, draftSupportReply, evaluateSupplier, generateListing, marketingRecommendations,
  monitorInventory, monitorOrders, productResearch, type AiContext, type StructuredLlm,
} from "../ai/index.js";
import { orderToSaleLines } from "../ai/services/financial-report.js";
import type { MarketplaceAdapter } from "../marketplaces/types.js";
import type { LiveGuardConfig } from "../marketplaces/live-guard.js";
import { AuthError, type AuthService, type SessionContext } from "../auth/service.js";
import { RATE_RULES, RateLimiter, applyHeaders, rateLimit, tooMany, type RateRules } from "./rate-limit.js";
import { MeteredLlm, usageReport } from "../ai/usage.js";
import { buildDailySummary } from "../notify/daily.js";
import type { Notifier } from "../notify/notifier.js";
import { mapShopifyWebhookOrder, verifyShopifyHmac, type ShopifyAdapter } from "../marketplaces/adapters/shopify.js";
import { applyExternalOrders, syncOrders } from "../marketplaces/order-sync.js";
import { EmergencyStop, EmergencyStopError } from "../core/ops.js";
import { describeSchedule, type Scheduler } from "../ops/scheduler.js";
import type { BackupFile } from "../ops/backup.js";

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
  emergencyStop?: EmergencyStop;
  scheduler?: Scheduler;
  /** Encrypted backups (BACKUP_PASSPHRASE). `emailed`: a nightly copy goes to the owners. */
  backup?: { create: () => Promise<BackupFile>; emailed: boolean } | undefined;
  now?: () => Date;
  /** Secure cookies (default true). Only a local http:// development server turns this off. */
  cookieSecure?: boolean;
  /** If set, Origin on state-changing requests must equal this (e.g. https://admin.example.com). */
  publicOrigin?: string | undefined;
  /** Resolves the client IP (rate limiting, audit). Behind a proxy, configure via TRUST_PROXY. */
  clientIp?: (c: Context) => string;
  /** Business and security email. */
  notifier?: Notifier;
  /** The Shopify adapter (also listed in adapters), for the connection check, sync and webhooks. */
  shopify?: ShopifyAdapter;
  /** Shopify app client secret: verifies webhook signatures. Webhooks are refused without it. */
  shopifyWebhookSecret?: string | undefined;
  /** Readiness probe for /health (e.g. SELECT 1). */
  healthCheck?: () => Promise<boolean>;
}

/** Endpoints reachable without signing in (each has its own rate limits). */
const PUBLIC_API = new Set([
  "/api/auth/login",
  "/api/auth/password-reset/request", "/api/auth/password-reset/inspect", "/api/auth/password-reset/confirm",
  "/api/setup/status", "/api/setup/begin", "/api/setup/complete",
]);

/** While a person must still turn on two-step verification, only these endpoints work. */
const MFA_ENROLMENT_ALLOWED = new Set(["/api/me", "/api/auth/logout", "/api/auth/reauth", "/api/me/mfa/enroll", "/api/me/mfa/confirm"]);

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
    if (err instanceof EmergencyStopError) return c.json({ error: "emergency_stop", message: err.message }, 423);
    if (err instanceof ApprovalError) return c.json({ error: err.code, message: err.message }, 409);
    if (err instanceof AuthError) return c.json({ error: err.code, message: err.message }, err.status);
    if (err instanceof DomainError) return c.json({ error: "conflict", message: err.message }, 409);
    if (err instanceof BadRequestError) return c.json({ error: "validation_failed", issues: [{ path: "", message: err.message }] }, 400);
    if (err instanceof z.ZodError) return c.json({ error: "validation_failed", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
    console.error("Unhandled error:", err instanceof Error ? err.message : "unknown");
    return c.json({ error: "internal_error" }, 500); // never leak stack traces or internals
  });

  app.get("/health", async (c) => {
    // Railway's deploy check: only answers healthy once the database responds. Reveals nothing else.
    const ok = deps.healthCheck ? await deps.healthCheck().catch(() => false) : true;
    return c.json({ ok }, ok ? 200 : 503);
  });
  if (deps.dashboardHtml) app.get("/", (c) => c.html(deps.dashboardHtml!));
  app.get("/static/*", (c) => {
    const file = deps.staticFiles?.get(c.req.path.slice("/static/".length));
    if (!file) return c.json({ error: "not_found" }, 404);
    return c.body(file.body as never, 200, { "Content-Type": file.type, "Cache-Control": "public, max-age=300" });
  });
  app.get("/manifest.webmanifest", (c) => {
    const f = deps.staticFiles?.get("manifest.webmanifest");
    return f ? c.body(f.body as never, 200, { "Content-Type": "application/manifest+json", "Cache-Control": "public, max-age=300" }) : c.notFound();
  });

  // ---- Shopify webhooks: outside /api (no cookies, no CSRF); authenticated by HMAC over the raw body.
  app.post("/webhooks/shopify", bodyLimit({ maxSize: 1_000_000, onError: (c) => c.json({ error: "payload_too_large" }, 413) }), async (c) => {
    const lim = await deps.limiter.check(rules.ipGlobal, `webhook:${clientIp(c)}`);
    if (!lim.allowed) return tooMany(c, lim);
    if (!deps.shopifyWebhookSecret) return c.json({ error: "webhooks_not_configured" }, 503);
    const raw = new Uint8Array(await c.req.arrayBuffer());
    if (!verifyShopifyHmac(raw, c.req.header("x-shopify-hmac-sha256"), deps.shopifyWebhookSecret)) return c.json({ error: "invalid_signature" }, 401);
    const shop = (c.req.header("x-shopify-shop-domain") ?? "").toLowerCase();
    if (deps.shopify?.storeDomain && shop !== deps.shopify.storeDomain) return c.json({ error: "unknown_shop" }, 401);
    const topic = (c.req.header("x-shopify-topic") ?? "").slice(0, 100);
    const deliveryId = (c.req.header("x-shopify-webhook-id") ?? c.req.header("x-shopify-event-id") ?? "").slice(0, 200);
    if (!deliveryId) return c.json({ error: "missing_webhook_id" }, 400);
    let body: unknown;
    try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return c.json({ error: "invalid_json" }, 400); }

    // Applying an order is idempotent, so a retried delivery is harmless. It is recorded only after
    // it succeeds: a failure returns 500 and Shopify retries.
    let detail: Record<string, unknown> = { topic };
    let action = "webhook.received";
    if (topic.startsWith("orders/")) {
      let order;
      try { order = mapShopifyWebhookOrder(body); } catch { order = null; }
      if (!order) { action = "webhook.rejected"; detail = { topic, reason: "unrecognised order payload" }; }
      else {
        const r = await applyExternalOrders(store, "shopify", [order]);
        action = "webhook.order_applied";
        detail = { topic, created: r.created, updated: r.updated, issues: r.issues.map((i) => i.kind) };
      }
    }
    // Privacy topics (customers/data_request, customers/redact, shop/redact) and app/uninstalled are
    // acknowledged and logged: this system stores no customer personal data.
    const first = await deps.repos.webhooks.recordOnce("shopify", deliveryId, topic, (deps.now?.() ?? new Date()).toISOString());
    if (first) await deps.approvals.audit.record("shopify", action, deliveryId, detail);
    return c.json({ ok: true, ...(first ? {} : { duplicate: true }) });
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

  // ---- 3. public account flows: login, password reset, first-owner setup
  // (rate limited per IP and per email; accounts also lock after repeated failures)
  const LoginBody = z.object({
    email: z.string().trim().toLowerCase().email().max(254),
    password: z.string().min(1).max(256),
    totp: z.string().regex(/^\d{6}$/).optional(),
    /** Instead of the 6-digit code, when the phone is not available. */
    recoveryCode: z.string().trim().min(16).max(40).optional(),
  });
  app.post("/api/auth/login", async (c) => {
    const ip = clientIp(c);
    const byIp = await deps.limiter.check(rules.loginIp, ip);
    if (!byIp.allowed) return tooMany(c, byIp);
    const body = await json(c, LoginBody);
    const byEmail = await deps.limiter.check(rules.loginEmail, body.email);
    applyHeaders(c, byEmail.remaining < byIp.remaining ? byEmail : byIp, byEmail.remaining < byIp.remaining ? rules.loginEmail : rules.loginIp);
    if (!byEmail.allowed) return tooMany(c, byEmail);
    const r = await deps.auth.login({ email: body.email, password: body.password, totp: body.totp, recoveryCode: body.recoveryCode, ip, userAgent: c.req.header("user-agent") ?? null });
    if (!r.ok) {
      if (r.reason === "mfa_required") return c.json({ error: "mfa_required", message: "Enter the 6-digit code from your authenticator app." }, 401);
      if (r.reason === "code_reused") return c.json({ error: "code_reused", message: "That code was already used. Wait for the next code to appear (up to 30 seconds), then enter it." }, 401);
      if (r.reason === "invalid_recovery_code") return c.json({ error: "invalid_recovery_code", message: "That recovery code is not valid. Each code works once, and creating a new set replaces the old one." }, 401);
      if (r.reason === "invalid_code") return c.json({ error: "invalid_code", message: "That 6-digit code is not valid. Use the newest code from your MBT authenticator entry." }, 401);
      return c.json({ error: "invalid_credentials", message: "Email or password is incorrect, or the account is temporarily locked." }, 401);
    }
    setSessionCookie(c, r.sessionToken);
    return c.json({
      user: r.user, mfaEnrolmentRequired: deps.auth.mfaEnrolmentRequired((await deps.repos.users.findById(r.user.id))!),
      ...(r.recoveryCodesRemaining !== undefined ? { recoveryCodesRemaining: r.recoveryCodesRemaining } : {}),
    });
  });

  const setSessionCookie = (c: Context, token: string) => setCookie(c, COOKIE, token, {
    httpOnly: true, secure, sameSite: "Strict", path: "/", maxAge: Math.floor(deps.auth.config.absoluteTimeoutMs / 1000),
  });
  /** Per-IP and per-key limits for public endpoints. Returns a 429 response, or null to continue. */
  const publicLimit = async (c: Context, key?: string) => {
    const byIp = await deps.limiter.check(rules.loginIp, clientIp(c));
    if (!byIp.allowed) return tooMany(c, byIp);
    if (key !== undefined) {
      const byKey = await deps.limiter.check(rules.loginEmail, key);
      if (!byKey.allowed) return tooMany(c, byKey);
    }
    return null;
  };
  const Email = z.string().trim().toLowerCase().email().max(254);
  const Totp = z.string().regex(/^\d{6}$/);
  /** The 6-digit code, or a recovery code (16 letters and digits, dashes and spaces allowed). */
  const SecondFactor = z.string().trim().refine((v) => /^\d{6}$/.test(v) || /^[A-Za-z0-9 -]{16,40}$/.test(v), "Enter the 6-digit code or a recovery code");

  app.post("/api/auth/password-reset/request", async (c) => {
    const limited = await publicLimit(c);
    if (limited) return limited;
    const { email } = await json(c, z.object({ email: Email }));
    const byEmail = await deps.limiter.check(rules.loginEmail, `reset:${email}`);
    // Same response either way: never reveal whether an account exists.
    if (byEmail.allowed) await deps.auth.requestPasswordReset(email, clientIp(c));
    return c.json({ ok: true, message: "If that email belongs to an account, a reset link is on its way. It expires in 30 minutes." });
  });
  const ResetToken = z.string().min(20).max(128);
  app.post("/api/auth/password-reset/inspect", async (c) => {
    const limited = await publicLimit(c);
    if (limited) return limited;
    const { token } = await json(c, z.object({ token: ResetToken }));
    return c.json(await deps.auth.inspectPasswordReset(token));
  });
  app.post("/api/auth/password-reset/confirm", async (c) => {
    const limited = await publicLimit(c);
    if (limited) return limited;
    const b = await json(c, z.object({ token: ResetToken, newPassword: z.string().min(1).max(256), totp: SecondFactor.optional() }));
    await deps.auth.completePasswordReset({ token: b.token, newPassword: b.newPassword, totp: b.totp, ip: clientIp(c) });
    return c.json({ ok: true });
  });

  app.get("/api/setup/status", async (c) => {
    const limited = await publicLimit(c);
    if (limited) return limited;
    const needed = await deps.auth.setupNeeded();
    if (needed) {
      // If the last code expired, print a fresh one to the server log (never in the response).
      const issued = await deps.auth.issueSetupCode({ rotate: false });
      if (issued && !issued.provided) logSetupCode(issued);
    }
    return c.json({ needed, open: needed && deps.auth.setupConfigured, mfaRequired: deps.auth.mfaAvailable });
  });
  const SetupCode = z.string().trim().min(16).max(200);
  app.post("/api/setup/begin", async (c) => {
    const limited = await publicLimit(c, "setup");
    if (limited) return limited;
    const { code } = await json(c, z.object({ code: SetupCode }));
    return c.json(await deps.auth.beginOwnerSetup(code));
  });
  app.post("/api/setup/complete", async (c) => {
    const limited = await publicLimit(c, "setup");
    if (limited) return limited;
    const b = await json(c, z.object({
      code: SetupCode, email: Email, displayName: z.string().trim().min(2).max(80),
      password: z.string().min(1).max(256), pending: z.string().max(400).optional(), totp: Totp.optional(),
    }));
    const r = await deps.auth.completeOwnerSetup({ ...b, ip: clientIp(c), userAgent: c.req.header("user-agent") ?? null });
    setSessionCookie(c, r.sessionToken);
    return c.json({ user: r.user }, 201);
  });

  // ---- 4. authentication for everything else under /api: session cookie (people) or bearer token (service accounts)
  app.use("/api/*", async (c, next) => {
    if (PUBLIC_API.has(c.req.path)) return next();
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
    // Two-step verification is mandatory for owners and managers: until it is on, only enrolment works.
    if (deps.auth.mfaEnrolmentRequired(s.user) && !MFA_ENROLMENT_ALLOWED.has(c.req.path)) {
      return c.json({ error: "mfa_enrollment_required", message: "Turn on two-step verification to continue." }, 403);
    }
    await next();
  });

  // ---- 5. per-user limit
  app.use("/api/*", async (c, next) => {
    if (PUBLIC_API.has(c.req.path)) return next();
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
      mfaCanTurnOff: a.method === "session" ? deps.auth.canTurnOffOwnMfa(a.ctx.user) : false,
      mfaAvailable: deps.auth.mfaAvailable,
      mfaEnrolmentRequired: a.method === "session" ? deps.auth.mfaEnrolmentRequired(a.ctx.user) : false,
      recentlyAuthenticated: a.method === "session" ? deps.auth.isRecentlyAuthenticated(a.ctx.session) : false,
      permissions: PERMISSIONS.filter((perm) => can(p, perm)),
    });
  });
  app.post("/api/auth/logout", async (c) => {
    await deps.auth.logout(sessionCtx(c));
    deleteCookie(c, COOKIE, { path: "/", secure });
    return c.json({ ok: true });
  });
  const Reauth = z.object({ password: z.string().min(1).max(256), totp: SecondFactor.optional() });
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

  // ---- your security: replace authenticator, recovery codes, signed-in devices.
  // Self-service for any signed-in person (never an API token); every change needs a recent identity check.
  app.post("/api/me/mfa/replace/begin", limit("sensitive"), recentAuth, async (c) => c.json(await deps.auth.beginMfaReplacement(sessionCtx(c))));
  app.post("/api/me/mfa/replace/confirm", limit("sensitive"), recentAuth, async (c) => {
    const b = await json(c, z.object({ pending: z.string().min(20).max(400), code: Totp }));
    return c.json(await deps.auth.confirmMfaReplacement(sessionCtx(c), b.pending, b.code));
  });
  app.get("/api/me/recovery-codes", async (c) => c.json(await deps.auth.recoveryCodeStatus(sessionCtx(c))));
  // `replaces`: when the set being replaced was created (from GET above), or null for none. Required, so two
  // overlapping requests cannot both succeed: the second one is refused with 409 and changes nothing.
  const RecoveryCodesRequest = z.object({ replaces: z.string().datetime({ offset: true }).nullable() });
  app.post("/api/me/recovery-codes", limit("sensitive"), recentAuth, async (c) => {
    const { replaces } = await json(c, RecoveryCodesRequest);
    const r = await deps.auth.generateRecoveryCodes(sessionCtx(c), replaces);
    return c.json({ codes: r.codes, createdAt: r.createdAt, previousRevoked: r.previousRevoked }, 201);
  });
  app.get("/api/me/sessions", async (c) => c.json({ items: await deps.auth.listSessions(sessionCtx(c)) }));
  app.post("/api/me/sessions/revoke-others", limit("sensitive"), recentAuth, async (c) =>
    c.json({ revoked: await deps.auth.revokeOtherSessions(sessionCtx(c)) }));
  app.post("/api/me/sessions/:id/revoke", limit("sensitive"), recentAuth, async (c) => {
    const id = z.string().regex(/^[0-9a-f]{32}$/).parse(c.req.param("id"));
    await deps.auth.revokeSession(sessionCtx(c), id);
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
    "supplier-evaluation": z.object({
      supplierName: z.string().trim().min(1).max(120), country: z.string().trim().min(2).max(60), productCategory: z.string().trim().min(1).max(80),
      unitCostCents: z.number().int().positive().max(100_000_000), moqUnits: z.number().int().positive().max(1_000_000),
      leadTimeDays: z.number().int().min(0).max(365),
      onTimeRateBps: z.number().int().min(0).max(10_000).optional(), defectRateBps: z.number().int().min(0).max(10_000).optional(),
      sampleApproved: z.boolean(), paymentTerms: z.enum(["prepaid", "deposit", "net30", "net60", "escrow"]),
      fulfillment: z.enum(["dropship", "3pl", "in_house"]),
      targetPriceCents: z.number().int().positive().max(100_000_000).optional(), shippingCents: z.number().int().nonnegative().max(10_000_000).optional(),
      channel: z.enum(CHANNELS).optional(), feeRateBps: z.number().int().min(0).max(9000).optional(), fixedFeeCents: z.number().int().nonnegative().max(100_000).optional(),
      notes: z.string().max(4000).default(""),
    }),
  };
  app.post("/api/ai/:service", guard("ai:run"), limit("ai"), async (c) => {
    await deps.emergencyStop?.assertRunning();
    const service = c.req.param("service");
    switch (service) {
      case "inventory-monitor": return c.json(await monitorInventory(ai));
      case "order-monitor": return c.json(await monitorOrders(ai));
      case "marketing": return c.json(await marketingRecommendations(ai));
      case "product-research": return c.json(await productResearch(ai, (await json(c, AiBody["product-research"])).candidates));
      case "listing": { const b = await json(c, AiBody.listing); return c.json(await generateListing(ai, b.sku, b.channel as Channel)); }
      case "support-draft": { const b = await json(c, AiBody["support-draft"]); return c.json(await draftSupportReply(ai, b)); }
      case "supplier-evaluation": return c.json(await evaluateSupplier(ai, await json(c, AiBody["supplier-evaluation"])));
      case "financial-report": {
        if (!can(c.get("principal"), "finance:read")) throw new AccessDeniedError("finance:read");
        return c.json(await dailyFinancialReport(ai, (await json(c, AiBody["financial-report"])).date));
      }
      default: return c.json({ error: "unknown_service" }, 404);
    }
  });

  // ---- Claude usage and spending limits
  app.get("/api/ai/usage", guard("finance:read"), async (c) => {
    if (!(deps.llm instanceof MeteredLlm)) return c.json({ metered: false, model: deps.llm.model });
    return c.json({ metered: true, ...(await usageReport(deps.llm, deps.repos.aiUsage, deps.now?.() ?? new Date())) });
  });

  // ---- integrations (status, read-only Shopify check, manual order sync)
  app.get("/api/integrations", guard("marketplaces:read"), async (c) => c.json({
    shopify: {
      configured: deps.shopify?.configured ?? false,
      authMode: deps.shopify?.authMode ?? "none",
      storeDomain: deps.shopify?.storeDomain ?? null,
      webhooksConfigured: !!deps.shopifyWebhookSecret,
      liveWrites: deps.liveConfig.liveModeEnabled,
    },
    email: { provider: deps.notifier?.mailerKind ?? "none" },
    ai: { model: deps.llm.model, metered: deps.llm instanceof MeteredLlm },
    security: {
      mfaAvailable: deps.auth.mfaAvailable, mfaRequiredRoles: deps.auth.config.mfaRequiredRoles,
      // The owner exists, so the setup token should be removed from the hosting variables.
      setupTokenStillSet: deps.auth.setupTokenConfigured && !(await deps.auth.setupNeeded()),
    },
  }));
  app.post("/api/integrations/shopify/check", guard("marketplaces:configure"), limit("sensitive"), async (c) => {
    if (!deps.shopify) return c.json({ ok: false, error: "Shopify is not configured." });
    const r = await deps.shopify.checkConnection();
    await deps.approvals.audit.record(c.get("principal").id, "integration.shopify_checked", "shopify", { ok: r.ok });
    return c.json(r);
  });
  app.post("/api/integrations/shopify/sync", guard("marketplaces:configure"), limit("sensitive"), async (c) => {
    if (!deps.shopify?.configured) return c.json({ error: "not_configured", message: "Shopify is not configured." }, 409);
    const { days } = await json(c, z.object({ days: z.number().int().min(1).max(60).default(7) }));
    const since = new Date((deps.now?.() ?? new Date()).getTime() - days * 86_400_000).toISOString();
    const r = await syncOrders(store, deps.shopify, since); // reads orders; updates local stock only
    await deps.approvals.audit.record(c.get("principal").id, "integration.shopify_synced", "shopify", { fetched: r.fetched, created: r.created, updated: r.updated, issues: r.issues.length });
    return c.json(r);
  });

  // ---- notifications
  app.post("/api/notifications/daily-summary", guard("finance:read"), limit("sensitive"), async (c) => {
    if (!deps.notifier) return c.json({ error: "not_configured" }, 409);
    const summary = await buildDailySummary(deps.repos, deps.approvals, deps.llm, deps.now?.() ?? new Date());
    const r = await deps.notifier.dailySummary(summary);
    // Only an email Resend accepted is a success; a failure is reported as one (502), never as "sent".
    if (r.status === "failed") return c.json({ error: "email_failed", result: r.status, message: `Summary not delivered: ${r.reason}` }, 502);
    return c.json({ result: r.status });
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
  // ---- emergency stop, scheduled jobs and activity
  app.get("/api/ops", guard("approvals:read"), async (c) => {
    const runs = deps.scheduler ? await deps.repos.ops.recentJobs(200) : [];
    return c.json({
      emergencyStop: deps.emergencyStop ? await deps.emergencyStop.state() : { active: false, reason: null, changedBy: null, changedAt: null },
      jobs: (deps.scheduler?.jobs ?? []).map((j) => ({
        name: j.name, label: j.label, schedule: describeSchedule(j.schedule), usesAi: j.usesAi,
        enabled: j.enabled ? j.enabled() : true, lastRun: runs.find((r) => r.job === j.name) ?? null,
      })),
      backup: { configured: !!deps.backup, nightlyEmail: !!deps.backup?.emailed },
    });
  });
  const StopBody = z.object({ reason: z.string().trim().max(500).optional() });
  // Deliberately no step-up: stopping must be one tap away in an emergency.
  app.post("/api/ops/emergency-stop", guard("ops:stop"), limit("sensitive"), async (c) => {
    if (!deps.emergencyStop) return c.json({ error: "not_configured" }, 409);
    const { reason } = await json(c, StopBody);
    return c.json(await deps.emergencyStop.stop(c.get("principal").id, reason ?? null));
  });
  app.post("/api/ops/resume", guard("ops:resume"), recentAuth, limit("sensitive"), async (c) => {
    if (!deps.emergencyStop) return c.json({ error: "not_configured" }, 409);
    return c.json(await deps.emergencyStop.resume(c.get("principal").id));
  });
  // Owner-only download of an encrypted backup (useless without BACKUP_PASSPHRASE). POST: it is a sensitive export.
  app.post("/api/backups/download", guard("audit:read"), recentAuth, limit("sensitive"), async (c) => {
    if (!deps.backup) return c.json({ error: "not_configured", message: "Set BACKUP_PASSPHRASE to enable backups." }, 409);
    const file = await deps.backup.create();
    await deps.approvals.audit.record(c.get("principal").id, "backup.downloaded", file.filename, { rows: file.rows });
    return c.body(new Uint8Array(file.bytes), 200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${file.filename}"`,
    });
  });

  app.get("/api/activity", guard("audit:read"), async (c) => {
    const [events, jobs, aiRuns, people] = await Promise.all([
      deps.approvals.audit.list(100), deps.repos.ops.recentJobs(50), deps.repos.aiUsage.recent(30), deps.repos.users.list(),
    ]);
    const names = new Map(people.map((u) => [u.id, u.displayName]));
    return c.json({
      events: events.map((e) => ({ at: e.at, actor: names.get(e.actorId) ?? (e.actorId === "system" ? "System" : "Unknown"), action: e.action, target: e.target })),
      jobs, aiRuns,
    });
  });

  app.get("/api/audit", guard("audit:read"), async (c) =>
    c.json({ verified: await deps.approvals.audit.verify(), events: await deps.approvals.audit.list(200) }));

  return app;
}

/** The setup code goes to the server log only (Railway: Deployments > View logs). */
export function logSetupCode(issued: { code: string; expiresAt: string }, log: (l: string) => void = console.log) {
  log([
    "",
    "==================== OWNER SETUP ====================",
    "No owner account exists yet. Open the dashboard, choose",
    "\"Set up owner account\" and enter this one-time code:",
    "",
    `    ${issued.code}`,
    "",
    `Valid until ${issued.expiresAt.replace("T", " ").slice(0, 16)} UTC, single use.`,
    "=====================================================",
    "",
  ].join("\n"));
}

export function loadDashboardHtml(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

const STATIC_ALLOWLIST: Record<string, [string, string]> = {
  "dashboard.js": ["apps/dashboard/dashboard.js", "text/javascript; charset=utf-8"],
  "dashboard.css": ["apps/dashboard/dashboard.css", "text/css; charset=utf-8"],
  "manifest.webmanifest": ["apps/dashboard/manifest.webmanifest", "application/manifest+json"],
  "icon.svg": ["apps/dashboard/icon.svg", "image/svg+xml"],
  "apple-touch-icon.png": ["apps/dashboard/apple-touch-icon.png", "image/png"],
  "icon-512.png": ["apps/dashboard/icon-512.png", "image/png"],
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
