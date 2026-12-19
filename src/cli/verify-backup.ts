import { readFileSync } from "node:fs";
import { verifyBackup } from "../ops/verify.js";

/**
 * Check a backup on your own computer: npm run backup:verify -- --file <path to .mbtbak>
 *
 * Read-only and offline. The file is decrypted and restored into a temporary in-memory database that is
 * thrown away at the end; no real database is opened, nothing is written to disk and nothing is sent
 * anywhere. The passphrase is asked for without showing it (or read from BACKUP_PASSPHRASE) and is
 * never printed.
 */
const args = process.argv.slice(2);
const at = args.indexOf("--file");
const file = at >= 0 ? args[at + 1] : undefined;
if (!file) {
  console.error("Usage: npm run backup:verify -- --file <path to the .mbtbak file>");
  process.exit(2);
}
// Deliberately no process.loadEnvFile(): a .env file could point at a real database.
if (process.env.DATABASE_URL) {
  console.error("DATABASE_URL is set in this window. This check never connects to a database; close the window, open a new one without it, and run the check again.");
  process.exit(2);
}

/** Read a line from the terminal without echoing it. */
async function askHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  process.stdout.write(prompt);
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8").split(/\r?\n/)[0] ?? "";
  }
  return new Promise((resolve) => {
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (s: string) => {
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false); stdin.pause(); stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(value);
        }
        if (ch === "\u0003") { process.stdout.write("\n"); process.exit(130); } // Ctrl+C
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

let bytes: Buffer;
try { bytes = readFileSync(file); } catch { console.error(`Cannot read ${file}.`); process.exit(2); }
const passphrase = process.env.BACKUP_PASSPHRASE || (await askHidden("Backup passphrase (not shown): "));
console.log("Checking on this computer only. Nothing is sent anywhere and nothing is saved.\n");
const r = await verifyBackup(bytes, passphrase);
for (const c of r.checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}: ${c.detail}`);
if (Object.keys(r.rows).length) {
  console.log(`\nRecords: ${Object.entries(r.rows).map(([t, n]) => `${t} ${n}`).join(", ")}`);
  console.log("Not in backups by design: sign-in sessions, recovery codes, one-time links, rate-limit counters, webhook ids.");
}
console.log(r.ok ? "\nResult: this backup can be restored." : "\nResult: this backup did NOT pass. Keep the file, and do not rely on it until the failure above is explained.");
process.exitCode = r.ok ? 0 : 1;
