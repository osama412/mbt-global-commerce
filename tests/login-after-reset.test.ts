import { describe, expect, it } from "vitest";
import { base32Decode, totp } from "../src/auth/totp.js";
import { pgliteDb } from "../src/db/sql.js";
import { migrate } from "../src/db/migrate.js";
import { EMAILS, PASSWORD, makeApp } from "./api-fixture.js";

const T0 = new Date("2026-12-19T10:00:00Z");
const NEW_PASSWORD = "a brand new passphrase 77";

async function ownerWithTwoStep(db?: Awaited<ReturnType<typeof pgliteDb>>) {
  let now = T0;
  const f = await makeApp({ now: () => now, ...(db ? { db } : {}) });
  const enrol = await (await f.call("POST", "/api/me/mfa/enroll", "owner")).json();
  const secret = base32Decode(enrol.secret);
  expect((await f.call("POST", "/api/me/mfa/confirm", "owner", { code: totp(secret, now) })).status).toBe(200);
  const at = (s: number) => { now = new Date(T0.getTime() + s * 1000); return now; };
  const code = (d: Date = now) => totp(secret, d);
  const login = async (password: string, totpCode?: string) => {
    const r = await f.raw("POST", "/api/auth/login", { body: { email: EMAILS.owner, password, ...(totpCode ? { totp: totpCode } : {}) } });
    return { status: r.status, ...(await r.json()) } as { status: number; error?: string; message?: string };
  };
  return { f, at, code, login, now: () => now };
}

describe("signing in after a password reset (owner with two-step verification)", () => {
  it("on PostgreSQL: the reset saves the new hash, clears the lock, keeps two-step on, and sign-in works with the next code", async () => {
    const db = await pgliteDb(); await migrate(db);
    const o = await ownerWithTwoStep(db);
    const row = async () => (await db.query<{ h: string; n: number; lock: Date | null; mfa: boolean }>(
      "SELECT password_hash AS h, failed_login_count AS n, locked_until AS lock, mfa_enabled AS mfa FROM users WHERE email = $1", [EMAILS.owner]))[0]!;

    o.at(60);
    for (let i = 0; i < 5; i++) expect((await o.login("not my password at all")).error).toBe("invalid_credentials");
    const before = await row();
    expect(before.lock).not.toBeNull();
    expect((await o.login(PASSWORD, o.code())).error).toBe("invalid_credentials"); // locked: even correct details are refused

    await o.f.raw("POST", "/api/auth/password-reset/request", { body: { email: EMAILS.owner.toUpperCase() } }); // any letter case
    const token = /#reset=([A-Za-z0-9_-]+)/.exec(o.f.mailer.sent.filter((m) => m.tag === "password_reset").at(-1)!.text)![1]!;
    const resetAt = o.at(125);
    expect((await o.f.raw("POST", "/api/auth/password-reset/confirm", { body: { token, newPassword: NEW_PASSWORD, totp: o.code(resetAt) } })).status).toBe(200);

    const after = await row();
    expect(after.h).not.toBe(before.h);
    expect(after).toMatchObject({ n: 0, lock: null, mfa: true });

    expect((await o.login(NEW_PASSWORD)).error).toBe("mfa_required");
    const reused = await o.login(NEW_PASSWORD, o.code(resetAt)); // the code that was just used for the reset
    expect(reused).toMatchObject({ status: 401, error: "code_reused" });
    expect(reused.message).toMatch(/already used/);
    o.at(160);
    expect((await o.login(NEW_PASSWORD, o.code())).status).toBe(200);
  });

  it("a reused code is refused but never counts toward the lock", async () => {
    const o = await ownerWithTwoStep();
    const used = o.code();
    o.at(10); // same 30-second window as enrolment: that code is already used
    for (let i = 0; i < 8; i++) expect((await o.login(PASSWORD, used)).error).toBe("code_reused");
    o.at(40);
    expect((await o.login(PASSWORD, o.code())).status).toBe(200);
  });

  it("a wrong code says so, counts toward the lock, and the lock itself stays undisclosed", async () => {
    const o = await ownerWithTwoStep();
    o.at(60);
    for (let i = 0; i < 4; i++) expect((await o.login(PASSWORD, "000000")).error).toBe("invalid_code");
    expect((await o.login(PASSWORD, "000000")).error).toBe("invalid_credentials"); // fifth failure locks
    expect((await o.login(PASSWORD, o.code())).error).toBe("invalid_credentials"); // locked: generic answer
    expect((await o.login("wrong password", "000000")).error).toBe("invalid_credentials"); // wrong password: never a code message
  });
});
