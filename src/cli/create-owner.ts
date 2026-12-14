import { parseArgs } from "node:util";
import { generatePassword } from "../auth/passwords.js";
import { buildRuntime, migrate, openDatabase } from "../runtime.js";

/**
 * Bootstrap the first owner account. The password comes from OWNER_PASSWORD if set,
 * otherwise a strong random one is generated and printed once. Change it after first sign-in.
 */
try { process.loadEnvFile(); } catch { /* optional */ }
const { values } = parseArgs({ options: { email: { type: "string" }, name: { type: "string" } } });
if (!values.email || !values.name) {
  console.error('Usage: npm run user:create-owner -- --email you@example.com --name "Your Name"');
  process.exit(1);
}
const db = await openDatabase(process.env);
try {
  await migrate(db);
  const rt = buildRuntime(db, process.env);
  const password = process.env.OWNER_PASSWORD || generatePassword();
  const user = await rt.auth.bootstrapOwner({ email: values.email, displayName: values.name, password });
  console.log(`Owner created: ${user.email}`);
  if (!process.env.OWNER_PASSWORD) console.log(`Temporary password (shown once, change it after signing in): ${password}`);
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await db.close();
}
