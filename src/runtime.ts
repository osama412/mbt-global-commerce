import { ApprovalService } from "./core/approvals.js";
import { EmergencyStop } from "./core/ops.js";
import { backupPassphraseProblem } from "./ops/backup.js";
import { AuditLog } from "./core/audit.js";
import { AuthService, setupTokenProblem } from "./auth/service.js";
import { parseKey } from "./auth/secretbox.js";
import { RateLimiter } from "./api/rate-limit.js";
import { loadMigrations, migrate } from "./db/migrate.js";
import { postgresRepositories } from "./db/postgres.js";
import type { Repositories } from "./db/repositories.js";
import { dbFromEnv, type Db } from "./db/sql.js";
import { llmFromEnv, type StructuredLlm } from "./ai/llm.js";
import { MeteredLlm, budgetFromEnv } from "./ai/usage.js";
import { mailerFromEnv, type Mailer } from "./notify/email.js";
import { describeRefusal } from "./auth/diagnostics.js";
import { Notifier } from "./notify/notifier.js";

export interface Runtime {
  db: Db;
  repos: Repositories;
  audit: AuditLog;
  approvals: ApprovalService;
  auth: AuthService;
  limiter: RateLimiter;
  mailer: Mailer;
  notifier: Notifier;
  /** Claude, metered against the AI budget (or offline). */
  llm: StructuredLlm;
  emergencyStop: EmergencyStop;
  close(): Promise<void>;
}

const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** Wire repositories and services for a database. Shared by the server and the CLI scripts. */
export function buildRuntime(db: Db, env: NodeJS.ProcessEnv, now: () => Date = () => new Date(), overrides: { mailer?: Mailer } = {}): Runtime {
  const repos = postgresRepositories(db);
  const audit = new AuditLog(repos.audit, now);
  const mailer = overrides.mailer ?? mailerFromEnv(env);
  const notifier = new Notifier({
    mailer, users: repos.users, publicOrigin: env.PUBLIC_ORIGIN || undefined, alertEmails: list(env.ALERT_EMAILS),
    // Every email's outcome goes into the audit log (Activity page): label, Resend's answer and id, never content.
    onDelivery: async (d) => {
      const action = d.status === "sent" ? "email.sent" : d.status === "failed" ? "email.failed" : "email.not_configured";
      await audit.record("system", action, d.tag, {
        provider: d.provider, ...(d.providerId ? { providerId: d.providerId } : {}), ...(d.reason ? { reason: d.reason } : {}), ...(d.attempts ? { attempts: d.attempts } : {}),
      });
    },
  });
  const emergencyStop = new EmergencyStop({
    repo: repos.ops, audit, now,
    onChange: (s) => {
      void (async () => {
        const who = s.changedBy ? await repos.users.findById(s.changedBy).catch(() => undefined) : undefined;
        await notifier.emergencyStopChanged(s, who?.displayName ?? "Someone");
      })().catch(() => undefined);
    },
  });
  const isStopped = () => emergencyStop.isActive();
  const llm = new MeteredLlm(llmFromEnv(env), {
    usage: repos.aiUsage, budget: budgetFromEnv(env), now, isStopped,
    onAlert: (s) => { void notifier.aiBudgetAlert(s); },
  });
  return {
    db, repos, audit, mailer, notifier, llm, emergencyStop,
    approvals: new ApprovalService({ repo: repos.approvals, audit, now, isStopped, onRequested: (r) => notifier.approvalRequested(r) }),
    auth: new AuthService({
      users: repos.users, sessions: repos.sessions, apiTokens: repos.apiTokens, oneTimeTokens: repos.oneTimeTokens, recoveryCodes: repos.recoveryCodes,
      notify: notifier, audit, mfaKey: parseKey(env.MFA_ENCRYPTION_KEY), now,
      setupToken: env.OWNER_SETUP_TOKEN?.trim() || undefined,
      generateSetupCodes: env.NODE_ENV !== "production",
      ownerEmail: env.OWNER_EMAIL?.trim() || undefined,
      // Why a sign-in was refused, in the private server log only (no passwords, codes, full emails or IPs).
      onSignInRefused: (r) => console.warn(describeRefusal(r)),
    }),
    limiter: new RateLimiter(repos.rateLimits, now),
    close: async () => { await notifier.flushApprovals().catch(() => undefined); await db.close(); },
  };
}

export async function openDatabase(env: NodeJS.ProcessEnv): Promise<Db> {
  return dbFromEnv({ databaseUrl: env.DATABASE_URL, nodeEnv: env.NODE_ENV, pgliteDir: env.PGLITE_DIR, ssl: env.DATABASE_SSL === "true" });
}

/** Versions in db/migrations that the database has not applied yet. */
export async function pendingMigrations(db: Db): Promise<string[]> {
  const rows = await db.query<{ version: string }>(
    "SELECT version FROM schema_migrations",
  ).catch(() => [] as { version: string }[]);
  const done = new Set(rows.map((r) => r.version));
  return loadMigrations().filter((m) => !done.has(m.version)).map((m) => `${m.version}_${m.name}`);
}

/**
 * Configuration problems that must stop a production start. Values are never printed,
 * only the names of the variables to fix.
 */
export function productionConfigProblems(env: NodeJS.ProcessEnv): string[] {
  if (env.NODE_ENV !== "production") return [];
  const p: string[] = [];
  if (!env.DATABASE_URL) p.push("DATABASE_URL is required (Railway: reference ${{Postgres.DATABASE_URL}}).");
  if (!parseKeySafe(env.MFA_ENCRYPTION_KEY)) p.push("MFA_ENCRYPTION_KEY must be set: 64 hex characters, or a random passphrase of at least 40 characters (two iPhone strong passwords joined).");
  const backupProblem = backupPassphraseProblem(env.BACKUP_PASSPHRASE);
  if (backupProblem) p.push(backupProblem);
  const tokenProblem = env.OWNER_SETUP_TOKEN?.trim() ? setupTokenProblem(env.OWNER_SETUP_TOKEN) : null;
  if (tokenProblem) p.push(tokenProblem);
  if (env.OWNER_EMAIL?.trim() && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(env.OWNER_EMAIL.trim())) p.push("OWNER_EMAIL must be an email address.");
  const origin = env.PUBLIC_ORIGIN ?? "";
  if (!/^https:\/\/[^/\s]+$/.test(origin)) p.push("PUBLIC_ORIGIN must be the dashboard's https:// address with no trailing slash.");
  if (env.COOKIE_SECURE === "false") p.push("COOKIE_SECURE=false is not allowed in production.");
  if (env.RESEND_API_KEY && !env.EMAIL_FROM) p.push("EMAIL_FROM is required when RESEND_API_KEY is set.");
  if (env.MARKETPLACE_LIVE_MODE === "true") p.push("MARKETPLACE_LIVE_MODE=true is not allowed yet: live marketplace writes need the owner's approval and a later release.");
  for (const k of ["AI_MONTHLY_BUDGET_CENTS", "AI_DAILY_BUDGET_CENTS"]) {
    const v = env[k];
    if (v !== undefined && v !== "" && !/^\d+$/.test(v)) p.push(`${k} must be a whole number of cents.`);
  }
  return p;
}

function parseKeySafe(raw: string | undefined) {
  try { return parseKey(raw); } catch { return null; }
}

export { migrate };
