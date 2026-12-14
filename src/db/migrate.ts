import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "./sql.js";

export interface Migration {
  version: string;
  name: string;
  sql: string;
}

const FILE = /^(\d{3})_([a-z0-9_]+)\.sql$/;

export function loadMigrations(dir = "db/migrations"): Migration[] {
  return readdirSync(dir)
    .filter((f) => FILE.test(f))
    .sort()
    .map((f) => {
      const [, version, name] = FILE.exec(f)!;
      return { version: version!, name: name!, sql: readFileSync(join(dir, f), "utf8") };
    });
}

/** Migration files carry their own BEGIN/COMMIT; the runner supplies one transaction around file + bookkeeping. */
function stripTransactionControl(sql: string): string {
  return sql.replace(/^\s*(BEGIN|COMMIT)\s*;\s*$/gim, "");
}

/**
 * Apply pending migrations in order. Each migration and its schema_migrations row
 * commit in one transaction, so a failed migration leaves no partial state. A
 * transaction-level advisory lock serialises concurrent runners, and the version is
 * re-checked under the lock so a migration is never applied twice.
 */
export async function migrate(db: Db, migrations = loadMigrations()): Promise<string[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  const applied: string[] = [];
  const done = new Set((await db.query<{ version: string }>("SELECT version FROM schema_migrations")).map((r) => r.version));
  for (const m of migrations) {
    if (done.has(m.version)) continue;
    try {
      await db.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(726354)");
        const raced = await tx.query("SELECT 1 FROM schema_migrations WHERE version = $1", [m.version]);
        if (raced.length) return; // another runner applied it while we waited
        await tx.exec(stripTransactionControl(m.sql));
        await tx.query("INSERT INTO schema_migrations (version, name) VALUES ($1, $2)", [m.version, m.name]);
      });
    } catch (err) {
      throw new Error(`Migration ${m.version}_${m.name} failed: ${(err as Error).message}`);
    }
    applied.push(`${m.version}_${m.name}`);
  }
  return applied;
}
