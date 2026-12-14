import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import { seedDemoOrders, seedDemoStore } from "../db/seed.js";
import { llmFromEnv } from "../ai/llm.js";
import { ShopifyAdapter } from "../marketplaces/adapters/shopify.js";
import { createAmazonAdapter, createEbayAdapter, createWalmartAdapter } from "../marketplaces/adapters/stubs.js";
import { liveGuardConfigFromEnv } from "../marketplaces/live-guard.js";
import { buildRuntime, migrate, openDatabase, pendingMigrations } from "../runtime.js";
import { createApp, loadDashboardHtml, loadStaticFiles } from "./app.js";

try { process.loadEnvFile(); } catch { /* .env is optional */ }
const env = process.env;
const production = env.NODE_ENV === "production";

const db = await openDatabase(env);
if (db.kind === "pglite") {
  // Local development database: keep it migrated automatically.
  const applied = await migrate(db);
  if (applied.length) console.log(`Applied migrations: ${applied.join(", ")}`);
} else {
  const pending = await pendingMigrations(db);
  if (pending.length) {
    console.error(`Database has pending migrations (${pending.join(", ")}). Run \`npm run db:migrate\` first.`);
    process.exit(1);
  }
}

const rt = buildRuntime(db, env);
const cookieSecure = env.COOKIE_SECURE !== "false";
if (production && !cookieSecure) {
  console.error("COOKIE_SECURE=false is not allowed in production.");
  process.exit(1);
}

if (!production && env.DEMO_DATA !== "false") {
  await seedDemoStore(rt.repos.commerce);
  await seedDemoOrders(rt.repos.commerce);
}
if ((await rt.repos.users.countActiveOwners()) === 0) {
  console.warn("No owner account yet. Create one with: npm run user:create-owner -- --email you@example.com --name \"Your Name\"");
}

const shopify = new ShopifyAdapter(
  env.SHOPIFY_ADMIN_ACCESS_TOKEN && env.SHOPIFY_STORE_DOMAIN
    ? { storeDomain: env.SHOPIFY_STORE_DOMAIN, accessToken: env.SHOPIFY_ADMIN_ACCESS_TOKEN, apiVersion: env.SHOPIFY_API_VERSION ?? "2026-10" }
    : null,
);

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
  llm: llmFromEnv(env),
  adapters: [shopify, createAmazonAdapter(), createWalmartAdapter(), createEbayAdapter()],
  liveConfig: liveGuardConfigFromEnv(env),
  dashboardHtml: loadDashboardHtml("apps/dashboard/index.html"),
  staticFiles: loadStaticFiles(),
  cookieSecure,
  publicOrigin: env.PUBLIC_ORIGIN || undefined,
  clientIp,
});

const port = Number(env.PORT ?? 8787);
const hostname = env.HOST ?? "127.0.0.1";
serve({ fetch: app.fetch, port, hostname }, () => {
  console.log(`MBT owner dashboard: http://${hostname}:${port}  (database: ${db.kind}, AI: ${env.ANTHROPIC_API_KEY || env.AI_ENABLED === "true" ? "on" : "offline"})`);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => { void rt.close().finally(() => process.exit(0)); });
}
