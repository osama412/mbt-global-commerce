import { describe, expect, it } from "vitest";
import { AuthError, AuthService, MFA_KEY_MISMATCH_MESSAGE, mfaKeyReport } from "../src/auth/service.js";
import { base32Decode, totp } from "../src/auth/totp.js";
import { AuditLog } from "../src/core/audit.js";
import { LogMailer } from "../src/notify/email.js";
import { Notifier } from "../src/notify/notifier.js";
import { EMAILS, MFA_KEY, PASSWORD, makeApp } from "./api-fixture.js";
import { TEST_SCRYPT } from "./helpers.js";

/**
 * F1: a server started with a different MFA_ENCRYPTION_KEY than the one the authenticators were set up with.
 * Sign-in must be refused clearly (503, not a 500), never counted as a failure or lock the account,
 * change nothing, and reveal no key or secret. A start-up check reports it, read-only.
 */
const OTHER_KEY = Buffer.alloc(32, 9);

async function setup() {
  let now = new Date("2026-12-19T10:00:00Z");
  const f = await makeApp({ now: () => now, auth: { mfaRequiredRoles: ["owner"] } });
  const enrol = await (await f.call("POST", "/api/me/mfa/enroll", "owner")).json();
  const secret = base32Decode(enrol.secret as string);
  expect((await f.call("POST", "/api/me/mfa/confirm", "owner", { code: totp(secret, now) })).status).toBe(200);
  const codes = (await (await f.call("POST", "/api/me/recovery-codes", "owner", { replaces: null })).json()).codes as string[];
  const service = (key: Buffer | null) => new AuthService({
    users: f.repos.users, sessions: f.repos.sessions, apiTokens: f.repos.apiTokens, oneTimeTokens: f.repos.oneTimeTokens,
    recoveryCodes: f.repos.recoveryCodes, audit: new AuditLog(f.repos.audit, () => now), mfaKey: key, now: () => now,
    config: { scrypt: TEST_SCRYPT, mfaRequiredRoles: ["owner"] },
  });
  const advance = (ms: number) => { now = new Date(now.getTime() + ms); };
  return { f, secret, codes, service, advance, now: () => now };
}

const refusal = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { return e; }
  throw new Error("expected a refusal");
};

describe("F1: MFA encryption key mismatch", () => {
  it("the start-up check passes with the right key and names the affected accounts (masked) with another", async () => {
    const { service } = await setup();
    const ok = await service(MFA_KEY).mfaKeyStatus();
    expect(ok).toEqual({ keySet: true, accounts: 1, mismatched: [] });
    expect(mfaKeyReport(ok)[0]).toMatch(/opens the two-step secrets of all 1 account/);

    const bad = await service(OTHER_KEY).mfaKeyStatus();
    expect(bad.mismatched).toEqual([{ role: "owner", email: expect.stringContaining("•••") }]);
    const lines = mfaKeyReport(bad).join("\n");
    expect(lines).toMatch(/WARNING MFA key check: MFA_ENCRYPTION_KEY does not match the stored two-step secrets of 1 of 1/);
    expect(lines).not.toContain(EMAILS.owner);
    expect(lines).not.toContain(MFA_KEY.toString("hex"));
    expect(lines).not.toContain(OTHER_KEY.toString("hex"));

    const none = await service(null).mfaKeyStatus();
    expect(none.keySet).toBe(false);
    expect(mfaKeyReport(none)[0]).toMatch(/is not set/);
  });

  it("sign-in with the right password and a valid code is refused with a clear 503, never counted, never locking", async () => {
    const { f, secret, service, advance, now } = await setup();
    const wrongKey = service(OTHER_KEY);
    for (let i = 0; i < 8; i++) { // more than the 5 failures that would lock the account
      advance(31_000);
      const e = await refusal(wrongKey.login({ email: EMAILS.owner, password: PASSWORD, totp: totp(secret, now()) }));
      expect(e).toBeInstanceOf(AuthError);
      expect((e as AuthError).status).toBe(503);
      expect((e as AuthError).code).toBe("mfa_unavailable");
      expect((e as AuthError).message).toBe(MFA_KEY_MISMATCH_MESSAGE);
    }
    const owner = (await f.repos.users.findById(f.users.owner))!;
    expect(owner.failedLoginCount).toBe(0);
    expect(owner.lockedUntil).toBeNull();
    const events = (await f.audit.list(200)).filter((e) => e.target === f.users.owner);
    expect(events.filter((e) => e.action === "auth.mfa_key_mismatch")).toHaveLength(8);
    expect(events.some((e) => e.action === "auth.login_failed" || e.action === "auth.account_locked")).toBe(false);

    // Nothing changed: with the original key the same owner signs in normally.
    advance(31_000);
    const r = await service(MFA_KEY).login({ email: EMAILS.owner, password: PASSWORD, totp: totp(secret, now()) });
    expect(r.ok).toBe(true);
  });

  it("a recovery code is refused the same way and stays unused", async () => {
    const { codes, service } = await setup();
    const e = await refusal(service(OTHER_KEY).login({ email: EMAILS.owner, password: PASSWORD, recoveryCode: codes[0] }));
    expect((e as AuthError).status).toBe(503);
    const r = await service(MFA_KEY).login({ email: EMAILS.owner, password: PASSWORD, recoveryCode: codes[0] });
    expect(r.ok).toBe(true);
    expect(r.ok && r.recoveryCodesRemaining).toBe(9);
  });

  it("a wrong password is still a wrong password: the key is never consulted before the password is proven", async () => {
    const { f, secret, service, now } = await setup();
    const r = await service(OTHER_KEY).login({ email: EMAILS.owner, password: "not the password at all", totp: totp(secret, now()) });
    expect(r.ok).toBe(false);
    expect((await f.audit.list(50)).some((e) => e.action === "auth.mfa_key_mismatch")).toBe(false);
  });

  it("the owner alert email explains the fix and contains no key, secret or address of another account", async () => {
    const { f } = await setup();
    const sent: { subject: string; text: string; to: string[] }[] = [];
    const mailer = new LogMailer({ production: false, log: () => undefined });
    mailer.send = async (m) => { sent.push(m); return { status: "sent", id: "test" }; };
    await new Notifier({ mailer, users: f.repos.users, publicOrigin: undefined }).mfaKeyMismatch(1, 1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual([EMAILS.owner]);
    expect(sent[0]!.text).toMatch(/original key is put back/);
    expect(sent[0]!.text).not.toMatch(/[0-9a-f]{64}/);
  });
});
