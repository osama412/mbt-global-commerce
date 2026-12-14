import { migrate, openDatabase } from "../runtime.js";

try { process.loadEnvFile(); } catch { /* optional */ }
const db = await openDatabase(process.env);
try {
  const applied = await migrate(db);
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date.");
} finally {
  await db.close();
}
