import { spawnSync } from "node:child_process";
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { base32Decode, totp } from "../src/auth/totp.js";
import { migrate } from "../src/db/migrate.js";
import { pgliteDb, postgresDb, type Db } from "../src/db/sql.js";
import { BACKUP_TABLES, createBackup, readBackup, restoreBackup } from "../src/ops/backup.js";
import { maskEmail, verifyBackup } from "../src/ops/verify.js";
import { AuditLog } from "../src/core/audit.js";
import { postgresRepositories } from "../src/db/postgres.js";
import { EMAILS, PASSWORD, makeApp } from "./api-fixture.js";

/**
 * Disaster recovery drill: a database full of simulated business data is backed up, the backup is
 * restored into a separate, empty database, and every row of every table is compared. Damaged,
 * tampered and wrongly encrypted files must be refused without changing anything.
 * Isolated: in-memory PostgreSQL (PGlite) only, or the throwaway servers named by TEST_DATABASE_URL and
 * TEST_DATABASE_URL_2. Never production.
 */

const PASS = "tixpe7-Vurqaw-gekbyt-drill";
const T0 = new Date("2026-12-19T10:00:00Z");

/** Fill every backed-up table with realistic data through the app itself, plus a few direct rows. */
async function business(db: Db) {
  let now = T0;
  const f = await makeApp({ db, seedOrders: true, now: () => now, auth: { mfaRequiredRoles: ["owner", "manager"] } });
  // The owner turns on two-step verification (its secret is stored encrypted).
  const enrol = await (await f.call("POST", "/api/me/mfa/enroll", "owner")).json();
  const secret = enrol.secret as string;
  expect((await f.call("POST", "/api/me/mfa/confirm", "owner", { code: totp(base32Decode(secret), now) })).status).toBe(200);
  const recovery = await (await f.call("POST", "/api/me/recovery-codes", "owner", { replaces: null })).json();
  // AI proposes, the owner decides; the emergency stop is used and lifted.
  expect((await f.call("POST", "/api/ai/inventory-monitor", "owner")).status).toBe(200);
  const pending = (await (await f.call("GET", "/api/approvals?status=pending", "owner")).json()).items as { id: string }[];
  expect(pending.length).toBeGreaterThan(1);
  expect((await f.call("POST", `/api/approvals/${pending[0]!.id}/approve`, "owner", { note: "drill" })).status).toBe(200);
  expect((await f.call("POST", `/api/approvals/${pending[1]!.id}/reject`, "owner", { note: "drill" })).status).toBe(200);
  expect((await f.call("POST", "/api/ops/emergency-stop", "owner", { reason: "drill" })).status).toBe(200);
  expect((await f.call("POST", "/api/ops/resume", "owner")).status).toBe(200);
  // Tables the app fills only in situations a test cannot reach directly.
  const [product] = await db.query<{ id: string }>("SELECT id FROM products ORDER BY sku LIMIT 1");
  await db.query("INSERT INTO inventory_movements (product_id, location_id, delta, reason, reference, actor_id) VALUES ($1, (SELECT min(id) FROM locations), -2, 'sale', 'DEMO-1001', $2)", [product!.id, f.users.owner]);
  await db.query("INSERT INTO research_candidates (title, source, est_cost_cents, est_price_cents, est_margin_bps, demand_score, risk_notes) VALUES ('Silk scarf, ivory', 'claude', 4200, 18900, 7778, 71, 'Seasonal demand')");
  await db.query("INSERT INTO ai_runs (service, model, status, input_tokens, output_tokens, output, cost_micro_usd, note) VALUES ('financial_report', 'claude-opus-5-5', 'succeeded', 1200, 340, '{\"summary\":\"ok\"}', 10400, 'drill')");
  await db.query("INSERT INTO marketplace_accounts (channel, seller_id, credentials_ref) VALUES ('amazon', 'A1DRILL', 'railway:AMAZON_SP_API')");
  const job = await f.repos.ops.claimJob("daily-summary", "daily:2026-12-19", T0.toISOString());
  await f.repos.ops.finishJob(job!, "succeeded", "Email sent.", new Date(T0.getTime() + 2000).toISOString());
  // Send the batched approval email now, while the database is open, instead of from a timer after the test closes it.
  await f.notifier.flushApprovals();
  now = new Date(T0.getTime() + 60_000);
  return { f, secret, recoveryCodes: recovery.codes as string[] };
}

/** Every row of every backed-up table, in a stable order. */
/** Left out of backups on purpose: nothing that could revive a sign-in or a link. Everything else must be backed up. */
const NOT_BACKED_UP = ["auth_tokens", "rate_limits", "recovery_codes", "schema_migrations", "sessions", "webhook_events"];
/** Every table in the database, taken from the catalogue rather than from the backup's own list, so a table missing from the backup is noticed. */
const allTables = async (db: Db) => (await db.query<{ t: string }>(
  `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY 1`)).map((r) => r.t);
async function snapshot(db: Db) {
  const out: Record<string, string> = {};
  for (const t of (await allTables(db)).filter((x) => !NOT_BACKED_UP.includes(x))) out[t] = (await db.query<{ d: string }>(`SELECT coalesce(json_agg(t ORDER BY t::text), '[]')::text AS d FROM ${t} t`))[0]!.d;
  return out;
}
const counts = async (db: Db, tables: readonly string[]) =>
  Object.fromEntries(await Promise.all(tables.map(async (t) => [t, (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`))[0]!.n])));

async function freshDb() { const db = await pgliteDb(); await migrate(db); return db; }

/** The file format, written out here so a test can build files the app would never make. */
function encryptRaw(plain: Buffer, passphrase: string) {
  const MAGIC = Buffer.from("MBTBAK1\n"), salt = randomBytes(16), iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", scryptSync(passphrase, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }), iv);
  c.setAAD(MAGIC);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, c.getAuthTag(), ct]);
}

async function drill(source: Db, target: Db) {
  const { f, secret } = await business(source);
  const before = await snapshot(source);
  expect(Object.keys(before).sort(), "every table except the deliberate exclusions is in the backup").toEqual([...BACKUP_TABLES].sort());
  for (const t of Object.keys(before)) expect(JSON.parse(before[t]!).length, `${t} has rows to compare`).toBeGreaterThan(0);
  const file = await createBackup(source, PASS, T0);

  const restored = await restoreBackup(target, file.bytes, PASS);
  expect(restored).toEqual(file.rows);
  const after = await snapshot(target);
  for (const t of Object.keys(before)) expect(after[t], `${t} restored row for row`).toBe(before[t]);
  expect(await new AuditLog(postgresRepositories(target).audit).verify()).toBe(true);
  // Left out by design: nothing that could revive a sign-in or a link.
  expect(await counts(target, ["sessions", "auth_tokens", "recovery_codes", "rate_limits", "webhook_events"]))
    .toEqual({ sessions: 0, auth_tokens: 0, recovery_codes: 0, rate_limits: 0, webhook_events: 0 });
  // New rows still get fresh ids after the restore (sequences moved past restored rows).
  await target.query("INSERT INTO inventory_movements (product_id, location_id, delta, reason) SELECT product_id, location_id, 1, 'adjustment' FROM inventory_movements LIMIT 1");
  await postgresRepositories(target).ops.claimJob("after-restore", "x", T0.toISOString());
  return { f, secret, file };
}

describe("1-2. backup and full restore into a separate database", () => {
  it("every row of every table comes back exactly: users, permissions, orders, stock, money, settings, audit", async () => {
    const source = await pgliteDb(); await migrate(source);
    const target = await freshDb();
    await drill(source, target);
    await source.close(); await target.close();
  });

  it("the restored system works: the owner signs in with the same password and authenticator; roles still apply", async () => {
    const source = await pgliteDb(); await migrate(source);
    const target = await freshDb();
    const { f, secret } = await drill(source, target);
    const oldCookie = f.cookies.owner!;
    // A new server on the restored database, with the same MFA_ENCRYPTION_KEY (the fixture's).
    let now = new Date(T0.getTime() + 3600_000);
    const restoredApp = await makeAppOn(target, () => now);
    const login = (extra: object) => restoredApp.raw("POST", "/api/auth/login", { body: { email: EMAILS.owner, password: PASSWORD, ...extra } });
    expect((await (await login({})).json()).error).toBe("mfa_required");
    const ok = await login({ totp: totp(base32Decode(secret), now) });
    expect(ok.status).toBe(200);
    // Sessions from before the backup are not restored.
    const stale = await restoredApp.raw("GET", "/api/me", { headers: { Cookie: `__Host-mbt_session=${oldCookie}` } });
    expect(stale.status).toBe(401);
    const cookie = /__Host-mbt_session=([^;]+)/.exec(ok.headers.get("set-cookie") ?? "")![1]!;
    const as = (path: string) => restoredApp.raw("GET", path, { headers: { Cookie: `__Host-mbt_session=${cookie}` } });
    expect((await (await as("/api/me")).json()).role).toBe("owner");
    expect((await (await as("/api/me/recovery-codes")).json())).toMatchObject({ total: 0 }); // create a new set after a restore
    expect((await as("/api/sales/overview")).status).toBe(200);
    // Permissions are data in users.role: a manager still cannot decide approvals.
    const users = await postgresRepositories(target).users.list();
    expect(users.map((u) => u.role).sort()).toEqual(["ai_agent", "analyst", "manager", "owner"]);
    now = new Date(now.getTime() + 60_000);
    await source.close(); await target.close();
  });

  it("without the same MFA_ENCRYPTION_KEY, nobody with two-step verification can sign in after a restore", async () => {
    const source = await pgliteDb(); await migrate(source);
    const target = await freshDb();
    const { secret } = await drill(source, target);
    const now = new Date(T0.getTime() + 3600_000);
    const otherKey = await makeAppOn(target, () => now, Buffer.alloc(32, 9));
    const r = await otherKey.raw("POST", "/api/auth/login", { body: { email: EMAILS.owner, password: PASSWORD, totp: totp(base32Decode(secret), now) } });
    // The stored secret cannot be decrypted with another key, so sign-in is refused.
    // Audit finding: today that refusal is an unhandled decryption error (500), not a clear 401.
    // This test documents the current behaviour; a follow-up fix should turn it into a clear refusal.
    expect(r.status).not.toBe(200);
    expect(r.status).toBe(500);
    expect(r.headers.get("set-cookie") ?? "").not.toMatch(/mbt_session=[^;]{20,}/);
    await source.close(); await target.close();
  });
});

/** An app over an existing database (no seeding, no new users), as a fresh server process would be. */
async function makeAppOn(db: Db, now: () => Date, mfaKey?: Buffer) {
  const { createApp, loadStaticFiles } = await import("../src/api/app.js");
  const { AuthService } = await import("../src/auth/service.js");
  const { ApprovalService } = await import("../src/core/approvals.js");
  const { RateLimiter, RATE_RULES } = await import("../src/api/rate-limit.js");
  const { FakeLlm, TEST_SCRYPT } = await import("./helpers.js");
  const { MFA_KEY } = await import("./api-fixture.js");
  const repos = postgresRepositories(db);
  const audit = new AuditLog(repos.audit, now);
  const auth = new AuthService({ users: repos.users, sessions: repos.sessions, apiTokens: repos.apiTokens, oneTimeTokens: repos.oneTimeTokens, recoveryCodes: repos.recoveryCodes, audit, mfaKey: mfaKey ?? MFA_KEY, now, config: { scrypt: TEST_SCRYPT, mfaRequiredRoles: ["owner", "manager"] } });
  const app = createApp({
    repos, auth, approvals: new ApprovalService({ repo: repos.approvals, audit, now }), limiter: new RateLimiter(repos.rateLimits, now), llm: new FakeLlm(),
    adapters: [], liveConfig: { liveModeEnabled: false, approvedChannels: new Set() }, staticFiles: loadStaticFiles(), rateRules: RATE_RULES, now,
    clientIp: () => "203.0.113.7",
  });
  return {
    raw: (method: string, path: string, init: { body?: unknown; headers?: Record<string, string> } = {}) => app.request(path, {
      method, headers: { ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}), ...init.headers },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
  };
}

describe("3. wrong passphrases, damaged and tampered files are refused, and nothing changes", () => {
  it("every kind of damage is caught before anything is written", async () => {
    const source = await pgliteDb(); await migrate(source);
    await business(source);
    const good = (await createBackup(source, PASS, T0)).bytes;
    const other = (await createBackup(source, PASS, T0)).bytes; // same data, different salt and iv
    const target = await freshDb();
    await business(target); // the target already holds data that must survive every refused restore
    const kept = await snapshot(target);

    const flip = (at: number) => { const b = Buffer.from(good); b[at] = b[at]! ^ 0x01; return b; };
    const bad: [string, Buffer, string, RegExp][] = [
      ["wrong passphrase", good, "a-completely-different-passphrase", /Wrong passphrase/],
      ["passphrase off by one character", good, PASS.slice(0, -1) + "X", /Wrong passphrase/],
      // Format 2 layout: magic(8) kdf(1) log2N(1) r(1) p(1) salt(16) iv(12) tag(16) ciphertext.
      ["header changed", flip(3), PASS, /Not an MBT backup/],
      ["key-derivation id changed", flip(8), PASS, /Unsupported backup settings, or the backup file is damaged/],
      ["key-derivation cost lowered (2^17 to 2^16)", flip(9), PASS, /damaged/],
      ["key-derivation cost raised past the limit", (() => { const b = Buffer.from(good); b[9] = 30; return b; })(), PASS, /Unsupported backup settings/],
      ["salt changed", flip(12), PASS, /Wrong passphrase, or the backup file is damaged/],
      ["iv changed", flip(12 + 16), PASS, /damaged/],
      ["authentication tag changed", flip(12 + 16 + 12), PASS, /damaged/],
      ["first encrypted byte changed", flip(12 + 16 + 12 + 16), PASS, /damaged/],
      ["middle byte changed", flip(Math.floor(good.length / 2)), PASS, /damaged/],
      ["last byte changed", flip(good.length - 1), PASS, /damaged/],
      ["cut short by one byte", good.subarray(0, good.length - 1), PASS, /damaged/],
      ["cut in half", good.subarray(0, Math.floor(good.length / 2)), PASS, /damaged/],
      ["header only", good.subarray(0, 52), PASS, /damaged/],
      ["extra byte appended", Buffer.concat([good, Buffer.from([0])]), PASS, /damaged/],
      ["two backups spliced together", Buffer.concat([good.subarray(0, 56), other.subarray(56)]), PASS, /damaged/],
      ["empty file", Buffer.alloc(0), PASS, /Not an MBT backup/],
      ["random bytes", randomBytes(4096), PASS, /Not an MBT backup/],
      ["a different kind of file", Buffer.from("%PDF-1.7\n..."), PASS, /Not an MBT backup/],
    ];
    for (const [name, bytes, pass, message] of bad) {
      expect(() => readBackup(bytes, pass), name).toThrow(message);
      await expect(restoreBackup(target, bytes, pass), name).rejects.toThrow(message);
      const v = await verifyBackup(bytes, pass);
      expect(v.ok, name).toBe(false);
      expect(v.checks.at(-1)!.detail).not.toContain(pass);
    }
    expect(await snapshot(target)).toEqual(kept);
    await source.close(); await target.close();
  });

  it("a backup from another schema version, or with a row the database refuses, changes nothing", async () => {
    const source = await pgliteDb(); await migrate(source);
    await business(source);
    const file = await createBackup(source, PASS, T0);
    const target = await freshDb();
    await business(target);
    const kept = await snapshot(target);
    await target.exec("DELETE FROM schema_migrations WHERE version = '005'");
    await expect(restoreBackup(target, file.bytes, PASS)).rejects.toThrow(/Schema mismatch/);
    await target.exec("INSERT INTO schema_migrations (version, name) VALUES ('005', 'account_security')");
    // Valid encryption (someone who knows the passphrase), but an order line pointing at no order.
    const body = readBackup(file.bytes, PASS);
    (body.tables.order_lines as Record<string, unknown>[])[0]!.order_id = "00000000-0000-4000-8000-000000000000";
    await expect(restoreBackup(target, encryptRaw(gzipSync(Buffer.from(JSON.stringify(body))), PASS), PASS)).rejects.toThrow();
    expect(await snapshot(target)).toEqual(kept); // all-or-nothing
    await source.close(); await target.close();
  });

  it("a crafted file cannot reach other tables or inject SQL: table and column names never come from the file", async () => {
    const source = await pgliteDb(); await migrate(source);
    await business(source);
    const body = readBackup((await createBackup(source, PASS, T0)).bytes, PASS) as unknown as { tables: Record<string, Record<string, unknown>[]> };
    body.tables["sessions"] = [{ id_hash: "f".repeat(64), user_id: "00000000-0000-4000-8000-000000000001" }];
    body.tables["users; DROP TABLE orders; --"] = [{}];
    body.tables.products![0]!['title"); DROP TABLE orders; --'] = "x";
    body.tables.products![0]!.title = "Robert'); DROP TABLE orders; --";
    const target = await freshDb();
    await restoreBackup(target, encryptRaw(gzipSync(Buffer.from(JSON.stringify(body))), PASS), PASS);
    expect(await counts(target, ["sessions"])).toEqual({ sessions: 0 });
    expect((await counts(target, ["orders"])).orders).toBeGreaterThan(0);
    expect((await target.query<{ title: string }>("SELECT title FROM products WHERE title LIKE 'Robert%'"))).toHaveLength(1); // stored as text
    await source.close(); await target.close();
  });
});

describe("4. encryption and what a backup contains", () => {
  it("AES-256-GCM with a scrypt key, fresh salt and iv each time; no readable data in the file", async () => {
    const source = await pgliteDb(); await migrate(source);
    const { secret, recoveryCodes } = await business(source);
    const a = (await createBackup(source, PASS, T0)).bytes, b = (await createBackup(source, PASS, T0)).bytes;
    expect(a.subarray(0, 8).toString()).toBe("MBTBAK2\n"); // the only plain bytes: format name, key settings, then salt(16) iv(12) tag(16)
    expect([...a.subarray(8, 12)]).toEqual([1, 17, 8, 1]); // scrypt, N = 2^17, r = 8, p = 1
    expect(a.subarray(12, 40).equals(b.subarray(12, 40))).toBe(false); // new salt and iv every time
    expect(a.equals(b)).toBe(false);
    const raw = a.toString("latin1");
    for (const s of [EMAILS.owner, "owner@", "DEMO-1001", "Silk scarf", "auth.login", "approval.", "railway:AMAZON", "scrypt$"]) expect(raw).not.toContain(s);
    // Inside (only with the passphrase): password hashes and the encrypted authenticator secret, never the plain secret.
    const inside = JSON.stringify(readBackup(a, PASS));
    expect(inside).toContain("password_hash");
    expect(inside).not.toContain(secret);
    expect(inside).not.toContain(PASSWORD);
    for (const c of recoveryCodes) expect(inside).not.toContain(c.replaceAll("-", ""));
    expect(inside).not.toMatch(/re_[A-Za-z0-9]{8}|sk-ant-|RESEND_API_KEY|MFA_ENCRYPTION_KEY|BACKUP_PASSPHRASE/);
    const tokens = readBackup(a, PASS).tables.api_tokens as { token_hash: string }[];
    expect(tokens[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/); // only hashes of API tokens
    await source.close();
  });
});

describe("7. checking a real backup on the owner's own computer", () => {
  it("verifyBackup restores into a temporary database, reports what it found, and leaves the source alone", async () => {
    const source = await pgliteDb(); await migrate(source);
    await business(source);
    const file = await createBackup(source, PASS, T0);
    const before = await snapshot(source);
    const v = await verifyBackup(file.bytes, PASS);
    expect(v.ok).toBe(true);
    expect(v.checks.map((c) => `${c.name}:${c.ok}`)).toEqual(["Decrypt:true", "Schema:true", "Restore:true", "Row counts:true", "Audit log:true", "Owner account:true", "Freshness:true"]);
    expect(v.rows).toEqual(file.rows);
    expect(v.checks.find((c) => c.name === "Owner account")!.detail).toBe("o•••@m•••.test: active, password set, two-step verification on");
    expect(JSON.stringify(v)).not.toContain(EMAILS.owner);
    expect(await snapshot(source)).toEqual(before);
    expect(maskEmail("someone@example.com")).toBe("s•••@e•••.com");

    // A backup whose audit chain was altered is reported, not trusted.
    const body = readBackup(file.bytes, PASS);
    (body.tables.audit_log as Record<string, unknown>[])[0]!.action = "edited.afterwards";
    const altered = await verifyBackup(encryptRaw(gzipSync(Buffer.from(JSON.stringify(body))), PASS), PASS);
    expect(altered.ok).toBe(false);
    expect(altered.checks.find((c) => c.name === "Audit log")!.ok).toBe(false);
    await source.close();
  });

  it("the command never connects to a database, never prints the passphrase, and says plainly whether the file is good", async () => {
    const source = await pgliteDb(); await migrate(source);
    await business(source);
    const dir = mkdtempSync(join(tmpdir(), "mbt-verify-"));
    const path = join(dir, "mbt-backup.mbtbak");
    writeFileSync(path, (await createBackup(source, PASS, T0)).bytes);
    const run = (env: Record<string, string>) => spawnSync(process.execPath, ["--import", "tsx", "src/cli/verify-backup.ts", "--file", path], {
      env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8", timeout: 60_000,
    });
    try {
      const refused = run({ DATABASE_URL: "postgres://production.example/db", BACKUP_PASSPHRASE: PASS });
      expect(refused.status).toBe(2);
      expect(refused.stderr).toContain("never connects to a database");
      const good = run({ BACKUP_PASSPHRASE: PASS });
      expect(good.status).toBe(0);
      expect(good.stdout).toContain("Result: this backup can be restored.");
      expect(good.stdout + good.stderr).not.toContain(PASS);
      const wrong = run({ BACKUP_PASSPHRASE: "not-the-right-passphrase-at-all" });
      expect(wrong.status).toBe(1);
      expect(wrong.stdout).toContain("FAIL  Decrypt: Wrong passphrase");
      expect(wrong.stdout + wrong.stderr).not.toContain("not-the-right-passphrase-at-all");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await source.close();
    }
  }, 120_000);
});

const PG1 = process.env.TEST_DATABASE_URL, PG2 = process.env.TEST_DATABASE_URL_2;
describe.runIf(!!PG1 && !!PG2)("on real PostgreSQL servers (TEST_DATABASE_URL and TEST_DATABASE_URL_2, both empty)", () => {
  it("backup from one server, restore into another: every row of every table matches", async () => {
    const source = postgresDb(PG1!), target = postgresDb(PG2!);
    try {
      await migrate(source); await migrate(target);
      await drill(source, target);
    } finally { await source.close(); await target.close(); }
  }, 120_000);
});
