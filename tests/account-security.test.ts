import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { describeDevice, looksLikeRecoveryCode, newRecoveryCode, normalizeRecoveryCode, RECOVERY_CODE_COUNT } from "../src/auth/service.js";
import { base32Decode, totp } from "../src/auth/totp.js";
import { migrate } from "../src/db/migrate.js";
import { pgliteDb, type Db } from "../src/db/sql.js";
import { EMAILS, PASSWORD, makeApp, type FixtureOptions } from "./api-fixture.js";

const T0 = new Date("2026-12-19T10:00:00Z");
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CODE_FORMAT = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}(-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}){3}$/;

type Body = { status: number; [k: string]: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * An owner with two-step verification on, as in production (owners and managers must keep it on).
 * The clock is controlled; `at(s)` moves it to T0 + s seconds.
 */
async function ownerWithTwoStep(opts: FixtureOptions = {}) {
  let now = T0;
  const f = await makeApp({ now: () => now, auth: { mfaRequiredRoles: ["owner", "manager"], ...opts.auth }, ...opts });
  const enrol = await (await f.call("POST", "/api/me/mfa/enroll", "owner")).json();
  let secret = base32Decode(enrol.secret);
  expect((await f.call("POST", "/api/me/mfa/confirm", "owner", { code: totp(secret, now) })).status).toBe(200);
  const at = (s: number) => { now = new Date(T0.getTime() + s * 1000); return now; };
  const code = (d: Date = now) => totp(secret, d);
  const req = async (method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Body> => {
    const r = await f.call(method, path, "owner", body, headers);
    return { status: r.status, ...((await r.json().catch(() => ({}))) as object) };
  };
  /** Sign in as the owner from another device; returns its session cookie (or the refusal). */
  const signIn = async (extra: Record<string, unknown>, ua = MAC) => {
    const r = await f.raw("POST", "/api/auth/login", { body: { email: EMAILS.owner, password: PASSWORD, ...extra }, headers: { "user-agent": ua } });
    const cookie = /__Host-mbt_session=([^;]+)/.exec(r.headers.get("set-cookie") ?? "")?.[1];
    return { status: r.status, cookie, body: (await r.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const asCookie = async (cookie: string, method: string, path: string, body?: unknown) => {
    const r = await f.raw(method, path, { body: body ?? (method === "GET" ? undefined : {}), headers: { Cookie: `__Host-mbt_session=${cookie}` } });
    return { status: r.status, ...((await r.json().catch(() => ({}))) as object) } as Body;
  };
  const ownerRow = async () => (await f.repos.users.findById(f.users.owner))!;
  return {
    f, at, code, req, signIn, asCookie, ownerRow, now: () => now,
    useSecret: (b32: string) => { secret = base32Decode(b32); },
  };
}

/** Create a new set the way the dashboard does: read the current set, then say which one it replaces. */
async function newCodes(o: Awaited<ReturnType<typeof ownerWithTwoStep>>): Promise<Body> {
  const s = await o.req("GET", "/api/me/recovery-codes");
  return o.req("POST", "/api/me/recovery-codes", { replaces: s.createdAt ?? null });
}

/** The test steps through time; a fresh identity check keeps step-up routes open. */
async function stepUp(o: Awaited<ReturnType<typeof ownerWithTwoStep>>, second?: string) {
  const r = await o.req("POST", "/api/auth/reauth", { password: PASSWORD, totp: second ?? o.code() });
  expect(r.status).toBe(200);
}

describe("recovery code format", () => {
  it("16 unambiguous characters in four groups, typed in any case and spacing", () => {
    const codes = Array.from({ length: 200 }, newRecoveryCode);
    for (const c of codes) expect(c).toMatch(CODE_FORMAT);
    expect(new Set(codes).size).toBe(codes.length);
    const c = codes[0]!;
    expect(looksLikeRecoveryCode(c.toLowerCase().replaceAll("-", " "))).toBe(true);
    expect(normalizeRecoveryCode(` ${c.toLowerCase()} `)).toBe(c.replaceAll("-", ""));
    for (const bad of ["123456", "ABCD-EFGH-JKMN", "ABCD-EFGH-JKMN-PQR0", "ABCD-EFGH-JKMN-PQRS-T"]) expect(looksLikeRecoveryCode(bad)).toBe(false);
  });

  it("describes devices without exposing the full browser string", () => {
    expect(describeDevice(IPHONE)).toBe("Safari on iPhone");
    expect(describeDevice(MAC)).toBe("Chrome on Mac");
    expect(describeDevice(null)).toBe("Unknown device");
    expect(describeDevice("curl/8.0")).toBe("Unknown device");
  });
});

describe("recovery codes", () => {
  it("are generated as a set of 10, shown once, need a recent identity check and two-step verification", async () => {
    const o = await ownerWithTwoStep();
    expect(await o.req("GET", "/api/me/recovery-codes")).toMatchObject({ status: 200, available: true, remaining: 0, total: 0, createdAt: null });
    const r = await newCodes(o);
    expect(r.status).toBe(201);
    expect(r.codes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(new Set(r.codes).size).toBe(RECOVERY_CODE_COUNT);
    for (const c of r.codes) expect(c).toMatch(CODE_FORMAT);
    const status = await o.req("GET", "/api/me/recovery-codes");
    expect(status).toEqual({ status: 200, available: true, remaining: 10, total: 10, createdAt: T0.toISOString() });
    expect(JSON.stringify(status)).not.toContain(r.codes[0]); // never shown again

    o.at(11 * 60); // past the 10-minute identity-check window
    expect(await newCodes(o)).toMatchObject({ status: 401, error: "reauth_required" });

    // An analyst without two-step verification cannot create codes.
    const a = await o.f.call("POST", "/api/me/recovery-codes", "analyst", { replaces: null });
    expect(a.status).toBe(409);
    expect((await a.json()).error).toBe("mfa_not_enabled");
  });

  it("each code signs in once, in place of the 6-digit code; the remaining count is reported and emailed", async () => {
    const o = await ownerWithTwoStep();
    const { codes } = await newCodes(o);
    o.at(60);
    const typed = (codes[0] as string).toLowerCase().replaceAll("-", " "); // written down loosely
    const ok = await o.signIn({ recoveryCode: typed }, IPHONE);
    expect(ok.status).toBe(200);
    expect(ok.body.recoveryCodesRemaining).toBe(9);
    expect(ok.cookie).toBeTruthy();

    const again = await o.signIn({ recoveryCode: codes[0] });
    expect(again).toMatchObject({ status: 401, body: { error: "invalid_recovery_code" } });
    expect((await o.signIn({ recoveryCode: codes[1] })).status).toBe(200);
    expect(await o.req("GET", "/api/me/recovery-codes")).toMatchObject({ remaining: 8, total: 10 });

    const used = o.f.mailer.sent.filter((m) => m.tag === "security_recovery_code_used");
    expect(used).toHaveLength(2);
    expect(used[0]!.to).toEqual([EMAILS.owner]);
    expect(used[1]!.text).toMatch(/8 unused code\(s\) remain/);
    const audit = (await o.f.audit.list(50)).filter((e) => e.action === "auth.recovery_code_used");
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toContain(codes[0]);
  });

  it("a wrong recovery code counts toward the lock, and the lock stays undisclosed", async () => {
    const o = await ownerWithTwoStep();
    const { codes } = await newCodes(o);
    o.at(60);
    for (let i = 0; i < 4; i++) expect((await o.signIn({ recoveryCode: "AAAA-BBBB-CCCC-DDDD" })).body.error).toBe("invalid_recovery_code");
    expect((await o.signIn({ recoveryCode: "AAAA-BBBB-CCCC-DDDD" })).body.error).toBe("invalid_credentials"); // fifth failure locks
    expect((await o.signIn({ recoveryCode: codes[0] })).body.error).toBe("invalid_credentials"); // locked: even a good code
    expect(await o.req("GET", "/api/me/recovery-codes")).toMatchObject({ remaining: 10 }); // and it was not used up
    expect((await o.signIn({ password: "wrong password", recoveryCode: codes[0] })).body.error).toBe("invalid_credentials");
    o.at(60 + 16 * 60);
    expect((await o.signIn({ recoveryCode: codes[0] })).status).toBe(200);
  });

  it("are not accepted for an account without two-step verification, or in place of the password", async () => {
    const o = await ownerWithTwoStep();
    const { codes } = await newCodes(o);
    expect((await o.signIn({ password: "not the password", recoveryCode: codes[0] })).body.error).toBe("invalid_credentials");
    // Only the owner has codes: the manager's account never accepts them.
    const m = await o.f.raw("POST", "/api/auth/login", { body: { email: EMAILS.manager, password: PASSWORD, recoveryCode: codes[1] } });
    expect(m.status).toBe(200); // the manager has no two-step verification here, so the field is ignored
    expect(await o.req("GET", "/api/me/recovery-codes")).toMatchObject({ remaining: 10 });
  });

  it("regenerating replaces the whole set: every old code stops working at once", async () => {
    const o = await ownerWithTwoStep();
    const first = await newCodes(o);
    o.at(30);
    expect((await o.signIn({ recoveryCode: first.codes[0] })).status).toBe(200);
    o.at(60); await stepUp(o);
    const second = await newCodes(o);
    expect(second).toMatchObject({ status: 201, previousRevoked: 9 });
    expect(second.codes.some((c: string) => first.codes.includes(c))).toBe(false);
    for (const old of first.codes.slice(1, 4)) expect((await o.signIn({ recoveryCode: old })).body.error).toBe("invalid_recovery_code");
    o.at(16 * 60 + 60); // the three wrong codes above count toward the lock; let it pass
    expect((await o.signIn({ recoveryCode: second.codes[0] })).status).toBe(200);
    expect(await o.req("GET", "/api/me/recovery-codes")).toMatchObject({ remaining: 9, total: 10 });
    const mails = o.f.mailer.sent.filter((m) => m.tag === "security_recovery_codes_generated");
    expect(mails).toHaveLength(2);
    expect(mails[1]!.text).toMatch(/previous set no longer work/);
  });

  it("also confirm identity for step-up and for a password reset when the phone is lost", async () => {
    const o = await ownerWithTwoStep();
    const { codes } = await newCodes(o);
    o.at(11 * 60);
    expect((await o.req("POST", "/api/auth/reauth", { password: PASSWORD, totp: codes[0] })).status).toBe(200);
    expect((await o.req("POST", "/api/auth/reauth", { password: PASSWORD, totp: codes[0] })).status).toBe(401); // used up

    await o.f.raw("POST", "/api/auth/password-reset/request", { body: { email: EMAILS.owner } });
    const token = /#reset=([A-Za-z0-9_-]+)/.exec(o.f.mailer.sent.filter((m) => m.tag === "password_reset").at(-1)!.text)![1]!;
    const reset = await o.f.raw("POST", "/api/auth/password-reset/confirm", { body: { token, newPassword: "a brand new passphrase 77", totp: codes[1] } });
    expect(reset.status).toBe(200);
    expect((await o.f.raw("POST", "/api/auth/login", { body: { email: EMAILS.owner, password: "a brand new passphrase 77", recoveryCode: codes[2] } })).status).toBe(200);
  });
});

describe("replacing the authenticator", () => {
  it("keeps the current authenticator working until a code from the new one is confirmed", async () => {
    const o = await ownerWithTwoStep();
    const before = await o.ownerRow();
    const begin = await o.req("POST", "/api/me/mfa/replace/begin");
    expect(begin.status).toBe(200);
    expect(begin.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
    expect(begin.pending).toMatch(/^v1\./);
    const after = await o.ownerRow();
    expect(after).toMatchObject({ mfaEnabled: true, mfaSecretEnc: before.mfaSecretEnc }); // nothing stored yet

    // The current authenticator still signs in while the replacement is pending.
    o.at(40);
    expect((await o.signIn({ totp: o.code() })).status).toBe(200);

    // A code from the old authenticator does not confirm the new one; nothing changes.
    o.at(70);
    const wrong = await o.req("POST", "/api/me/mfa/replace/confirm", { pending: begin.pending, code: o.code() });
    expect(wrong).toMatchObject({ status: 400, error: "invalid_code" });
    expect(wrong.message).toMatch(/current authenticator still works/);
    expect((await o.ownerRow()).mfaSecretEnc).toBe(before.mfaSecretEnc);

    const newSecret = base32Decode(begin.secret);
    const ok = await o.req("POST", "/api/me/mfa/replace/confirm", { pending: begin.pending, code: totp(newSecret, o.now()) });
    expect(ok).toMatchObject({ status: 200, otherSessionsSignedOut: 1 });
    const swapped = await o.ownerRow();
    expect(swapped.mfaEnabled).toBe(true);
    expect(swapped.mfaSecretEnc).not.toBe(before.mfaSecretEnc);
    expect(swapped.passwordHash).toBe(before.passwordHash); // the password is untouched

    o.at(100);
    expect((await o.signIn({ totp: o.code() })).body.error).toBe("invalid_code"); // old authenticator retired
    expect((await o.signIn({ totp: totp(newSecret, o.now()) })).status).toBe(200);
    expect(await o.req("GET", "/api/me")).toMatchObject({ status: 200, mfaEnabled: true }); // this device stays signed in

    const mail = o.f.mailer.sent.filter((m) => m.tag === "security_mfa_replaced");
    expect(mail).toHaveLength(1);
    expect(mail[0]!.text).not.toContain(begin.secret);
    expect((await o.f.audit.list(50)).map((e) => e.action)).toEqual(expect.arrayContaining(["auth.mfa_replace_started", "auth.mfa_replaced"]));
  });

  it("a pending replacement is bound to this account and this device, cannot be altered, and expires", async () => {
    const o = await ownerWithTwoStep({ auth: { mfaReplaceTtlMs: 5 * 60_000 } });
    const begin = await o.req("POST", "/api/me/mfa/replace/begin");
    const newSecret = base32Decode(begin.secret);

    // Another session of the same owner cannot finish it.
    o.at(30);
    const other = await o.signIn({ totp: o.code() });
    const elsewhere = await o.asCookie(other.cookie!, "POST", "/api/me/mfa/replace/confirm", { pending: begin.pending, code: totp(newSecret, o.now()) });
    expect(elsewhere).toMatchObject({ status: 409, error: "replace_expired" });

    // Tampered state is refused.
    const parts = (begin.pending as string).split(".");
    const flip = (ch: string) => (ch === "A" ? "B" : "A");
    parts[2] = `${flip(parts[2]![0]!)}${parts[2]!.slice(1)}`; // the authentication tag no longer matches
    expect(await o.req("POST", "/api/me/mfa/replace/confirm", { pending: parts.join("."), code: totp(newSecret, o.now()) })).toMatchObject({ status: 409 });

    // After the time limit it must be started again; the current authenticator was never affected.
    o.at(6 * 60); await stepUp(o);
    expect(await o.req("POST", "/api/me/mfa/replace/confirm", { pending: begin.pending, code: totp(newSecret, o.now()) })).toMatchObject({ status: 409, error: "replace_expired" });
    o.at(6 * 60 + 40);
    expect((await o.signIn({ totp: o.code() })).status).toBe(200);
  });

  it("needs two-step verification already on and a recent identity check", async () => {
    const o = await ownerWithTwoStep();
    expect((await o.f.call("POST", "/api/me/mfa/replace/begin", "analyst")).status).toBe(409);
    o.at(11 * 60);
    expect(await o.req("POST", "/api/me/mfa/replace/begin")).toMatchObject({ status: 401, error: "reauth_required" });
  });
});

describe("signed-in devices", () => {
  it("lists this person's live sessions with the current one marked, and signs out another device", async () => {
    const o = await ownerWithTwoStep();
    o.at(30);
    const phone = await o.signIn({ totp: o.code() }, IPHONE);
    o.at(60);
    const list = await o.req("GET", "/api/me/sessions");
    expect(list.status).toBe(200);
    expect(list.items).toHaveLength(2);
    const current = list.items.find((s: { current: boolean }) => s.current);
    const iphone = list.items.find((s: { device: string }) => s.device === "Safari on iPhone");
    expect(current).toBeTruthy();
    expect(iphone).toMatchObject({ current: false, ip: "203.0.113.1" });
    // The reference is neither the cookie nor the stored hash of it.
    const hash = createHash("sha256").update(phone.cookie!).digest("hex");
    expect(iphone.id).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(list)).not.toContain(phone.cookie!);
    expect(JSON.stringify(list)).not.toContain(hash);

    expect((await o.asCookie(phone.cookie!, "GET", "/api/me")).status).toBe(200);
    expect(await o.req("POST", `/api/me/sessions/${iphone.id}/revoke`)).toMatchObject({ status: 200 });
    expect((await o.asCookie(phone.cookie!, "GET", "/api/me")).status).toBe(401);
    expect(await o.req("POST", `/api/me/sessions/${iphone.id}/revoke`)).toMatchObject({ status: 404 });
    const mail = o.f.mailer.sent.filter((m) => m.tag === "security_session_revoked");
    expect(mail).toHaveLength(1);
    expect(mail[0]!.text).toContain("Safari on iPhone");
  });

  it("refuses to end the current session from the list (Sign out does that), so a tap cannot lock you out", async () => {
    const o = await ownerWithTwoStep();
    const { items } = await o.req("GET", "/api/me/sessions");
    const current = items.find((s: { current: boolean }) => s.current);
    expect(await o.req("POST", `/api/me/sessions/${current.id}/revoke`)).toMatchObject({ status: 409, error: "current_session" });
    expect((await o.req("GET", "/api/me")).status).toBe(200);
    expect(await o.req("POST", "/api/me/sessions/not-a-ref/revoke")).toMatchObject({ status: 400 });
  });

  it("signs out every other device at once and keeps this one", async () => {
    const o = await ownerWithTwoStep();
    o.at(30);
    const a = await o.signIn({ totp: o.code() }, IPHONE);
    o.at(60);
    const b = await o.signIn({ totp: o.code() });
    expect(await o.req("POST", "/api/me/sessions/revoke-others")).toMatchObject({ status: 200, revoked: 2 });
    expect((await o.asCookie(a.cookie!, "GET", "/api/me")).status).toBe(401);
    expect((await o.asCookie(b.cookie!, "GET", "/api/me")).status).toBe(401);
    expect((await o.req("GET", "/api/me/sessions")).items).toHaveLength(1);
    expect(o.f.mailer.sent.filter((m) => m.tag === "security_sessions_revoked")).toHaveLength(1);
    expect(await o.req("POST", "/api/me/sessions/revoke-others")).toMatchObject({ status: 200, revoked: 0 });
    expect(o.f.mailer.sent.filter((m) => m.tag === "security_sessions_revoked")).toHaveLength(1); // nothing to report
  });

  it("cannot see or end another person's sessions", async () => {
    const o = await ownerWithTwoStep();
    const mine = (await o.req("GET", "/api/me/sessions")).items[0];
    const asAnalyst = await (await o.f.call("GET", "/api/me/sessions", "analyst")).json();
    expect(asAnalyst.items).toHaveLength(1);
    expect(asAnalyst.items[0].id).not.toBe(mine.id);
    expect((await o.f.call("POST", `/api/me/sessions/${mine.id}/revoke`, "analyst")).status).toBe(404);
    expect((await o.req("GET", "/api/me")).status).toBe(200);
  });
});

describe("sole-owner protections", () => {
  it("an owner cannot turn off mandatory two-step verification, and the dashboard is told not to offer it", async () => {
    const o = await ownerWithTwoStep();
    expect(await o.req("GET", "/api/me")).toMatchObject({ mfaEnabled: true, mfaCanTurnOff: false });
    expect(await o.req("POST", "/api/me/mfa/disable")).toMatchObject({ status: 409, error: "mfa_required" });
    expect(await o.req("POST", `/api/users/${o.f.users.owner}/disable-mfa`)).toMatchObject({ status: 409, error: "mfa_required" });
    expect((await o.ownerRow()).mfaEnabled).toBe(true);
    // Enrolment cannot overwrite the working authenticator either.
    expect(await o.req("POST", "/api/me/mfa/enroll")).toMatchObject({ status: 409, error: "mfa_already_enabled" });
  });

  it("the last active owner cannot be deactivated or demoted, by themselves or anyone", async () => {
    const o = await ownerWithTwoStep();
    expect(await o.req("PATCH", `/api/users/${o.f.users.owner}`, { isActive: false })).toMatchObject({ status: 409 });
    expect(await o.req("PATCH", `/api/users/${o.f.users.owner}`, { role: "manager" })).toMatchObject({ status: 409 });
    expect(await o.f.auth.updateUser({ id: "someone-else", role: "owner", displayName: "x" }, o.f.users.owner, { isActive: false }).catch((e) => e.code)).toBe("last_owner");
    expect(await o.ownerRow()).toMatchObject({ role: "owner", isActive: true });
  });

  it("an owner resetting someone else's two-step verification revokes their recovery codes and tells them", async () => {
    let now = T0;
    const f = await makeApp({ now: () => now, auth: { mfaRequiredRoles: [] } });
    // The manager enrols and makes recovery codes.
    const enrol = await (await f.call("POST", "/api/me/mfa/enroll", "manager")).json();
    expect((await f.call("POST", "/api/me/mfa/confirm", "manager", { code: totp(base32Decode(enrol.secret), now) })).status).toBe(200);
    const { codes } = await (await f.call("POST", "/api/me/recovery-codes", "manager", { replaces: null })).json();
    expect(await f.repos.recoveryCodes.status(f.users.manager)).toMatchObject({ remaining: 10 });
    expect((await f.call("POST", `/api/users/${f.users.manager}/disable-mfa`, "owner")).status).toBe(200);
    expect(await f.repos.recoveryCodes.status(f.users.manager)).toMatchObject({ remaining: 0 });
    const mail = f.mailer.sent.filter((m) => m.tag === "security_mfa_reset_by_owner");
    expect(mail).toHaveLength(1);
    expect(mail[0]!.to).toEqual([EMAILS.manager]);
    now = new Date(T0.getTime() + 60_000);
    const r = await f.raw("POST", "/api/auth/login", { body: { email: EMAILS.manager, password: PASSWORD, recoveryCode: codes[0] } });
    expect(r.status).toBe(200); // two-step is off now, so the password alone signs in (and enrolment is offered again)
    expect(await f.repos.recoveryCodes.status(f.users.manager)).toMatchObject({ remaining: 0, total: 0 });
  });
});

describe("security emails", () => {
  it("cover each change and never contain codes, secrets or session references", async () => {
    const o = await ownerWithTwoStep();
    const { codes } = await newCodes(o);
    const begin = await o.req("POST", "/api/me/mfa/replace/begin");
    await o.req("POST", "/api/me/mfa/replace/confirm", { pending: begin.pending, code: totp(base32Decode(begin.secret), o.now()) });
    o.at(40);
    await o.signIn({ recoveryCode: codes[0] }, IPHONE);
    const ref = (await o.req("GET", "/api/me/sessions")).items.find((s: { current: boolean }) => !s.current).id;
    await o.req("POST", `/api/me/sessions/${ref}/revoke`);
    await o.req("POST", "/api/me/password", { currentPassword: PASSWORD, newPassword: "a brand new passphrase 77" });

    const tags = o.f.mailer.sent.map((m) => m.tag);
    expect(tags).toEqual(expect.arrayContaining([
      "security_mfa_enabled", "security_recovery_codes_generated", "security_mfa_replaced", "security_recovery_code_used",
      "security_session_revoked", "password_changed",
    ]));
    const all = JSON.stringify(o.f.mailer.sent);
    for (const c of codes) expect(all).not.toContain(c);
    expect(all).not.toContain(begin.secret);
    expect(all).not.toContain(begin.pending);
    expect(all).not.toContain(ref);
    for (const m of o.f.mailer.sent) expect(`${m.subject} ${m.text}`).not.toMatch(/!/); // house voice
    for (const m of o.f.mailer.sent.filter((x) => x.tag.startsWith("security_"))) expect(m.to).toEqual([EMAILS.owner]);
  });
});

describe("access control for Your Security", () => {
  const routes: [string, string][] = [
    ["GET", "/api/me/recovery-codes"], ["POST", "/api/me/recovery-codes"],
    ["POST", "/api/me/mfa/replace/begin"], ["POST", "/api/me/mfa/replace/confirm"],
    ["GET", "/api/me/sessions"], ["POST", "/api/me/sessions/revoke-others"], ["POST", `/api/me/sessions/${"a".repeat(32)}/revoke`],
  ];

  it.each(routes)("%s %s needs a signed-in person (401 without, 403 for an API token)", async (method, path) => {
    const f = await makeApp();
    expect((await f.call(method, path)).status).toBe(401);
    const r = await f.call(method, path, "ai_agent", method === "POST" ? { pending: "x".repeat(40), code: "123456" } : undefined);
    expect(r.status).toBe(403);
    expect((await r.json()).error).toBe("session_required");
  });

  it.each(routes.filter(([m]) => m === "POST"))("%s %s needs a recent identity check", async (method, path) => {
    let now = T0;
    const f = await makeApp({ now: () => now });
    await f.login("owner");
    now = new Date(T0.getTime() + 11 * 60_000);
    const r = await f.call(method, path, "owner", { pending: "x".repeat(40), code: "123456" });
    expect(r.status).toBe(401);
    expect((await r.json()).error).toBe("reauth_required");
  });

  it("refuses cross-site and non-JSON requests", async () => {
    const f = await makeApp();
    await f.login("owner");
    const cookie = `__Host-mbt_session=${f.cookies.owner}`;
    const cross = await f.raw("POST", "/api/me/recovery-codes", { body: {}, headers: { Cookie: cookie, Origin: "https://evil.example" } });
    expect(cross.status).toBe(403);
    const form = await f.raw("POST", "/api/me/sessions/revoke-others", { body: "a=1", headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" } });
    expect(form.status).toBe(415);
  });

  it("while two-step setup is still required, these routes stay closed", async () => {
    const f = await makeApp({ auth: { mfaRequiredRoles: ["owner", "manager"] } });
    for (const [method, path] of routes) {
      const r = await f.call(method, path, "owner", method === "POST" ? {} : undefined);
      expect(r.status, `${method} ${path}`).toBe(403);
      expect((await r.json()).error).toBe("mfa_enrollment_required");
    }
  });
});

describe("on PostgreSQL", () => {
  it("only keyed hashes are stored; regenerating revokes without deleting; the owner's password and authenticator are untouched", async () => {
    const db: Db = await pgliteDb(); await migrate(db);
    try {
      const o = await ownerWithTwoStep({ db });
      const before = await o.ownerRow();
      const { codes } = await newCodes(o);
      const rows = await db.query<{ code_hash: string; used_at: Date | null; revoked_at: Date | null }>(
        "SELECT code_hash, used_at, revoked_at FROM recovery_codes WHERE user_id = $1 ORDER BY id", [o.f.users.owner]);
      expect(rows).toHaveLength(10);
      const dump = JSON.stringify(rows);
      for (const c of codes) {
        expect(dump).not.toContain(c);
        expect(dump).not.toContain(c.replaceAll("-", ""));
        // Not a plain hash of the code: without MFA_ENCRYPTION_KEY the table is useless.
        expect(dump).not.toContain(createHash("sha256").update(c.replaceAll("-", "")).digest("hex"));
      }

      o.at(30);
      expect((await o.signIn({ recoveryCode: codes[0] })).status).toBe(200);
      o.at(60); await stepUp(o);
      await newCodes(o);
      const counts = (await db.query<{ total: number; used: number; revoked: number; live: number }>(
        `SELECT count(*)::int AS total, count(used_at)::int AS used, count(revoked_at)::int AS revoked,
                count(*) FILTER (WHERE used_at IS NULL AND revoked_at IS NULL)::int AS live FROM recovery_codes`))[0]!;
      expect(counts).toEqual({ total: 20, used: 1, revoked: 10, live: 10 }); // nothing deleted

      const after = await o.ownerRow();
      expect(after.passwordHash).toBe(before.passwordHash);
      expect(after.mfaSecretEnc).toBe(before.mfaSecretEnc);
      expect(after.mfaEnabled).toBe(true);
      o.at(90);
      expect((await o.signIn({ totp: o.code() })).status).toBe(200);
    } finally {
      await db.close();
    }
  });

  it("two simultaneous uses of one code: exactly one signs in", async () => {
    const db: Db = await pgliteDb(); await migrate(db);
    try {
      const o = await ownerWithTwoStep({ db });
      const { codes } = await newCodes(o);
      o.at(30);
      const results = await Promise.all([o.signIn({ recoveryCode: codes[0] }), o.signIn({ recoveryCode: codes[0] })]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    } finally {
      await db.close();
    }
  });
});
