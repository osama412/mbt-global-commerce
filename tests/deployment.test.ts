import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { productionConfigProblems } from "../src/runtime.js";

const GOOD = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://u:p@postgres.railway.internal:5432/railway",
  MFA_ENCRYPTION_KEY: "ab".repeat(32),
  PUBLIC_ORIGIN: "https://mbt-admin.up.railway.app",
};

describe("production configuration", () => {
  it("accepts a complete Railway configuration", () => {
    expect(productionConfigProblems(GOOD)).toEqual([]);
    expect(productionConfigProblems({ ...GOOD, RESEND_API_KEY: "re_x", EMAIL_FROM: "MBT <alerts@mail.example.com>", AI_MONTHLY_BUDGET_CENTS: "2000" })).toEqual([]);
  });

  it("names each missing or unsafe setting without printing values", () => {
    const p = productionConfigProblems({ NODE_ENV: "production", MFA_ENCRYPTION_KEY: "tooshort-secret-value", PUBLIC_ORIGIN: "http://insecure.example.com/", COOKIE_SECURE: "false", RESEND_API_KEY: "re_x", MARKETPLACE_LIVE_MODE: "true", AI_DAILY_BUDGET_CENTS: "3.50" });
    expect(p.join("\n")).toMatch(/DATABASE_URL[\s\S]*MFA_ENCRYPTION_KEY[\s\S]*PUBLIC_ORIGIN[\s\S]*COOKIE_SECURE[\s\S]*EMAIL_FROM[\s\S]*MARKETPLACE_LIVE_MODE[\s\S]*AI_DAILY_BUDGET_CENTS/);
    expect(p.join("\n")).not.toContain("tooshort-secret-value");
  });

  it("checks the owner-setup variables", () => {
    expect(productionConfigProblems({ ...GOOD, OWNER_SETUP_TOKEN: "tixpe7-Vurqaw-gekbyt", OWNER_EMAIL: "owner@example.com" })).toEqual([]);
    const p = productionConfigProblems({ ...GOOD, OWNER_SETUP_TOKEN: "password", OWNER_EMAIL: "not-an-email" }).join("\n");
    expect(p).toMatch(/OWNER_SETUP_TOKEN[\s\S]*OWNER_EMAIL/);
    expect(p).not.toContain("password\n");
    expect(productionConfigProblems({ ...GOOD, MFA_ENCRYPTION_KEY: "tixpe7-Vurqaw-gekbyt-Mofsu2-hagnyc-dyrXuz" })).toEqual([]);
  });

  it("development is never blocked", () => {
    expect(productionConfigProblems({})).toEqual([]);
  });
});

describe("Railway configuration", () => {
  const cfg = JSON.parse(readFileSync("railway.json", "utf8"));
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));

  it("builds compiled JavaScript, migrates before each deploy, and health-checks the database", () => {
    expect(cfg.build.buildCommand).toBe("npm run build");
    expect(cfg.deploy.startCommand).toBe("npm start");
    expect(pkg.scripts.start).toBe("node dist/api/server.js");
    expect(cfg.deploy.preDeployCommand).toEqual(["npm run db:migrate:prod"]);
    expect(pkg.scripts["db:migrate:prod"]).toBe("node dist/cli/migrate.js");
    expect(cfg.deploy.healthcheckPath).toBe("/health");
  });

  it("runs a single instance, because the AI spending reservation is held in memory", () => {
    expect(cfg.deploy.numReplicas).toBe(1);
  });

  it("contains no secrets or environment values", () => {
    const raw = readFileSync("railway.json", "utf8");
    expect(raw).not.toMatch(/KEY|SECRET|TOKEN|PASSWORD|DATABASE_URL|sk-ant|re_|shpat_/i);
  });

  it("every environment variable the code reads is documented in .env.example", () => {
    const example = readFileSync(".env.example", "utf8");
    const files = readdirSync("src", { recursive: true }).filter((f) => String(f).endsWith(".ts")).map((f) => readFileSync(join("src", String(f)), "utf8"));
    const read = new Set(files.flatMap((src) => [...src.matchAll(/env\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]!)));
    // Local-only knobs for the CLI and development database.
    const devOnly = new Set(["AI_ENABLED", "PGLITE_DIR", "OWNER_PASSWORD"]);
    const missing = [...read].filter((k) => !devOnly.has(k) && !new RegExp(`^${k}=`, "m").test(example));
    expect(missing).toEqual([]);
    expect(read.size).toBeGreaterThan(25);
  });

  it(".env.example lists every setting the server reads, with no values for secrets", () => {
    const example = readFileSync(".env.example", "utf8");
    for (const k of ["DATABASE_URL", "MFA_ENCRYPTION_KEY", "PUBLIC_ORIGIN", "TRUST_PROXY", "RESEND_API_KEY", "EMAIL_FROM", "ALERT_EMAILS",
      "ANTHROPIC_API_KEY", "AI_MONTHLY_BUDGET_CENTS", "AI_DAILY_BUDGET_CENTS", "SHOPIFY_STORE_DOMAIN", "SHOPIFY_CLIENT_ID",
      "SHOPIFY_CLIENT_SECRET", "SHOPIFY_WEBHOOK_SECRET"]) {
      expect(example, k).toMatch(new RegExp(`^${k}=`, "m"));
    }
    for (const k of ["MFA_ENCRYPTION_KEY", "OWNER_SETUP_TOKEN", "BACKUP_PASSPHRASE", "RESEND_API_KEY", "ANTHROPIC_API_KEY", "SHOPIFY_CLIENT_SECRET", "SHOPIFY_ADMIN_ACCESS_TOKEN", "SHOPIFY_WEBHOOK_SECRET"]) {
      expect(example, k).toMatch(new RegExp(`^${k}=$`, "m"));
    }
  });
});
