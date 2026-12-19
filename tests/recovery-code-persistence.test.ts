import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/api/app.js";
import { hashPassword } from "../src/auth/passwords.js";
import { base32Decode, totp } from "../src/auth/totp.js";
import { pgliteDb, postgresDb, type Db } from "../src/db/sql.js";
import { ResendMailer } from "../src/notify/email.js";
import { buildRuntime, migrate, pendingMigrations, type Runtime } from "../src/runtime.js";
import { TEST_SCRYPT } from "./helpers.js";

/**
 * Recovery codes must survive everything a real account goes through: server restarts, deployments,
 * several devices, authenticator replacement and email outages. These tests use the production wiring
 * (buildRuntime, PostgreSQL schema and repositories, the HTTP API) on an isolated, throwaway database:
 * a PGlite directory in the system temp folder, deleted afterwards. Resend is replaced by a recorder.
 *
 * Set TEST_DATABASE_URL to an empty, disposable PostgreSQL database to also run the restart and
 * concurrency tests against a real server (connection pool, row locks). Never point it at production.
 */

const PASSWORD = "correct horse battery staple";
const ENV = {
  NODE_ENV: "production", MFA_ENCRYPTION_KEY: "7".repeat(64), PUBLIC_ORIGIN: "https://admin.example.com",
  RESEND_API_KEY: "re_12345678_abcdefghijklmnopqrstuvwx", EMAIL_FROM: "MBT Global Commerce <alerts@mail.example.com>",
} as NodeJS.ProcessEnv;
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
const LAPTOP = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

type Json = { status: number; [k: string]: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Where the database lives between "server processes". */
interface Store { open(): Promise<Db>; cleanup(): Promise<void> }
const pgliteStore = (): Store => {
  const dir = mkdtempSync(join(tmpdir(), "mbt-recovery-"));
  return { open: () => pgliteDb(dir), cleanup: async () => rmSync(dir, { recursive: true, force: true }) };
};
const postgresStore = (url: string): Store => ({ open: async () => postgresDb(url, { max: 5 }), cleanup: async () => undefined });

/** Resend stand-in: answers each request with `answer()` (default: accepted). */
function fakeResend(answer: () => Response | Promise<Response> = () => new Response(JSON.stringify({ id: "msg" }), { status: 200 })) {
  const sent: { subject: string; text: string; tag: string }[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const b = JSON.parse(String(init.body));
    sent.push({ subject: b.subject, text: b.text, tag: b.tags[0].value });
    return answer();
  }) as unknown as typeof fetch;
  return { sent, mailer: new ResendMailer({ apiKey: ENV.RESEND_API_KEY!, from: ENV.EMAIL_FROM!, fetch: fetchFn, sleep: async () => undefined }) };
}

/**
 * A "server process" over a store. `restart()` stops it and starts a new one on the same data, the way
 * Railway replaces the container on a deployment: migrations are checked first (preDeploy), then the
 * runtime is built from scratch. Nothing is shared between processes except the database.
 */
async function harness(opts: { store?: Store; email?: string; resend?: ReturnType<typeof fakeResend>; tickMsPerCall?: boolean } = {}) {
  const store = opts.store ?? pgliteStore();
  const resend = opts.resend ?? fakeResend();
  let t = Date.parse("2026-12-19T10:00:00Z");
  const now = () => new Date(opts.tickMsPerCall ? ++t : t);
  const advance = (s: number) => { t += s * 1000; };

  // One test address per harness, so rate-limit counters kept in a shared test database never collide.
  const clientIp = `198.51.100.${Math.floor(Math.random() * 250) + 1}`;
  let db!: Db; let rt!: Runtime; let app!: ReturnType<typeof createApp>; let processes = 0;
  const start = async () => {
    db = await store.open();
    if ((await pendingMigrations(db)).length) await migrate(db); // preDeploy: npm run db:migrate:prod
    expect(await pendingMigrations(db)).toEqual([]);
    rt = buildRuntime(db, ENV, now, { mailer: resend.mailer });
    app = createApp({
      repos: rt.repos, approvals: rt.approvals, auth: rt.auth, limiter: rt.limiter, llm: rt.llm, notifier: rt.notifier,
      adapters: [], liveConfig: { liveModeEnabled: false, approvedChannels: new Set() },
      publicOrigin: ENV.PUBLIC_ORIGIN, clientIp: () => clientIp, emergencyStop: rt.emergencyStop, now,
    });
    processes++;
  };
  await start();

  const email = opts.email ?? "owner@example.test";
  const owner = await rt.repos.users.create({ email, displayName: "Store Owner", role: "owner", passwordHash: await hashPassword(PASSWORD, TEST_SCRYPT) });
  let secret: Buffer | null = null;
  /** A fresh 6-digit code: moves past the last 30-second window, since a code is accepted once. */
  const code = () => { advance(31); return totp(secret!, now()); };

  const send = async (method: string, path: string, cookie: string | null, body?: unknown, ua = IPHONE): Promise<Json> => {
    const headers: Record<string, string> = { "user-agent": ua };
    if (cookie) headers.Cookie = `__Host-mbt_session=${cookie}`;
    if (method !== "GET") headers["Content-Type"] = "application/json";
    const r = await app.request(path, { method, headers, ...(method !== "GET" ? { body: JSON.stringify(body ?? {}) } : {}) });
    const setCookie = /__Host-mbt_session=([^;]*)/.exec(r.headers.get("set-cookie") ?? "")?.[1];
    return { status: r.status, ...((await r.json().catch(() => ({}))) as object), ...(setCookie ? { cookie: setCookie } : {}) };
  };

  /** A browser on one device: its own session cookie, as Safari on the iPhone and Chrome on the laptop have. */
  const device = (ua: string) => {
    let cookie: string | null = null;
    const d = {
      get cookie() { return cookie; },
      async signIn(second: { totp?: string; recoveryCode?: string } = secret ? { totp: code() } : {}) {
        const r = await send("POST", "/api/auth/login", null, { email, password: PASSWORD, ...second }, ua);
        if (r.status === 200) cookie = r.cookie;
        return r;
      },
      req: (method: string, path: string, body?: unknown) => send(method, path, cookie, body, ua),
      /** The step-up prompt (password and 6-digit code), as the dashboard shows it before account changes. */
      async stepUp() { expect((await d.req("POST", "/api/auth/reauth", { password: PASSWORD, totp: code() })).status).toBe(200); },
      async signOut() { await d.req("POST", "/api/auth/logout"); cookie = null; },
      status: () => d.req("GET", "/api/me/recovery-codes"),
      /** As the dashboard does it: read the current set, then say which one the new set replaces. */
      async generate() {
        const s = await d.status();
        const r = await d.req("POST", "/api/me/recovery-codes", { replaces: s.createdAt });
        expect(r.status).toBe(201);
        return r as Json & { codes: string[]; createdAt: string };
      },
    };
    return d;
  };

  const iphone = device(IPHONE);
  // Owner setup as in production: two-step verification first.
  expect((await iphone.signIn({})).status).toBe(200);
  const enrol = await iphone.req("POST", "/api/me/mfa/enroll");
  secret = base32Decode(enrol.secret);
  expect((await iphone.req("POST", "/api/me/mfa/confirm", { code: code() })).status).toBe(200);

  return {
    store, resend, now, advance, code, device, iphone, owner, email,
    get db() { return db; }, get rt() { return rt; }, get processes() { return processes; },
    useSecret: (b32: string) => { secret = base32Decode(b32); },
    async restart() { await rt.close(); await start(); },
    async close() { await rt.close(); await store.cleanup(); },
    /** What PostgreSQL holds for this owner: the current set (live and used) and everything revoked. */
    async rows() {
      return (await db.query<{ live: number; used: number; revoked: number; sets: number }>(
        `SELECT count(*) FILTER (WHERE used_at IS NULL AND revoked_at IS NULL)::int AS live,
                count(*) FILTER (WHERE used_at IS NOT NULL AND revoked_at IS NULL)::int AS used,
                count(*) FILTER (WHERE revoked_at IS NOT NULL)::int AS revoked,
                count(DISTINCT created_at) FILTER (WHERE revoked_at IS NULL)::int AS sets
           FROM recovery_codes WHERE user_id = $1`, [owner.id]))[0]!;
    },
  };
}
type Harness = Awaited<ReturnType<typeof harness>>;

let open: Harness[] = [];
const make = async (...a: Parameters<typeof harness>) => { const h = await harness(...a); open.push(h); return h; };
beforeEach(() => { vi.spyOn(console, "log").mockImplementation(() => undefined); vi.spyOn(console, "warn").mockImplementation(() => undefined); });
afterEach(async () => { for (const h of open) await h.close(); open = []; vi.restoreAllMocks(); });

/** The API, the database and the two dashboard messages must all say the same thing. */
async function expectInSync(h: Harness, device: ReturnType<Harness["device"]>, expected: { remaining: number; total: number }) {
  const s = await device.status();
  expect(s).toMatchObject({ status: 200, available: true, ...expected });
  const db = await h.rows();
  expect(db.live).toBe(expected.remaining);
  expect(db.live + db.used).toBe(expected.total);
  expect(db.sets).toBe(expected.total ? 1 : 0); // never two live sets
  expect(dashboardMessages(s)).toEqual(expectedMessages(expected));
}

// ------------------------------------------------------------------------------------------------
// The dashboard's two places that talk about recovery codes, read from apps/dashboard/dashboard.js.
// Both must read GET /api/me/recovery-codes and decide on the same fields and thresholds; the
// browser-level check (iPhone and laptop) was run separately with Playwright.
const DASHBOARD = readFileSync(new URL("../apps/dashboard/dashboard.js", import.meta.url), "utf8");
function dashboardMessages(s: Json) {
  return {
    overviewNotice: s.available && s.total === 0 ? "none" : s.available && s.remaining <= 3 ? "low" : null,
    securityPage: s.total === 0 ? "none" : s.remaining <= 3 ? "low" : "ok",
  };
}
const expectedMessages = (e: { remaining: number; total: number }) => ({
  overviewNotice: e.total === 0 ? "none" : e.remaining <= 3 ? "low" : null,
  securityPage: e.total === 0 ? "none" : e.remaining <= 3 ? "low" : "ok",
});

describe("the dashboard reads one source for recovery codes", () => {
  it("the Overview notice and the Your security page both use GET /api/me/recovery-codes, with the same rules", () => {
    const notice = DASHBOARD.slice(DASHBOARD.indexOf("let recoveryNotice"), DASHBOARD.indexOf("let recoveryNotice") + 1200);
    expect(notice).toContain('api("/api/me/recovery-codes")');
    expect(notice).toContain("c.available && c.total === 0");
    expect(notice).toContain("c.available && c.remaining <= 3");
    const security = DASHBOARD.slice(DASHBOARD.indexOf("async security()"), DASHBOARD.indexOf("async security()") + 4000);
    expect(security).toContain('api("/api/me/recovery-codes")');
    expect(security).toContain("codes.total === 0");
    expect(security).toContain("codes.remaining <= 3");
    expect(security).toContain("${codes.remaining} of ${codes.total} unused");
    // Neither view keeps its own copy: no localStorage or sessionStorage anywhere in the dashboard.
    expect(DASHBOARD).not.toMatch(/localStorage|sessionStorage|indexedDB/);
  });
});

// ------------------------------------------------------------------------------------------------
async function restartAndDeploy(store: () => Store) {
  const h = await make({ store: store() });
  await expectInSync(h, h.iphone, { remaining: 0, total: 0 });
  const { codes, createdAt } = await h.iphone.generate();
  await expectInSync(h, h.iphone, { remaining: 10, total: 10 });

  await h.restart(); // server restart
  expect((await h.iphone.status())).toMatchObject({ remaining: 10, total: 10, createdAt }); // the same session survives too
  await h.restart(); // a deployment: preDeploy migration check, fresh process
  expect(h.processes).toBe(3);

  const phone2 = h.device(IPHONE);
  expect((await phone2.signIn({ recoveryCode: codes[0] })).recoveryCodesRemaining).toBe(9);
  await h.restart();
  await expectInSync(h, phone2, { remaining: 9, total: 10 });
  expect((await h.device(LAPTOP).signIn({ recoveryCode: codes[0] })).status).toBe(401); // still used up after a restart
  expect((await h.device(LAPTOP).signIn({ recoveryCode: codes[1] })).status).toBe(200);
  await expectInSync(h, phone2, { remaining: 8, total: 10 });
}

describe("1. persistence across restarts and deployments", () => {
  it("codes, their count and their used state survive server restarts and deployments (PostgreSQL schema)", async () => {
    await restartAndDeploy(pgliteStore);
  });

  it("a deployment that adds no migration changes nothing: the codes table and its rows are untouched", async () => {
    const h = await make();
    await h.iphone.generate();
    const before = await h.db.query("SELECT id, code_hash, created_at, used_at, revoked_at FROM recovery_codes ORDER BY id");
    await h.restart();
    expect(await h.db.query("SELECT id, code_hash, created_at, used_at, revoked_at FROM recovery_codes ORDER BY id")).toEqual(before);
  });
});

describe("2. persistence after authenticator replacement (and password changes)", () => {
  it("replacing the authenticator keeps every recovery code, stored and usable", async () => {
    const h = await make();
    const { codes } = await h.iphone.generate();
    const before = await h.db.query("SELECT code_hash, used_at, revoked_at FROM recovery_codes ORDER BY id");

    await h.iphone.stepUp();
    const begin = await h.iphone.req("POST", "/api/me/mfa/replace/begin");
    expect(begin.status).toBe(200);
    h.useSecret(begin.secret);
    expect((await h.iphone.req("POST", "/api/me/mfa/replace/confirm", { pending: begin.pending, code: h.code() })).status).toBe(200);

    expect(await h.db.query("SELECT code_hash, used_at, revoked_at FROM recovery_codes ORDER BY id")).toEqual(before);
    await expectInSync(h, h.iphone, { remaining: 10, total: 10 });
    expect((await h.device(LAPTOP).signIn({ recoveryCode: codes[3] })).status).toBe(200); // old codes still sign in
    expect((await h.device(LAPTOP).signIn()).status).toBe(200); // and so does the new authenticator
    await expectInSync(h, h.iphone, { remaining: 9, total: 10 });
  });

  it("changing the password keeps the recovery codes", async () => {
    const h = await make();
    const { codes } = await h.iphone.generate();
    const r = await h.iphone.req("POST", "/api/me/password", { currentPassword: PASSWORD, newPassword: "a different long passphrase 42" });
    expect(r.status).toBe(200);
    await expectInSync(h, h.iphone, { remaining: 10, total: 10 });
    const signIn = await h.device(LAPTOP).req("POST", "/api/auth/login", { email: h.email, password: "a different long passphrase 42", recoveryCode: codes[0] });
    expect(signIn.status).toBe(200);
  });
});

describe("3. persistence across devices and browser sessions", () => {
  it("the iPhone and the laptop see the same codes, before and after signing out and in again", async () => {
    const h = await make();
    const laptop = h.device(LAPTOP);
    expect((await laptop.signIn()).status).toBe(200);
    await expectInSync(h, laptop, { remaining: 0, total: 0 });

    const { codes, createdAt } = await h.iphone.generate();
    await expectInSync(h, laptop, { remaining: 10, total: 10 }); // created on the phone, visible on the laptop at once
    expect((await laptop.status()).createdAt).toBe(createdAt);

    await h.iphone.signOut();
    expect((await h.iphone.status()).status).toBe(401);
    expect((await h.iphone.signIn()).status).toBe(200);
    await expectInSync(h, h.iphone, { remaining: 10, total: 10 });

    const tablet = h.device(IPHONE);
    expect((await tablet.signIn({ recoveryCode: codes[9] })).status).toBe(200); // used on a third session
    await expectInSync(h, h.iphone, { remaining: 9, total: 10 });
    await expectInSync(h, laptop, { remaining: 9, total: 10 });
  });
});

describe("4. single use", () => {
  it("a code works once, for sign-in or for the step-up prompt, and never again", async () => {
    const h = await make();
    const { codes } = await h.iphone.generate();
    const a = h.device(LAPTOP);
    expect((await a.signIn({ recoveryCode: codes[0] })).status).toBe(200);
    const again = await h.device(LAPTOP).signIn({ recoveryCode: codes[0] });
    expect(again).toMatchObject({ status: 401, error: "invalid_recovery_code" });
    // Typed differently (lower case, spaces): still the same, used-up code.
    expect((await h.device(LAPTOP).signIn({ recoveryCode: codes[0]!.toLowerCase().replaceAll("-", " ") })).status).toBe(401);

    expect((await a.req("POST", "/api/auth/reauth", { password: PASSWORD, totp: codes[1] })).status).toBe(200);
    expect((await a.req("POST", "/api/auth/reauth", { password: PASSWORD, totp: codes[1] })).status).toBe(401);
    await expectInSync(h, a, { remaining: 8, total: 10 });
  });

  it("the same code sent from two devices at the same moment signs in only one of them", async () => {
    const h = await make();
    const { codes } = await h.iphone.generate();
    const results = await Promise.all([h.device(LAPTOP).signIn({ recoveryCode: codes[5] }), h.device(IPHONE).signIn({ recoveryCode: codes[5] })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    await expectInSync(h, h.iphone, { remaining: 9, total: 10 });
  });
});

describe("5. a new set replaces the old one", () => {
  it("every earlier code stops working; the old rows are kept as revoked history, never deleted", async () => {
    const h = await make();
    const first = await h.iphone.generate();
    expect((await h.device(LAPTOP).signIn({ recoveryCode: first.codes[0] })).status).toBe(200);
    await expectInSync(h, h.iphone, { remaining: 9, total: 10 });

    const second = await h.iphone.generate();
    expect(second.previousRevoked).toBe(9);
    expect(second.codes.filter((c) => first.codes.includes(c))).toEqual([]);
    await expectInSync(h, h.iphone, { remaining: 10, total: 10 });
    expect(await h.rows()).toMatchObject({ live: 10, revoked: 10 });

    expect((await h.device(LAPTOP).signIn({ recoveryCode: first.codes[1] })).status).toBe(401);
    expect((await h.device(LAPTOP).signIn({ recoveryCode: second.codes[1] })).status).toBe(200);
  });
});

describe("6. Overview, Your security and the database agree at every step", () => {
  it("none, full, low and replaced: the same numbers everywhere", async () => {
    const h = await make();
    await expectInSync(h, h.iphone, { remaining: 0, total: 0 });
    const { codes } = await h.iphone.generate();
    await expectInSync(h, h.iphone, { remaining: 10, total: 10 });
    for (let i = 0; i < 7; i++) {
      expect((await h.device(LAPTOP).signIn({ recoveryCode: codes[i] })).status).toBe(200);
      h.advance(16 * 60); // stay clear of the sign-in rate limit, as separate days would
    }
    const d = h.device(IPHONE); expect((await d.signIn()).status).toBe(200);
    await expectInSync(h, d, { remaining: 3, total: 10 });
    expect(dashboardMessages(await d.status())).toEqual({ overviewNotice: "low", securityPage: "low" });
    await d.generate();
    await expectInSync(h, d, { remaining: 10, total: 10 });
    expect(dashboardMessages(await d.status())).toEqual({ overviewNotice: null, securityPage: "ok" });
  });
});

describe("7. codes are created even when email delivery fails", () => {
  const cases: [string, () => Response | Promise<Response>][] = [
    ["Resend is down (503 on every attempt)", () => new Response(JSON.stringify({ name: "application_error" }), { status: 503 })],
    ["Resend refuses the key (401)", () => new Response(JSON.stringify({ name: "validation_error", message: "API key is invalid" }), { status: 401 })],
    ["the network fails", () => { throw new TypeError("fetch failed"); }],
  ];
  for (const [name, answer] of cases) {
    it(`${name}: the codes are saved and shown, and the failure is recorded`, async () => {
      const resend = fakeResend(answer);
      const h = await make({ resend });
      const r = await h.iphone.generate();
      expect(r.codes).toHaveLength(10);
      await expectInSync(h, h.iphone, { remaining: 10, total: 10 });
      for (let i = 0; i < 100 && !(await h.rt.audit.list(5)).some((e) => e.action === "email.failed" && e.target === "security_recovery_codes_generated"); i++) {
        await new Promise((res) => setTimeout(res, 10));
      }
      const actions = (await h.rt.audit.list(20)).map((e) => `${e.action} ${e.target}`);
      expect(actions).toContain(`auth.recovery_codes_generated ${h.owner.id}`);
      expect(actions).toContain("email.failed security_recovery_codes_generated");
      expect((await h.device(LAPTOP).signIn({ recoveryCode: r.codes[0] })).status).toBe(200); // and they work
      // The attempted email never carries the codes.
      for (const m of resend.sent) for (const c of r.codes) expect(`${m.subject} ${m.text}`).not.toContain(c);
    });
  }

  it("a mailer that throws does not stop the codes either", async () => {
    const resend = fakeResend();
    resend.mailer.send = async () => { throw new Error("unexpected"); };
    const h = await make({ resend });
    const r = await h.iphone.generate();
    await expectInSync(h, h.iphone, { remaining: 10, total: 10 });
    expect((await h.device(LAPTOP).signIn({ recoveryCode: r.codes[0] })).status).toBe(200);
  });
});

/**
 * Overlapping "create recovery codes" requests: a double tap on the iPhone and taps on the laptop, all sent
 * after looking at the same set. Exactly one may succeed; every other one is refused with 409 and changes
 * nothing, so nobody is shown codes that were already replaced, and no request fails with 500.
 */
async function overlappingRequests(h: Harness, devices: ReturnType<Harness["device"]>[]) {
  const seen = (await devices[0]!.status()).createdAt as string | null;
  const emailsBefore = h.resend.sent.length;
  const auditBefore = (await h.rt.audit.list(500)).filter((e) => e.action === "auth.recovery_codes_generated" && e.target === h.owner.id).length;
  const results = await Promise.all(devices.map((d) => d.req("POST", "/api/me/recovery-codes", { replaces: seen })));
  expect(results.map((r) => r.status).filter((s) => s !== 201 && s !== 409)).toEqual([]); // never 500
  const created = results.filter((r) => r.status === 201);
  const refused = results.filter((r) => r.status === 409);
  expect(created).toHaveLength(1);
  for (const r of refused) {
    expect(r.error).toBe("recovery_codes_changed");
    expect(r.codes).toBeUndefined(); // a refused request shows no codes
  }
  const winner = created[0]!;
  // Exactly one live set: the codes that were shown.
  await expectInSync(h, devices[0]!, { remaining: 10, total: 10 });
  expect((await devices[0]!.status()).createdAt).toBe(winner.createdAt);
  // Recorded once; one email; the audit chain verifies.
  const auditAfter = (await h.rt.audit.list(500)).filter((e) => e.action === "auth.recovery_codes_generated" && e.target === h.owner.id).length;
  expect(auditAfter - auditBefore).toBe(1);
  for (let i = 0; i < 100 && h.resend.sent.length < emailsBefore + 1; i++) await new Promise((r) => setTimeout(r, 10));
  expect(h.resend.sent.slice(emailsBefore).filter((m) => m.tag === "security_recovery_codes_generated")).toHaveLength(1);
  expect(await h.rt.audit.verify()).toBe(true);
  return winner as Json & { codes: string[]; createdAt: string };
}

async function concurrentGeneration(store: () => Store, rounds: number, email?: string) {
  const h = await make({ store: store(), tickMsPerCall: true, ...(email ? { email } : {}) });
  const laptop = h.device(LAPTOP);
  expect((await laptop.signIn()).status).toBe(200);
  const taps = [h.iphone, h.iphone, h.iphone, h.iphone, h.iphone, laptop, laptop, laptop];
  let previous: (Json & { codes: string[]; createdAt: string }) | null = null;
  let first: string[] | null = null;
  for (let round = 0; round < rounds; round++) {
    if (round > 0) h.advance(61); // a minute apart: eight requests a round stay under the 30-per-minute limit
    if (round > 0 && round % 4 === 0) { await h.iphone.stepUp(); await laptop.stepUp(); } // stay inside the step-up window
    const winner = await overlappingRequests(h, taps);
    expect(await h.rows()).toMatchObject({ live: 10, revoked: round * 10, sets: 1 });
    if (previous) { // the set shown in the previous round is fully revoked (checked in the database, not by trying
      // codes: five wrong recovery codes would lock the account, as they should)
      const [left] = await h.db.query<{ n: number }>("SELECT count(*)::int AS n FROM recovery_codes WHERE user_id = $1 AND created_at = $2 AND revoked_at IS NULL", [h.owner.id, previous.createdAt]);
      expect(left!.n).toBe(0);
    }
    first ??= winner.codes;
    previous = winner;
  }
  if (rounds > 1) expect((await h.device(IPHONE).signIn({ recoveryCode: first![0] })).status).toBe(401); // replaced long ago
  expect((await h.device(IPHONE).signIn({ recoveryCode: previous!.codes[0] })).status).toBe(200);
}

describe("8. simultaneous and duplicate generation requests", () => {
  it("eight overlapping requests from two devices: one set of ten, seven clear refusals, no server error", async () => {
    await concurrentGeneration(pgliteStore, 3);
  });

  it("a device showing an older set cannot replace a newer one made elsewhere; it is told to look again", async () => {
    const h = await make();
    const laptop = h.device(LAPTOP);
    expect((await laptop.signIn()).status).toBe(200);
    const seenOnPhone = (await h.iphone.status()).createdAt; // the iPhone shows "no recovery codes"
    const made = await laptop.generate(); // meanwhile the laptop creates a set
    const late = await h.iphone.req("POST", "/api/me/recovery-codes", { replaces: seenOnPhone });
    expect(late).toMatchObject({ status: 409, error: "recovery_codes_changed" });
    expect(late.codes).toBeUndefined();
    await expectInSync(h, h.iphone, { remaining: 10, total: 10 });
    expect((await h.iphone.status()).createdAt).toBe(made.createdAt);
    expect((await h.device(IPHONE).signIn({ recoveryCode: made.codes[0] })).status).toBe(200); // the laptop's codes still work
  });

  it("the server asks which set is being replaced; a request that does not say is refused and changes nothing", async () => {
    const h = await make();
    const { codes } = await h.iphone.generate();
    for (const body of [{}, { replaces: "yesterday" }, { replaces: 12 }]) {
      expect((await h.iphone.req("POST", "/api/me/recovery-codes", body)).status).toBe(400);
    }
    await expectInSync(h, h.iphone, { remaining: 10, total: 10 });
    expect((await h.device(LAPTOP).signIn({ recoveryCode: codes[0] })).status).toBe(200);
  });

  it("a request whose clock reads earlier than the newest set still succeeds, dated after that set", async () => {
    // This used to fail: the revocation was dated before the newer set and the database refused it (500).
    const h = await make();
    const repo = h.rt.repos.recoveryCodes;
    const hashes = (n: number) => Array.from({ length: 10 }, (_, i) => (n * 16 + i).toString(16).padStart(64, "0"));
    const later = "2026-12-19T10:00:00.002Z", earlier = "2026-12-19T10:00:00.001Z";
    expect(await repo.replaceForUser(h.owner.id, hashes(1), later, null)).toMatchObject({ ok: true });
    expect(await repo.replaceForUser(h.owner.id, hashes(2), earlier, later)).toEqual({ ok: true, previousRevoked: 10, createdAt: later });
    const bad = await h.db.query("SELECT count(*)::int AS n FROM recovery_codes WHERE revoked_at < created_at OR used_at < created_at");
    expect(bad).toEqual([{ n: 0 }]);
    expect(await h.rows()).toMatchObject({ live: 10, revoked: 10, sets: 1 });
  });
});

describe("the dashboard blocks double taps", () => {
  it("one request at a time, the button disabled while it runs, and the set being replaced sent along", () => {
    const handler = DASHBOARD.slice(DASHBOARD.indexOf('sec?.dataset.sec === "codes"'), DASHBOARD.indexOf('sec?.dataset.sec === "copy-codes"'));
    expect(handler).toMatch(/if \(codesInFlight\) return;\s+codesInFlight = true; sec\.disabled = true;/);
    expect(handler).toMatch(/finally \{ codesInFlight = false; sec\.disabled = false; \}/);
    expect(handler).toContain('body: JSON.stringify({ replaces: status.createdAt })');
    expect(handler).toContain('err.body?.error === "recovery_codes_changed"');
    expect(DASHBOARD).toContain("let codesInFlight = false;");
  });
});

const REAL_PG = process.env.TEST_DATABASE_URL;
describe.runIf(!!REAL_PG)("on a real PostgreSQL server (TEST_DATABASE_URL)", () => {
  const unique = () => `owner-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;
  it("1. restarts and deployments", async () => {
    const store = postgresStore(REAL_PG!);
    const h = await make({ store, email: unique() });
    const { codes } = await h.iphone.generate();
    await h.restart(); await h.restart();
    await expectInSync(h, h.iphone, { remaining: 10, total: 10 });
    expect((await h.device(LAPTOP).signIn({ recoveryCode: codes[0] })).status).toBe(200);
    await h.restart();
    await expectInSync(h, h.iphone, { remaining: 9, total: 10 });
  });
  // Repeated rounds of overlapping requests through a connection pool with real row locks.
  it("8. overlapping generation requests, repeated", async () => {
    await concurrentGeneration(() => postgresStore(REAL_PG!), Number(process.env.TEST_ROUNDS ?? 25), unique());
  }, 120_000);
});
