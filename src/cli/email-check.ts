/**
 * Checks the Resend configuration from inside the running environment, e.g. on Railway:
 *   railway ssh   then   npm run email:check:prod
 * Prints the key's length and last 4 characters (never the key) and Resend's verdict. Sends no email.
 */
import { emailStartupReport, mailerFromEnv } from "../notify/email.js";

try { process.loadEnvFile(); } catch { /* optional */ }
const mailer = mailerFromEnv(process.env);
if (mailer.kind !== "resend") {
  console.log("Email: RESEND_API_KEY is not set in this environment, so no email can be sent.");
  process.exit(1);
}
const lines = await emailStartupReport(mailer);
for (const l of lines) console.log(l);
process.exit(lines.some((l) => l.includes("accepts this key")) ? 0 : 1);
