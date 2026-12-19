import { randomUUID } from "node:crypto";
import type { ApprovalRequest } from "../core/approvals.js";
import type { AuditEvent } from "../core/audit.js";
import type { StockLevel } from "../core/inventory.js";
import { orderKey, type Order, type SalesHistory } from "../core/order.js";
import type { Channel, Product } from "../core/product.js";
import { prepareProductUpsert } from "./product-rules.js";
import {
  AI_AGENT_USER_ID,
  type ApiTokenRecord, type ApiTokenRepository, type ApprovalPatch, type ApprovalRepository, type AuditRepository,
  type CommerceRepository, type NewUser, type ProductFilter, type RateLimitRepository, type Repositories,
  type SessionRecord, type SessionRepository, type UserPatch, type UserRecord, type UserRepository,
  type AiRunRecord, type AiUsageRepository, type AiUsageTotals, type OneTimePurpose, type OneTimeTokenRecord,
  type OneTimeTokenRepository, type WebhookRepository, type RecoveryCodeRepository, type RecoveryCodeStatus, type ReplaceRecoveryCodesResult, laterOf, sameInstant,
  type EmergencyStopState, type JobRunRecord, type JobStatus, type OpsRepository,
} from "./repositories.js";

/** Serialises async critical sections (the in-memory analogue of a row lock). */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

const clone = <T>(v: T): T => structuredClone(v);
/** Byte-order comparison, matching Postgres COLLATE "C". */
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export class MemoryCommerce implements CommerceRepository {
  private products = new Map<string, Product>();
  private stock = new Map<string, StockLevel>();
  private orders = new Map<string, Order>();
  private history = new Map<string, SalesHistory>();
  private readonly mutex = new Mutex();
  private inTx = false;

  private withAvailable(p: Product): Product {
    const s = this.stock.get(p.sku);
    return clone({ ...p, availableInventory: s ? Math.max(0, s.onHand - s.reserved - s.safetyStock) : p.availableInventory });
  }

  async listProducts(filter: ProductFilter = {}): Promise<Product[]> {
    const q = filter.q?.toLowerCase();
    return [...this.products.values()]
      .filter((p) =>
        (!filter.status || p.status === filter.status) &&
        (!filter.category || p.category === filter.category) &&
        (!q || p.title.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q)))
      .sort((a, b) => cmp(a.sku, b.sku))
      .map((p) => this.withAvailable(p));
  }

  async getProduct(sku: string) {
    const p = this.products.get(sku);
    return p ? this.withAvailable(p) : undefined;
  }

  async upsertProduct(input: unknown): Promise<Product> {
    const existing = this.products.get((input as { sku?: string })?.sku ?? "");
    const product = prepareProductUpsert(input, existing);
    this.products.set(product.sku, clone(product));
    if (!this.stock.has(product.sku)) {
      this.stock.set(product.sku, { sku: product.sku, onHand: product.availableInventory, reserved: 0, safetyStock: 0, fulfillmentMethod: product.fulfillmentMethod });
    } else {
      this.stock.get(product.sku)!.fulfillmentMethod = product.fulfillmentMethod;
    }
    return this.withAvailable(product);
  }

  async getStock(sku: string) {
    const s = this.stock.get(sku);
    return s ? { ...s } : undefined;
  }

  async setStock(level: StockLevel) {
    if (!this.products.has(level.sku)) throw new Error(`Unknown SKU ${level.sku}`);
    if (level.onHand < 0 || level.reserved < 0 || level.reserved > level.onHand || level.safetyStock < 0) {
      throw new Error(`Invalid stock level for ${level.sku}`);
    }
    this.stock.set(level.sku, { ...level });
  }

  async listStock() {
    return [...this.stock.values()].sort((a, b) => cmp(a.sku, b.sku)).map((s) => ({ ...s }));
  }

  async getHistory(sku: string): Promise<SalesHistory> {
    return { ...(this.history.get(sku) ?? { sku, avgDailySales: 0, leadTimeDays: 14 }) };
  }

  async setHistory(h: SalesHistory) {
    if (!this.products.has(h.sku)) throw new Error(`Unknown SKU ${h.sku}`);
    this.history.set(h.sku, { ...h });
  }

  async getOrder(channel: Channel, externalId: string) {
    const o = this.orders.get(orderKey(channel, externalId));
    return o ? clone(o) : undefined;
  }

  async saveOrder(order: Order) {
    this.orders.set(orderKey(order.channel, order.externalId), clone({ ...order, id: orderKey(order.channel, order.externalId) }));
  }

  async listOrders() {
    return [...this.orders.values()].map(clone).sort((a, b) => cmp(b.placedAt, a.placedAt) || cmp(a.id, b.id));
  }

  async transaction<T>(fn: (repo: CommerceRepository) => Promise<T>): Promise<T> {
    if (this.inTx) return fn(this);
    return this.mutex.run(async () => {
      // Snapshot so a failure rolls back, like a database transaction.
      const snap = { products: clone(this.products), stock: clone(this.stock), orders: clone(this.orders), history: clone(this.history) };
      this.inTx = true;
      try {
        return await fn(this);
      } catch (err) {
        Object.assign(this, snap);
        throw err;
      } finally {
        this.inTx = false;
      }
    });
  }
}

export class MemoryApprovals implements ApprovalRepository {
  private items = new Map<string, ApprovalRequest>();
  async insert(r: ApprovalRequest) { this.items.set(r.id, clone(r)); }
  async get(id: string) { const r = this.items.get(id); return r ? clone(r) : undefined; }
  async list(filter: { status?: ApprovalRequest["status"] | undefined } = {}) {
    return [...this.items.values()]
      .filter((r) => !filter.status || r.status === filter.status)
      .sort((a, b) => cmp(b.createdAt, a.createdAt))
      .map(clone);
  }
  async transition(id: string, from: ApprovalRequest["status"][], patch: ApprovalPatch, guard: { notExpiredAt?: string; payloadHash?: string } = {}) {
    const r = this.items.get(id);
    if (!r || !from.includes(r.status)) return undefined;
    if (guard.notExpiredAt && Date.parse(r.expiresAt) <= Date.parse(guard.notExpiredAt)) return undefined;
    if (guard.payloadHash && r.payloadHash !== guard.payloadHash) return undefined;
    Object.assign(r, patch);
    return clone(r);
  }
  async expireDue(now: string) {
    const out: ApprovalRequest[] = [];
    for (const r of this.items.values()) {
      if ((r.status === "pending" || r.status === "approved") && Date.parse(r.expiresAt) <= Date.parse(now)) {
        r.status = "expired";
        out.push(clone(r));
      }
    }
    return out;
  }
}

export class MemoryAudit implements AuditRepository {
  private events: AuditEvent[] = [];
  async append(build: (head: { seq: number; hash: string } | null) => AuditEvent) {
    const last = this.events.at(-1);
    const e = Object.freeze(build(last ? { seq: last.seq, hash: last.hash } : null));
    this.events.push(e);
    return e;
  }
  async list(opts: { limit?: number } = {}) { return this.events.slice(-(opts.limit ?? 200)).reverse(); }
  async all() { return [...this.events]; }
  /** Test hook: simulate tampering. */
  _unsafeEvents() { return this.events; }
}

export class MemoryUsers implements UserRepository {
  private users = new Map<string, UserRecord>();
  constructor(private readonly now: () => Date = () => new Date()) {
    this.users.set(AI_AGENT_USER_ID, this.blank({ id: AI_AGENT_USER_ID, email: null, displayName: "MBT AI Operations", role: "ai_agent", isServiceAccount: true }));
  }
  private blank(u: NewUser): UserRecord {
    return {
      id: u.id ?? randomUUID(), email: u.email, displayName: u.displayName, role: u.role,
      isServiceAccount: u.isServiceAccount ?? false, isActive: true, passwordHash: u.passwordHash ?? null,
      mfaSecretEnc: null, mfaEnabled: false, mfaLastStep: null, failedLoginCount: 0, lockedUntil: null, lastLoginAt: null,
      passwordChangedAt: u.passwordChangedAt ?? null, createdAt: this.now().toISOString(),
    };
  }
  async create(u: NewUser) {
    if (u.email && (await this.findByEmail(u.email))) throw new Error("duplicate key: email already exists");
    if (u.role === "owner" && u.isServiceAccount) throw new Error("check constraint: owner must be a person");
    const rec = this.blank(u);
    this.users.set(rec.id, rec);
    return clone(rec);
  }
  async findById(id: string) { const u = this.users.get(id); return u ? clone(u) : undefined; }
  async findByEmail(email: string) {
    const e = email.toLowerCase();
    const u = [...this.users.values()].find((x) => x.email?.toLowerCase() === e);
    return u ? clone(u) : undefined;
  }
  async list() { return [...this.users.values()].sort((a, b) => cmp(a.createdAt, b.createdAt)).map(clone); }
  async update(id: string, patch: UserPatch) {
    const u = this.users.get(id);
    if (!u) return undefined;
    Object.assign(u, patch);
    return clone(u);
  }
  async recordFailedLogin(id: string, maxAttempts: number, lockUntil: string) {
    const u = this.users.get(id);
    if (!u) return undefined;
    u.failedLoginCount += 1;
    if (u.failedLoginCount >= maxAttempts) { u.lockedUntil = lockUntil; u.failedLoginCount = 0; }
    return clone(u);
  }
  async countActiveOwners() { return [...this.users.values()].filter((u) => u.role === "owner" && u.isActive).length; }
}

export class MemorySessions implements SessionRepository {
  private items = new Map<string, SessionRecord>();
  async create(s: SessionRecord) { this.items.set(s.idHash, { ...s }); }
  async get(idHash: string) { const s = this.items.get(idHash); return s ? { ...s } : undefined; }
  async touch(idHash: string, at: string) { const s = this.items.get(idHash); if (s) s.lastSeenAt = at; }
  async markReauthenticated(idHash: string, at: string) { const s = this.items.get(idHash); if (s) s.reauthenticatedAt = at; }
  async revoke(idHash: string, at: string) { const s = this.items.get(idHash); if (s && !s.revokedAt) s.revokedAt = at; }
  async revokeAllForUser(userId: string, at: string, exceptIdHash?: string) {
    let n = 0;
    for (const s of this.items.values()) {
      if (s.userId === userId && !s.revokedAt && s.idHash !== exceptIdHash) { s.revokedAt = at; n++; }
    }
    return n;
  }
  async listActiveForUser(userId: string, now: string) {
    const t = Date.parse(now);
    return [...this.items.values()]
      .filter((s) => s.userId === userId && !s.revokedAt && Date.parse(s.expiresAt) > t)
      .sort((a, b) => cmp(b.lastSeenAt, a.lastSeenAt) || cmp(b.createdAt, a.createdAt) || cmp(a.idHash, b.idHash))
      .map((s) => ({ ...s }));
  }
}

interface MemoryRecoveryCode { id: number; userId: string; codeHash: string; createdAt: string; usedAt: string | null; revokedAt: string | null }

export class MemoryRecoveryCodes implements RecoveryCodeRepository {
  private items: MemoryRecoveryCode[] = [];
  private seq = 0;
  private readonly lock = new Mutex();
  async replaceForUser(userId: string, codeHashes: string[], at: string, expectedCurrent: string | null): Promise<ReplaceRecoveryCodesResult> {
    return this.lock.run(async () => {
      const current = (await this.status(userId)).createdAt;
      if (!sameInstant(current, expectedCurrent)) return { ok: false, current };
      const mine = this.items.filter((c) => c.userId === userId);
      const seen = new Set(mine.map((c) => c.codeHash));
      if (new Set(codeHashes).size !== codeHashes.length || codeHashes.some((h) => seen.has(h))) throw new Error("duplicate key: recovery code");
      const createdAt = mine.reduce((t, c) => laterOf(t, c.createdAt), at);
      const previousRevoked = await this.revokeLive(userId, createdAt);
      for (const codeHash of codeHashes) this.items.push({ id: ++this.seq, userId, codeHash, createdAt, usedAt: null, revokedAt: null });
      return { ok: true, previousRevoked, createdAt };
    });
  }
  async consume(userId: string, codeHash: string, at: string) {
    return this.lock.run(async () => {
      const c = this.items.find((x) => x.userId === userId && x.codeHash === codeHash && !x.usedAt && !x.revokedAt);
      if (!c) return false;
      c.usedAt = laterOf(at, c.createdAt);
      return true;
    });
  }
  async status(userId: string): Promise<RecoveryCodeStatus> {
    const current = this.items.filter((c) => c.userId === userId && !c.revokedAt);
    if (!current.length) return { remaining: 0, total: 0, createdAt: null };
    const createdAt = current.map((c) => c.createdAt).sort(cmp).at(-1)!;
    const set = current.filter((c) => c.createdAt === createdAt);
    return { remaining: set.filter((c) => !c.usedAt).length, total: set.length, createdAt };
  }
  async revokeAllForUser(userId: string, at: string) { return this.lock.run(() => this.revokeLive(userId, at)); }
  private async revokeLive(userId: string, at: string) {
    let n = 0;
    for (const c of this.items) if (c.userId === userId && !c.revokedAt) { c.revokedAt = laterOf(at, c.createdAt); if (!c.usedAt) n++; }
    return n;
  }
}

export class MemoryApiTokens implements ApiTokenRepository {
  private items = new Map<string, ApiTokenRecord>();
  constructor(private readonly now: () => Date = () => new Date()) {}
  async create(t: Pick<ApiTokenRecord, "userId" | "name" | "tokenHash" | "expiresAt">) {
    const rec: ApiTokenRecord = { ...t, id: randomUUID(), createdAt: this.now().toISOString(), lastUsedAt: null, revokedAt: null };
    this.items.set(rec.id, rec);
    return { ...rec };
  }
  async findByHash(tokenHash: string) { const t = [...this.items.values()].find((x) => x.tokenHash === tokenHash); return t ? { ...t } : undefined; }
  async touch(id: string, at: string) { const t = this.items.get(id); if (t) t.lastUsedAt = at; }
  async revoke(id: string, at: string) { const t = this.items.get(id); if (t && !t.revokedAt) t.revokedAt = at; }
  async listForUser(userId: string) { return [...this.items.values()].filter((t) => t.userId === userId).map((t) => ({ ...t })); }
}

export class MemoryRateLimits implements RateLimitRepository {
  private counters = new Map<string, number>();
  async hit(key: string, windowStart: string) {
    const k = `${key}\u0000${windowStart}`;
    const n = (this.counters.get(k) ?? 0) + 1;
    this.counters.set(k, n);
    return n;
  }
  async prune(before: string) {
    const cutoff = Date.parse(before);
    for (const k of this.counters.keys()) if (Date.parse(k.split("\u0000")[1]!) < cutoff) this.counters.delete(k);
  }
}

export class MemoryOneTimeTokens implements OneTimeTokenRepository {
  private items = new Map<string, OneTimeTokenRecord>();
  private live(t: OneTimeTokenRecord | undefined, purpose: OneTimePurpose, now: string) {
    return !!t && t.purpose === purpose && !t.usedAt && Date.parse(t.expiresAt) > Date.parse(now);
  }
  async create(t: Omit<OneTimeTokenRecord, "usedAt">) {
    if (this.items.has(t.tokenHash)) throw new Error("duplicate key: token");
    this.items.set(t.tokenHash, { ...t, usedAt: null });
  }
  async consume(tokenHash: string, purpose: OneTimePurpose, now: string) {
    const t = this.items.get(tokenHash);
    if (!this.live(t, purpose, now)) return undefined;
    t!.usedAt = now;
    return { ...t! };
  }
  async peek(tokenHash: string, purpose: OneTimePurpose, now: string) {
    const t = this.items.get(tokenHash);
    return this.live(t, purpose, now) ? { ...t! } : undefined;
  }
  async invalidate(purpose: OneTimePurpose, userId: string | null, now: string) {
    let n = 0;
    for (const t of this.items.values()) {
      if (t.purpose === purpose && !t.usedAt && (userId === null || t.userId === userId)) { t.usedAt = now; n++; }
    }
    return n;
  }
  async hasLive(purpose: OneTimePurpose, now: string) {
    return [...this.items.values()].some((t) => this.live(t, purpose, now));
  }
}

const emptyTotals = (): AiUsageTotals => ({ runs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costMicroUsd: 0 });
const addRun = (t: AiUsageTotals, r: AiRunRecord) => {
  t.runs++; t.inputTokens += r.inputTokens; t.outputTokens += r.outputTokens;
  t.cacheReadTokens += r.cacheReadTokens; t.cacheWriteTokens += r.cacheWriteTokens; t.costMicroUsd += r.costMicroUsd;
};

export class MemoryAiUsage implements AiUsageRepository {
  private runs: AiRunRecord[] = [];
  async record(r: Omit<AiRunRecord, "id">) {
    const rec = { ...r, id: randomUUID() };
    this.runs.push(rec);
    return { ...rec };
  }
  async totals(since: string, until?: string) {
    const t = emptyTotals();
    const from = Date.parse(since), to = until ? Date.parse(until) : Infinity;
    for (const r of this.runs) { const at = Date.parse(r.createdAt); if (at >= from && at < to) addRun(t, r); }
    return t;
  }
  async breakdown(since: string) {
    const from = Date.parse(since);
    const map = new Map<string, { key: string; kind: "service" | "model"; totals: AiUsageTotals }>();
    for (const r of this.runs) {
      if (Date.parse(r.createdAt) < from) continue;
      for (const [kind, key] of [["service", r.service], ["model", r.model]] as const) {
        const k = `${kind}\u0000${key}`;
        if (!map.has(k)) map.set(k, { key, kind, totals: emptyTotals() });
        addRun(map.get(k)!.totals, r);
      }
    }
    return [...map.values()].sort((a, b) => cmp(a.kind, b.kind) || b.totals.costMicroUsd - a.totals.costMicroUsd || cmp(a.key, b.key));
  }
  async recent(limit: number) {
    return [...this.runs].sort((a, b) => cmp(b.createdAt, a.createdAt)).slice(0, limit).map((r) => ({ ...r }));
  }
}

export class MemoryWebhooks implements WebhookRepository {
  private seen = new Set<string>();
  async recordOnce(source: string, deliveryId: string, _topic: string, _at: string) {
    const k = `${source}\u0000${deliveryId}`;
    if (this.seen.has(k)) return false;
    this.seen.add(k);
    return true;
  }
}

export class MemoryOps implements OpsRepository {
  private stop: EmergencyStopState = { active: false, reason: null, changedBy: null, changedAt: null };
  private jobs: JobRunRecord[] = [];
  private seq = 0;
  async getStop() { return { ...this.stop }; }
  async setStop(s: { active: boolean; reason: string | null; changedBy: string; changedAt: string }) { this.stop = { ...s }; }
  async claimJob(job: string, slot: string, at: string) {
    if (this.jobs.some((j) => j.job === job && j.slot === slot)) return null;
    const id = String(++this.seq);
    this.jobs.push({ id, job, slot, status: "running", startedAt: at, finishedAt: null, detail: null, attempts: 1 });
    return id;
  }
  async finishJob(id: string, status: Exclude<JobStatus, "running">, detail: string | null, at: string, attempt?: number) {
    const j = this.jobs.find((x) => x.id === id);
    if (!j || (attempt !== undefined && (j.status !== "running" || j.attempts !== attempt))) return false;
    Object.assign(j, { status, detail: detail?.slice(0, 2000) ?? null, finishedAt: at });
    return true;
  }
  async failStaleJobs(job: string, staleBefore: string, at: string, detail: string) {
    const stale = this.jobs.filter((j) => j.job === job && j.status === "running" && Date.parse(j.startedAt) < Date.parse(staleBefore));
    for (const j of stale) Object.assign(j, { status: "failed", detail: detail.slice(0, 2000), finishedAt: at });
    return stale.map((j) => ({ slot: j.slot, attempts: j.attempts }));
  }
  async retryJob(job: string, slot: string, at: string, opts: { failedBefore: string; maxAttempts: number }) {
    const j = this.jobs.find((x) => x.job === job && x.slot === slot);
    if (!j || j.status !== "failed" || j.attempts >= opts.maxAttempts || !j.finishedAt || Date.parse(j.finishedAt) > Date.parse(opts.failedBefore)) return null;
    Object.assign(j, { status: "running", attempts: j.attempts + 1, startedAt: at, finishedAt: null, detail: null });
    return { id: j.id, attempt: j.attempts };
  }
  async recentJobs(limit: number) {
    return [...this.jobs].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || Number(b.id) - Number(a.id)).slice(0, Math.max(1, Math.min(500, limit))).map((j) => ({ ...j }));
  }
}

export function memoryRepositories(now: () => Date = () => new Date()): Repositories {
  return {
    commerce: new MemoryCommerce(),
    approvals: new MemoryApprovals(),
    audit: new MemoryAudit(),
    users: new MemoryUsers(now),
    sessions: new MemorySessions(),
    apiTokens: new MemoryApiTokens(now),
    rateLimits: new MemoryRateLimits(),
    oneTimeTokens: new MemoryOneTimeTokens(),
    aiUsage: new MemoryAiUsage(),
    webhooks: new MemoryWebhooks(),
    ops: new MemoryOps(),
    recoveryCodes: new MemoryRecoveryCodes(),
  };
}
