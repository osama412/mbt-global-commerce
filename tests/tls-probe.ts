// Test helper for tests/db-tls.test.ts: connect with the given TLS settings and print the outcome as JSON.
// Run in a child process so Node's default certificate store applies (as on the owner's computer).
import { postgresDb } from "../src/db/sql.js";
import { planDatabaseTls } from "../src/db/tls.js";

const [url, envJson] = process.argv.slice(2);
const p = planDatabaseTls(url!, JSON.parse(envJson!) as NodeJS.ProcessEnv, { requireTlsForRemote: true });
const db = postgresDb(p.url, { max: 1, ssl: p.ssl });
try {
  const [r] = await db.query<{ ssl: boolean }>("SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()");
  console.log(JSON.stringify({ connected: true, ssl: r!.ssl }));
} catch (e) {
  console.log(JSON.stringify({ connected: false, error: (e as Error).message }));
} finally {
  await db.close();
}
