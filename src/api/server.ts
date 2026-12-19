import { emailStartupReport } from "../notify/email.js";
import { ownerStatusReport } from "../auth/diagnostics.js";
import { mfaKeyReport } from "../auth/service.js";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import { seedDemoOrders, seedDemoStore } from "../db/seed.js";
import { ShopifyAdapter, shopifyConfigFromEnv } from "../marketplaces/adapters/shopify.js";
import { createAmazonAdapter, createEbayAdapter, createWalmartAdapter } from "../marketplaces/adapters/stubs.js";
import { liveGuardConfigFromEnv } from "../marketplaces/live-guard.js";
import { buildRuntime, migrate, openDatabase, pendingMigrations, productionConfigProblems } from "../runtime.js";
import { createApp, loadDashboardHtml, loadStaticFiles, logSetupCode } from "./app.js";
import { AI_AGENT, DEFAULT_LIMITS } from "../ai/context.js";
import { standardJobs } from "../ops/jobs.js";
import { Scheduler } from "../ops/scheduler.js";
import { createBackup } from "../ops/backup.js";

try { process.loadEnvFile(); } catch { /* .env is optional */ }
const env = process.env;
const production = env.NODE_ENV === "production";

const problems = productionConfigProblems(env);
if (problems.length) {
  // Names of the variables to fix only: no value, generated or configured, is ever written to the log.
  console.error(`Refusing to start in production:\n  - ${problems.join("\n  - ")}\nSee docs/deployment-railway.md.`);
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

// First deploy: no owner yet. With OWNER_SETUP_TOKEN the owner already knows the code and nothing is printed.
// Without it, development prints a random code; production keeps setup closed and says which variable to set.
const setup = await rt.auth.issueSetupCode({ rotate: true });
if (setup && !setup.provided) logSetupCode(setup);
else if (setup) console.log("Owner setup is open: use your OWNER_SETUP_TOKEN on the dashboard's \"Set up owner account\" screen.");
else if (await rt.auth.setupNeeded()) console.warn("Owner setup is closed: set the OWNER_SETUP_TOKEN variable (see docs/deployment-railway.md).");
else if (env.OWNER_SETUP_TOKEN) console.warn("An owner exists: delete the OWNER_SETUP_TOKEN variable, it is no longer needed.");
if (!rt.auth.mfaAvailable) console.warn("MFA_ENCRYPTION_KEY is not set: two-step verification is unavailable (development only).");
// Can this key open the stored two-step secrets? Read-only; logs roles and masked emails only, never a key or secret.
void rt.auth.mfaKeyStatus().then(async (s) => {
  for (const l of mfaKeyReport(s)) (s.mismatched.length ? console.error : console.log)(l);
  if (s.mismatched.length) await rt.notifier.mfaKeyMismatch(s.mismatched.length, s.accounts);
}).catch(() => console.warn("MFA key check could not run."));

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

const backupPassphrase = env.BACKUP_PASSPHRASE || "";
// Daily operations run inside this process (Railway keeps it running). SCHEDULER_ENABLED=false turns them off.
const ai = { llm: rt.llm, store: rt.repos.commerce, approvals: rt.approvals, agent: AI_AGENT, limits: DEFAULT_LIMITS };
const scheduler = new Scheduler({
  ops: rt.repos.ops, stop: rt.emergencyStop, log: (l) => console.log(l),
  jobs: standardJobs({
    repos: rt.repos, approvals: rt.approvals, ai, notifier: rt.notifier, shopify,
    extra: backupPassphrase ? [{
      name: "backup", label: "Encrypted database backup by email", schedule: { dailyAtUtc: "03:00" }, usesAi: false,
      enabled: () => rt.mailer.kind === "resend",
      run: async () => {
        const file = await createBackup(db, backupPassphrase);
        const sent = await rt.notifier.backupReady(file);
        if (sent.status === "failed") throw new Error(`Backup made but not emailed: ${sent.reason}`);
        return `${file.filename}, ${Math.ceil(file.bytes.length / 1024)} KB, emailed.`;
      },
    }] : [],
  }),
});
if (env.SCHEDULER_ENABLED !== "false") scheduler.start();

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
  emergencyStop: rt.emergencyStop,
  scheduler,
  backup: backupPassphrase ? { create: () => createBackup(db, backupPassphrase), emailed: rt.mailer.kind === "resend" } : undefined,
});

const port = Number(env.PORT ?? 8787);
const hostname = env.HOST ?? (production ? "0.0.0.0" : "127.0.0.1");
serve({ fetch: app.fetch, port, hostname }, () => {
  console.log(`MBT owner dashboard listening on ${hostname}:${port} (database: ${db.kind}, AI: ${rt.llm.model}, email: ${rt.mailer.kind}, Shopify: ${shopify.authMode})`);
});
// Email diagnosis in the deploy log: the key's shape (never the key) and whether Resend accepts it. Sends no email.
void emailStartupReport(rt.mailer).then((lines) => lines.forEach((l) => console.log(l))).catch(() => undefined);
// Sign-in diagnosis in the deploy log: owner account status and the latest sign-in events. Read-only.
void Promise.all([rt.repos.users.list(), rt.audit.list(200)])
  .then(([users, events]) => ownerStatusReport(users, events, new Date()).forEach((l) => console.log(l)))
  .catch(() => console.warn("Owner account status could not be read."));

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => { scheduler.stopTimer(); void rt.close().finally(() => process.exit(0)); });
}
