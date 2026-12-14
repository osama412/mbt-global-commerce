import { seedDemoOrders, seedDemoStore } from "../db/seed.js";
import { buildRuntime, migrate, openDatabase } from "../runtime.js";

try { process.loadEnvFile(); } catch { /* optional */ }
if (process.env.NODE_ENV === "production") {
  console.error("Refusing to load demonstration data into a production database.");
  process.exit(1);
}
const db = await openDatabase(process.env);
try {
  await migrate(db);
  const rt = buildRuntime(db, process.env);
  await seedDemoStore(rt.repos.commerce);
  await seedDemoOrders(rt.repos.commerce);
  console.log(`Demo catalog and orders loaded (${(await rt.repos.commerce.listProducts()).length} products, ${(await rt.repos.commerce.listOrders()).length} orders).`);
} finally {
  await db.close();
}
