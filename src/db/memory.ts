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

export function memoryRepositories(now: () => Date = () => new Date()): Repositories {
  return {
    commerce: new MemoryCommerce(),
    approvals: new MemoryApprovals(),
    audit: new MemoryAudit(),
    users: new MemoryUsers(now),
    sessions: new MemorySessions(),
    apiTokens: new MemoryApiTokens(now),
    rateLimits: new MemoryRateLimits(),
  };
}
