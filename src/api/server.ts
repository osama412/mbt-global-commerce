import { serve } from "@hono/node-server";
import { ApprovalService } from "../core/approvals.js";
import { seedDemoOrders, seedDemoStore } from "../db/seed.js";
import { llmFromEnv } from "../ai/llm.js";
import { ShopifyAdapter } from "../marketplaces/adapters/shopify.js";
import { createAmazonAdapter, createEbayAdapter, createWalmartAdapter } from "../marketplaces/adapters/stubs.js";
import { liveGuardConfigFromEnv } from "../marketplaces/live-guard.js";
import { createApp, loadDashboardHtml, loadStaticFiles } from "./app.js";
import { tokensFromEnv } from "./auth.js";

try { process.loadEnvFile(); } catch { /* .env is optional */ }

const tokens = tokensFromEnv(process.env);
if (tokens.size === 0) {
  console.error("OWNER_API_TOKEN is not set. Generate one with `openssl rand -hex 32` and add it to .env.");
  process.exit(1);
}

const env = process.env;
const shopify = new ShopifyAdapter(
  env.SHOPIFY_ADMIN_ACCESS_TOKEN && env.SHOPIFY_STORE_DOMAIN
    ? { storeDomain: env.SHOPIFY_STORE_DOMAIN, accessToken: env.SHOPIFY_ADMIN_ACCESS_TOKEN, apiVersion: env.SHOPIFY_API_VERSION ?? "2026-10" }
    : null,
);

const store = seedDemoStore();
await seedDemoOrders(store);

const app = createApp({
  store,
  approvals: new ApprovalService(),
  llm: llmFromEnv(env),
  tokens,
  adapters: [shopify, createAmazonAdapter(), createWalmartAdapter(), createEbayAdapter()],
  liveConfig: liveGuardConfigFromEnv(env),
  dashboardHtml: loadDashboardHtml("apps/dashboard/index.html"),
  staticFiles: loadStaticFiles(),
});

const port = Number(env.PORT ?? 8787);
serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => {
  console.log(`MBT owner dashboard: http://127.0.0.1:${port}  (demo data, AI: ${env.ANTHROPIC_API_KEY || env.AI_ENABLED === "true" ? "on" : "offline"})`);
});
