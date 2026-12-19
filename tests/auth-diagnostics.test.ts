import { describe, expect, it } from "vitest";
import { base32Decode, totp } from "../src/auth/totp.js";
import { describeRefusal, maskEmail, ownerStatusReport, type SignInRefusal } from "../src/auth/diagnostics.js";
import { pgliteDb } from "../src/db/sql.js";
import { migrate } from "../src/db/migrate.js";
import { EMAILS, PASSWORD, makeApp } from "./api-fixture.js";

const T0 = new Date("2026-12-19T10:00:00Z");

async function app(db?: Awaited<ReturnType<typeof pgliteDb>>) {
  let now = T0;
  const refusals: SignInRefusal[] = [];
  const f = await makeApp({ now: () => now, ...(db ? { db } : {}), setup: { onSignInRefused: (r) => refusals.push(r) } });
  const at = (s: number) => { now = new Date(T0.getTime() + s * 1000); return now; };
  const login = async (email: string, password: string, code?: string) => {
    const r = await f.raw("POST", "/api/auth/login", { body: { email, password, ...(code ? { totp: code } : {}) } });
    return { status: r.status, body: await r.json() as { error?: string; message?: string } };
  };
  return { f, at, login, refusals, last: () => describeRefusal(refusals.at(-1)!) };
}

describe("sign-in diagnostics (private server log)", () => {
  it("masks emails so a different address is visible without revealing it", () => {
    expect(maskEmail("muhammad.owner@gmail.com")).toBe("m•••@g•••.com");
    expect(maskEmail(" Owner@MBT.test ")).toBe("O•••@M•••.test");
    expect(maskEmail("nodomain")).toBe("n•••");
  });

  it("names the real reason for each refusal in the log, while the browser always gets the same answer", async () => {
    const o = await app();
    const generic = "Email or password is incorrect, or the account is temporarily locked.";

    const unknown = await o.login("someone.else@example.com", PASSWORD);
    expect(unknown.body).toEqual({ error: "invalid_credentials", message: generic });
    expect(o.last()).toBe("Sign-in refused: no active account uses the email typed (s•••@e•••.com, 24 characters). Capital letters do not matter.");

    o.at(60);
    for (let i = 1; i <= 4; i++) {
      expect((await o.login(EMAILS.owner, "not the password")).body).toEqual({ error: "invalid_credentials", message: generic });
      expect(o.last()).toBe(`Sign-in refused: wrong password for the owner account (failure ${i} of 5 before a 15-minute lock).`);
    }
    await o.login(EMAILS.owner.toUpperCase(), "not the password");
    expect(o.last()).toBe("Sign-in refused: wrong password for the owner account. That was failure 5 of 5, so the account is now locked until 10:16 UTC.");

    const locked = await o.login(EMAILS.owner, PASSWORD);
    expect(locked.body).toEqual({ error: "invalid_credentials", message: generic });
    expect(o.last()).toMatch(/locked until 10:16 UTC after repeated failures\. While locked, even the correct password is refused\. The password was not checked\.$/);

    await o.f.repos.users.update(o.f.users.manager, { isActive: false });
    await o.login(EMAILS.manager, PASSWORD);
    expect(o.last()).toBe("Sign-in refused: the manager account is deactivated.");

    const text = o.refusals.map(describeRefusal).join("\n");
    for (const secret of [PASSWORD, "not the password", EMAILS.owner, "someone.else@example.com", "127.0.0.1"]) expect(text).not.toContain(secret);
  });

  it("reports code problems only after the password is proven", async () => {
    const o = await app();
    const enrol = await (await o.f.call("POST", "/api/me/mfa/enroll", "owner")).json();
    const secret = base32Decode(enrol.secret);
    await o.f.call("POST", "/api/me/mfa/confirm", "owner", { code: totp(secret, T0) });
    const count = o.refusals.length;
    expect((await o.login(EMAILS.owner, PASSWORD)).body.error).toBe("mfa_required");
    expect(o.refusals).toHaveLength(count); // asking for the code is not a refusal
    await o.login(EMAILS.owner, PASSWORD, totp(secret, T0));
    expect(o.last()).toBe("Sign-in refused: password correct, but the 6-digit code had already been used for the owner account (not counted as a failure).");
    o.at(60);
    await o.login(EMAILS.owner, PASSWORD, "000000");
    expect(o.last()).toBe("Sign-in refused: password correct, but the 6-digit code was wrong for the owner account (failure 1 of 5 before a 15-minute lock).");
    expect(o.last()).not.toContain("000000");
  });

  it("startup report on PostgreSQL: owner status and recent events, with no secrets", async () => {
    const db = await pgliteDb(); await migrate(db);
    const o = await app(db);
    o.at(60);
    await o.login("typo@example.com", PASSWORD);
    await o.login(EMAILS.owner, "not the password");
    await o.f.raw("POST", "/api/auth/password-reset/request", { body: { email: EMAILS.owner } });
    const token = /#reset=([A-Za-z0-9_-]+)/.exec(o.f.mailer.sent.filter((m) => m.tag === "password_reset").at(-1)!.text)![1]!;
    o.at(120);
    await o.f.raw("POST", "/api/auth/password-reset/confirm", { body: { token, newPassword: "a brand new passphrase 77" } });

    const lines = ownerStatusReport(await o.f.repos.users.list(), await o.f.audit.list(200), new Date(T0.getTime() + 180_000));
    expect(lines[0]).toBe("Owner account: active, two-step verification off, email o•••@m•••.test (14 characters), password set, "
      + "0 failed attempt(s) since the last lock or sign-in, not locked, password last changed 2026-12-19 10:02 UTC, last sign-in never.");
    expect(lines[1]).toMatch(/^Recent sign-in events, newest first: 2026-12-19 10:02 UTC password reset completed \(owner\); 2026-12-19 10:01 UTC reset link requested \(owner\); 2026-12-19 10:01 UTC sign-in refused \(wrong password\) \(owner\); 2026-12-19 10:01 UTC sign-in refused \(unknown email or deactivated account\) \(unknown email\)/);
    const text = lines.join("\n");
    for (const secret of [PASSWORD, "a brand new passphrase 77", EMAILS.owner, token, "scrypt$"]) expect(text).not.toContain(secret);
  });

  it("flags a locked or missing owner in the startup report", () => {
    const now = new Date("2026-12-19T12:00:00Z");
    const owner = {
      id: "u1", email: "owner@mbt.test", displayName: "O", role: "owner" as const, isActive: true, isServiceAccount: false, passwordHash: "x",
      mfaSecretEnc: "e", mfaEnabled: true, mfaLastStep: null, failedLoginCount: 0, lockedUntil: "2026-12-19T12:10:00.000Z",
      lastLoginAt: null, passwordChangedAt: null, createdAt: "2026-12-14T00:00:00.000Z",
    };
    expect(ownerStatusReport([owner as never], [], now)[0]).toContain("LOCKED until 12:10 UTC");
    expect(ownerStatusReport([], [], now)).toEqual(["Owner account: none exists.", "Recent sign-in events: none."]);
  });
});
