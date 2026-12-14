import { randomBytes } from "node:crypto";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import { seedDemoOrders, seedDemoStore } from "../db/seed.js";
import { ShopifyAdapter, shopifyConfigFromEnv } from "../marketplaces/adapters/shopify.js";
import { createAmazonAdapter, createEbayAdapter, createWalmartAdapter } from "../marketplaces/adapters/stubs.js";
import { liveGuardConfigFromEnv } from "../marketplaces/live-guard.js";
import { buildRuntime, migrate, openDatabase, pendingMigrations, productionConfigProblems } from "../runtime.js";
import { createApp, loadDashboardHtml, loadStaticFiles, logSetupCode } from "./app.js";

try { process.loadEnvFile(); } catch { /* .env is optional */ }
const env = process.env;
const production = env.NODE_ENV === "production";

const problems = productionConfigProblems(env);
if (problems.length) {
  console.error(`Refusing to start in production:\n  - ${problems.join("\n  - ")}`);
  if (!env.MFA_ENCRYPTION_KEY) {
    // For setups without a terminal: a fresh random key, shown only in this private deploy log.
    console.error(`\nA new random value you can use for MFA_ENCRYPTION_KEY (generated now, never stored):\n\n    ${randomBytes(32).toString("hex")}\n`);
  }
  process.exit(1);
}

const db = await openDatabase(env);
if (db.kind === "pglite") {
  // Local development database: keep it migrated automatically.
  const applied = await migrate(db);
  if (applied.length) console.log(`Applied migrations: ${applied.join(", ")}`);
} else {
  const pending = await pendingMigrations(db);
  if (pending.length) {
    console.error(`Database has pending migrations (${pending.join(", ")}). Run \`npm run db:migrate\` first (Railway runs it before each deploy).`);
    process.exit(1);
  }
}

const rt = buildRuntime(db, env);
const cookieSecure = env.COOKIE_SECURE !== "false";

if (!production && env.DEMO_DATA !== "false") {
  await seedDemoStore(rt.repos.commerce);
  await seedDemoOrders(rt.repos.commerce);
}

// First deploy: no owner yet. Print a one-time setup code to the log (Railway: service > Deployments > View logs).
const setup = await rt.auth.issueSetupCode({ rotate: true });
if (setup) logSetupCode(setup);
if (!rt.auth.mfaAvailable) console.warn("MFA_ENCRYPTION_KEY is not set: two-step verification is unavailable (development only).");

const shopify = new ShopifyAdapter(shopifyConfigFromEnv(env));

const trustProxy = env.TRUST_PROXY === "true";
const clientIp = (c: Context): string => {
  if (trustProxy) {
    // Use the entry our own proxy appended (the last one); earlier entries are client-supplied.
    const xff = c.req.header("x-forwarded-for")?.split(",").map((s) => s.trim()).filter(Boolean);
    if (xff?.length) return xff.at(-1)!;
  }
  try { return getConnInfo(c).remote.address ?? "unknown"; } catch { return "unknown"; }
};

const app = createApp({
  repos: rt.repos,
  approvals: rt.approvals,
  auth: rt.auth,
  limiter: rt.limiter,
  llm: rt.llm,
  notifier: rt.notifier,
  shopify,
  shopifyWebhookSecret: env.SHOPIFY_WEBHOOK_SECRET || env.SHOPIFY_CLIENT_SECRET || undefined,
  adapters: [shopify, createAmazonAdapter(), createWalmartAdapter(), createEbayAdapter()],
  liveConfig: liveGuardConfigFromEnv(env),
  dashboardHtml: loadDashboardHtml("apps/dashboard/index.html"),
  staticFiles: loadStaticFiles(),
  cookieSecure,
  publicOrigin: env.PUBLIC_ORIGIN || undefined,
  clientIp,
  healthCheck: async () => { await db.query("SELECT 1"); return true; },
});

const port = Number(env.PORT ?? 8787);
const hostname = env.HOST ?? (production ? "0.0.0.0" : "127.0.0.1");
serve({ fetch: app.fetch, port, hostname }, () => {
  console.log(`MBT owner dashboard listening on ${hostname}:${port} (database: ${db.kind}, AI: ${rt.llm.model}, email: ${rt.mailer.kind}, Shopify: ${shopify.authMode})`);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => { void rt.close().finally(() => process.exit(0)); });
}
