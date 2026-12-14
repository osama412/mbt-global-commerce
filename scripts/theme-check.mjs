// Runs Shopify Theme Check against the storefront theme. Exits non-zero on errors.
import path from "node:path";
import { check } from "@shopify/theme-check-node";

const root = path.resolve("apps/storefront-theme");
const offenses = await check(root);
const sev = ["error", "warning", "info"];
for (const o of offenses) {
  console.log(`${sev[o.severity] ?? o.severity}\t${o.check}\t${path.relative(root, o.uri.replace("file://", ""))}:${(o.start?.line ?? 0) + 1}\t${o.message}`);
}
const errors = offenses.filter((o) => o.severity === 0).length;
console.log(`\nTheme Check: ${errors} errors, ${offenses.length - errors} warnings/info`);
process.exit(errors ? 1 : 0);
