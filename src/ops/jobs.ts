import type { AiContext, AiServiceResult } from "../ai/context.js";
import { dailyFinancialReport } from "../ai/services/financial-report.js";
import { monitorInventory } from "../ai/services/inventory-monitor.js";
import { monitorOrders } from "../ai/services/order-monitor.js";
import type { ApprovalService } from "../core/approvals.js";
import type { Repositories } from "../db/repositories.js";
import type { ShopifyAdapter } from "../marketplaces/adapters/shopify.js";
import { syncOrders } from "../marketplaces/order-sync.js";
import { buildDailySummary } from "../notify/daily.js";
import type { Notifier } from "../notify/notifier.js";
import { formatCents } from "../core/money.js";
import type { SendResult } from "../notify/email.js";
import { JobSkipped, type JobSpec } from "./scheduler.js";

export interface JobDeps {
  repos: Repositories;
  approvals: ApprovalService;
  ai: AiContext;
  notifier: Notifier;
  shopify?: ShopifyAdapter | undefined;
  now?: () => Date;
  /** Extra jobs (e.g. the nightly backup). */
  extra?: JobSpec[];
}

const aiSummary = (r: AiServiceResult<unknown>) =>
  `${r.approvalsRequested.length} approval request(s) raised; AI ${r.aiStatus}${r.aiNote ? ` (${r.aiNote.slice(0, 160)})` : ""}.`;

/**
 * The daily operations Claude handles. Every job only reads data or raises approval requests:
 * nothing here buys, publishes or messages customers. Times are UTC.
 * AI jobs: three to four Claude calls a day, well inside the default $3 daily limit.
 */
export function standardJobs(d: JobDeps): JobSpec[] {
  const now = d.now ?? (() => new Date());
  return [
    {
      name: "shopify-order-sync", label: "Import Shopify orders (read-only)", schedule: { everyMinutes: 15 }, usesAi: false,
      enabled: () => !!d.shopify?.configured,
      run: async () => {
        const since = new Date(now().getTime() - 2 * 86_400_000).toISOString();
        const r = await syncOrders(d.repos.commerce, d.shopify!, since);
        return `Fetched ${r.fetched}: ${r.created} new, ${r.updated} updated, ${r.issues.length} need attention.`;
      },
    },
    { name: "inventory-monitor", label: "Stock check and reorder proposals", schedule: { dailyAtUtc: "06:00" }, usesAi: true, run: async () => aiSummary(await monitorInventory(d.ai)) },
    { name: "order-monitor", label: "Order problems check", schedule: { everyMinutes: 720 }, usesAi: true, run: async () => aiSummary(await monitorOrders(d.ai)) },
    {
      name: "financial-report", label: "Yesterday's financial report", schedule: { dailyAtUtc: "06:30" }, usesAi: true,
      run: async () => {
        const day = new Date(now().getTime() - 86_400_000).toISOString().slice(0, 10);
        const r = await dailyFinancialReport(d.ai, day);
        return `Report for ${day}: revenue ${formatCents(r.output.figures.revenueCents)}; AI ${r.aiStatus}.`;
      },
    },
    {
      name: "daily-summary", label: "Daily summary email", schedule: { dailyAtUtc: "07:00" }, usesAi: false,
      run: async () => {
        const summary = await buildDailySummary(d.repos, d.approvals, d.ai.llm, now());
        return dailySummaryOutcome(summary.date, await d.notifier.dailySummary(summary));
      },
    },
    ...(d.extra ?? []),
  ];
}

/**
 * What the daily summary job records. Only an email Resend accepted counts as success: a failed email fails the
 * job (with Resend's reason, after the mailer's own retries), and no email configured records it as skipped.
 */
export function dailySummaryOutcome(date: string, r: SendResult): string {
  if (r.status === "sent") return `Summary for ${date} accepted by Resend${r.attempts && r.attempts > 1 ? ` after ${r.attempts} attempts` : ""} (id ${r.id}).`;
  if (r.status === "failed") throw new Error(`Summary for ${date} not delivered${r.attempts && r.attempts > 1 ? ` after ${r.attempts} attempts` : ""}: ${r.reason}`);
  throw new JobSkipped(`Summary for ${date} not sent: email is not configured (RESEND_API_KEY).`);
}
