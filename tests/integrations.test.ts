import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LogMailer, ResendMailer, emailStartupReport, inspectApiKey, mailerFromEnv } from "../src/notify/email.js";
import { Notifier } from "../src/notify/notifier.js";
import { MemoryUsers } from "../src/db/memory.js";
import { ShopifyAdapter, mapShopifyWebhookOrder, shopifyConfigFromEnv, verifyShopifyHmac } from "../src/marketplaces/adapters/shopify.js";
import { MeteredLlm } from "../src/ai/usage.js";
import { FakeLlm } from "./helpers.js";
import type { StructuredLlm } from "../src/ai/llm.js";
import { makeApp } from "./api-fixture.js";

type Call = { url: string; init: RequestInit };
function fakeFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (url: string | URL, init: RequestInit = {}) => { calls.push({ url: String(url), init }); return respond(String(url), init); }) as unknown as typeof fetch;
  return { fn, calls };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("Resend key diagnostics (no secrets in output)", () => {
  const KEY = "re_FAKE1234_abcdefghijklmnopqrstuv";
  const msg = { to: ["owner@mbt.test"], subject: "s", text: "t", tag: "password_reset" };
  const err = (status: number, name: string, message: string) => json({ statusCode: status, name, message }, status);

  it("removes invisible characters an iPhone adds around a pasted key, including a non-breaking space", async () => {
    for (const pasted of [`${KEY}\u00a0`, ` ${KEY}\n`, `\ufeff${KEY}\u200b`, `${KEY}\t `]) {
      const { fn, calls } = fakeFetch(() => json({ id: "e1" }));
      const m = new ResendMailer({ apiKey: pasted, from: " MBT <onboarding@resend.dev>\u00a0", fetch: fn });
      expect(m.keyFacts).toMatchObject({ junkAtEnds: true, problems: [], cleanedLength: KEY.length, last4: "stuv" });
      expect(await m.send(msg)).toEqual({ status: "sent", id: "e1", attempts: 1 });
      expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
      expect(JSON.parse(String(calls[0]!.init.body)).from).toBe("MBT <onboarding@resend.dev>");
    }
  });

  it("refuses to use a key with quotes or characters inside it, without calling Resend", async () => {
    for (const [bad, problem] of [[`${KEY}"`, /quotation/], [`re_FAKE 1234_abcdefghijklmnop`, /space/], [`re_FAKE\u00a01234_abcdefghijklmnop`, /space/], ["re_FAKE1234_abcdéfghijklmnop", /non-English/]] as const) {
      const { fn, calls } = fakeFetch(() => json({ id: "never" }));
      const m = new ResendMailer({ apiKey: bad, from: "a@mbt.test", fetch: fn });
      const r = await m.send(msg);
      expect(r.status).toBe("failed");
      expect(r.status === "failed" && r.reason).toMatch(problem);
      expect((await m.checkKey()).verdict).toBe("error");
      expect(calls).toHaveLength(0);
    }
    expect(inspectApiKey("sk_wrong").startsWithRe).toBe(false);
  });

  it("logs Resend's error type for authentication failures, but never other providers' messages", async () => {
    const m401 = new ResendMailer({ apiKey: KEY, from: "a@mbt.test", fetch: fakeFetch(() => err(401, "validation_error", "API key is invalid")).fn });
    expect(await m401.send(msg)).toEqual({ status: "failed", reason: "Resend returned 401 (validation_error: API key is invalid)", attempts: 1 });
    const m422 = new ResendMailer({ apiKey: KEY, from: "a@mbt.test", fetch: fakeFetch(() => err(422, "validation_error", "Invalid `to` owner@mbt.test")).fn });
    expect(await m422.send(msg)).toEqual({ status: "failed", reason: "Resend returned 422 (validation_error)", attempts: 1 });
    const odd = new ResendMailer({ apiKey: KEY, from: "a@mbt.test", fetch: fakeFetch(() => json({ name: "<script>", message: KEY }, 401)).fn });
    expect(await odd.send(msg)).toEqual({ status: "failed", reason: "Resend returned 401", attempts: 1 });
  });

  it("checks the key with Resend without sending an email, and reads each answer correctly", async () => {
    const check = async (res: () => Response) => {
      const { fn, calls } = fakeFetch(res);
      const r = await new ResendMailer({ apiKey: KEY, from: "a@mbt.test", fetch: fn }).checkKey();
      expect(calls[0]!.url).toBe("https://api.resend.com/domains");
      expect(calls[0]!.init.method).toBe("GET");
      expect((calls[0]!.init.headers as Record<string, string>)["User-Agent"]).toMatch(/^mbt-global-commerce/);
      return r;
    };
    expect(await check(() => json({ data: [] }))).toEqual({ verdict: "valid", access: "full" });
    expect(await check(() => err(401, "restricted_api_key", "This API key is restricted to only send emails"))).toEqual({ verdict: "valid", access: "sending_only" });
    expect(await check(() => err(401, "validation_error", "API key is invalid"))).toMatchObject({ verdict: "rejected", status: 401, detail: "validation_error: API key is invalid" });
    expect(await check(() => err(401, "missing_api_key", "Missing API key in the authorization header"))).toMatchObject({ verdict: "rejected", detail: expect.stringMatching(/^missing_api_key/) });
    expect(await check(() => err(403, "restricted_api_key", "API key is not active"))).toMatchObject({ verdict: "inactive", status: 403 });
    expect(await new ResendMailer({ apiKey: KEY, from: "a@mbt.test", fetch: fakeFetch(() => { throw new TypeError("fetch failed"); }).fn }).checkKey())
      .toEqual({ verdict: "error", status: null, detail: "network error" });
  });

  it("writes a startup report with the key's length and last 4 characters only", async () => {
    const m = new ResendMailer({ apiKey: `${KEY}\u00a0`, from: "MBT <onboarding@resend.dev>", fetch: fakeFetch(() => err(401, "validation_error", "API key is invalid")).fn });
    const lines = await emailStartupReport(m);
    const out = lines.join("\n");
    expect(out).toContain(`${KEY.length} characters, ends in stuv, 1 invisible character(s) at the ends were removed, format looks right`);
    expect(out).toContain("sender domain resend.dev");
    expect(out).toContain("Resend did not accept this key: rejected (401), validation_error: API key is invalid");
    expect(out).not.toContain(KEY.slice(0, -4));
    expect(await emailStartupReport(new LogMailer())).toEqual([]);
  });
});

describe("Resend email", () => {
  it("sends through the Resend API with the key in the Authorization header and an idempotency key", async () => {
    const { fn, calls } = fakeFetch(() => json({ id: "email_123" }));
    const m = new ResendMailer({ apiKey: "re_test_key", from: "MBT Global Commerce <alerts@mail.mbt.test>", fetch: fn });
    const r = await m.send({ to: ["owner@mbt.test", "not-an-email"], subject: "Hello", text: "Body", html: "<p>Body</p>", tag: "daily summary" });
    expect(r).toEqual({ status: "sent", id: "email_123", attempts: 1 });
    expect(calls[0]!.url).toBe("https://api.resend.com/emails");
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h.Authorization).toBe("Bearer re_test_key");
    expect(h["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toMatchObject({ from: "MBT Global Commerce <alerts@mail.mbt.test>", to: ["owner@mbt.test"], subject: "Hello", text: "Body", html: "<p>Body</p>" });
    expect(body.tags).toEqual([{ name: "category", value: "daily_summary" }]);
  });

  it("reports failures without throwing or echoing the provider's response", async () => {
    const m = new ResendMailer({ apiKey: "re_x", from: "a@mbt.test", fetch: fakeFetch(() => json({ message: "secret detail" }, 422)).fn });
    expect(await m.send({ to: ["o@mbt.test"], subject: "s", text: "t", tag: "x" })).toEqual({ status: "failed", reason: "Resend returned 422", attempts: 1 });
    const down = fakeFetch(() => { throw new TypeError("fetch failed"); });
    const offline = new ResendMailer({ apiKey: "re_x", from: "a@mbt.test", fetch: down.fn, sleep: async () => undefined });
    expect(await offline.send({ to: ["o@mbt.test"], subject: "s", text: "t", tag: "x" })).toEqual({ status: "failed", reason: "network error", attempts: 3 });
    expect(down.calls).toHaveLength(3); // temporary failures are retried
  });

  it("is configured from the environment; without a key it logs, and in production logs only the subject", async () => {
    expect(mailerFromEnv({}).kind).toBe("log");
    expect(() => mailerFromEnv({ RESEND_API_KEY: "re_x" })).toThrow(/EMAIL_FROM/);
    expect(() => mailerFromEnv({ RESEND_API_KEY: "sk_wrong", EMAIL_FROM: "a@mbt.test" })).toThrow(/re_/);
    expect(mailerFromEnv({ RESEND_API_KEY: "re_x", EMAIL_FROM: "a@mbt.test" }).kind).toBe("resend");
    const lines: string[] = [];
    await new LogMailer({ production: true, log: (l) => lines.push(l) }).send({ to: ["o@mbt.test"], subject: "Reset your password", text: "https://x/#reset=SECRET", tag: "password_reset" });
    expect(lines.join("")).toContain("Reset your password");
    expect(lines.join("")).not.toContain("SECRET");
  });
});

describe("owner notifications", () => {
  async function notifier() {
    const users = new MemoryUsers();
    await users.create({ email: "owner@mbt.test", displayName: "Owner", role: "owner" });
    await users.create({ email: "manager@mbt.test", displayName: "Manager", role: "manager" });
    const mailer = new LogMailer({ production: false, log: () => undefined });
    return { mailer, n: new Notifier({ mailer, users, publicOrigin: "https://admin.mbt.test/", batchMs: 60_000 }) };
  }

  it("batches approval requests into one email to active owners, escaping content", async () => {
    const { mailer, n } = await notifier();
    const base = { id: "1", action: "purchase_order", category: "financial", risk: "high", payload: {}, payloadHash: "", requestedBy: "ai", requestedByRole: "ai_agent", rationale: "", status: "pending", createdAt: "2026-12-14T10:00:00.000Z", expiresAt: "2026-12-17T10:00:00.000Z", decidedBy: null, decidedAt: null, decisionNote: null, executedAt: null } as const;
    n.approvalRequested({ ...base, summary: "Reorder 12 × <Watch>", amountCents: 120_000 });
    n.approvalRequested({ ...base, id: "2", summary: "Publish listing", amountCents: null });
    expect(mailer.sent).toHaveLength(0);
    await n.flushApprovals();
    expect(mailer.sent).toHaveLength(1);
    const m = mailer.sent[0]!;
    expect(m.to).toEqual(["owner@mbt.test"]);
    expect(m.subject).toBe("2 actions are waiting for your approval");
    expect(m.text).toContain("$1,200.00");
    expect(m.text).toContain("https://admin.mbt.test/#approvals");
    expect(m.html).toContain("&lt;Watch&gt;");
    expect(m.html).not.toContain("<Watch>");
    expect(await n.flushApprovals()).toBeNull();
  });

  it("sends the daily summary and budget alerts in plain, understated language", async () => {
    const { mailer, n } = await notifier();
    await n.dailySummary({ date: "2026-12-13", orders: 3, revenueCents: 250_000, pendingApprovals: 2, lowStock: [{ sku: "A", title: "Watch", available: 1 }], aiSpentMicroUsd: 1_250_000, aiMonthMicroUsd: 5_000_000, aiMonthLimitMicroUsd: 20_000_000 });
    await n.aiBudgetAlert({ month: { spentMicroUsd: 16_000_000, limitMicroUsd: 20_000_000 } });
    expect(mailer.sent.map((m) => m.subject)).toEqual(["Daily summary for 2026-12-13", "Claude spending reached your alert level"]);
    expect(mailer.sent[0]!.text).toMatch(/Revenue: \$2,500\.00[\s\S]*Watch: 1 available[\s\S]*\$1\.25 yesterday; \$5\.00 of \$20\.00/);
    expect(mailer.sent[1]!.text).toContain("$16.00 of your $20.00 limit");
    for (const m of mailer.sent) expect(`${m.subject}${m.text}`).not.toContain("!");
  });

  it("an account lockout emails the owner", async () => {
    const f = await makeApp();
    for (let i = 0; i < 5; i++) await f.raw("POST", "/api/auth/login", { body: { email: "analyst@mbt.test", password: "wrong password here" } });
    await new Promise((r) => setTimeout(r, 0));
    expect(f.mailer.sent.find((m) => m.tag === "account_locked")?.to).toEqual(["owner@mbt.test"]);
  });

  it("AI approval requests reach the owner by email", async () => {
    const f = await makeApp();
    await f.call("POST", "/api/ai/inventory-monitor", "manager");
    await f.notifier.flushApprovals();
    expect(f.mailer.sent.find((m) => m.tag === "approval_requested")?.subject).toMatch(/waiting for your approval/);
  });

  it("the daily summary endpoint sends to owners", async () => {
    const f = await makeApp({ seedOrders: true });
    const res = await f.call("POST", "/api/notifications/daily-summary", "owner");
    expect(await res.json()).toEqual({ result: "logged" });
    expect(f.mailer.sent.at(-1)!.tag).toBe("daily_summary");
  });
});

describe("Shopify", () => {
  const SECRET = "shpss_test_client_secret";
  const sign = (body: string) => createHmac("sha256", SECRET).update(body).digest("base64");
  const ORDER = {
    id: 820982911946154500, admin_graphql_api_id: "gid://shopify/Order/820982911946154508", created_at: "2026-12-14T09:00:00-05:00",
    cancelled_at: null, financial_status: "paid", fulfillment_status: null, current_subtotal_price: "549.00",
    refunds: [], line_items: [{ sku: "MBT-WAT-0001", quantity: 1, price: "549.00" }],
    customer: { email: "customer@example.com" }, // ignored: we keep no customer data
  };

  it("reads configuration from the environment, refusing malformed store domains", () => {
    expect(shopifyConfigFromEnv({})).toBeNull();
    expect(shopifyConfigFromEnv({ SHOPIFY_STORE_DOMAIN: "your-dev-store.myshopify.com", SHOPIFY_ADMIN_ACCESS_TOKEN: "x" })).toBeNull();
    expect(shopifyConfigFromEnv({ SHOPIFY_STORE_DOMAIN: "mbt.myshopify.com", SHOPIFY_CLIENT_ID: "id" })).toBeNull(); // secret missing
    expect(shopifyConfigFromEnv({ SHOPIFY_STORE_DOMAIN: "MBT.myshopify.com", SHOPIFY_CLIENT_ID: "id", SHOPIFY_CLIENT_SECRET: "s" }))
      .toMatchObject({ storeDomain: "mbt.myshopify.com", clientId: "id", apiVersion: "2026-10" });
    expect(() => shopifyConfigFromEnv({ SHOPIFY_STORE_DOMAIN: "evil.com/x", SHOPIFY_ADMIN_ACCESS_TOKEN: "t" })).toThrow(/myshopify/);
  });

  it("verifies webhook HMACs over the raw body in constant time", () => {
    const body = JSON.stringify(ORDER);
    const raw = new TextEncoder().encode(body);
    expect(verifyShopifyHmac(raw, sign(body), SECRET)).toBe(true);
    expect(verifyShopifyHmac(raw, sign(body + " "), SECRET)).toBe(false);
    expect(verifyShopifyHmac(raw, createHmac("sha256", SECRET).update(body).digest("hex"), SECRET)).toBe(false); // hex is wrong
    expect(verifyShopifyHmac(raw, undefined, SECRET)).toBe(false);
    expect(verifyShopifyHmac(raw, sign(body), "")).toBe(false);
  });

  it("maps a webhook order to the same order id the GraphQL sync uses", () => {
    const o = mapShopifyWebhookOrder({ ...ORDER, financial_status: "partially_refunded", refunds: [{ transactions: [{ kind: "refund", status: "success", amount: "49.00" }, { kind: "refund", status: "failure", amount: "10.00" }] }] });
    expect(o).toMatchObject({ externalId: "gid://shopify/Order/820982911946154508", status: "partially_refunded", subtotalCents: 54_900, refundedCents: 4_900 });
    expect(JSON.stringify(o)).not.toContain("customer@example.com");
  });

  function hook(f: Awaited<ReturnType<typeof makeApp>>, body: string, headers: Record<string, string> = {}) {
    return f.app.request("/webhooks/shopify", {
      method: "POST", body,
      headers: { "Content-Type": "application/json", "X-Shopify-Hmac-Sha256": sign(body), "X-Shopify-Topic": "orders/create", "X-Shopify-Shop-Domain": "mbt-dev.myshopify.com", "X-Shopify-Webhook-Id": "wh-1", ...headers },
    });
  }
  const shop = () => new ShopifyAdapter({ storeDomain: "mbt-dev.myshopify.com", apiVersion: "2026-10", accessToken: "shpat_x" }, (() => { throw new Error("no network in tests"); }) as never);

  it("a signed order webhook is applied once; unsigned, foreign-shop and unconfigured requests are refused", async () => {
    const f = await makeApp({ shopify: shop(), shopifyWebhookSecret: SECRET });
    const body = JSON.stringify(ORDER);
    const before = (await f.repos.commerce.getStock("MBT-WAT-0001"))!.reserved;
    expect((await hook(f, body, { "X-Shopify-Hmac-Sha256": "AAAA" })).status).toBe(401);
    expect((await hook(f, body, { "X-Shopify-Shop-Domain": "other.myshopify.com" })).status).toBe(401);
    expect((await hook(f, body, { "X-Shopify-Webhook-Id": "" })).status).toBe(400);
    const ok = await hook(f, body);
    expect(await ok.json()).toEqual({ ok: true });
    expect(await (await hook(f, body)).json()).toEqual({ ok: true, duplicate: true });
    expect((await hook(f, body, { "X-Shopify-Webhook-Id": "wh-2", "X-Shopify-Topic": "orders/updated" })).status).toBe(200);
    expect((await f.repos.commerce.getStock("MBT-WAT-0001"))!.reserved).toBe(before + 1); // idempotent across deliveries
    const order = await f.repos.commerce.getOrder("shopify", ORDER.admin_graphql_api_id);
    expect(order).toMatchObject({ status: "paid", subtotalCents: 54_900 });
    const events = await f.audit.list(20);
    expect(events.filter((e) => e.action === "webhook.order_applied")).toHaveLength(2);

    const unconfigured = await makeApp();
    expect((await hook(unconfigured, body)).status).toBe(503);
  });

  it("privacy webhooks are acknowledged and logged; malformed orders are not retried forever", async () => {
    const f = await makeApp({ shopify: shop(), shopifyWebhookSecret: SECRET });
    expect((await hook(f, JSON.stringify({ shop_id: 1 }), { "X-Shopify-Topic": "customers/redact", "X-Shopify-Webhook-Id": "p1" })).status).toBe(200);
    expect((await hook(f, JSON.stringify({ nope: true }), { "X-Shopify-Webhook-Id": "bad1" })).status).toBe(200);
    const actions = (await f.audit.list(10)).map((e) => e.action);
    expect(actions).toContain("webhook.received");
    expect(actions).toContain("webhook.rejected");
  });

  it("client credentials: exchanges, caches and renews the token; the connection check is read-only", async () => {
    let now = new Date("2026-12-14T10:00:00Z");
    let n = 0;
    const { fn, calls } = fakeFetch((url) => {
      if (url.endsWith("/admin/oauth/access_token")) return json({ access_token: `shpat_tmp_${++n}`, scope: "read_orders", expires_in: 86_399 });
      return json({ data: { shop: { name: "MBT Dev", myshopifyDomain: "mbt-dev.myshopify.com", currencyCode: "USD", plan: { displayName: "Development" } } } });
    });
    const a = new ShopifyAdapter({ storeDomain: "mbt-dev.myshopify.com", apiVersion: "2026-10", clientId: "cid", clientSecret: "csecret" }, fn, () => now);
    expect(a.authMode).toBe("client_credentials");
    expect(await a.checkConnection()).toEqual({ ok: true, shopName: "MBT Dev", domain: "mbt-dev.myshopify.com", currency: "USD", plan: "Development" });
    await a.checkConnection();
    expect(calls.filter((c) => c.url.endsWith("access_token"))).toHaveLength(1); // cached
    const tokenReq = JSON.parse(String(calls[0]!.init.body));
    expect(tokenReq).toEqual({ grant_type: "client_credentials", client_id: "cid", client_secret: "csecret" });
    expect((calls[1]!.init.headers as Record<string, string>)["X-Shopify-Access-Token"]).toBe("shpat_tmp_1");
    const query = JSON.parse(String(calls[1]!.init.body)).query as string;
    expect(query).not.toMatch(/mutation/);
    now = new Date("2026-12-15T09:58:00Z"); // within 5 minutes of expiry: renew
    await a.checkConnection();
    expect((calls.at(-1)!.init.headers as Record<string, string>)["X-Shopify-Access-Token"]).toBe("shpat_tmp_2");
  });

  it("connection failures are reported plainly, without credentials", async () => {
    const a = new ShopifyAdapter({ storeDomain: "mbt-dev.myshopify.com", apiVersion: "2026-10", clientId: "cid", clientSecret: "csecret-value" }, fakeFetch(() => json({ error: "shop_not_permitted" }, 400)).fn);
    const r = await a.checkConnection();
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("csecret-value");
  });

  it("the owner can run the read-only check and a manual order sync; writes stay dry-run", async () => {
    const { fn } = fakeFetch((url) => url.endsWith("graphql.json")
      ? json({ data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }, shop: { name: "MBT Dev", myshopifyDomain: "mbt-dev.myshopify.com", currencyCode: "USD", plan: null } } })
      : json({}));
    const s = new ShopifyAdapter({ storeDomain: "mbt-dev.myshopify.com", apiVersion: "2026-10", accessToken: "shpat_x" }, fn);
    const f = await makeApp({ shopify: s, shopifyWebhookSecret: SECRET });
    expect(await (await f.call("POST", "/api/integrations/shopify/check", "owner")).json()).toMatchObject({ ok: true, shopName: "MBT Dev" });
    expect(await (await f.call("POST", "/api/integrations/shopify/sync", "owner", { days: 3 })).json()).toMatchObject({ channel: "shopify", fetched: 0 });
    const status = await (await f.call("GET", "/api/integrations", "owner")).json();
    expect(status.shopify).toEqual({ configured: true, authMode: "access_token", storeDomain: "mbt-dev.myshopify.com", webhooksConfigured: true, liveWrites: false });
    expect(JSON.stringify(status)).not.toContain("shpat_x");
    expect((await s.upsertListing({ sku: "A", title: "t", descriptionHtml: "", priceCents: 1, quantity: 1 })).mode).toBe("dry_run");
  });
});

describe("Claude usage endpoint", () => {
  it("reports spend against the limits, by service and model", async () => {
    const llm = new FakeLlm({ marketing_recommendations: { recommendations: [] } });
    const billed: StructuredLlm = { model: "claude-opus-5-5", generate: async (req) => {
      const r = await llm.generate(req);
      return r.status === "ok" ? { ...r, model: "claude-opus-5-5", usage: { inputTokens: 2_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 } } : r;
    } };
    const now = () => new Date("2026-12-14T10:00:00Z");
    const f = await makeApp({ now, makeLlm: (repos) => new MeteredLlm(billed, { usage: repos.aiUsage, budget: { monthlyCents: 2_000, dailyCents: 300, alertAtBps: 8000 }, now }) });
    await f.call("POST", "/api/ai/marketing", "owner");
    const u = await (await f.call("GET", "/api/ai/usage", "owner")).json();
    expect(u.metered).toBe(true);
    expect(u.budget.month.limitMicroUsd).toBe(20_000_000);
    expect(u.monthTotals.runs).toBe(1);
    expect(u.monthTotals.costMicroUsd).toBe(2_000 * 4 + 500 * 20); // $0.018
    expect(u.breakdown.map((b: { kind: string; key: string }) => `${b.kind}:${b.key}`)).toEqual(["model:claude-opus-5-5", "service:marketing_recommendations"]);
    expect(u.prices["claude-opus-5-5"]).toMatchObject({ input: 4_000_000, output: 20_000_000 });
  });

  it("without metering says so", async () => {
    const f = await makeApp();
    expect(await (await f.call("GET", "/api/ai/usage", "owner")).json()).toEqual({ metered: false, model: "fake" });
  });
});

describe("health check", () => {
  it("is healthy only when the database answers, and reveals nothing else", async () => {
    const up = await makeApp({ healthCheck: async () => true });
    expect(await (await up.raw("GET", "/health")).json()).toEqual({ ok: true });
    const down = await makeApp({ healthCheck: async () => { throw new Error("connection refused at 10.0.0.1"); } });
    const r = await down.raw("GET", "/health");
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ ok: false });
  });
});
