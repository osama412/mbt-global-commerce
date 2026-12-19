import { describe, expect, it } from "vitest";
import { loadMigrations, migrate } from "../src/db/migrate.js";
import { pgliteDb } from "../src/db/sql.js";
import { codeCommit, createBackup, readBackup, restoreBackup } from "../src/ops/backup.js";
import { verifyBackup } from "../src/ops/verify.js";
import { Notifier } from "../src/notify/notifier.js";
import type { Mailer } from "../src/notify/email.js";
import { memoryRepositories } from "../src/db/memory.js";

/**
 * F7: every backup records the exact code commit and database schema that made it, so a restore can deploy the
 * matching code. Shown in the nightly email and by backup:verify; older backups without it still work.
 */
const PASS = "tixpe7-Vurqaw-gekbyt-version";
const SHA = "028b9b4df71f89583013784300630314f1e9b1b4";

describe("F7: code and schema version in every backup", () => {
  it("reads the commit Railway provides, and accepts only a well-formed commit id", () => {
    expect(codeCommit({ RAILWAY_GIT_COMMIT_SHA: SHA })).toBe(SHA);
    expect(codeCommit({ RAILWAY_GIT_COMMIT_SHA: SHA.toUpperCase() })).toBe(SHA);
    expect(codeCommit({ SOURCE_COMMIT: "028b9b4" })).toBe("028b9b4");
    expect(codeCommit({})).toBeNull();
    expect(codeCommit({ RAILWAY_GIT_COMMIT_SHA: "main; rm -rf /" })).toBeNull();
    expect(codeCommit({ RAILWAY_GIT_COMMIT_SHA: "abc" })).toBeNull();
  });

  it("the backup records the commit and the newest migration, inside the encrypted file", async () => {
    const db = await pgliteDb(); await migrate(db);
    const f = await createBackup(db, PASS, new Date("2026-12-20T03:00:00Z"), { commit: SHA });
    const last = loadMigrations().at(-1)!;
    expect(f.app).toEqual({ commit: SHA, schema: `${last.version}_${last.name}` });
    expect(readBackup(f.bytes, PASS).app).toEqual(f.app);
    expect(f.bytes.toString("latin1")).not.toContain(SHA); // encrypted like everything else
    // Restoring is unaffected.
    expect((await restoreBackup(db, f.bytes, PASS))["users"]).toBeGreaterThan(0);

    const v = await verifyBackup(f.bytes, PASS);
    // An empty test database has no owner, so only that check fails; every other check passes.
    expect(v.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["Owner account"]);
    expect(v.checks.find((c) => c.name === "Version")!.detail).toBe(`Made by code commit ${SHA} (schema ${f.app.schema}). To get that exact code: git checkout ${SHA}`);
    await db.close();
  });

  it("without a commit (local runs, older backups) the backup still works and says how to find the code", async () => {
    const db = await pgliteDb(); await migrate(db);
    const f = await createBackup(db, PASS);
    expect(f.app.commit).toBeNull();
    const v = await verifyBackup(f.bytes, PASS);
    // An empty test database has no owner, so only that check fails; every other check passes.
    expect(v.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["Owner account"]);
    expect(v.checks.find((c) => c.name === "Version")!.detail).toMatch(/not recorded\. Use the last commit whose db\/migrations folder ends at \d{3}/);
    await db.close();
  });

  it("the nightly email names the code version and schema (neither is secret)", async () => {
    const repos = memoryRepositories();
    await repos.users.create({ email: "owner@mbt.test", displayName: "Owner", role: "owner", passwordHash: null });
    const sent: { text: string }[] = [];
    const mailer = { kind: "resend", send: async (m: { text: string }) => { sent.push(m); return { status: "sent", id: "x" }; } } as unknown as Mailer;
    await new Notifier({ mailer, users: repos.users, publicOrigin: undefined }).backupReady({
      filename: "mbt-backup-2026-12-20-03-00.mbtbak", bytes: Buffer.alloc(2048), rows: { users: 2 }, app: { commit: SHA, schema: "005_account_security" },
    });
    expect(sent[0]!.text).toContain(`Made by code version ${SHA} with database schema 005_account_security.`);
  });
});
