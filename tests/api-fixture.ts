import { ApprovalService } from "../src/core/approvals.js";
import { seedDemoStore } from "../src/db/seed.js";
import { createApp } from "../src/api/app.js";
import { TokenRegistry } from "../src/api/auth.js";
import { ShopifyAdapter } from "../src/marketplaces/adapters/shopify.js";
import { createAmazonAdapter, createEbayAdapter, createWalmartAdapter } from "../src/marketplaces/adapters/stubs.js";
import type { StructuredLlm } from "../src/ai/llm.js";
import { FakeLlm } from "./helpers.js";

export const TOKENS = {
  owner: "o".repeat(40),
  manager: "m".repeat(40),
  analyst: "a".repeat(40),
  ai_agent: "i".repeat(40),
} as const;

export function makeApp(llm: StructuredLlm = new FakeLlm()) {
  const tokens = new TokenRegistry();
  for (const [role, t] of Object.entries(TOKENS)) tokens.add(t, { id: role, role: role as keyof typeof TOKENS, displayName: role });
  const store = seedDemoStore();
  const approvals = new ApprovalService();
  const app = createApp({
    store, approvals, llm, tokens,
    adapters: [new ShopifyAdapter(null), createAmazonAdapter(), createWalmartAdapter(), createEbayAdapter()],
    liveConfig: { liveModeEnabled: false, approvedChannels: new Set() },
    dashboardHtml: "<!doctype html><title>dash</title>",
  });
  const call = (method: string, path: string, role?: keyof typeof TOKENS, body?: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method,
      headers: { ...(role ? { Authorization: `Bearer ${TOKENS[role]}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
  return { app, store, approvals, call };
}
