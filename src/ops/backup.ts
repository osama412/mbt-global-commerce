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

/**
 * File formats. Both stay readable for ever; new backups are always written in the newest.
 *
 * Format 1 ("MBTBAK1\n"): salt(16) iv(12) tag(16) ciphertext. Key: scrypt N=2^15, r=8, p=1 (fixed).
 *   Associated data: the 8-byte magic.
 * Format 2 ("MBTBAK2\n"): kdf(1)=1 (scrypt) log2N(1) r(1) p(1) salt(16) iv(12) tag(16) ciphertext.
 *   The key-derivation settings travel in the header, and the whole header up to the tag (magic, settings,
 *   salt, iv) is authenticated, so the settings cannot be lowered without the file being refused.
 */
const MAGIC_V1 = Buffer.from("MBTBAK1\n");
const MAGIC_V2 = Buffer.from("MBTBAK2\n");
const SCRYPT_V1 = { N: 2 ** 15, r: 8, p: 1 };
/** Current setting for new backups: scrypt N=2^17, r=8, p=1 (128 MiB, OWASP's recommended minimum for scrypt). */
export const BACKUP_KDF = { log2N: 17, r: 8, p: 1 } as const;
/** What a file may ask for when it is read: bounded, so a crafted header cannot demand unbounded memory or time. */
const KDF_LIMITS = { log2N: [15, 18], r: [8, 8], p: [1, 4] } as const;
const KDF_SCRYPT = 1;

function scryptKey(passphrase: string, salt: Buffer, s: { N: number; r: number; p: number }): Buffer {
  return scryptSync(passphrase, salt, 32, { ...s, maxmem: 128 * s.N * s.r * 2 + 1024 * 1024 });
}

export function backupPassphraseProblem(p: string | undefined): string | null {
  if (!p) return null;
  if (p.length < 20 || new Set(p).size < 10) return "BACKUP_PASSPHRASE must be at least 20 varied characters (an iPhone strong password works).";
  return null;
}

interface BackupBody {
  format: 1;
  createdAt: string;
  migrations: string[];
  tables: Record<string, unknown[]>;
}

function encrypt(plain: Buffer, passphrase: string, kdf: { log2N: number; r: number; p: number } = BACKUP_KDF): Buffer {
  const salt = randomBytes(16), iv = randomBytes(12);
  const header = Buffer.concat([MAGIC_V2, Buffer.from([KDF_SCRYPT, kdf.log2N, kdf.r, kdf.p]), salt, iv]);
  const c = createCipheriv("aes-256-gcm", scryptKey(passphrase, salt, { N: 2 ** kdf.log2N, r: kdf.r, p: kdf.p }), iv);
  c.setAAD(header);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([header, c.getAuthTag(), ct]);
}

/** The file's format and key-derivation settings, read from its header without the passphrase. */
export function backupFormat(file: Buffer): { version: 1 | 2; kdf: string } {
  const magic = file.subarray(0, 8);
  if (magic.equals(MAGIC_V1)) return { version: 1, kdf: "scrypt N=2^15 r=8 p=1" };
  if (magic.equals(MAGIC_V2) && file.length >= 12) return { version: 2, kdf: `scrypt N=2^${file[9]} r=${file[10]} p=${file[11]}` };
  throw new Error("Not an MBT backup file.");
}

function decrypt(file: Buffer, passphrase: string): Buffer {
  const magic = file.subarray(0, 8);
  let key: Buffer, aad: Buffer, o: number;
  if (magic.equals(MAGIC_V1)) {
    o = 8;
    const salt = file.subarray(o, (o += 16));
    key = scryptKey(passphrase, salt, SCRYPT_V1);
    aad = MAGIC_V1;
  } else if (magic.equals(MAGIC_V2)) {
    if (file.length < 8 + 4 + 16 + 12 + 16) throw new Error("Wrong passphrase, or the backup file is damaged.");
    const [kdf, log2N, r, p] = [file[8]!, file[9]!, file[10]!, file[11]!];
    const within = (v: number, [lo, hi]: readonly [number, number]) => v >= lo && v <= hi;
    if (kdf !== KDF_SCRYPT || !within(log2N, KDF_LIMITS.log2N) || !within(r, KDF_LIMITS.r) || !within(p, KDF_LIMITS.p)) {
      throw new Error("Unsupported backup settings, or the backup file is damaged.");
    }
    o = 12;
    const salt = file.subarray(o, (o += 16));
    key = scryptKey(passphrase, salt, { N: 2 ** log2N, r, p });
    aad = file.subarray(0, o + 12);
  } else {
    throw new Error("Not an MBT backup file.");
  }
  const iv = file.subarray(o, (o += 12)), tag = file.subarray(o, (o += 16));
  try {
    const d = createDecipheriv("aes-256-gcm", key, iv);
    d.setAAD(aad);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(file.subarray(o)), d.final()]);
  } catch { throw new Error("Wrong passphrase, or the backup file is damaged."); }
}

export interface BackupFile { filename: string; bytes: Buffer; rows: Record<string, number>; createdAt: string }

export async function createBackup(db: Db, passphrase: string, now = new Date()): Promise<BackupFile> {
  const problem = backupPassphraseProblem(passphrase) ?? (passphrase ? null : "BACKUP_PASSPHRASE is not set.");
  if (problem) throw new Error(problem);
  const body: BackupBody = { format: 1, createdAt: now.toISOString(), migrations: [], tables: {} };
  const rows: Record<string, number> = {};
  // One snapshot: every table is read inside the same repeatable-read transaction.
  await db.transaction(async (tx) => {
    await tx.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    body.migrations = (await tx.query<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version")).map((r) => r.version);
    for (const t of BACKUP_TABLES) {
      const [r] = await tx.query<{ data: string }>(`SELECT coalesce(json_agg(t), '[]')::text AS data FROM ${t} t`);
      const data = JSON.parse(r!.data) as unknown[];
      body.tables[t] = data;
      rows[t] = data.length;
    }
  });
  const bytes = encrypt(gzipSync(Buffer.from(JSON.stringify(body))), passphrase);
  const filename = `mbt-backup-${body.createdAt.slice(0, 16).replace(/[:T]/g, "-")}.mbtbak`;
  return { filename, bytes, rows, createdAt: body.createdAt };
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
