import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Db } from "../db/sql.js";

/**
 * Encrypted logical backups of the business data, for hosting plans without built-in database
 * backups. Postgres itself serialises each table to JSON and reads it back
 * (json_populate_recordset), so types round-trip exactly.
 *
 * Left out on purpose: sign-in sessions, rate-limit counters, one-time setup/reset links and
 * webhook ids. They are short-lived, and restoring them could revive old sessions or links.
 */
export const BACKUP_TABLES = [
  "users", "categories", "suppliers", "products", "channel_listings", "locations", "inventory_levels",
  "inventory_movements", "orders", "order_lines", "research_candidates", "ai_runs", "approval_requests",
  "marketplace_accounts", "audit_log", "api_tokens", "product_demand", "ops_flags", "job_runs",
] as const;

const MAGIC = Buffer.from("MBTBAK1\n");
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function backupPassphraseProblem(p: string | undefined): string | null {
  if (!p) return null;
  if (p.length < 20 || new Set(p).size < 10) return "BACKUP_PASSPHRASE must be at least 20 varied characters (an iPhone strong password works).";
  return null;
}

interface BackupBody {
  format: 1;
  createdAt: string;
  migrations: string[];
  /** The code and schema that made the backup. Absent in backups made before this was recorded. */
  app?: BackupApp;
  tables: Record<string, unknown[]>;
}

export interface BackupApp {
  /** Full git commit of the running code, or null if the platform did not say. */
  commit: string | null;
  /** The newest applied migration, e.g. "005_account_security". */
  schema: string;
}

/**
 * The running code's git commit. Railway sets RAILWAY_GIT_COMMIT_SHA for deploys from GitHub; SOURCE_COMMIT is a
 * fallback for other hosts. Only a well-formed hexadecimal commit id is accepted.
 */
export function codeCommit(env: NodeJS.ProcessEnv): string | null {
  const v = (env.RAILWAY_GIT_COMMIT_SHA || env.SOURCE_COMMIT || "").trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(v) ? v : null;
}

function encrypt(plain: Buffer, passphrase: string): Buffer {
  const salt = randomBytes(16), iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, SCRYPT);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(MAGIC);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, c.getAuthTag(), ct]);
}

function decrypt(file: Buffer, passphrase: string): Buffer {
  if (!file.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("Not an MBT backup file.");
  let o = MAGIC.length;
  const salt = file.subarray(o, (o += 16)), iv = file.subarray(o, (o += 12)), tag = file.subarray(o, (o += 16));
  const d = createDecipheriv("aes-256-gcm", scryptSync(passphrase, salt, 32, SCRYPT), iv);
  d.setAAD(MAGIC);
  d.setAuthTag(tag);
  try { return Buffer.concat([d.update(file.subarray(o)), d.final()]); }
  catch { throw new Error("Wrong passphrase, or the backup file is damaged."); }
}

export interface BackupFile { filename: string; bytes: Buffer; rows: Record<string, number>; createdAt: string; app: BackupApp }

export async function createBackup(db: Db, passphrase: string, now = new Date(), code: { commit: string | null } = { commit: null }): Promise<BackupFile> {
  const problem = backupPassphraseProblem(passphrase) ?? (passphrase ? null : "BACKUP_PASSPHRASE is not set.");
  if (problem) throw new Error(problem);
  const body: BackupBody = { format: 1, createdAt: now.toISOString(), migrations: [], tables: {} };
  const rows: Record<string, number> = {};
  // One snapshot: every table is read inside the same repeatable-read transaction.
  await db.transaction(async (tx) => {
    await tx.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const applied = await tx.query<{ version: string; name: string }>("SELECT version, name FROM schema_migrations ORDER BY version");
    body.migrations = applied.map((r) => r.version);
    const last = applied.at(-1);
    body.app = { commit: code.commit, schema: last ? `${last.version}_${last.name}` : "none" };
    for (const t of BACKUP_TABLES) {
      const [r] = await tx.query<{ data: string }>(`SELECT coalesce(json_agg(t), '[]')::text AS data FROM ${t} t`);
      const data = JSON.parse(r!.data) as unknown[];
      body.tables[t] = data;
      rows[t] = data.length;
    }
  });
  const bytes = encrypt(gzipSync(Buffer.from(JSON.stringify(body))), passphrase);
  const filename = `mbt-backup-${body.createdAt.slice(0, 16).replace(/[:T]/g, "-")}.mbtbak`;
  return { filename, bytes, rows, createdAt: body.createdAt, app: body.app! };
}

export function readBackup(file: Buffer, passphrase: string): BackupBody {
  const body = JSON.parse(gunzipSync(decrypt(file, passphrase)).toString("utf8")) as BackupBody;
  if (body.format !== 1 || typeof body.tables !== "object") throw new Error("Unsupported backup format.");
  return body;
}

/**
 * Replace the business data with a backup's contents, in one transaction: on any error nothing
 * changes. The database must already be migrated to the same schema version as the backup.
 */
export async function restoreBackup(db: Db, file: Buffer, passphrase: string): Promise<Record<string, number>> {
  const body = readBackup(file, passphrase);
  const current = (await db.query<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version")).map((r) => r.version);
  if (current.join(",") !== body.migrations.join(",")) {
    throw new Error(`Schema mismatch: backup has migrations ${body.migrations.join(", ")}; database has ${current.join(", ")}.`);
  }
  const restored: Record<string, number> = {};
  await db.transaction(async (tx) => {
    await tx.exec(`TRUNCATE ${BACKUP_TABLES.join(", ")} CASCADE`);
    for (const t of BACKUP_TABLES) {
      const rows = body.tables[t] ?? [];
      if (rows.length) {
        // Generated columns are recomputed by the database, so only stored columns are inserted.
        // Table names come from BACKUP_TABLES and column names from the schema itself, never from the file.
        const cols = (await tx.query<{ column_name: string }>(
          "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND is_generated = 'NEVER' ORDER BY ordinal_position", [t],
        )).map((c) => `"${c.column_name.replace(/"/g, '""')}"`).join(", ");
        await tx.query(`INSERT INTO ${t} (${cols}) SELECT ${cols} FROM json_populate_recordset(NULL::${t}, $1::json)`, [JSON.stringify(rows)]);
      }
      restored[t] = rows.length;
      // Move id sequences past the restored rows.
      const serials = await tx.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_default LIKE 'nextval(%'", [t]);
      for (const { column_name } of serials) {
        await tx.query(`SELECT setval(pg_get_serial_sequence($1, $2), GREATEST(coalesce((SELECT max("${column_name}") FROM ${t}), 0), 1), (SELECT count(*) > 0 FROM ${t}))`, [t, column_name]);
      }
    }
  });
  return restored;
}
