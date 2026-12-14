import { describe, expect, it } from "vitest";
import { base32Decode, totp } from "../src/auth/totp.js";
import { newSetupCode, normalizeSetupCode, setupTokenProblem } from "../src/auth/service.js";
import { parseKey } from "../src/auth/secretbox.js";
import { logSetupCode } from "../src/api/app.js";
import { freshPostgres } from "./helpers.js";
import { EMAILS, PASSWORD, makeApp } from "./api-fixture.js";

const T0 = new Date("2026-12-14T10:00:00Z");
const plusMin = (m: number) => new Date(T0.getTime() + m * 60_000);
const OWNER_PASSWORD = "a quiet ivory morning 2026";

/** An app whose database has no owner yet (the state right after the first deploy). */
async function emptyApp(now: () => Date = () => T0, opts: Parameters<typeof makeApp>[0] = {}) {
  const f = await makeApp({ now, ...opts });
  await f.repos.users.update(f.users.owner, { isActive: false }); // fixture creates one; remove it from play
  return f;
}

async function setupFlow(f: Awaited<ReturnType<typeof makeApp>>, code: string, at: Date) {
  const begin = await f.raw("POST", "/api/setup/begin", { body: { code } });
  const b = await begin.json();
  return { begin, b, secret: b.secret ? base32Decode(b.secret) : null, totpNow: () => totp(base32Decode(b.secret), at) };
}

describe("setup codes", () => {
  it("are 25 unambiguous characters in five groups (about 124 bits) and tolerate spacing and case", () => {
    const code = newSetupCode();
    expect(code).toMatch(/^([A-HJKMNP-Z2-9]{5}-){4}[A-HJKMNP-Z2-9]{5}$/);
    expect(normalizeSetupCode(` ${code.toLowerCase().replaceAll("-", " ")} `)).toBe(code.replaceAll("-", ""));
    expect(new Set(Array.from({ length: 50 }, newSetupCode)).size).toBe(50);
  });

  it("go to the log with instructions, and the log line is the only place they appear", () => {
    const lines: string[] = [];
    logSetupCode({ code: "ABCDE-FGHJK-MNPQR-STUVW-XYZ23", expiresAt: "2026-12-14T11:00:00.000Z" }, (l) => lines.push(l));
    expect(lines.join("\n")).toMatch(/OWNER SETUP[\s\S]*ABCDE-FGHJK-MNPQR-STUVW-XYZ23[\s\S]*2026-12-14 11:00 UTC/);
  });
});

describe("first-owner setup from a phone (no terminal)", () => {
  it("status reports setup needed and prints a code to the log, never in the response", async () => {
    const f = await emptyApp();
    const res = await f.raw("GET", "/api/setup/status");
    const body = await res.json();
    expect(body).toEqual({ needed: true, open: true, mfaRequired: true });
    expect(JSON.stringify(body)).not.toMatch(/[A-Z2-9]{5}-[A-Z2-9]{5}/);
    expect(await f.repos.oneTimeTokens.hasLive("setup", T0.toISOString())).toBe(true);
  });

  it("creates the owner with two-step verification on, signs them in, and burns the code", async () => {
    const f = await emptyApp();
    const issued = (await f.auth.issueSetupCode({ rotate: true }))!;
    const { begin, b, secret } = await setupFlow(f, issued.code.toLowerCase(), T0);
    expect(begin.status).toBe(200);
    expect(b).toMatchObject({ mfaRequired: true });
    expect(b.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    expect(b.pending).toMatch(/^v1\./); // sealed: the browser holds it but cannot read or alter it

    const body = { code: issued.code, email: "Founder@MBT.test", displayName: "Founder", password: OWNER_PASSWORD, pending: b.pending };
    // A wrong code or weak password does not burn the setup code.
    expect((await f.raw("POST", "/api/setup/complete", { body: { ...body, totp: "000000" } })).status).toBe(400);
    expect((await f.raw("POST", "/api/setup/complete", { body: { ...body, password: "short", totp: totp(secret!, T0) } })).status).toBe(400);

    const done = await f.raw("POST", "/api/setup/complete", { body: { ...body, totp: totp(secret!, T0) } });
    expect(done.status).toBe(201);
    expect(done.headers.get("set-cookie")).toMatch(/__Host-mbt_session=.*HttpOnly.*Secure.*SameSite=Strict/i);
    const owner = (await f.repos.users.findByEmail("founder@mbt.test"))!;
    expect(owner).toMatchObject({ role: "owner", mfaEnabled: true, isActive: true });

    // single use, and setup is over once an owner exists
    expect((await f.raw("POST", "/api/setup/complete", { body: { ...body, email: "second@mbt.test", totp: totp(secret!, plusMin(1)) } })).status).toBe(400);
    expect(await (await f.raw("GET", "/api/setup/status")).json()).toEqual({ needed: false, open: false, mfaRequired: true });
    expect((await f.raw("POST", "/api/setup/begin", { body: { code: issued.code } })).status).toBe(400);
    expect(f.mailer.sent.map((m) => m.tag)).toContain("owner_setup");
  });

  it("the pending secret is bound to the code: swapping it for another is refused", async () => {
    const f = await emptyApp();
    const a = (await f.auth.issueSetupCode({ rotate: true }))!;
    const first = (await setupFlow(f, a.code, T0)).b;
    const c = (await f.auth.issueSetupCode({ rotate: true }))!; // rotating invalidates code a
    expect((await f.raw("POST", "/api/setup/begin", { body: { code: a.code } })).status).toBe(400);
    const res = await f.raw("POST", "/api/setup/complete", { body: {
      code: c.code, email: "x@mbt.test", displayName: "Xavier", password: OWNER_PASSWORD, pending: first.pending, totp: totp(base32Decode(first.secret), T0),
    } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_setup_state");
  });

  it("codes expire after 60 minutes, and a fresh one is logged when the old one has expired", async () => {
    let now = T0;
    const f = await emptyApp(() => now);
    const issued = (await f.auth.issueSetupCode({ rotate: true }))!;
    now = plusMin(61);
    expect((await f.raw("POST", "/api/setup/begin", { body: { code: issued.code } })).status).toBe(400);
    expect(await f.repos.oneTimeTokens.hasLive("setup", now.toISOString())).toBe(false);
    await f.raw("GET", "/api/setup/status");
    expect(await f.repos.oneTimeTokens.hasLive("setup", now.toISOString())).toBe(true);
  });

  it("cannot be used when an owner already exists", async () => {
    const f = await makeApp({ now: () => T0 });
    expect(await f.auth.issueSetupCode({ rotate: true })).toBeNull();
    expect(await (await f.raw("GET", "/api/setup/status")).json()).toMatchObject({ needed: false });
  });

  it("guessing is rate limited", async () => {
    const f = await emptyApp(() => T0, { rateRules: { loginIp: { name: "loginIp", limit: 3, windowMs: 900_000 } } });
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await f.raw("POST", "/api/setup/begin", { body: { code: newSetupCode() } })).status);
    expect(codes).toEqual([400, 400, 400, 429]);
  });

  it("works on PostgreSQL too", async () => {
    const db = await freshPostgres();
    try {
      const f = await makeApp({ now: () => T0, db });
      for (const u of await f.repos.users.list()) if (u.role === "owner") await f.repos.users.update(u.id, { isActive: false });
      const issued = (await f.auth.issueSetupCode({ rotate: true }))!;
      const { b, secret } = await setupFlow(f, issued.code, T0);
      const done = await f.raw("POST", "/api/setup/complete", { body: { code: issued.code, email: "pg@mbt.test", displayName: "PG Owner", password: OWNER_PASSWORD, pending: b.pending, totp: totp(secret!, T0) } });
      expect(done.status).toBe(201);
      expect((await f.repos.users.findByEmail("pg@mbt.test"))!.mfaEnabled).toBe(true);
    } finally { await db.close(); }
  });
});

describe("mandatory two-step verification", () => {
  it("owners and managers can only enrol until it is on; analysts are not forced", async () => {
    let now = T0;
    const f = await makeApp({ now: () => now, auth: { mfaRequiredRoles: ["owner", "manager"] } });
    const login = await f.login("owner");
    expect(await login.json()).toMatchObject({ mfaEnrolmentRequired: true });
    expect(await (await f.call("GET", "/api/me", "owner")).json()).toMatchObject({ mfaEnrolmentRequired: true });
    const blocked = await f.call("GET", "/api/products", "owner");
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).error).toBe("mfa_enrollment_required");
    expect((await f.call("GET", "/api/products", "manager")).status).toBe(403);
    expect((await f.call("GET", "/api/products", "analyst")).status).toBe(200);

    const enrol = await (await f.call("POST", "/api/me/mfa/enroll", "owner")).json();
    expect((await f.call("POST", "/api/me/mfa/confirm", "owner", { code: totp(base32Decode(enrol.secret), now) })).status).toBe(200);
    expect((await f.call("GET", "/api/products", "owner")).status).toBe(200);
    // and cannot be switched off by the owner themselves
    now = plusMin(1);
    const off = await f.call("POST", "/api/me/mfa/disable", "owner");
    expect(off.status).toBe(409);
    expect((await off.json()).error).toBe("mfa_required");
  });

  it("service-account tokens are unaffected", async () => {
    const f = await makeApp({ auth: { mfaRequiredRoles: ["owner", "manager", "analyst"] } });
    expect((await f.call("GET", "/api/products", "ai_agent")).status).toBe(200);
  });
});

describe("password reset by email", () => {
  const lastLink = (f: Awaited<ReturnType<typeof makeApp>>) => {
    const msg = f.mailer.sent.filter((m) => m.tag === "password_reset").at(-1)!;
    return /#reset=([A-Za-z0-9_-]+)/.exec(msg.text)![1]!;
  };

  it("emails a single-use link without revealing whether the account exists", async () => {
    let now = T0;
    const f = await makeApp({ now: () => now });
    const known = await f.raw("POST", "/api/auth/password-reset/request", { body: { email: EMAILS.manager } });
    const unknown = await f.raw("POST", "/api/auth/password-reset/request", { body: { email: "nobody@mbt.test" } });
    expect(known.status).toBe(200);
    expect(await unknown.json()).toEqual(await known.json());
    const msgs = f.mailer.sent.filter((m) => m.tag === "password_reset");
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.to).toEqual([EMAILS.manager]);
    expect(msgs[0]!.text).toMatch(/https:\/\/admin\.mbt\.test\/#reset=/); // fragment: never sent to servers or logs
    expect(msgs[0]!.html).toContain("Choose a new password");

    const token = lastLink(f);
    expect(await (await f.raw("POST", "/api/auth/password-reset/inspect", { body: { token } })).json()).toEqual({ valid: true, mfaRequired: false });
    await f.login("manager"); // an existing session, which the reset must end
    const weak = await f.raw("POST", "/api/auth/password-reset/confirm", { body: { token, newPassword: "short" } });
    expect(weak.status).toBe(400);
    now = plusMin(5);
    const ok = await f.raw("POST", "/api/auth/password-reset/confirm", { body: { token, newPassword: "a brand new passphrase 77" } });
    expect(ok.status).toBe(200);
    expect((await f.call("GET", "/api/me", "manager")).status).toBe(401); // old session revoked
    expect((await f.raw("POST", "/api/auth/password-reset/confirm", { body: { token, newPassword: "another new passphrase 88" } })).status).toBe(400);
    expect((await f.raw("POST", "/api/auth/login", { body: { email: EMAILS.manager, password: "a brand new passphrase 77" } })).status).toBe(200);
    expect((await f.raw("POST", "/api/auth/login", { body: { email: EMAILS.manager, password: PASSWORD } })).status).toBe(401);
    expect(f.mailer.sent.map((m) => m.tag)).toContain("password_changed");
  });

  it("links expire after 30 minutes and only the newest link works", async () => {
    let now = T0;
    const f = await makeApp({ now: () => now });
    await f.raw("POST", "/api/auth/password-reset/request", { body: { email: EMAILS.analyst } });
    const first = lastLink(f);
    await f.raw("POST", "/api/auth/password-reset/request", { body: { email: EMAILS.analyst } });
    const second = lastLink(f);
    expect((await f.raw("POST", "/api/auth/password-reset/confirm", { body: { token: first, newPassword: "a brand new passphrase 77" } })).status).toBe(400);
    now = plusMin(31);
    const late = await f.raw("POST", "/api/auth/password-reset/confirm", { body: { token: second, newPassword: "a brand new passphrase 77" } });
    expect(late.status).toBe(400);
    expect((await late.json()).error).toBe("invalid_link");
  });

  it("needs the authenticator code too when two-step verification is on", async () => {
    const now = T0;
    const f = await makeApp({ now: () => now });
    const enrol = await (await f.call("POST", "/api/me/mfa/enroll", "manager")).json();
    const secret = base32Decode(enrol.secret);
    await f.call("POST", "/api/me/mfa/confirm", "manager", { code: totp(secret, now) });
    await f.raw("POST", "/api/auth/password-reset/request", { body: { email: EMAILS.manager } });
    const token = lastLink(f);
    expect(await (await f.raw("POST", "/api/auth/password-reset/inspect", { body: { token } })).json()).toEqual({ valid: true, mfaRequired: true });
    const noCode = await f.raw("POST", "/api/auth/password-reset/confirm", { body: { token, newPassword: "a brand new passphrase 77" } });
    expect((await noCode.json()).error).toBe("mfa_required");
    f.setClock(() => plusMin(1));
    const ok = await f.raw("POST", "/api/auth/password-reset/confirm", { body: { token, newPassword: "a brand new passphrase 77", totp: totp(secret, plusMin(1)) } });
    expect(ok.status).toBe(200);
  });

  it("requests are rate limited per address, silently", async () => {
    const f = await makeApp({ rateRules: { loginEmail: { name: "loginEmail", limit: 2, windowMs: 900_000 } } });
    for (let i = 0; i < 4; i++) {
      expect((await f.raw("POST", "/api/auth/password-reset/request", { body: { email: EMAILS.analyst } })).status).toBe(200);
    }
    expect(f.mailer.sent.filter((m) => m.tag === "password_reset")).toHaveLength(2);
  });

  it("the reset endpoints are public but still refuse cross-site requests", async () => {
    const f = await makeApp();
    const res = await f.raw("POST", "/api/auth/password-reset/request", { body: { email: EMAILS.analyst }, headers: { "Sec-Fetch-Site": "cross-site" } });
    expect(res.status).toBe(403);
  });
});

describe("owner setup without secrets in logs (production)", () => {
  const TOKEN = "tixpe7-Vurqaw-gekbyt"; // the shape of an iPhone strong password
  const PROD = { setupToken: TOKEN, generateSetupCodes: false };

  it("rejects weak owner-chosen tokens and accepts an iPhone strong password", () => {
    expect(setupTokenProblem(TOKEN)).toBeNull();
    expect(setupTokenProblem("short-one")).toMatch(/16/);
    expect(setupTokenProblem("aaaaaaaabbbbbbbbcccc")).toMatch(/repetitive/);
  });

  it("uses OWNER_SETUP_TOKEN as the code and never prints anything", async () => {
    const f = await emptyApp(() => T0, { setup: PROD });
    const lines: string[] = [];
    const log = console.log; console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
    try {
      const issued = await f.auth.issueSetupCode({ rotate: true });
      expect(issued?.provided).toBe(true);
      expect((await (await f.raw("GET", "/api/setup/status")).json())).toMatchObject({ needed: true, open: true });
    } finally { console.log = log; }
    expect(lines.join("\n")).not.toContain(TOKEN);
    expect(lines.join("\n")).not.toMatch(/OWNER SETUP/);

    const { begin, b, totpNow } = await setupFlow(f, TOKEN.toUpperCase(), T0);
    expect(begin.status).toBe(200);
    const done = await f.raw("POST", "/api/setup/complete", { body: { code: TOKEN, email: "founder@mbt.test", displayName: "Founder", password: OWNER_PASSWORD, pending: b.pending, totp: totpNow() } });
    expect(done.status).toBe(201);
    // Once the owner exists the token is useless, and the dashboard reminds the owner to delete it.
    expect((await f.raw("POST", "/api/setup/begin", { body: { code: TOKEN } })).status).toBe(400);
  });

  it("keeps setup closed in production when no token is set: no random code is generated or logged", async () => {
    const f = await emptyApp(() => T0, { setup: { generateSetupCodes: false } });
    expect(await f.auth.issueSetupCode({ rotate: true })).toBeNull();
    expect(await (await f.raw("GET", "/api/setup/status")).json()).toMatchObject({ needed: true, open: false });
    expect(await f.repos.oneTimeTokens.hasLive("setup", T0.toISOString())).toBe(false);
  });

  it("OWNER_EMAIL reserves setup for one address", async () => {
    const f = await emptyApp(() => T0, { setup: { ...PROD, ownerEmail: "Founder@MBT.test" } });
    await f.auth.issueSetupCode({ rotate: true });
    const { b, totpNow } = await setupFlow(f, TOKEN, T0);
    const body = { code: TOKEN, displayName: "Founder", password: OWNER_PASSWORD, pending: b.pending, totp: totpNow() };
    const wrong = await f.raw("POST", "/api/setup/complete", { body: { ...body, email: "intruder@example.test" } });
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).error).toBe("owner_email_mismatch");
    expect((await f.raw("POST", "/api/setup/complete", { body: { ...body, email: "founder@mbt.test" } })).status).toBe(201);
  });
});

describe("MFA_ENCRYPTION_KEY", () => {
  it("accepts 64 hex characters, base64, or a long passphrase (stretched, deterministic)", () => {
    expect(parseKey("ab".repeat(32))!.length).toBe(32);
    expect(parseKey(Buffer.alloc(32, 7).toString("base64"))!.length).toBe(32);
    const phrase = "tixpe7-Vurqaw-gekbyt-Mofsu2-hagnyc-dyrXuz";
    expect(parseKey(phrase)!.equals(parseKey(phrase)!)).toBe(true);
    expect(parseKey(phrase)!.length).toBe(32);
    expect(() => parseKey("too-short-passphrase")).toThrow(/40 characters/);
    expect(() => parseKey("a".repeat(60))).toThrow();
  });
});
