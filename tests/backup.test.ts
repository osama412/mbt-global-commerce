import { describe, expect, it } from "vitest";
import { AuditLog } from "../src/core/audit.js";
import { postgresRepositories } from "../src/db/postgres.js";
import { seedDemoOrders, seedDemoStore } from "../src/db/seed.js";
import { BACKUP_TABLES, backupPassphraseProblem, createBackup, readBackup, restoreBackup } from "../src/ops/backup.js";
import { productionConfigProblems } from "../src/runtime.js";
import { freshPostgres } from "./helpers.js";
import { makeApp } from "./api-fixture.js";

const PASS = "tixpe7-Vurqaw-gekbyt-backup";

describe("encrypted backups", () => {
  it("round-trip every business table exactly, and leave out sessions and one-time links", async () => {
    const db = await freshPostgres();
    const repos = postgresRepositories(db);
    await seedDemoStore(repos.commerce);
    await seedDemoOrders(repos.commerce);
    const audit = new AuditLog(repos.audit);
    await audit.record("owner", "test.event", "x", { n: 1 });
    await repos.ops.setStop({ active: true, reason: "drill", changedBy: "owner", changedAt: "2026-12-14T10:00:00.000Z" });
    const before = Object.fromEntries(await Promise.all(BACKUP_TABLES.map(async (t) => [t, (await db.query(`SELECT count(*)::int AS n FROM ${t}`))[0]!.n])));

    const file = await createBackup(db, PASS, new Date("2026-12-14T03:00:00Z"));
    expect(file.filename).toBe("mbt-backup-2026-12-14-03-00.mbtbak");
    expect(file.bytes.subarray(0, 8).toString()).toBe("MBTBAK1\n");
    expect(file.bytes.toString("latin1")).not.toMatch(/DEMO-1001|test\.event|owner@test/); // encrypted, not just compressed
    expect(file.rows).toEqual(before);

    // Damage the data, then restore.
    await db.exec("DELETE FROM order_lines; DELETE FROM orders; UPDATE ops_flags SET active = false");
    const restored = await restoreBackup(db, file.bytes, PASS);
    expect(restored).toEqual(before);
    for (const t of BACKUP_TABLES) expect((await db.query(`SELECT count(*)::int AS n FROM ${t}`))[0]!.n, t).toBe(before[t]);
    expect((await repos.ops.getStop()).active).toBe(true);
    expect(await audit.verify()).toBe(true); // the tamper-evident chain survives
    // Sequences moved past restored rows: new rows still insert.
    await audit.record("owner", "after.restore", "x", {});
    await repos.ops.claimJob("j", "s", "2026-12-14T04:00:00.000Z");
    expect(BACKUP_TABLES).not.toContain("sessions");
    expect(BACKUP_TABLES).not.toContain("auth_tokens");
    await db.close();
  });

  it("refuse a wrong passphrase, a damaged file and a different schema; nothing changes on failure", async () => {
    const db = await freshPostgres();
    const file = await createBackup(db, PASS);
    expect(() => readBackup(file.bytes, "wrong-passphrase-entirely")).toThrow(/Wrong passphrase/);
    const damaged = Buffer.from(file.bytes); damaged.writeUInt8(damaged.readUInt8(damaged.length - 1) ^ 1, damaged.length - 1);
    expect(() => readBackup(damaged, PASS)).toThrow(/damaged/);
    await db.exec("DELETE FROM schema_migrations WHERE version = '004'");
    await expect(restoreBackup(db, file.bytes, PASS)).rejects.toThrow(/Schema mismatch/);
    expect((await db.query("SELECT count(*)::int AS n FROM users"))[0]!.n).toBeGreaterThan(0);
    await db.close();
  });

  it("need a strong passphrase", async () => {
    expect(backupPassphraseProblem(PASS)).toBeNull();
    expect(backupPassphraseProblem("short")).toMatch(/20/);
    expect(productionConfigProblems({ NODE_ENV: "production", BACKUP_PASSPHRASE: "short" }).join("\n")).toMatch(/BACKUP_PASSPHRASE/);
    await expect(createBackup(await freshPostgres(), "")).rejects.toThrow(/not set/);
  });
});

describe("backup download", () => {
  it("is owner-only, needs a recent password check, and is audited", async () => {
    let now = new Date("2026-12-14T10:00:00Z");
    const f = await makeApp({ now: () => now });
    const fake = { filename: "mbt-backup-x.mbtbak", bytes: Buffer.from("MBTBAK1\nciphertext"), rows: { users: 3 }, createdAt: now.toISOString(), app: { commit: null, schema: "005_account_security" } };
    const g = await makeApp({ now: () => now, backup: { create: async () => fake, emailed: false } });
    expect((await f.call("POST", "/api/backups/download", "owner")).status).toBe(409); // not configured
    expect((await g.call("POST", "/api/backups/download", "manager")).status).toBe(403);
    const ok = await g.call("POST", "/api/backups/download", "owner");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-disposition")).toBe('attachment; filename="mbt-backup-x.mbtbak"');
    expect(Buffer.from(await ok.arrayBuffer()).toString()).toBe("MBTBAK1\nciphertext");
    expect((await g.audit.list(5)).map((e) => e.action)).toContain("backup.downloaded");
    now = new Date(now.getTime() + 11 * 60_000);
    expect((await g.call("POST", "/api/backups/download", "owner")).status).toBe(401);
  });
});
