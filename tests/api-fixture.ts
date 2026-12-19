import { createApp, loadStaticFiles } from "../src/api/app.js";
import { EmergencyStop } from "../src/core/ops.js";
import { Scheduler, type JobSpec } from "../src/ops/scheduler.js";
import type { BackupFile } from "../src/ops/backup.js";
import { RATE_RULES, RateLimiter, type RateRules } from "../src/api/rate-limit.js";
import { AuthService, type AuthConfig } from "../src/auth/service.js";
import { hashPassword } from "../src/auth/passwords.js";
import { ApprovalService } from "../src/core/approvals.js";
import { AuditLog } from "../src/core/audit.js";
import { memoryRepositories } from "../src/db/memory.js";
import { postgresRepositories } from "../src/db/postgres.js";
import { AI_AGENT_USER_ID, type Repositories } from "../src/db/repositories.js";
import type { Db } from "../src/db/sql.js";
import { seedDemoOrders, seedDemoStore } from "../src/db/seed.js";
import { ShopifyAdapter } from "../src/marketplaces/adapters/shopify.js";
import { createAmazonAdapter, createEbayAdapter, createWalmartAdapter } from "../src/marketplaces/adapters/stubs.js";
import type { StructuredLlm } from "../src/ai/llm.js";
import { FakeLlm, TEST_SCRYPT } from "./helpers.js";
import { LogMailer } from "../src/notify/email.js";
import { Notifier } from "../src/notify/notifier.js";

export type TestRole = "owner" | "manager" | "analyst" | "ai_agent";
export const PASSWORD = "correct horse battery staple";
export const EMAILS = { owner: "owner@mbt.test", manager: "manager@mbt.test", analyst: "analyst@mbt.test" } as const;
export const MFA_KEY = Buffer.alloc(32, 7);

export interface FixtureOptions {
  llm?: StructuredLlm;
  now?: () => Date;
  rateRules?: Partial<RateRules>;
  auth?: Partial<AuthConfig>;
  /** Run against Postgres (PGlite) instead of the in-memory repositories. */
  db?: Db;
  seedOrders?: boolean;
  /** Build the model from the repositories (e.g. a MeteredLlm over repos.aiUsage). */
  makeLlm?: (repos: Repositories, now: () => Date) => StructuredLlm;
  shopify?: ShopifyAdapter;
  shopifyWebhookSecret?: string;
  healthCheck?: () => Promise<boolean>;
  /** Owner-setup options as production wires them (OWNER_SETUP_TOKEN, OWNER_EMAIL, no generated codes). */
  setup?: { setupToken?: string; generateSetupCodes?: boolean; ownerEmail?: string; onSignInRefused?: (r: import("../src/auth/diagnostics.js").SignInRefusal) => void };
  jobs?: JobSpec[];
  backup?: { create: () => Promise<BackupFile>; emailed: boolean };
}

/**
 * A full app wired like production: people sign in with email + password and get a
 * session cookie; the AI service account uses a bearer token. `call(method, path, role)`
 * sends the right credential for the role.
 */
export async function makeApp(opts: FixtureOptions = {}) {
  let clock = opts.now ?? (() => new Date());
  const now = () => clock();
  const repos: Repositories = opts.db ? postgresRepositories(opts.db) : memoryRepositories(now);
  const audit = new AuditLog(repos.audit, now);
  const mailer = new LogMailer({ production: false, log: () => undefined });
  const notifier = new Notifier({ mailer, users: repos.users, publicOrigin: "https://admin.mbt.test", batchMs: 60_000 });
  const emergencyStop = new EmergencyStop({ repo: repos.ops, audit, now, onChange: (s) => { void notifier.emergencyStopChanged(s, "Tester"); } });
  const approvals = new ApprovalService({ repo: repos.approvals, audit, now, isStopped: () => emergencyStop.isActive(), onRequested: (r) => notifier.approvalRequested(r) });
  const scheduler = new Scheduler({ ops: repos.ops, stop: emergencyStop, jobs: opts.jobs ?? [], now });
  const auth = new AuthService({
    users: repos.users, sessions: repos.sessions, apiTokens: repos.apiTokens, oneTimeTokens: repos.oneTimeTokens, recoveryCodes: repos.recoveryCodes, notify: notifier,
    audit, mfaKey: MFA_KEY, now, ...opts.setup,
    // Most suites test other things; mandatory two-step verification has its own tests (opts.auth overrides).
    config: { scrypt: TEST_SCRYPT, mfaRequiredRoles: [], ...opts.auth },
  });
  const limiter = new RateLimiter(repos.rateLimits, now);
  await seedDemoStore(repos.commerce);
  if (opts.seedOrders) await seedDemoOrders(repos.commerce, now());

  const hash = await hashPassword(PASSWORD, TEST_SCRYPT);
  const users = {} as Record<Exclude<TestRole, "ai_agent">, string>;
  for (const role of ["owner", "manager", "analyst"] as const) {
    users[role] = (await repos.users.create({ email: EMAILS[role], displayName: role, role, passwordHash: hash })).id;
  }
  const aiToken = (await auth.issueApiToken({ id: users.owner, role: "owner", displayName: "owner" }, AI_AGENT_USER_ID, "tests", null)).token;

  const app = createApp({
    repos, approvals, auth, limiter, llm: opts.makeLlm?.(repos, now) ?? opts.llm ?? new FakeLlm(),
    adapters: [opts.shopify ?? new ShopifyAdapter(null), createAmazonAdapter(), createWalmartAdapter(), createEbayAdapter()],
    notifier, shopify: opts.shopify ?? new ShopifyAdapter(null), shopifyWebhookSecret: opts.shopifyWebhookSecret, healthCheck: opts.healthCheck,
    liveConfig: { liveModeEnabled: false, approvedChannels: new Set() },
    dashboardHtml: "<!doctype html><title>dash</title>",
    staticFiles: loadStaticFiles(),
    rateRules: { ...RATE_RULES, ...opts.rateRules },
    now,
    clientIp: (c) => c.req.header("x-test-ip") ?? "203.0.113.1",
    emergencyStop, scheduler, backup: opts.backup,
  });

  const cookies: Partial<Record<TestRole, string>> = {};
  const COOKIE_NAME = "__Host-mbt_session";

  const raw = (method: string, path: string, init: { body?: unknown; headers?: Record<string, string> } = {}) =>
    app.request(path, {
      method,
      headers: { ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}), ...init.headers },
      ...(init.body !== undefined ? { body: typeof init.body === "string" ? init.body : JSON.stringify(init.body) } : {}),
    });

  async function login(role: Exclude<TestRole, "ai_agent">, extra: Record<string, unknown> = {}) {
    const res = await raw("POST", "/api/auth/login", { body: { email: EMAILS[role], password: PASSWORD, ...extra } });
    const set = res.headers.get("set-cookie") ?? "";
    const m = new RegExp(`${COOKIE_NAME}=([^;]+)`).exec(set);
    if (m) cookies[role] = m[1]!;
    return res;
  }

  /** Authenticated call: cookie session for people, bearer token for the AI service account. */
  async function call(method: string, path: string, role?: TestRole, body?: unknown, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { ...headers };
    if (role === "ai_agent") h.Authorization = `Bearer ${aiToken}`;
    else if (role) {
      if (!cookies[role]) {
        const r = await login(role);
        if (r.status !== 200) throw new Error(`fixture login failed for ${role}: ${r.status}`);
      }
      h.Cookie = `${COOKIE_NAME}=${cookies[role]}`;
    }
    // Like the dashboard client, state-changing calls always send a JSON body.
    return raw(method, path, { body: body === undefined && method !== "GET" ? {} : body, headers: h });
  }

  return {
    app, repos, approvals, auth, audit, users, aiToken, call, raw, login, cookies, mailer, notifier, emergencyStop, scheduler,
    setClock: (fn: () => Date) => { clock = fn; },
  };
}
