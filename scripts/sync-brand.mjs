// Copies brand tokens, components and fonts into the Shopify theme so the theme stays self-contained.
import { copyFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
const banner = "/* GENERATED from brand/ by scripts/sync-brand.mjs. Edit brand/*.css, then run `npm run sync:brand`. */\n";
const css = banner + ["fonts.css", "tokens.css", "components.css"].map((f) => readFileSync(`brand/${f}`, "utf8")).join("\n");
writeFileSync("apps/storefront-theme/assets/mbt-brand.css", css);
for (const f of readdirSync("brand/fonts").filter((f) => f.endsWith(".woff2"))) copyFileSync(`brand/fonts/${f}`, `apps/storefront-theme/assets/${f}`);
console.log("Synced brand -> apps/storefront-theme/assets/");
