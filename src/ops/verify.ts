import { AuditLog } from "../core/audit.js";
import { loadMigrations, migrate } from "../db/migrate.js";
import { postgresRepositories } from "../db/postgres.js";
import { pgliteDb } from "../db/sql.js";
import { BACKUP_TABLES, readBackup, restoreBackup } from "./backup.js";

/**
 * Check a backup file without touching any real database: decrypt it, restore it into a temporary
 * in-memory database (nothing is written to disk, nothing is sent over the network), check what came
 * back, and throw the temporary database away. The owner runs this on their own computer.
 */
export interface BackupCheck { name: string; ok: boolean; detail: string }
export interface BackupVerification {
  ok: boolean;
  createdAt: string | null;
  migrations: string[];
  rows: Record<string, number>;
  checks: BackupCheck[];
}

/** "owner@example.com" → "o•••@e•••.com": enough to recognise, not enough to copy. */
export const maskEmail = (e: string | null) => {
  if (!e) return "(none)";
  const [user = "", domain = ""] = e.split("@");
  const dot = domain.lastIndexOf(".");
  return `${user.slice(0, 1)}•••@${domain.slice(0, 1)}•••${dot > 0 ? domain.slice(dot) : ""}`;
};

export async function verifyBackup(file: Buffer, passphrase: string, migrationsDir = "db/migrations"): Promise<BackupVerification> {
  const checks: BackupCheck[] = [];
  const result: BackupVerification = { ok: false, createdAt: null, migrations: [], rows: {}, checks };
  const fail = (name: string, detail: string) => { checks.push({ name, ok: false, detail }); return result; };

  let body: ReturnType<typeof readBackup>;
  try {
    body = readBackup(file, passphrase);
  } catch (err) {
    return fail("Decrypt", err instanceof Error ? err.message : "Could not read the file.");
  }
  result.createdAt = body.createdAt;
  result.migrations = body.migrations;
  checks.push({ name: "Decrypt", ok: true, detail: "The passphrase is right and the file is intact (AES-256-GCM authentication passed)." });

  const known = loadMigrations(migrationsDir);
  const unknown = body.migrations.filter((v) => !known.some((m) => m.version === v));
  if (unknown.length) return fail("Schema", `The backup was made by a newer version (migrations ${unknown.join(", ")}). Update this copy of the code, then try again.`);
  checks.push({ name: "Schema", ok: true, detail: `Migrations ${body.migrations.join(", ")}.` });
  // Informational: which code to deploy for a restore. Never a failure, since older backups did not record it.
  checks.push({
    name: "Version", ok: true,
    detail: body.app?.commit
      ? `Made by code commit ${body.app.commit} (schema ${body.app.schema}). To get that exact code: git checkout ${body.app.commit}`
      : `The code commit was not recorded${body.app ? "" : " (backup made before versions were recorded)"}. Use the last commit whose db/migrations folder ends at ${body.migrations.at(-1) ?? "none"}.`,
  });

  const db = await pgliteDb(); // in memory only
  try {
    // Recreate exactly the backup's schema version, then restore into it.
    await migrate(db, known.filter((m) => body.migrations.includes(m.version)));
    try {
      result.rows = await restoreBackup(db, file, passphrase);
    } catch (err) {
      return fail("Restore", err instanceof Error ? err.message : "The restore failed.");
    }
    checks.push({ name: "Restore", ok: true, detail: "Every table restored in one transaction into a temporary database." });

    const counted: Record<string, number> = {};
    for (const t of BACKUP_TABLES) counted[t] = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`))[0]!.n;
    const mismatched = BACKUP_TABLES.filter((t) => counted[t] !== (body.tables[t]?.length ?? 0));
    checks.push(mismatched.length
      ? { name: "Row counts", ok: false, detail: `Different after restore: ${mismatched.join(", ")}.` }
      : { name: "Row counts", ok: true, detail: `${Object.values(counted).reduce((a, b) => a + b, 0)} records in ${BACKUP_TABLES.length} tables, all as in the file.` });

    const repos = postgresRepositories(db);
    const audit = new AuditLog(repos.audit);
    checks.push((await audit.verify())
      ? { name: "Audit log", ok: true, detail: `The tamper-evident chain of ${counted.audit_log} entries verifies.` }
      : { name: "Audit log", ok: false, detail: "The audit chain does not verify: entries were altered, removed or inserted." });

    const owners = (await repos.users.list()).filter((u) => u.role === "owner" && !u.isServiceAccount);
    const usable = owners.filter((u) => u.isActive && u.passwordHash);
    checks.push(usable.length
      ? { name: "Owner account", ok: true, detail: usable.map((u) => `${maskEmail(u.email)}: active, password set, two-step verification ${u.mfaEnabled ? "on" : "off"}`).join("; ") }
      : { name: "Owner account", ok: false, detail: "No active owner with a password: after a restore nobody could sign in as owner." });

    const [latest] = await db.query<{ orders: Date | null; audit: Date | null }>(
      "SELECT (SELECT max(placed_at) FROM orders) AS orders, (SELECT max(at) FROM audit_log) AS audit");
    const day = (d: Date | null) => (d ? new Date(d).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "none");
    checks.push({ name: "Freshness", ok: true, detail: `Made ${body.createdAt.slice(0, 16).replace("T", " ")} UTC. Latest order: ${day(latest?.orders ?? null)}. Latest audit entry: ${day(latest?.audit ?? null)}.` });
  } finally {
    await db.close();
  }
  result.ok = checks.every((c) => c.ok);
  return result;
}
