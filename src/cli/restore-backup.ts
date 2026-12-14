import { readFileSync } from "node:fs";
import { restoreBackup } from "../ops/backup.js";
import { openDatabase, pendingMigrations } from "../runtime.js";

// Usage: BACKUP_PASSPHRASE=... npm run db:restore -- --file mbt-backup-....mbtbak --yes-replace-all-data
// Replaces all business data with the backup's contents, in one transaction. Sessions end.
try { process.loadEnvFile(); } catch { /* optional */ }
const args = process.argv.slice(2);
const file = args[args.indexOf("--file") + 1];
if (!args.includes("--file") || !file) { console.error("Usage: npm run db:restore -- --file <backup.mbtbak> --yes-replace-all-data"); process.exit(2); }
if (!args.includes("--yes-replace-all-data")) { console.error("Refusing: add --yes-replace-all-data to confirm that current data will be replaced."); process.exit(2); }
const passphrase = process.env.BACKUP_PASSPHRASE;
if (!passphrase) { console.error("Set BACKUP_PASSPHRASE (the one used when the backup was made)."); process.exit(2); }

const db = await openDatabase(process.env);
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
