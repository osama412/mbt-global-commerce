import { afterEach, describe, expect, it } from "vitest";
import { buildRuntime, migrate, type Runtime } from "../src/runtime.js";
import { pgliteDb, type Db } from "../src/db/sql.js";
import { hashPassword } from "../src/auth/passwords.js";
import { base32Decode, totp } from "../src/auth/totp.js";
import { AuthService, type SessionContext } from "../src/auth/service.js";
import { ResendMailer } from "../src/notify/email.js";
import { Notifier, type DeliveryRecord } from "../src/notify/notifier.js";
import { memoryRepositories } from "../src/db/memory.js";
import { AuditLog } from "../src/core/audit.js";
import { TEST_SCRYPT } from "./helpers.js";

/**
 * Security emails through the same wiring production uses (buildRuntime, PostgreSQL, ResendMailer),
 * with Resend replaced by a recorder. Guards against an action that silently sends nothing.
 */
const KEY = "re_12345678_abcdefghijklmnopqrstuvwx";
const FROM = "MBT Global Commerce <alerts@mail.example.com>";
const OWNER = "owner@example.test";
const PASSWORD = "correct horse battery staple";
const ENV = { NODE_ENV: "production", RESEND_API_KEY: KEY, EMAIL_FROM: FROM, MFA_ENCRYPTION_KEY: "7".repeat(64), PUBLIC_ORIGIN: "https://admin.example.com" } as NodeJS.ProcessEnv;

interface Sent { url: string; headers: Record<string, string>; body: { from: string; to: string[]; subject: string; text: string; html: string; tags: { name: string; value: string }[] } }

/** A stand-in for Resend: records each request and answers with the next scripted status (default 200). */
function fakeResend(script: { status: number; retryAfter?: string; name?: string }[] = []) {
  const sent: Sent[] = [];
  let n = 0;
  const fetchFn = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    const step = script[n++] ?? { status: 200 };
    if (step.status === 200) return new Response(JSON.stringify({ id: `msg_${n}` }), { status: 200 });
    return new Response(JSON.stringify({ name: step.name ?? "application_error", message: "x" }), {
      status: step.status, headers: step.retryAfter ? { "retry-after": step.retryAfter } : {},
    });
  }) as unknown as typeof fetch;
  const waits: number[] = [];
  const mailer = new ResendMailer({ apiKey: KEY, from: FROM, fetch: fetchFn, sleep: async (ms) => { waits.push(ms); } });
  return { sent, waits, mailer };
}

let dbs: Db[] = [];
afterEach(async () => { for (const d of dbs) await d.close(); dbs = []; });

/** Fire-and-forget emails: wait until the expected number has gone out. */
async function settle(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
}

async function production(script?: Parameters<typeof fakeResend>[0]) {
  const db = await pgliteDb(); await migrate(db); dbs.push(db);
  let now = new Date("2026-12-19T10:00:00Z");
  const resend = fakeResend(script);
  const logs: string[] = [];
  const origWarn = console.warn, origLog = console.log;
  console.warn = (m: string) => { logs.push(String(m)); };
  console.log = (m: string) => { logs.push(String(m)); };
  const rt: Runtime = buildRuntime(db, ENV, () => now, { mailer: resend.mailer });
  const restore = () => { console.warn = origWarn; console.log = origLog; };
  const owner = await rt.repos.users.create({ email: OWNER, displayName: "Store Owner", role: "owner", passwordHash: await hashPassword(PASSWORD, TEST_SCRYPT) });
  const manager = await rt.repos.users.create({ email: "manager@example.test", displayName: "Manager", role: "manager", passwordHash: await hashPassword(PASSWORD, TEST_SCRYPT) });
  const signIn = async (userId: string, extra: { totp?: string; recoveryCode?: string } = {}) => {
    const u = (await rt.repos.users.findById(userId))!;
    const r = await rt.auth.login({ email: u.email!, password: PASSWORD, ...extra });
    if (!r.ok) throw new Error(`sign-in refused: ${r.reason}`);
    return { token: r.sessionToken, ctx: async (): Promise<SessionContext> => (await rt.auth.authenticateSession(r.sessionToken))! };
  };
  const at = (s: number) => { now = new Date(Date.parse("2026-12-19T10:00:00Z") + s * 1000); };
  return { rt, resend, logs, restore, owner, manager, signIn, at, now: () => now };
}

const subjects = (s: Sent[]) => s.map((m) => m.body.subject);

describe("security emails through the production wiring", () => {
  it("every security action sends exactly one email through Resend, to the account's own address", async () => {
    const p = await production();
    try {
      const s1 = await p.signIn(p.owner.id);
      const enrol = await p.rt.auth.beginMfaEnrolment(await s1.ctx());
      let secret = base32Decode(enrol.secret);
      await p.rt.auth.confirmMfaEnrolment(await s1.ctx(), totp(secret, p.now()));
      await settle(() => p.resend.sent.length >= 1);
      expect(subjects(p.resend.sent)).toEqual(["Two-step verification is on"]);

      const { codes } = await p.rt.auth.generateRecoveryCodes(await s1.ctx(), null);
      await settle(() => p.resend.sent.length >= 2);
      expect(p.resend.sent.at(-1)!.body.subject).toBe("New recovery codes were created");

      p.at(40);
      const s2 = await p.signIn(p.owner.id, { recoveryCode: codes[0] });
      await settle(() => p.resend.sent.length >= 3);
      expect(p.resend.sent.at(-1)!.body.subject).toBe("A recovery code was used to sign in");

      const begin = await p.rt.auth.beginMfaReplacement(await s1.ctx());
      secret = base32Decode(begin.secret);
      await p.rt.auth.confirmMfaReplacement(await s1.ctx(), begin.pending, totp(secret, p.now()));
      await settle(() => p.resend.sent.length >= 4);
      expect(p.resend.sent.at(-1)!.body.subject).toBe("Your authenticator was replaced"); // s2 was signed out by it

      p.at(80);
      const s3 = await p.signIn(p.owner.id, { totp: totp(secret, p.now()) });
      const ref = (await p.rt.auth.listSessions(await s1.ctx())).find((x) => !x.current)!.id;
      await p.rt.auth.revokeSession(await s1.ctx(), ref);
      await settle(() => p.resend.sent.length >= 5);
      expect(p.resend.sent.at(-1)!.body.subject).toBe("A device was signed out");
      expect(await p.rt.auth.authenticateSession(s3.token)).toBeNull();

      p.at(120);
      await p.signIn(p.owner.id, { totp: totp(secret, p.now()) });
      expect(await p.rt.auth.revokeOtherSessions(await s1.ctx())).toBe(1);
      await settle(() => p.resend.sent.length >= 6);
      expect(p.resend.sent.at(-1)!.body.subject).toBe("Other devices were signed out");

      // An owner resetting another person's two-step verification emails that person.
      const m = await p.signIn(p.manager.id);
      const me = await p.rt.auth.beginMfaEnrolment(await m.ctx());
      await p.rt.auth.confirmMfaEnrolment(await m.ctx(), totp(base32Decode(me.secret), p.now()));
      await p.rt.auth.disableMfa(await s1.ctx(), p.manager.id);
      await settle(() => p.resend.sent.length >= 8);
      expect(p.resend.sent.at(-1)!.body.subject).toBe("Your two-step verification was reset");
      expect(p.resend.sent.at(-1)!.body.to).toEqual(["manager@example.test"]);

      const ownerMails = p.resend.sent.filter((x) => x.body.to[0] === OWNER);
      expect(ownerMails).toHaveLength(6);
      for (const x of ownerMails) expect(x.body.to).toEqual([OWNER]);
      expect(p.resend.sent.map((x) => x.body.tags[0]!.value)).toEqual([
        "security_mfa_enabled", "security_recovery_codes_generated", "security_recovery_code_used", "security_mfa_replaced",
        "security_session_revoked", "security_sessions_revoked", "security_mfa_enabled", "security_mfa_reset_by_owner",
      ]);
      void s2;
    } finally { p.restore(); }
  });

  it("the recovery-code email uses the same Resend request as the working password emails", async () => {
    const p = await production();
    try {
      const s = await p.signIn(p.owner.id);
      const e = await p.rt.auth.beginMfaEnrolment(await s.ctx());
      await p.rt.auth.confirmMfaEnrolment(await s.ctx(), totp(base32Decode(e.secret), p.now()));
      await p.rt.auth.generateRecoveryCodes(await s.ctx(), null);
      await p.rt.auth.changePassword(await s.ctx(), PASSWORD, "another long passphrase 42");
      await settle(() => p.resend.sent.length >= 3);
      const codes = p.resend.sent.find((x) => x.body.subject === "New recovery codes were created")!;
      const pw = p.resend.sent.find((x) => x.body.subject === "Your password was changed")!;
      expect(codes.url).toBe(pw.url);
      expect(codes.url).toBe("https://api.resend.com/emails");
      expect(codes.body.from).toBe(pw.body.from);
      expect(codes.body.to).toEqual(pw.body.to);
      expect(Object.keys(codes.headers).sort()).toEqual(Object.keys(pw.headers).sort());
      expect(codes.headers.Authorization).toBe(pw.headers.Authorization);
      expect(codes.body.tags[0]!.value).toMatch(/^[a-zA-Z0-9_-]{1,64}$/); // Resend's rule for tag values
    } finally { p.restore(); }
  });

  it("every outcome is recorded in the audit log (Activity) and the server log, with Resend's message id", async () => {
    const p = await production();
    try {
      const s = await p.signIn(p.owner.id);
      const e = await p.rt.auth.beginMfaEnrolment(await s.ctx());
      await p.rt.auth.confirmMfaEnrolment(await s.ctx(), totp(base32Decode(e.secret), p.now()));
      await p.rt.auth.generateRecoveryCodes(await s.ctx(), null);
      await settle(() => p.logs.filter((l) => l.includes("accepted by Resend")).length >= 2);
      await settle(() => false); // let the audit writes land
      const events = (await p.rt.audit.list(50)).filter((x) => x.action.startsWith("email."));
      expect(events.map((x) => [x.action, x.target])).toEqual(expect.arrayContaining([
        ["email.sent", "security_mfa_enabled"], ["email.sent", "security_recovery_codes_generated"],
      ]));
      expect(events.find((x) => x.target === "security_recovery_codes_generated")!.details).toMatchObject({ provider: "resend", providerId: "msg_2", attempts: 1 });
      expect(p.logs).toContain('Email "security_recovery_codes_generated" accepted by Resend (id msg_2)');
      expect(JSON.stringify(events)).not.toContain(OWNER); // no addresses in the trail
    } finally { p.restore(); }
  });

  it("a rate-limited send is retried after Retry-After with the same idempotency key, so it is delivered once", async () => {
    const p = await production([{ status: 200 }, { status: 429, retryAfter: "2", name: "rate_limit_exceeded" }, { status: 200 }]);
    try {
      const s = await p.signIn(p.owner.id);
      const e = await p.rt.auth.beginMfaEnrolment(await s.ctx());
      await p.rt.auth.confirmMfaEnrolment(await s.ctx(), totp(base32Decode(e.secret), p.now()));
      await settle(() => p.resend.sent.length >= 1);
      await p.rt.auth.generateRecoveryCodes(await s.ctx(), null);
      await settle(() => p.resend.sent.length >= 3);
      const tries = p.resend.sent.slice(1);
      expect(tries.map((x) => x.body.subject)).toEqual(["New recovery codes were created", "New recovery codes were created"]);
      expect(tries[0]!.headers["Idempotency-Key"]).toBe(tries[1]!.headers["Idempotency-Key"]);
      expect(p.resend.waits).toEqual([2000]);
      await settle(() => p.logs.some((l) => l.includes("after 2 attempts")));
      expect(p.logs).toContain('Email "security_recovery_codes_generated" accepted by Resend after 2 attempts (id msg_3)');
    } finally { p.restore(); }
  });

  it("a send that keeps failing is reported in the server log and the audit log, never silently dropped", async () => {
    const p = await production([{ status: 200 }, { status: 503 }, { status: 503 }, { status: 503 }]);
    try {
      const s = await p.signIn(p.owner.id);
      const e = await p.rt.auth.beginMfaEnrolment(await s.ctx());
      await p.rt.auth.confirmMfaEnrolment(await s.ctx(), totp(base32Decode(e.secret), p.now()));
      await settle(() => p.resend.sent.length >= 1);
      const r = await p.rt.auth.generateRecoveryCodes(await s.ctx(), null); // the action itself still succeeds
      expect(r.codes).toHaveLength(10);
      await settle(() => p.logs.some((l) => l.includes("not delivered")));
      expect(p.resend.sent).toHaveLength(4); // 1 + 3 attempts
      expect(p.logs).toContain('Email "security_recovery_codes_generated" not delivered after 3 attempts: Resend returned 503 (application_error)');
      await settle(() => false);
      const failed = (await p.rt.audit.list(50)).find((x) => x.action === "email.failed")!;
      expect(failed.target).toBe("security_recovery_codes_generated");
      expect(failed.details).toMatchObject({ reason: "Resend returned 503 (application_error)", attempts: 3 });
    } finally { p.restore(); }
  });

  it("a rejected request (for example a validation error) is not retried, and is reported", async () => {
    const { sent, mailer } = fakeResend([{ status: 422, name: "validation_error" }]);
    const r = await mailer.send({ to: [OWNER], subject: "s", text: "t", tag: "security_mfa_enabled" });
    expect(r).toEqual({ status: "failed", reason: "Resend returned 422 (validation_error)", attempts: 1 });
    expect(sent).toHaveLength(1);
  });

  it("a daily or monthly quota refusal is not retried, since a retry cannot fix it", async () => {
    const { sent, mailer } = fakeResend([{ status: 429, name: "daily_quota_exceeded" }]);
    const r = await mailer.send({ to: [OWNER], subject: "s", text: "t", tag: "x" });
    expect(r).toEqual({ status: "failed", reason: "Resend returned 429 (daily_quota_exceeded)", attempts: 1 });
    expect(sent).toHaveLength(1);
  });

  it("while an earlier attempt is still being processed (409), it waits and retries with the same key", async () => {
    const { sent, waits, mailer } = fakeResend([{ status: 409, name: "concurrent_idempotent_requests" }]);
    const r = await mailer.send({ to: [OWNER], subject: "s", text: "t", tag: "x" });
    expect(r).toEqual({ status: "sent", id: "msg_2", attempts: 2 });
    expect(waits).toEqual([1000]);
    expect(sent[0]!.headers["Idempotency-Key"]).toBe(sent[1]!.headers["Idempotency-Key"]);
    // A different 409 (the key was reused for another email) is a bug, not a delay: never retried.
    const other = fakeResend([{ status: 409, name: "invalid_idempotent_request" }]);
    expect(await other.mailer.send({ to: [OWNER], subject: "s", text: "t", tag: "x" })).toMatchObject({ status: "failed", attempts: 1 });
  });

  it("a timeout or network error is retried", async () => {
    let n = 0;
    const mailer = new ResendMailer({ apiKey: KEY, from: FROM, sleep: async () => undefined, fetch: (async () => {
      n++;
      if (n === 1) throw Object.assign(new Error("t"), { name: "TimeoutError" });
      if (n === 2) throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
    }) as unknown as typeof fetch });
    expect(await mailer.send({ to: [OWNER], subject: "s", text: "t", tag: "x" })).toEqual({ status: "sent", id: "ok", attempts: 3 });
  });
});

describe("silent failures are reported", () => {
  it("if a security email cannot even be prepared, the auth service reports it instead of hiding it", async () => {
    const repos = memoryRepositories();
    const errors: string[] = [];
    const broken = { securityChange: async () => { throw new RangeError("boom"); } } as never;
    const auth = new AuthService({
      users: repos.users, sessions: repos.sessions, apiTokens: repos.apiTokens, recoveryCodes: repos.recoveryCodes, audit: new AuditLog(repos.audit),
      mfaKey: Buffer.alloc(32, 7), notify: broken, onNotifyError: (l) => errors.push(l), config: { scrypt: TEST_SCRYPT, mfaRequiredRoles: [] },
    });
    const u = await repos.users.create({ email: OWNER, displayName: "O", role: "owner", passwordHash: await hashPassword(PASSWORD, TEST_SCRYPT) });
    const r = await auth.login({ email: u.email!, password: PASSWORD });
    if (!r.ok) throw new Error("login");
    const ctx = (await auth.authenticateSession(r.sessionToken))!;
    const e = await auth.beginMfaEnrolment(ctx);
    await auth.confirmMfaEnrolment(ctx, totp(base32Decode(e.secret), new Date()));
    await settle(() => errors.length > 0);
    expect(errors).toEqual(["Security email could not be prepared: RangeError"]);
  });

  it("without RESEND_API_KEY the email is recorded as not sent, so the cause is visible", async () => {
    const records: DeliveryRecord[] = [];
    const lines: string[] = [];
    const { LogMailer } = await import("../src/notify/email.js");
    const repos = memoryRepositories();
    const n = new Notifier({ mailer: new LogMailer({ production: true, log: () => undefined }), users: repos.users, publicOrigin: undefined, log: (l) => lines.push(l), onDelivery: (d) => { records.push(d); } });
    await n.securityChange({ email: OWNER, displayName: "O" }, { kind: "recovery_codes_generated", count: 10, previousRevoked: 0 });
    expect(records).toEqual([{ tag: "security_recovery_codes_generated", status: "logged", provider: "log" }]);
    expect(lines).toEqual(['Email "security_recovery_codes_generated" not sent: email is not configured (RESEND_API_KEY)']);
  });
});

describe("security email content", () => {
  it("never contains recovery codes, authenticator keys, setup links, passwords, session data or the API key", async () => {
    const p = await production();
    try {
      const s = await p.signIn(p.owner.id);
      const e = await p.rt.auth.beginMfaEnrolment(await s.ctx());
      await p.rt.auth.confirmMfaEnrolment(await s.ctx(), totp(base32Decode(e.secret), p.now()));
      const { codes } = await p.rt.auth.generateRecoveryCodes(await s.ctx(), null);
      p.at(40);
      await p.signIn(p.owner.id, { recoveryCode: codes[0] });
      const begin = await p.rt.auth.beginMfaReplacement(await s.ctx());
      await p.rt.auth.confirmMfaReplacement(await s.ctx(), begin.pending, totp(base32Decode(begin.secret), p.now()));
      const sessions = await p.rt.auth.listSessions(await s.ctx());
      await settle(() => p.resend.sent.length >= 4);
      const bodies = JSON.stringify(p.resend.sent.map((x) => x.body));
      for (const c of codes) { expect(bodies).not.toContain(c); expect(bodies).not.toContain(c.replaceAll("-", "")); }
      for (const secret of [e.secret, begin.secret, begin.pending, e.otpauthUri, begin.otpauthUri, PASSWORD, s.token, KEY, ...sessions.map((x) => x.id)]) {
        expect(bodies).not.toContain(secret);
      }
      expect(bodies).not.toMatch(/otpauth:|secret=/i);
      const audit = JSON.stringify(await p.rt.audit.list(100));
      for (const c of codes) expect(audit).not.toContain(c);
      expect(audit).not.toContain(KEY);
      const logs = p.logs.join("\n");
      for (const c of codes) expect(logs).not.toContain(c);
      expect(logs).not.toContain(KEY);
      expect(logs).not.toContain(OWNER);
    } finally { p.restore(); }
  });
});
