import type { ApprovalRequest, ApprovalStatus } from "../core/approvals.js";
import type { AuditEvent } from "../core/audit.js";
import type { StockLevel } from "../core/inventory.js";
import type { Order, SalesHistory } from "../core/order.js";
import type { Channel, Product, ProductStatus } from "../core/product.js";
import type { Role } from "../core/rbac.js";

/**
 * Persistence contracts. Two implementations: MemoryRepositories (unit tests) and
 * PostgresRepositories (development via PGlite, production via PostgreSQL). Both
 * pass the same contract suite in tests/repositories.test.ts.
 */

export interface ProductFilter {
  status?: ProductStatus | undefined;
  category?: string | undefined;
  q?: string | undefined;
}

export interface CommerceRepository {
  listProducts(filter?: ProductFilter): Promise<Product[]>;
  getProduct(sku: string): Promise<Product | undefined>;
  /** Validates with ProductSchema and enforces status transitions. */
  upsertProduct(input: unknown): Promise<Product>;
  getStock(sku: string): Promise<StockLevel | undefined>;
  setStock(level: StockLevel): Promise<void>;
  listStock(): Promise<StockLevel[]>;
  getHistory(sku: string): Promise<SalesHistory>;
  setHistory(h: SalesHistory): Promise<void>;
  getOrder(channel: Channel, externalId: string): Promise<Order | undefined>;
  saveOrder(order: Order): Promise<void>;
  listOrders(): Promise<Order[]>;
  /**
   * Run fn atomically. Inside, stock reads lock their rows (SELECT ... FOR UPDATE),
   * so concurrent order syncs cannot oversell.
   */
  transaction<T>(fn: (repo: CommerceRepository) => Promise<T>): Promise<T>;
}

export type ApprovalPatch = Partial<Pick<ApprovalRequest, "status" | "decidedBy" | "decidedAt" | "decisionNote" | "executedAt">>;

export interface ApprovalRepository {
  insert(r: ApprovalRequest): Promise<void>;
  get(id: string): Promise<ApprovalRequest | undefined>;
  list(filter?: { status?: ApprovalStatus | undefined }): Promise<ApprovalRequest[]>;
  /**
   * Atomic compare-and-set. Applies the patch only if the request is currently in
   * one of `from` and, when given, has not expired at `notExpiredAt` and still has
   * `payloadHash`. Returns the updated request, or undefined if nothing matched.
   */
  transition(id: string, from: ApprovalStatus[], patch: ApprovalPatch, guard?: { notExpiredAt?: string; payloadHash?: string }): Promise<ApprovalRequest | undefined>;
  /** Mark pending/approved requests past their expiry as expired; returns them. */
  expireDue(now: string): Promise<ApprovalRequest[]>;
}

export interface AuditRepository {
  /** Appends under a lock: `build` receives the current chain head. */
  append(build: (head: { seq: number; hash: string } | null) => AuditEvent): Promise<AuditEvent>;
  list(opts?: { limit?: number }): Promise<AuditEvent[]>;
  all(): Promise<AuditEvent[]>;
}

export interface UserRecord {
  id: string;
  email: string | null;
  displayName: string;
  role: Role;
  isServiceAccount: boolean;
  isActive: boolean;
  passwordHash: string | null;
  mfaSecretEnc: string | null;
  mfaEnabled: boolean;
  /** Last accepted TOTP time step; codes at or before it are rejected (replay protection). */
  mfaLastStep: number | null;
  failedLoginCount: number;
  lockedUntil: string | null;
  lastLoginAt: string | null;
  passwordChangedAt: string | null;
  createdAt: string;
}

export type NewUser = Pick<UserRecord, "email" | "displayName" | "role"> &
  Partial<Pick<UserRecord, "id" | "isServiceAccount" | "passwordHash" | "passwordChangedAt">>;

export type UserPatch = Partial<Pick<UserRecord,
  "displayName" | "role" | "isActive" | "passwordHash" | "mfaSecretEnc" | "mfaEnabled" | "mfaLastStep" | "failedLoginCount" | "lockedUntil" | "lastLoginAt" | "passwordChangedAt">>;

export interface UserRepository {
  create(u: NewUser): Promise<UserRecord>;
  findById(id: string): Promise<UserRecord | undefined>;
  /** Case-insensitive. */
  findByEmail(email: string): Promise<UserRecord | undefined>;
  list(): Promise<UserRecord[]>;
  update(id: string, patch: UserPatch): Promise<UserRecord | undefined>;
  /** Atomically count a failed login; locks the account once maxAttempts is reached. */
  recordFailedLogin(id: string, maxAttempts: number, lockUntil: string): Promise<UserRecord | undefined>;
  countActiveOwners(): Promise<number>;
}

export interface SessionRecord {
  idHash: string;
  userId: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  reauthenticatedAt: string;
  revokedAt: string | null;
  ip: string | null;
  userAgent: string | null;
}

export interface SessionRepository {
  create(s: SessionRecord): Promise<void>;
  get(idHash: string): Promise<SessionRecord | undefined>;
  touch(idHash: string, at: string): Promise<void>;
  markReauthenticated(idHash: string, at: string): Promise<void>;
  revoke(idHash: string, at: string): Promise<void>;
  /** Returns the number revoked. */
  revokeAllForUser(userId: string, at: string, exceptIdHash?: string): Promise<number>;
  /** Sessions that are not revoked and not past their absolute expiry at `now`, newest activity first. */
  listActiveForUser(userId: string, now: string): Promise<SessionRecord[]>;
}

/** Single-use emergency codes for two-step verification. Only keyed hashes are stored. */
export interface RecoveryCodeStatus {
  /** Codes in the current set that are neither used nor revoked. */
  remaining: number;
  /** Size of the current set (0 when none was ever generated or all were revoked). */
  total: number;
  /** When the current set was generated. */
  createdAt: string | null;
}

export type ReplaceRecoveryCodesResult =
  | { ok: true; previousRevoked: number; createdAt: string }
  /** The current set is no longer the one the caller saw: nothing was changed. */
  | { ok: false; current: string | null };

export interface RecoveryCodeRepository {
  /**
   * Atomically, one request per user at a time: if the user's current set (its `createdAt`, or null for
   * none) is still `expectedCurrent`, revoke every live code and store the new set; otherwise change
   * nothing. So of two overlapping requests that saw the same set, exactly one succeeds, and nobody is
   * shown codes that a later request already revoked. The new set is dated `at`, or the latest existing
   * set's time if the clock is behind it, so a revocation is never dated before the set it revokes.
   */
  replaceForUser(userId: string, codeHashes: string[], at: string, expectedCurrent: string | null): Promise<ReplaceRecoveryCodesResult>;
  /** Atomically mark one live code used. True only for the first use of a live code. */
  consume(userId: string, codeHash: string, at: string): Promise<boolean>;
  status(userId: string): Promise<RecoveryCodeStatus>;
  /** Revoke every live code for the user (for example when two-step verification is reset). Returns how many. */
  revokeAllForUser(userId: string, at: string): Promise<number>;
}

/** Same instant, whatever the textual form (PostgreSQL and JavaScript format times differently). */
export const sameInstant = (a: string | null, b: string | null) => (a === null || b === null ? a === b : Date.parse(a) === Date.parse(b));
/** The later of two ISO times. */
export const laterOf = (a: string, b: string | null) => (b !== null && Date.parse(b) > Date.parse(a) ? b : a);

export interface ApiTokenRecord {
  id: string;
  userId: string;
  name: string;
  tokenHash: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface ApiTokenRepository {
  create(t: Pick<ApiTokenRecord, "userId" | "name" | "tokenHash" | "expiresAt">): Promise<ApiTokenRecord>;
  findByHash(tokenHash: string): Promise<ApiTokenRecord | undefined>;
  touch(id: string, at: string): Promise<void>;
  revoke(id: string, at: string): Promise<void>;
  listForUser(userId: string): Promise<ApiTokenRecord[]>;
}

export interface RateLimitRepository {
  /** Increment the counter for key in the window starting at windowStart; returns the new count. */
  hit(key: string, windowStart: string): Promise<number>;
  /** Delete windows that started before `before`. */
  prune(before: string): Promise<void>;
}

export type OneTimePurpose = "setup" | "password_reset";

export interface OneTimeTokenRecord {
  tokenHash: string;
  purpose: OneTimePurpose;
  userId: string | null;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
}

export interface OneTimeTokenRepository {
  create(t: Omit<OneTimeTokenRecord, "usedAt">): Promise<void>;
  /** Atomically mark the token used if it exists, has this purpose, is unused and unexpired at `now`. */
  consume(tokenHash: string, purpose: OneTimePurpose, now: string): Promise<OneTimeTokenRecord | undefined>;
  /** Read without consuming (still requires unused and unexpired). */
  peek(tokenHash: string, purpose: OneTimePurpose, now: string): Promise<OneTimeTokenRecord | undefined>;
  /** Mark every unused token for this purpose (and user, when given) as used. Returns how many. */
  invalidate(purpose: OneTimePurpose, userId: string | null, now: string): Promise<number>;
  /** True if an unused, unexpired token for this purpose exists. */
  hasLive(purpose: OneTimePurpose, now: string): Promise<boolean>;
}

export type AiRunStatus = "succeeded" | "failed" | "refused" | "offline" | "invalid" | "budget_exceeded" | "stopped";

export interface AiRunRecord {
  id: string;
  service: string;
  model: string;
  status: AiRunStatus;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Micro-dollars (1 USD = 1,000,000). */
  costMicroUsd: number;
  /** False when the model was not in the price table and the most expensive known price was used. */
  priceKnown: boolean;
  note: string | null;
  createdAt: string;
}

export interface AiUsageTotals {
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costMicroUsd: number;
}

export interface AiUsageRepository {
  record(r: Omit<AiRunRecord, "id">): Promise<AiRunRecord>;
  /** Totals for runs created at or after `since` (and before `until`, when given). */
  totals(since: string, until?: string): Promise<AiUsageTotals>;
  /** Per-service and per-model totals since `since`. */
  breakdown(since: string): Promise<{ key: string; kind: "service" | "model"; totals: AiUsageTotals }[]>;
  recent(limit: number): Promise<AiRunRecord[]>;
}

export interface WebhookRepository {
  /** Returns true the first time a (source, deliveryId) is seen, false for repeats. */
  recordOnce(source: string, deliveryId: string, topic: string, at: string): Promise<boolean>;
}

export interface EmergencyStopState {
  active: boolean;
  reason: string | null;
  changedBy: string | null;
  changedAt: string | null;
}

export type JobStatus = "running" | "succeeded" | "failed" | "skipped";
export interface JobRunRecord {
  id: string;
  job: string;
  slot: string;
  status: JobStatus;
  startedAt: string;
  finishedAt: string | null;
  detail: string | null;
  /** 1 for the first run of a slot; higher after automatic retries. */
  attempts: number;
}

/** Emergency stop and scheduled-job bookkeeping. */
export interface OpsRepository {
  getStop(): Promise<EmergencyStopState>;
  setStop(s: { active: boolean; reason: string | null; changedBy: string; changedAt: string }): Promise<void>;
  /** Start a job run for a slot. Returns null if that slot was already claimed (exactly-once per slot). */
  claimJob(job: string, slot: string, at: string): Promise<string | null>;
  /**
   * Record a run's outcome. With `attempt`, only while that attempt is still the running one: a run that was
   * meanwhile marked interrupted (and perhaps retried) cannot overwrite the newer record. True if recorded.
   */
  finishJob(id: string, status: Exclude<JobStatus, "running">, detail: string | null, at: string, attempt?: number): Promise<boolean>;
  recentJobs(limit: number): Promise<JobRunRecord[]>;
  /** Mark this job's runs still 'running' since before `staleBefore` as failed (interrupted). Returns them. */
  failStaleJobs(job: string, staleBefore: string, at: string, detail: string): Promise<{ slot: string; attempts: number }[]>;
  /**
   * Atomically take a failed slot for another attempt, if it has had fewer than `maxAttempts` and failed at or
   * before `failedBefore`. Exactly one caller wins; null for everyone else.
   */
  retryJob(job: string, slot: string, at: string, opts: { failedBefore: string; maxAttempts: number }): Promise<{ id: string; attempt: number } | null>;
}

export interface Repositories {
  commerce: CommerceRepository;
  approvals: ApprovalRepository;
  audit: AuditRepository;
  users: UserRepository;
  sessions: SessionRepository;
  apiTokens: ApiTokenRepository;
  rateLimits: RateLimitRepository;
  oneTimeTokens: OneTimeTokenRepository;
  aiUsage: AiUsageRepository;
  webhooks: WebhookRepository;
  ops: OpsRepository;
  recoveryCodes: RecoveryCodeRepository;
}

/** The AI operations engine's service-account user (created by migration 002). */
export const AI_AGENT_USER_ID = "00000000-0000-4000-8000-00000000a1a1";
