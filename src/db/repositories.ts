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
}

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

export interface Repositories {
  commerce: CommerceRepository;
  approvals: ApprovalRepository;
  audit: AuditRepository;
  users: UserRepository;
  sessions: SessionRepository;
  apiTokens: ApiTokenRepository;
  rateLimits: RateLimitRepository;
}

/** The AI operations engine's service-account user (created by migration 002). */
export const AI_AGENT_USER_ID = "00000000-0000-4000-8000-00000000a1a1";
