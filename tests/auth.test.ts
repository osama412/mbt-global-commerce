import { describe, expect, it } from "vitest";
import { generatePassword, hashPassword, needsRehash, passwordProblems, verifyPassword } from "../src/auth/passwords.js";
import { open, parseKey, seal } from "../src/auth/secretbox.js";
import { base32Decode, base32Encode, totp, verifyTotp, timeStep } from "../src/auth/totp.js";
import { EMAILS, MFA_KEY, PASSWORD, makeApp } from "./api-fixture.js";
import { TEST_SCRYPT } from "./helpers.js";

describe("password hashing", () => {
  it("hashes with a random salt, verifies, and rejects wrong passwords", async () => {
    const a = await hashPassword("a long passphrase here", TEST_SCRYPT);
    const b = await hashPassword("a long passphrase here", TEST_SCRYPT);
    expect(a).not.toBe(b);
    expect(a.startsWith("scrypt$1024$8$1$")).toBe(true);
    expect(await verifyPassword("a long passphrase here", a)).toBe(true);
    expect(await verifyPassword("a long passphrase herE", a)).toBe(false);
    expect(await verifyPassword("x", "not-a-hash")).toBe(false);
    expect(await verifyPassword("x", "scrypt$99999999$8$1$AA$AA")).toBe(false); // refuses absurd cost
  });

  it("flags hashes weaker than the current default for upgrade", async () => {
    expect(needsRehash(await hashPassword("a long passphrase here", TEST_SCRYPT))).toBe(true);
    expect(needsRehash("scrypt$32768$8$1$x$y")).toBe(false);
  });

  it("policy: 12-256 chars, not common, not the email name", () => {
    expect(passwordProblems("short")).toHaveLength(1);
    expect(passwordProblems("x".repeat(257))).not.toHaveLength(0);
    expect(passwordProblems("password1234")).toContain("This password is too common");
    expect(passwordProblems("aaaaaaaaaaaaaaaa")).not.toHaveLength(0);
    expect(passwordProblems("osama-secret-2026", "osama@example.com")).not.toHaveLength(0);
    expect(passwordProblems("quiet amber harbour lamp")).toEqual([]);
    expect(passwordProblems(generatePassword())).toEqual([]);
  });
});

describe("TOTP (RFC 6238)", () => {
  const secret = Buffer.from("12345678901234567890");
  it.each([
    [59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"],
    [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"],
  ])("SHA-1 test vector at T=%i", (t, code) => {
    expect(totp(secret, new Date(t * 1000), 8)).toBe(code);
  });

  it("accepts one step of drift, rejects others, and blocks replay", () => {
    const now = new Date("2026-12-14T12:00:00Z");
    const code = totp(secret, now);
    const step = verifyTotp(secret, code, now);
    expect(step).toBe(timeStep(now));
    expect(verifyTotp(secret, code, new Date(now.getTime() + 30_000))).not.toBeNull();
    expect(verifyTotp(secret, code, new Date(now.getTime() + 95_000))).toBeNull();
    expect(verifyTotp(secret, code, now, step)).toBeNull(); // replay
    expect(verifyTotp(secret, "12345", now)).toBeNull();
    expect(verifyTotp(secret, "abcdef", now)).toBeNull();
  });

  it("base32 round-trips", () => {
    const buf = Buffer.from("any bytes \u0000ÿ here");
    expect(base32Decode(base32Encode(buf))).toEqual(buf);
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
  });
});

describe("secret encryption at rest", () => {
  it("seals and opens; tampering, a wrong key or a wrong context fail", () => {
    const key = Buffer.alloc(32, 1);
    const sealed = seal(key, Buffer.from("totp-seed"), "mfa:user-1");
    expect(open(key, sealed, "mfa:user-1").toString()).toBe("totp-seed");
    expect(() => open(Buffer.alloc(32, 2), sealed, "mfa:user-1")).toThrow();
    expect(() => open(key, sealed, "mfa:user-2")).toThrow(); // cannot move a secret to another user
    const parts = sealed.split(".");
    parts[3] = Buffer.from("tampered").toString("base64url");
    expect(() => open(key, parts.join("."), "mfa:user-1")).toThrow();
  });

  it("requires a 32-byte key", () => {
    expect(parseKey(undefined)).toBeNull();
    expect(parseKey("ab".repeat(32))!.length).toBe(32);
    expect(() => parseKey("too-short")).toThrow(/64 hex characters/);
  });
});

const at = (iso: string) => () => new Date(iso);
const T0 = "2026-12-14T12:00:00.000Z";
const plus = (min: number) => new Date(Date.parse(T0) + min * 60_000);

describe("sign-in and sessions", () => {
  it("login sets a hardened session cookie and /api/me identifies the user", async () => {
    const { login, call } = await makeApp();
    const res = await login("owner");
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^__Host-mbt_session=[A-Za-z0-9_-]{43};/);
    for (const attr of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) expect(cookie).toContain(attr);
    expect(cookie).not.toMatch(/Domain=/i);
    const me = await (await call("GET", "/api/me", "owner")).json();
    expect(me).toMatchObject({ role: "owner", email: EMAILS.owner, authMethod: "session", recentlyAuthenticated: true });
    expect(me.permissions).toContain("users:manage");
  });

  it("wrong password and unknown email get the same answer", async () => {
    const { raw } = await makeApp();
    const a = await raw("POST", "/api/auth/login", { body: { email: EMAILS.owner, password: "wrong password here" } });
    const b = await raw("POST", "/api/auth/login", { body: { email: "nobody@mbt.test", password: "wrong password here" } });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(await a.json()).toEqual(await b.json());
    expect(a.headers.get("set-cookie")).toBeNull();
  });

  it("locks the account for 15 minutes after 5 failures, even for the right password", async () => {
    let now = new Date(T0);
    const { raw, setClock, audit } = await makeApp({ now: () => now });
    setClock(() => now);
    for (let i = 0; i < 5; i++) await raw("POST", "/api/auth/login", { body: { email: EMAILS.manager, password: "wrong password here" } });
    expect((await raw("POST", "/api/auth/login", { body: { email: EMAILS.manager, password: PASSWORD } })).status).toBe(401);
    expect((await audit.list()).some((e) => e.action === "auth.account_locked")).toBe(true);
    now = plus(16);
    expect((await raw("POST", "/api/auth/login", { body: { email: EMAILS.manager, password: PASSWORD } })).status).toBe(200);
  });

  it("sessions end after 30 idle minutes and after 12 hours regardless of activity", async () => {
    let now = new Date(T0);
    const f = await makeApp({ now: () => now });
    f.setClock(() => now);
    await f.login("analyst");
    now = plus(29);
    expect((await f.call("GET", "/api/me", "analyst")).status).toBe(200);
    now = plus(29 + 31);
    expect((await f.call("GET", "/api/me", "analyst")).status).toBe(401);

    now = new Date(T0);
    delete f.cookies.analyst;
    await f.login("analyst");
    for (let m = 20; m < 12 * 60; m += 20) {
      now = plus(m);
      expect((await f.call("GET", "/api/me", "analyst")).status, `minute ${m}`).toBe(200);
    }
    now = plus(12 * 60 + 1);
    expect((await f.call("GET", "/api/me", "analyst")).status).toBe(401);
  });

  it("logout revokes the session server-side", async () => {
    const { call, cookies } = await makeApp();
    await call("GET", "/api/me", "manager");
    const stolen = cookies.manager!;
    expect((await call("POST", "/api/auth/logout", "manager")).status).toBe(200);
    expect((await call("GET", "/api/me", undefined, undefined, { Cookie: `__Host-mbt_session=${stolen}` })).status).toBe(401);
  });

  it("changing the password signs out every other session", async () => {
    const f = await makeApp();
    await f.call("GET", "/api/me", "analyst");
    const other = f.cookies.analyst!;
    delete f.cookies.analyst;
    await f.login("analyst");
    const res = await f.call("POST", "/api/me/password", "analyst", { currentPassword: PASSWORD, newPassword: "a brand new long passphrase" });
    expect(res.status).toBe(200);
    expect((await f.call("GET", "/api/me", undefined, undefined, { Cookie: `__Host-mbt_session=${other}` })).status).toBe(401);
    expect((await f.call("GET", "/api/me", "analyst")).status).toBe(200);
    expect((await f.call("POST", "/api/me/password", "analyst", { currentPassword: "a brand new long passphrase", newPassword: "short" })).status).toBe(400);
  });

  it("API tokens work only for service accounts, cannot use session-only actions, and can be revoked", async () => {
    const f = await makeApp();
    expect((await f.call("GET", "/api/products", "ai_agent")).status).toBe(200);
    expect((await f.call("POST", "/api/auth/reauth", "ai_agent", { password: "x" })).status).toBe(403);
    const users = await (await f.call("GET", "/api/users", "owner")).json();
    const ai = users.items.find((u: { role: string }) => u.role === "ai_agent");
    expect(ai.apiTokens).toHaveLength(1);
    const tokenId = ai.apiTokens[0].id;
    expect((await f.call("POST", `/api/users/${ai.id}/tokens/${tokenId}/revoke`, "owner")).status).toBe(200);
    expect((await f.call("GET", "/api/products", "ai_agent")).status).toBe(401);
  });
});

describe("step-up re-authentication", () => {
  it("approving needs a password check within the last 10 minutes", async () => {
    let now = new Date(T0);
    const f = await makeApp({ now: () => now });
    f.setClock(() => now);
    const run = await (await f.call("POST", "/api/ai/inventory-monitor", "owner")).json();
    const id = run.approvalsRequested[0].id;
    now = plus(11);
    const stale = await f.call("POST", `/api/approvals/${id}/approve`, "owner", {});
    expect(stale.status).toBe(401);
    expect((await stale.json()).error).toBe("reauth_required");
    expect((await f.call("POST", "/api/auth/reauth", "owner", { password: "not the password" })).status).toBe(401);
    expect((await f.call("POST", "/api/auth/reauth", "owner", { password: PASSWORD })).status).toBe(200);
    expect((await f.call("POST", `/api/approvals/${id}/approve`, "owner", {})).status).toBe(200);
  });
});

describe("two-step verification (TOTP)", () => {
  it("enrol, confirm, then sign-in needs a fresh code; replays are refused", async () => {
    let now = new Date(T0);
    const f = await makeApp({ now: () => now });
    f.setClock(() => now);
    const enrol = await (await f.call("POST", "/api/me/mfa/enroll", "owner")).json();
    expect(enrol.otpauthUri).toMatch(/^otpauth:\/\/totp\/MBT%20Global%20Commerce/);
    const secret = base32Decode(enrol.secret);
    expect((await f.call("POST", "/api/me/mfa/confirm", "owner", { code: "000000" })).status).toBe(400);
    expect((await f.call("POST", "/api/me/mfa/confirm", "owner", { code: totp(secret, now) })).status).toBe(200);

    // The stored secret is encrypted, never plain.
    const user = (await f.repos.users.findByEmail(EMAILS.owner))!;
    expect(user.mfaSecretEnc).toMatch(/^v1\./);
    expect(user.mfaSecretEnc).not.toContain(enrol.secret);
    expect(open(MFA_KEY, user.mfaSecretEnc!, `mfa:${user.id}`)).toEqual(secret);

    now = plus(1);
    const noCode = await f.raw("POST", "/api/auth/login", { body: { email: EMAILS.owner, password: PASSWORD } });
    expect(noCode.status).toBe(401);
    expect((await noCode.json()).error).toBe("mfa_required");
    const code = totp(secret, now);
    expect((await f.raw("POST", "/api/auth/login", { body: { email: EMAILS.owner, password: PASSWORD, totp: code } })).status).toBe(200);
    expect((await f.raw("POST", "/api/auth/login", { body: { email: EMAILS.owner, password: PASSWORD, totp: code } })).status).toBe(401);
  });
});

describe("user management", () => {
  it("only an owner can manage users", async () => {
    const f = await makeApp();
    for (const role of ["manager", "analyst", "ai_agent"] as const) {
      expect((await f.call("GET", "/api/users", role)).status).toBe(403);
      expect((await f.call("POST", "/api/users", role, { email: "x@mbt.test", displayName: "X", role: "owner" })).status).toBe(403);
    }
  });

  it("creates users with a one-time temporary password, never exposing hashes", async () => {
    const f = await makeApp();
    const res = await f.call("POST", "/api/users", "owner", { email: "New.Person@MBT.test", displayName: "New Person", role: "analyst" });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.user).toMatchObject({ email: "new.person@mbt.test", role: "analyst", mfaEnabled: false });
    expect(body.user).not.toHaveProperty("passwordHash");
    expect(typeof body.temporaryPassword).toBe("string");
    expect((await f.raw("POST", "/api/auth/login", { body: { email: "new.person@mbt.test", password: body.temporaryPassword } })).status).toBe(200);
    expect((await f.call("POST", "/api/users", "owner", { email: "new.person@mbt.test", displayName: "Dup", role: "analyst" })).status).toBe(409);
    expect((await f.call("POST", "/api/users", "owner", { email: "bot@mbt.test", displayName: "Bot", role: "ai_agent" })).status).toBe(400);
  });

  it("role changes and deactivation take effect immediately by ending sessions", async () => {
    const f = await makeApp();
    await f.call("GET", "/api/me", "manager");
    expect((await f.call("PATCH", `/api/users/${f.users.manager}`, "owner", { role: "analyst" })).status).toBe(200);
    const stale = await f.call("GET", "/api/me", "manager");
    expect(stale.status).toBe(401);
    delete f.cookies.manager;
    expect((await (await f.call("GET", "/api/me", "manager")).json()).role).toBe("analyst");
    expect((await f.call("PATCH", `/api/users/${f.users.manager}`, "owner", { isActive: false })).status).toBe(200);
    expect((await f.call("GET", "/api/me", "manager")).status).toBe(401);
    expect((await f.login("manager")).status).toBe(401);
  });

  it("there is always at least one active owner, and owners cannot demote themselves", async () => {
    const f = await makeApp();
    expect((await f.call("PATCH", `/api/users/${f.users.owner}`, "owner", { role: "manager" })).status).toBe(409);
    expect((await f.call("PATCH", `/api/users/${f.users.owner}`, "owner", { isActive: false })).status).toBe(409);
    const second = await (await f.call("POST", "/api/users", "owner", { email: "co@mbt.test", displayName: "Co Owner", role: "owner", password: "another long passphrase" })).json();
    expect((await f.call("PATCH", `/api/users/${second.user.id}`, "owner", { isActive: false })).status).toBe(200);
    expect(await f.repos.users.countActiveOwners()).toBe(1);
  });

  it("user management also requires recent re-authentication", async () => {
    let now = new Date(T0);
    const f = await makeApp({ now: () => now });
    f.setClock(() => now);
    await f.call("GET", "/api/me", "owner");
    now = plus(15);
    const r = await f.call("POST", "/api/users", "owner", { email: "late@mbt.test", displayName: "Late", role: "analyst" });
    expect(r.status).toBe(401);
    expect((await r.json()).error).toBe("reauth_required");
  });

  it("every account change is audited without secrets", async () => {
    const f = await makeApp();
    const created = await (await f.call("POST", "/api/users", "owner", { email: "aud@mbt.test", displayName: "Audited", role: "analyst" })).json();
    await f.call("POST", `/api/users/${created.user.id}/reset-password`, "owner");
    const events = await f.audit.list();
    expect(events.map((e) => e.action)).toEqual(expect.arrayContaining(["auth.login", "user.created", "user.password_reset"]));
    expect(JSON.stringify(events)).not.toContain(created.temporaryPassword);
    expect(await f.audit.verify()).toBe(true);
  });
});
