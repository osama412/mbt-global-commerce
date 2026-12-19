import { readFileSync } from "node:fs";
import { restoreBackup } from "../ops/backup.js";
import { openDatabase, pendingMigrations } from "../runtime.js";
import { postgresDb, type Db } from "../db/sql.js";
import { planDatabaseTls } from "../db/tls.js";

// Usage: BACKUP_PASSPHRASE=... npm run db:restore -- --file mbt-backup-....mbtbak --yes-replace-all-data
// Replaces all business data with the backup's contents, in one transaction. Sessions end.
try { process.loadEnvFile(); } catch { /* optional */ }
const args = process.argv.slice(2);
const file = args[args.indexOf("--file") + 1];
if (!args.includes("--file") || !file) { console.error("Usage: npm run db:restore -- --file <backup.mbtbak> --yes-replace-all-data"); process.exit(2); }
if (!args.includes("--yes-replace-all-data")) { console.error("Refusing: add --yes-replace-all-data to confirm that current data will be replaced."); process.exit(2); }
const passphrase = process.env.BACKUP_PASSPHRASE;
if (!passphrase) { console.error("Set BACKUP_PASSPHRASE (the one used when the backup was made)."); process.exit(2); }

let db: Db;
if (process.env.DATABASE_URL) {
  // A remote database is reached over TLS with a verified certificate, or not at all (src/db/tls.ts).
  let plan;
  try { plan = planDatabaseTls(process.env.DATABASE_URL, process.env, { requireTlsForRemote: true }); }
  catch (err) { console.error(err instanceof Error ? err.message : "Invalid database settings."); process.exit(2); }
  console.log(`Database: ${plan.description}`);
  db = postgresDb(plan.url, { max: 2, ssl: plan.ssl });
  if (plan.ssl) {
    // Belt and braces: ask the server itself whether this session is encrypted before anything is read or written.
    const [s] = await db.query<{ ssl: boolean; version: string | null }>("SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()").catch(async (err) => {
      console.error(`Could not connect securely, nothing was changed: ${err instanceof Error ? err.message : "unknown error"}`);
      await db.close(); process.exit(1);
    });
    if (!s?.ssl) { console.error("The connection is not encrypted. Stopping, nothing was changed."); await db.close(); process.exit(1); }
    console.log(`Connection: encrypted (${s.version ?? "TLS"}).`);
  }
} else {
  db = await openDatabase(process.env); // no DATABASE_URL: the local development database
}
try {
  const pending = await pendingMigrations(db);
  if (pending.length) throw new Error(`Run migrations first (pending: ${pending.join(", ")}).`);
  const rows = await restoreBackup(db, readFileSync(file), passphrase);
  console.log(`Restored: ${Object.entries(rows).map(([t, n]) => `${t} ${n}`).join(", ")}`);
} catch (err) {
  console.error(`Restore failed, nothing was changed: ${err instanceof Error ? err.message : "unknown error"}`);
  process.exitCode = 1;
} finally {
  await db.close();
}
