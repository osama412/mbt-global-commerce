import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadMigrations, migrate } from "../src/db/migrate.js";
import { pgliteDb } from "../src/db/sql.js";
import { BACKUP_KDF, backupFormat, createBackup, readBackup, restoreBackup } from "../src/ops/backup.js";
import { verifyBackup } from "../src/ops/verify.js";

/**
 * F8: new backups derive their key with stronger scrypt settings (format 2, settings in an authenticated header),
 * and every backup made before the change (format 1) stays readable, restorable and verifiable.
 * `tests/fixtures/backup-format-v1.mbtbak` was made by the version running in production before this change
 * (two users, schema 001-005), with the passphrase below. It contains no real data.
 */
const V1_FILE = readFileSync("tests/fixtures/backup-format-v1.mbtbak");
const V1_PASS = "fixture-passphrase-v1-Kq7mZ";
const PASS = "tixpe7-Vurqaw-gekbyt-format";

describe("F8: backup key derivation and compatibility", () => {
  it("new backups use format 2 with scrypt N=2^17, r=8, p=1", async () => {
    expect(BACKUP_KDF).toEqual({ log2N: 17, r: 8, p: 1 });
    const db = await pgliteDb(); await migrate(db);
    const f = await createBackup(db, PASS);
    expect(backupFormat(f.bytes)).toEqual({ version: 2, kdf: "scrypt N=2^17 r=8 p=1" });
    expect(readBackup(f.bytes, PASS).migrations).toEqual(loadMigrations().map((m) => m.version));
    await db.close();
  });

  it("a backup made before the change (format 1) still decrypts, restores and verifies", async () => {
    expect(backupFormat(V1_FILE)).toEqual({ version: 1, kdf: "scrypt N=2^15 r=8 p=1" });
    const body = readBackup(V1_FILE, V1_PASS);
    expect(body.createdAt).toBe("2026-12-19T03:00:00.000Z");
    expect(body.tables["users"]).toHaveLength(2);

    // Restore into a database at the backup's own schema version, as the recovery guide says.
    const db = await pgliteDb();
    await migrate(db, loadMigrations().filter((m) => body.migrations.includes(m.version)));
    const restored = await restoreBackup(db, V1_FILE, V1_PASS);
    expect(restored["users"]).toBe(2);
    expect((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM users WHERE email = 'owner@fixture.test'"))[0]!.n).toBe(1);
    await db.close();

    const v = await verifyBackup(V1_FILE, V1_PASS);
    expect(v.ok).toBe(true);
    expect(v.checks[0]!.detail).toMatch(/format 1, key from scrypt N=2\^15/);
  });

  it("format 1 files still refuse a wrong passphrase and damage", () => {
    expect(() => readBackup(V1_FILE, "fixture-passphrase-v1-Kq7mX")).toThrow(/Wrong passphrase/);
    const b = Buffer.from(V1_FILE); b[b.length - 1] = b[b.length - 1]! ^ 1;
    expect(() => readBackup(b, V1_PASS)).toThrow(/damaged/);
  });

  it("a format 1 file cannot be passed off as format 2 (or the reverse) to change how the key is derived", async () => {
    const asV2 = Buffer.from(V1_FILE); asV2.write("MBTBAK2\n", 0);
    expect(() => readBackup(asV2, V1_PASS)).toThrow(/Unsupported backup settings|damaged/);
    const db = await pgliteDb(); await migrate(db);
    const v2 = Buffer.from((await createBackup(db, PASS)).bytes); v2.write("MBTBAK1\n", 0);
    expect(() => readBackup(v2, PASS)).toThrow(/damaged/);
    await db.close();
  });

  it("deriving the stronger key stays practical (well under 5 seconds here)", async () => {
    const db = await pgliteDb(); await migrate(db);
    const f = await createBackup(db, PASS);
    const t = performance.now();
    readBackup(f.bytes, PASS);
    expect(performance.now() - t).toBeLessThan(5000);
    await db.close();
  });
});
