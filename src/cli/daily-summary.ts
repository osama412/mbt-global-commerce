import { buildDailySummary } from "../notify/daily.js";
import { buildRuntime, openDatabase, pendingMigrations } from "../runtime.js";

/**
 * Email yesterday's summary to the owner. Run on a schedule, e.g. a Railway cron service
 * with the same variables as the dashboard and the command `npm run notify:daily`.
 */
try { process.loadEnvFile(); } catch { /* optional */ }
const db = await openDatabase(process.env);
try {
  if ((await pendingMigrations(db)).length) throw new Error("Database has pending migrations; deploy the dashboard first.");
  const rt = buildRuntime(db, process.env);
  const summary = await buildDailySummary(rt.repos, rt.approvals, rt.llm, new Date());
  const r = await rt.notifier.dailySummary(summary);
  console.log(`Daily summary for ${summary.date}: ${r.status === "sent" ? "accepted by Resend" : r.status === "failed" ? `NOT delivered (${r.reason})` : "not sent, email is not configured"}`);
  if (r.status !== "sent") process.exitCode = 1;
} finally {
  await db.close();
}
