import { stockAlert } from "../core/inventory.js";
import type { ApprovalService } from "../core/approvals.js";
import type { Repositories } from "../db/repositories.js";
import type { StructuredLlm } from "../ai/llm.js";
import { MeteredLlm, dayStart } from "../ai/usage.js";
import type { DailySummary } from "./notifier.js";

/** Yesterday's figures (UTC day), computed in code from the database. */
export async function buildDailySummary(repos: Repositories, approvals: ApprovalService, llm: StructuredLlm, now: Date): Promise<DailySummary> {
  const store = repos.commerce;
  const start = new Date(Date.parse(dayStart(now)) - 86_400_000);
  const date = start.toISOString().slice(0, 10);
  const orders = (await store.listOrders()).filter((o) => o.placedAt.startsWith(date) && o.status !== "cancelled");
  const products = new Map((await store.listProducts()).map((p) => [p.sku, p]));
  const lowStock: DailySummary["lowStock"] = [];
  for (const s of await store.listStock()) {
    const h = await store.getHistory(s.sku);
    const alert = stockAlert(s, h.avgDailySales, h.leadTimeDays);
    if (alert.level !== "ok") lowStock.push({ sku: s.sku, title: products.get(s.sku)?.title, available: alert.available });
  }
  const budget = llm instanceof MeteredLlm ? await llm.status() : null;
  const ai = await repos.aiUsage.totals(start.toISOString(), dayStart(now));
  return {
    date,
    orders: orders.length,
    revenueCents: orders.reduce((s, o) => s + o.subtotalCents - o.refundedCents, 0),
    pendingApprovals: (await approvals.list({ status: "pending" })).length,
    lowStock,
    aiSpentMicroUsd: ai.costMicroUsd,
    aiMonthMicroUsd: budget?.month.spentMicroUsd ?? 0,
    aiMonthLimitMicroUsd: budget?.month.limitMicroUsd ?? 0,
    undelivered: await undeliveredSummaries(repos),
  };
}

/** Days whose scheduled summary failed, since the last one that was delivered (newest runs first, at most 14). */
export async function undeliveredSummaries(repos: Repositories): Promise<string[]> {
  const runs = (await repos.ops.recentJobs(200)).filter((r) => r.job === "daily-summary");
  const out: string[] = [];
  for (const r of runs) {
    if (r.status === "succeeded") break;
    if (r.status === "failed" && r.slot.startsWith("daily:")) out.push(r.slot.slice(6));
  }
  return out.slice(0, 14).reverse();
}
