import { ApprovalService } from "./core/approvals.js";
import { AuditLog } from "./core/audit.js";
import { AuthService } from "./auth/service.js";
import { parseKey } from "./auth/secretbox.js";
import { RateLimiter } from "./api/rate-limit.js";
import { loadMigrations, migrate } from "./db/migrate.js";
import { postgresRepositories } from "./db/postgres.js";
import type { Repositories } from "./db/repositories.js";
import { dbFromEnv, type Db } from "./db/sql.js";

export interface Runtime {
  db: Db;
  repos: Repositories;
  audit: AuditLog;
  approvals: ApprovalService;
  auth: AuthService;
  limiter: RateLimiter;
  close(): Promise<void>;
}

/** Wire repositories and services for a database. Shared by the server and the CLI scripts. */
export function buildRuntime(db: Db, env: NodeJS.ProcessEnv, now: () => Date = () => new Date()): Runtime {
  const repos = postgresRepositories(db);
  const audit = new AuditLog(repos.audit, now);
  return {
    db, repos, audit,
    approvals: new ApprovalService({ repo: repos.approvals, audit, now }),
    auth: new AuthService({ users: repos.users, sessions: repos.sessions, apiTokens: repos.apiTokens, audit, mfaKey: parseKey(env.MFA_ENCRYPTION_KEY), now }),
    limiter: new RateLimiter(repos.rateLimits, now),
    close: () => db.close(),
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

export { migrate };
