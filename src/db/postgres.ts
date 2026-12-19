import type { ApprovalRequest, ApprovalStatus } from "../core/approvals.js";
import type { AuditEvent } from "../core/audit.js";
import type { StockLevel } from "../core/inventory.js";
import { orderKey, type Order, type SalesHistory } from "../core/order.js";
import type { Channel, Product } from "../core/product.js";
import { prepareProductUpsert } from "./product-rules.js";
import type {
  ApiTokenRecord, ApiTokenRepository, ApprovalPatch, ApprovalRepository, AuditRepository, CommerceRepository,
  NewUser, ProductFilter, RateLimitRepository, Repositories, SessionRecord, SessionRepository, UserPatch, UserRecord, UserRepository,
  AiRunRecord, AiUsageRepository, AiUsageTotals, OneTimePurpose, OneTimeTokenRecord, OneTimeTokenRepository, WebhookRepository,
  EmergencyStopState, JobRunRecord, JobStatus, OpsRepository, RecoveryCodeRepository, RecoveryCodeStatus, ReplaceRecoveryCodesResult,
} from "./repositories.js";
import { laterOf, sameInstant } from "./repositories.js";
import type { Db, Queryable } from "./sql.js";

type Row = Record<string, unknown>;

const iso = (v: unknown): string => new Date(v as string | Date).toISOString();
const isoOrNull = (v: unknown): string | null => (v == null ? null : iso(v));
const num = (v: unknown): number => Number(v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);
const slugify = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "item";

// ------------------------------------------------------------------ commerce

const PRODUCT_SELECT = `
  SELECT p.sku, p.title, c.name AS category, s.name AS supplier,
         p.purchase_cost_cents, p.landed_cost_cents, p.selling_price_cents, p.shipping_cost_cents,
         p.fulfillment_method, p.status,
         COALESCE((SELECT GREATEST(0, il.on_hand - il.reserved - il.safety_stock)
                     FROM inventory_levels il WHERE il.product_id = p.id AND il.location_id = $1), 0) AS available,
         COALESCE((SELECT json_agg(json_build_object('channel', cl.channel, 'feeRateBps', cl.fee_rate_bps,
                                                     'fixedFeeCents', cl.fixed_fee_cents) ORDER BY cl.channel)
                     FROM channel_listings cl WHERE cl.product_id = p.id), '[]'::json) AS fees
    FROM products p
    JOIN categories c ON c.id = p.category_id
    JOIN suppliers  s ON s.id = p.supplier_id`;

function toProduct(r: Row): Product {
  return {
    sku: r.sku as string,
    title: r.title as string,
    category: r.category as string,
    supplier: r.supplier as string,
    purchaseCostCents: num(r.purchase_cost_cents),
    landedCostCents: num(r.landed_cost_cents),
    sellingPriceCents: num(r.selling_price_cents),
    shippingCostCents: num(r.shipping_cost_cents),
    channelFees: (r.fees as { channel: Channel; feeRateBps: number; fixedFeeCents: number }[]).map((f) => ({
      channel: f.channel, feeRateBps: num(f.feeRateBps), fixedFeeCents: num(f.fixedFeeCents),
    })),
    availableInventory: num(r.available),
    fulfillmentMethod: r.fulfillment_method as Product["fulfillmentMethod"],
    status: r.status as Product["status"],
  };
}

const ORDER_SELECT = `
  SELECT o.channel, o.external_id, o.status, o.subtotal_cents, o.fees_cents, o.shipping_cost_cents,
         o.refunded_cents, o.placed_at, o.stock_applied,
         COALESCE((SELECT json_agg(json_build_object('sku', l.sku, 'quantity', l.quantity, 'unitPriceCents', l.unit_price_cents,
                                                     'unitLandedCostCents', l.unit_landed_cost_cents,
                                                     'fulfillmentMethod', l.fulfillment_method) ORDER BY l.id)
                     FROM order_lines l WHERE l.order_id = o.id), '[]'::json) AS lines
    FROM orders o`;

function toOrder(r: Row): Order {
  const channel = r.channel as Channel;
  const externalId = r.external_id as string;
  return {
    id: orderKey(channel, externalId),
    channel, externalId,
    status: r.status as Order["status"],
    subtotalCents: num(r.subtotal_cents),
    feesCents: num(r.fees_cents),
    shippingCostCents: num(r.shipping_cost_cents),
    refundedCents: num(r.refunded_cents),
    placedAt: iso(r.placed_at),
    lines: (r.lines as Order["lines"]).map((l) => ({
      sku: l.sku, quantity: num(l.quantity), unitPriceCents: num(l.unitPriceCents),
      unitLandedCostCents: num(l.unitLandedCostCents), fulfillmentMethod: l.fulfillmentMethod,
    })),
    stockApplied: r.stock_applied as Order["stockApplied"],
  };
}

export class PostgresCommerce implements CommerceRepository {
  private locationId: number | null = null;

  constructor(private readonly q: Queryable, private readonly db: Db | null, private readonly inTx = false) {}

  private async location(): Promise<number> {
    if (this.locationId == null) {
      const [row] = await this.q.query<{ id: number }>("SELECT id FROM locations WHERE name = 'Primary'");
      if (!row) throw new Error("Default stock location missing; run migrations");
      this.locationId = num(row.id);
    }
    return this.locationId;
  }

  async listProducts(filter: ProductFilter = {}): Promise<Product[]> {
    const rows = await this.q.query(
      `${PRODUCT_SELECT}
        WHERE ($2::product_status IS NULL OR p.status = $2::product_status)
          AND ($3::text IS NULL OR c.name = $3)
          AND ($4::text IS NULL OR p.title ILIKE '%' || $4 || '%' OR p.sku ILIKE '%' || $4 || '%')
        ORDER BY p.sku COLLATE "C"`,
      [await this.location(), filter.status ?? null, filter.category ?? null, filter.q ? likeEscape(filter.q) : null],
    );
    return rows.map(toProduct);
  }

  async getProduct(sku: string): Promise<Product | undefined> {
    const [row] = await this.q.query(`${PRODUCT_SELECT} WHERE p.sku = $2${this.inTx ? " FOR UPDATE OF p" : ""}`, [await this.location(), sku]);
    return row ? toProduct(row) : undefined;
  }

  async upsertProduct(input: unknown): Promise<Product> {
    if (!this.inTx) return this.transaction((tx) => tx.upsertProduct(input));
    const sku = typeof (input as { sku?: unknown })?.sku === "string" ? (input as { sku: string }).sku : "";
    const existing = sku ? await this.getProduct(sku) : undefined;
    const p = prepareProductUpsert(input, existing);

    const [cat] = await this.q.query<{ id: number }>(
      "INSERT INTO categories (name, slug) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id",
      [p.category, slugify(p.category)],
    );
    const [sup] = await this.q.query<{ id: number }>(
      "INSERT INTO suppliers (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id",
      [p.supplier],
    );
    const [prod] = await this.q.query<{ id: string }>(
      `INSERT INTO products (sku, title, category_id, supplier_id, purchase_cost_cents, other_cost_cents,
                             selling_price_cents, shipping_cost_cents, fulfillment_method, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (sku) DO UPDATE SET
         title = EXCLUDED.title, category_id = EXCLUDED.category_id, supplier_id = EXCLUDED.supplier_id,
         purchase_cost_cents = EXCLUDED.purchase_cost_cents, inbound_freight_cents = 0, duties_cents = 0,
         other_cost_cents = EXCLUDED.other_cost_cents, selling_price_cents = EXCLUDED.selling_price_cents,
         shipping_cost_cents = EXCLUDED.shipping_cost_cents, fulfillment_method = EXCLUDED.fulfillment_method,
         status = EXCLUDED.status, updated_at = now()
       RETURNING id`,
      [p.sku, p.title, cat!.id, sup!.id, p.purchaseCostCents, p.landedCostCents - p.purchaseCostCents,
        p.sellingPriceCents, p.shippingCostCents, p.fulfillmentMethod, p.status],
    );
    const productId = prod!.id;
    await this.q.query("DELETE FROM channel_listings WHERE product_id = $1 AND NOT (channel = ANY(string_to_array($2, ',')::sales_channel[]))",
      [productId, p.channelFees.map((f) => f.channel).join(",")]);
    for (const f of p.channelFees) {
      await this.q.query(
        `INSERT INTO channel_listings (product_id, channel, fee_rate_bps, fixed_fee_cents) VALUES ($1, $2, $3, $4)
         ON CONFLICT (product_id, channel) DO UPDATE SET fee_rate_bps = EXCLUDED.fee_rate_bps, fixed_fee_cents = EXCLUDED.fixed_fee_cents`,
        [productId, f.channel, f.feeRateBps, f.fixedFeeCents],
      );
    }
    await this.q.query(
      "INSERT INTO inventory_levels (product_id, location_id, on_hand) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [productId, await this.location(), p.availableInventory],
    );
    return (await this.getProduct(p.sku))!;
  }

  async getStock(sku: string): Promise<StockLevel | undefined> {
    const [r] = await this.q.query(
      `SELECT p.sku, il.on_hand, il.reserved, il.safety_stock, p.fulfillment_method
         FROM inventory_levels il JOIN products p ON p.id = il.product_id
        WHERE p.sku = $1 AND il.location_id = $2${this.inTx ? " FOR UPDATE OF il" : ""}`,
      [sku, await this.location()],
    );
    return r ? { sku: r.sku as string, onHand: num(r.on_hand), reserved: num(r.reserved), safetyStock: num(r.safety_stock), fulfillmentMethod: r.fulfillment_method as StockLevel["fulfillmentMethod"] } : undefined;
  }

  async setStock(level: StockLevel): Promise<void> {
    const rows = await this.q.query(
      `INSERT INTO inventory_levels (product_id, location_id, on_hand, reserved, safety_stock)
       SELECT p.id, $2, $3, $4, $5 FROM products p WHERE p.sku = $1
       ON CONFLICT (product_id, location_id) DO UPDATE SET
         on_hand = EXCLUDED.on_hand, reserved = EXCLUDED.reserved, safety_stock = EXCLUDED.safety_stock, updated_at = now()
       RETURNING product_id`,
      [level.sku, await this.location(), level.onHand, level.reserved, level.safetyStock],
    );
    if (!rows.length) throw new Error(`Unknown SKU ${level.sku}`);
  }

  async listStock(): Promise<StockLevel[]> {
    const rows = await this.q.query(
      `SELECT p.sku, il.on_hand, il.reserved, il.safety_stock, p.fulfillment_method
         FROM inventory_levels il JOIN products p ON p.id = il.product_id
        WHERE il.location_id = $1 ORDER BY p.sku COLLATE "C"`,
      [await this.location()],
    );
    return rows.map((r) => ({ sku: r.sku as string, onHand: num(r.on_hand), reserved: num(r.reserved), safetyStock: num(r.safety_stock), fulfillmentMethod: r.fulfillment_method as StockLevel["fulfillmentMethod"] }));
  }

  async getHistory(sku: string): Promise<SalesHistory> {
    const [r] = await this.q.query(
      "SELECT d.avg_daily_sales, d.lead_time_days FROM product_demand d JOIN products p ON p.id = d.product_id WHERE p.sku = $1",
      [sku],
    );
    return r ? { sku, avgDailySales: num(r.avg_daily_sales), leadTimeDays: num(r.lead_time_days) } : { sku, avgDailySales: 0, leadTimeDays: 14 };
  }

  async setHistory(h: SalesHistory): Promise<void> {
    const rows = await this.q.query(
      `INSERT INTO product_demand (product_id, avg_daily_sales, lead_time_days)
       SELECT p.id, $2, $3 FROM products p WHERE p.sku = $1
       ON CONFLICT (product_id) DO UPDATE SET avg_daily_sales = EXCLUDED.avg_daily_sales,
         lead_time_days = EXCLUDED.lead_time_days, updated_at = now()
       RETURNING product_id`,
      [h.sku, h.avgDailySales, h.leadTimeDays],
    );
    if (!rows.length) throw new Error(`Unknown SKU ${h.sku}`);
  }

  async getOrder(channel: Channel, externalId: string): Promise<Order | undefined> {
    const [r] = await this.q.query(`${ORDER_SELECT} WHERE o.channel = $1 AND o.external_id = $2${this.inTx ? " FOR UPDATE OF o" : ""}`, [channel, externalId]);
    return r ? toOrder(r) : undefined;
  }

  async saveOrder(order: Order): Promise<void> {
    if (!this.inTx) return this.transaction((tx) => tx.saveOrder(order));
    const [o] = await this.q.query<{ id: string }>(
      `INSERT INTO orders (channel, external_id, status, subtotal_cents, fees_cents, shipping_cost_cents, refunded_cents, placed_at, stock_applied)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (channel, external_id) DO UPDATE SET
         status = EXCLUDED.status, subtotal_cents = EXCLUDED.subtotal_cents, fees_cents = EXCLUDED.fees_cents,
         shipping_cost_cents = EXCLUDED.shipping_cost_cents, refunded_cents = EXCLUDED.refunded_cents,
         placed_at = EXCLUDED.placed_at, stock_applied = EXCLUDED.stock_applied, synced_at = now()
       RETURNING id`,
      [order.channel, order.externalId, order.status, order.subtotalCents, order.feesCents, order.shippingCostCents,
        order.refundedCents, order.placedAt, order.stockApplied],
    );
    await this.q.query("DELETE FROM order_lines WHERE order_id = $1", [o!.id]);
    for (const l of order.lines) {
      await this.q.query(
        `INSERT INTO order_lines (order_id, product_id, sku, quantity, unit_price_cents, unit_landed_cost_cents, fulfillment_method)
         VALUES ($1, (SELECT id FROM products WHERE sku = $2), $2, $3, $4, $5, $6)`,
        [o!.id, l.sku, l.quantity, l.unitPriceCents, l.unitLandedCostCents, l.fulfillmentMethod],
      );
    }
  }

  async listOrders(): Promise<Order[]> {
    return (await this.q.query(`${ORDER_SELECT} ORDER BY o.placed_at DESC, (o.channel::text || ':' || o.external_id) COLLATE "C"`)).map(toOrder);
  }

  async transaction<T>(fn: (repo: CommerceRepository) => Promise<T>): Promise<T> {
    if (this.inTx || !this.db) return fn(this);
    return this.db.transaction((tx) => fn(new PostgresCommerce(tx, null, true)));
  }
}

// ------------------------------------------------------------------ approvals

function toApproval(r: Row): ApprovalRequest {
  return {
    id: r.id as string,
    action: r.action as ApprovalRequest["action"],
    category: r.category as ApprovalRequest["category"],
    risk: r.risk as ApprovalRequest["risk"],
    summary: r.summary as string,
    payload: r.payload,
    payloadHash: (r.payload_hash as string).trim(),
    amountCents: r.amount_cents == null ? null : num(r.amount_cents),
    requestedBy: r.requested_by as string,
    requestedByRole: r.requested_by_role as ApprovalRequest["requestedByRole"],
    rationale: r.rationale as string,
    status: r.status as ApprovalStatus,
    createdAt: iso(r.created_at),
    expiresAt: iso(r.expires_at),
    decidedBy: (r.decided_by as string | null) ?? null,
    decidedAt: isoOrNull(r.decided_at),
    decisionNote: (r.decision_note as string | null) ?? null,
    executedAt: isoOrNull(r.executed_at),
  };
}

const APPROVAL_COLUMNS: Record<keyof ApprovalPatch, string> = {
  status: "status", decidedBy: "decided_by", decidedAt: "decided_at", decisionNote: "decision_note", executedAt: "executed_at",
};

export class PostgresApprovals implements ApprovalRepository {
  constructor(private readonly q: Queryable) {}

  async insert(r: ApprovalRequest) {
    await this.q.query(
      `INSERT INTO approval_requests (id, action, category, risk, summary, payload, payload_hash, amount_cents, rationale,
                                      requested_by, requested_by_role, status, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [r.id, r.action, r.category, r.risk, r.summary, JSON.stringify(r.payload), r.payloadHash, r.amountCents, r.rationale,
        r.requestedBy, r.requestedByRole, r.status, r.createdAt, r.expiresAt],
    );
  }

  async get(id: string) {
    if (!UUID.test(id)) return undefined;
    const [r] = await this.q.query("SELECT * FROM approval_requests WHERE id = $1", [id]);
    return r ? toApproval(r) : undefined;
  }

  async list(filter: { status?: ApprovalStatus | undefined } = {}) {
    const rows = await this.q.query(
      "SELECT * FROM approval_requests WHERE ($1::approval_status IS NULL OR status = $1::approval_status) ORDER BY created_at DESC LIMIT 500",
      [filter.status ?? null],
    );
    return rows.map(toApproval);
  }

  async transition(id: string, from: ApprovalStatus[], patch: ApprovalPatch, guard: { notExpiredAt?: string; payloadHash?: string } = {}) {
    if (!UUID.test(id)) return undefined;
    const sets: string[] = [];
    const params: unknown[] = [id, from.join(","), guard.notExpiredAt ?? null, guard.payloadHash ?? null];
    for (const [k, v] of Object.entries(patch) as [keyof ApprovalPatch, unknown][]) {
      params.push(v);
      sets.push(`${APPROVAL_COLUMNS[k]} = $${params.length}${k === "status" ? "::approval_status" : ""}`);
    }
    if (!sets.length) return this.get(id);
    const [r] = await this.q.query(
      `UPDATE approval_requests SET ${sets.join(", ")}
        WHERE id = $1 AND status = ANY(string_to_array($2, ',')::approval_status[])
          AND ($3::timestamptz IS NULL OR expires_at > $3::timestamptz)
          AND ($4::text IS NULL OR payload_hash = $4)
        RETURNING *`,
      params,
    );
    return r ? toApproval(r) : undefined;
  }

  async expireDue(now: string) {
    const rows = await this.q.query(
      "UPDATE approval_requests SET status = 'expired' WHERE status IN ('pending', 'approved') AND expires_at <= $1 RETURNING *",
      [now],
    );
    return rows.map(toApproval);
  }
}

// ------------------------------------------------------------------ audit

function toAudit(r: Row): AuditEvent {
  return Object.freeze({
    seq: num(r.seq), at: iso(r.at), actorId: r.actor_id as string, action: r.action as string, target: r.target as string,
    details: r.details as Record<string, unknown>, prevHash: (r.prev_hash as string).trim(), hash: (r.hash as string).trim(),
  });
}

export class PostgresAudit implements AuditRepository {
  constructor(private readonly db: Db) {}

  async append(build: (head: { seq: number; hash: string } | null) => AuditEvent) {
    return this.db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(726355)"); // one writer extends the chain at a time
      const [head] = await tx.query("SELECT seq, hash FROM audit_log ORDER BY seq DESC LIMIT 1");
      const e = build(head ? { seq: num(head.seq), hash: (head.hash as string).trim() } : null);
      await tx.query(
        "INSERT INTO audit_log (seq, at, actor_id, action, target, details, prev_hash, hash) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [e.seq, e.at, e.actorId, e.action, e.target, JSON.stringify(e.details), e.prevHash, e.hash],
      );
      return e;
    });
  }

  async list(opts: { limit?: number } = {}) {
    return (await this.db.query("SELECT * FROM audit_log ORDER BY seq DESC LIMIT $1", [opts.limit ?? 200])).map(toAudit);
  }

  async all() {
    return (await this.db.query("SELECT * FROM audit_log ORDER BY seq ASC")).map(toAudit);
  }
}

// ------------------------------------------------------------------ users, sessions, tokens, rate limits

function toUser(r: Row): UserRecord {
  return {
    id: r.id as string,
    email: (r.email as string | null) ?? null,
    displayName: r.display_name as string,
    role: r.role as UserRecord["role"],
    isServiceAccount: Boolean(r.is_service_account),
    isActive: Boolean(r.is_active),
    passwordHash: (r.password_hash as string | null) ?? null,
    mfaSecretEnc: (r.mfa_secret_enc as string | null) ?? null,
    mfaEnabled: Boolean(r.mfa_enabled),
    mfaLastStep: r.mfa_last_step == null ? null : num(r.mfa_last_step),
    failedLoginCount: num(r.failed_login_count),
    lockedUntil: isoOrNull(r.locked_until),
    lastLoginAt: isoOrNull(r.last_login_at),
    passwordChangedAt: isoOrNull(r.password_changed_at),
    createdAt: iso(r.created_at),
  };
}

const USER_COLUMNS: Record<keyof UserPatch, string> = {
  displayName: "display_name", role: "role", isActive: "is_active", passwordHash: "password_hash", mfaSecretEnc: "mfa_secret_enc",
  mfaEnabled: "mfa_enabled", mfaLastStep: "mfa_last_step", failedLoginCount: "failed_login_count", lockedUntil: "locked_until", lastLoginAt: "last_login_at",
  passwordChangedAt: "password_changed_at",
};

export class PostgresUsers implements UserRepository {
  constructor(private readonly q: Queryable) {}

  async create(u: NewUser) {
    const [r] = await this.q.query(
      `INSERT INTO users (id, email, display_name, role, is_service_account, password_hash, password_changed_at)
       VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7) RETURNING *`,
      [u.id ?? null, u.email, u.displayName, u.role, u.isServiceAccount ?? false, u.passwordHash ?? null, u.passwordChangedAt ?? null],
    );
    return toUser(r!);
  }
  async findById(id: string) {
    if (!UUID.test(id)) return undefined;
    const [r] = await this.q.query("SELECT * FROM users WHERE id = $1", [id]);
    return r ? toUser(r) : undefined;
  }
  async findByEmail(email: string) {
    const [r] = await this.q.query("SELECT * FROM users WHERE email = $1", [email]);
    return r ? toUser(r) : undefined;
  }
  async list() {
    return (await this.q.query("SELECT * FROM users ORDER BY created_at, id")).map(toUser);
  }
  async update(id: string, patch: UserPatch) {
    if (!UUID.test(id)) return undefined;
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const [k, v] of Object.entries(patch) as [keyof UserPatch, unknown][]) {
      if (v === undefined) continue;
      params.push(v);
      sets.push(`${USER_COLUMNS[k]} = $${params.length}${k === "role" ? "::user_role" : ""}`);
    }
    if (!sets.length) return this.findById(id);
    const [r] = await this.q.query(`UPDATE users SET ${sets.join(", ")} WHERE id = $1 RETURNING *`, params);
    return r ? toUser(r) : undefined;
  }
  async recordFailedLogin(id: string, maxAttempts: number, lockUntil: string) {
    const [r] = await this.q.query(
      `UPDATE users SET
         locked_until       = CASE WHEN failed_login_count + 1 >= $2 THEN $3::timestamptz ELSE locked_until END,
         failed_login_count = CASE WHEN failed_login_count + 1 >= $2 THEN 0 ELSE failed_login_count + 1 END
       WHERE id = $1 RETURNING *`,
      [id, maxAttempts, lockUntil],
    );
    return r ? toUser(r) : undefined;
  }
  async countActiveOwners() {
    const [r] = await this.q.query("SELECT count(*)::int AS n FROM users WHERE role = 'owner' AND is_active");
    return num(r!.n);
  }
}

function toSession(r: Row): SessionRecord {
  return {
    idHash: (r.id_hash as string).trim(), userId: r.user_id as string, createdAt: iso(r.created_at), lastSeenAt: iso(r.last_seen_at),
    expiresAt: iso(r.expires_at), reauthenticatedAt: iso(r.reauthenticated_at), revokedAt: isoOrNull(r.revoked_at),
    ip: (r.ip as string | null) ?? null, userAgent: (r.user_agent as string | null) ?? null,
  };
}

export class PostgresSessions implements SessionRepository {
  constructor(private readonly q: Queryable) {}
  async create(s: SessionRecord) {
    await this.q.query(
      `INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at, reauthenticated_at, revoked_at, ip, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [s.idHash, s.userId, s.createdAt, s.lastSeenAt, s.expiresAt, s.reauthenticatedAt, s.revokedAt, s.ip, s.userAgent],
    );
  }
  async get(idHash: string) {
    const [r] = await this.q.query("SELECT * FROM sessions WHERE id_hash = $1", [idHash]);
    return r ? toSession(r) : undefined;
  }
  async touch(idHash: string, at: string) { await this.q.query("UPDATE sessions SET last_seen_at = $2 WHERE id_hash = $1", [idHash, at]); }
  async markReauthenticated(idHash: string, at: string) { await this.q.query("UPDATE sessions SET reauthenticated_at = $2 WHERE id_hash = $1", [idHash, at]); }
  async revoke(idHash: string, at: string) { await this.q.query("UPDATE sessions SET revoked_at = $2 WHERE id_hash = $1 AND revoked_at IS NULL", [idHash, at]); }
  async revokeAllForUser(userId: string, at: string, exceptIdHash?: string) {
    const rows = await this.q.query(
      "UPDATE sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL AND ($3::text IS NULL OR id_hash <> $3) RETURNING id_hash",
      [userId, at, exceptIdHash ?? null],
    );
    return rows.length;
  }
  async listActiveForUser(userId: string, now: string) {
    if (!UUID.test(userId)) return [];
    const rows = await this.q.query(
      "SELECT * FROM sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > $2 ORDER BY last_seen_at DESC, created_at DESC, id_hash",
      [userId, now],
    );
    return rows.map(toSession);
  }
}

export class PostgresRecoveryCodes implements RecoveryCodeRepository {
  constructor(private readonly db: Db) {}
  async replaceForUser(userId: string, codeHashes: string[], at: string, expectedCurrent: string | null): Promise<ReplaceRecoveryCodesResult> {
    return this.db.transaction(async (tx) => {
      // Lock the user's row: requests for the same user run one at a time from here, and each one
      // reads the current set only after every earlier request has committed.
      await tx.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
      const [s] = await tx.query<Row>(
        `SELECT max(created_at) FILTER (WHERE revoked_at IS NULL) AS current, max(created_at) AS latest
           FROM recovery_codes WHERE user_id = $1`,
        [userId],
      );
      const current = s?.current == null ? null : iso(s.current);
      if (!sameInstant(current, expectedCurrent)) return { ok: false, current };
      // Never date the new set (and so the revocation) before an existing set, even if the clock is behind.
      const createdAt = laterOf(at, s?.latest == null ? null : iso(s.latest));
      const revoked = await tx.query(
        "UPDATE recovery_codes SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL RETURNING used_at",
        [userId, createdAt],
      );
      for (const h of codeHashes) {
        await tx.query("INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES ($1, $2, $3)", [userId, h, createdAt]);
      }
      return { ok: true, previousRevoked: revoked.filter((r) => r.used_at == null).length, createdAt };
    });
  }
  async consume(userId: string, codeHash: string, at: string) {
    if (!UUID.test(userId)) return false;
    const rows = await this.db.query(
      "UPDATE recovery_codes SET used_at = GREATEST($3::timestamptz, created_at) WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL AND revoked_at IS NULL RETURNING id",
      [userId, codeHash, at],
    );
    return rows.length === 1;
  }
  async status(userId: string): Promise<RecoveryCodeStatus> {
    if (!UUID.test(userId)) return { remaining: 0, total: 0, createdAt: null };
    const [r] = await this.db.query<Row>(
      `WITH cur AS (SELECT max(created_at) AS at FROM recovery_codes WHERE user_id = $1 AND revoked_at IS NULL)
       SELECT cur.at AS created_at, count(c.id)::int AS total, count(c.id) FILTER (WHERE c.used_at IS NULL)::int AS remaining
         FROM cur LEFT JOIN recovery_codes c ON c.user_id = $1 AND c.revoked_at IS NULL AND c.created_at = cur.at
        GROUP BY cur.at`,
      [userId],
    );
    if (!r || r.created_at == null) return { remaining: 0, total: 0, createdAt: null };
    return { remaining: num(r.remaining), total: num(r.total), createdAt: iso(r.created_at) };
  }
  async revokeAllForUser(userId: string, at: string) {
    if (!UUID.test(userId)) return 0;
    const rows = await this.db.query(
      "UPDATE recovery_codes SET revoked_at = GREATEST($2::timestamptz, created_at) WHERE user_id = $1 AND revoked_at IS NULL RETURNING used_at",
      [userId, at],
    );
    return rows.filter((r) => r.used_at == null).length;
  }
}

function toToken(r: Row): ApiTokenRecord {
  return {
    id: r.id as string, userId: r.user_id as string, name: r.name as string, tokenHash: (r.token_hash as string).trim(),
    createdAt: iso(r.created_at), lastUsedAt: isoOrNull(r.last_used_at), expiresAt: isoOrNull(r.expires_at), revokedAt: isoOrNull(r.revoked_at),
  };
}

export class PostgresApiTokens implements ApiTokenRepository {
  constructor(private readonly q: Queryable) {}
  async create(t: Pick<ApiTokenRecord, "userId" | "name" | "tokenHash" | "expiresAt">) {
    const [r] = await this.q.query("INSERT INTO api_tokens (user_id, name, token_hash, expires_at) VALUES ($1, $2, $3, $4) RETURNING *",
      [t.userId, t.name, t.tokenHash, t.expiresAt]);
    return toToken(r!);
  }
  async findByHash(tokenHash: string) {
    const [r] = await this.q.query("SELECT * FROM api_tokens WHERE token_hash = $1", [tokenHash]);
    return r ? toToken(r) : undefined;
  }
  async touch(id: string, at: string) { await this.q.query("UPDATE api_tokens SET last_used_at = $2 WHERE id = $1", [id, at]); }
  async revoke(id: string, at: string) {
    if (!UUID.test(id)) return;
    await this.q.query("UPDATE api_tokens SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL", [id, at]);
  }
  async listForUser(userId: string) {
    return (await this.q.query("SELECT * FROM api_tokens WHERE user_id = $1 ORDER BY created_at", [userId])).map(toToken);
  }
}

export class PostgresRateLimits implements RateLimitRepository {
  constructor(private readonly q: Queryable) {}
  async hit(key: string, windowStart: string) {
    const [r] = await this.q.query(
      `INSERT INTO rate_limits (key, window_start, count) VALUES ($1, $2, 1)
       ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limits.count + 1 RETURNING count`,
      [key, windowStart],
    );
    return num(r!.count);
  }
  async prune(before: string) { await this.q.query("DELETE FROM rate_limits WHERE window_start < $1", [before]); }
}

function toOneTime(r: Row): OneTimeTokenRecord {
  return {
    tokenHash: (r.token_hash as string).trim(), purpose: r.purpose as OneTimePurpose, userId: (r.user_id as string | null) ?? null,
    createdAt: iso(r.created_at), expiresAt: iso(r.expires_at), usedAt: isoOrNull(r.used_at),
  };
}

export class PostgresOneTimeTokens implements OneTimeTokenRepository {
  constructor(private readonly q: Queryable) {}
  async create(t: Omit<OneTimeTokenRecord, "usedAt">) {
    await this.q.query(
      "INSERT INTO auth_tokens (token_hash, purpose, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)",
      [t.tokenHash, t.purpose, t.userId, t.createdAt, t.expiresAt],
    );
  }
  async consume(tokenHash: string, purpose: OneTimePurpose, now: string) {
    const [r] = await this.q.query(
      `UPDATE auth_tokens SET used_at = $3
        WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > $3 RETURNING *`,
      [tokenHash, purpose, now],
    );
    return r ? toOneTime(r) : undefined;
  }
  async peek(tokenHash: string, purpose: OneTimePurpose, now: string) {
    const [r] = await this.q.query(
      "SELECT * FROM auth_tokens WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > $3",
      [tokenHash, purpose, now],
    );
    return r ? toOneTime(r) : undefined;
  }
  async invalidate(purpose: OneTimePurpose, userId: string | null, now: string) {
    const rows = await this.q.query(
      "UPDATE auth_tokens SET used_at = $3 WHERE purpose = $1 AND used_at IS NULL AND ($2::uuid IS NULL OR user_id = $2) RETURNING token_hash",
      [purpose, userId, now],
    );
    return rows.length;
  }
  async hasLive(purpose: OneTimePurpose, now: string) {
    const [r] = await this.q.query("SELECT 1 FROM auth_tokens WHERE purpose = $1 AND used_at IS NULL AND expires_at > $2 LIMIT 1", [purpose, now]);
    return !!r;
  }
}

const TOTALS_SQL = `count(*)::int AS runs,
  COALESCE(sum(input_tokens), 0)::bigint AS input_tokens, COALESCE(sum(output_tokens), 0)::bigint AS output_tokens,
  COALESCE(sum(cache_read_tokens), 0)::bigint AS cache_read_tokens, COALESCE(sum(cache_write_tokens), 0)::bigint AS cache_write_tokens,
  COALESCE(sum(cost_micro_usd), 0)::bigint AS cost_micro_usd`;
const toTotals = (r: Row): AiUsageTotals => ({
  runs: num(r.runs), inputTokens: num(r.input_tokens), outputTokens: num(r.output_tokens),
  cacheReadTokens: num(r.cache_read_tokens), cacheWriteTokens: num(r.cache_write_tokens), costMicroUsd: num(r.cost_micro_usd),
});
function toRun(r: Row): AiRunRecord {
  return {
    id: r.id as string, service: r.service as string, model: r.model as string, status: r.status as AiRunRecord["status"],
    inputTokens: num(r.input_tokens ?? 0), outputTokens: num(r.output_tokens ?? 0),
    cacheReadTokens: num(r.cache_read_tokens), cacheWriteTokens: num(r.cache_write_tokens),
    costMicroUsd: num(r.cost_micro_usd), priceKnown: r.price_known as boolean, note: (r.note as string | null) ?? null,
    createdAt: iso(r.created_at),
  };
}

export class PostgresAiUsage implements AiUsageRepository {
  constructor(private readonly q: Queryable) {}
  async record(r: Omit<AiRunRecord, "id">) {
    const [row] = await this.q.query(
      `INSERT INTO ai_runs (service, model, status, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                            cost_micro_usd, price_known, note, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [r.service, r.model, r.status, r.inputTokens, r.outputTokens, r.cacheReadTokens, r.cacheWriteTokens,
        r.costMicroUsd, r.priceKnown, r.note, r.createdAt],
    );
    return toRun(row!);
  }
  async totals(since: string, until?: string) {
    const [r] = await this.q.query(
      `SELECT ${TOTALS_SQL} FROM ai_runs WHERE created_at >= $1 AND ($2::timestamptz IS NULL OR created_at < $2)`,
      [since, until ?? null],
    );
    return toTotals(r!);
  }
  async breakdown(since: string) {
    const rows = await this.q.query(
      `SELECT * FROM (
         SELECT 'model' AS kind, model AS key, ${TOTALS_SQL} FROM ai_runs WHERE created_at >= $1 GROUP BY model
         UNION ALL
         SELECT 'service' AS kind, service AS key, ${TOTALS_SQL} FROM ai_runs WHERE created_at >= $1 GROUP BY service
       ) t ORDER BY kind COLLATE "C", cost_micro_usd DESC, key COLLATE "C"`,
      [since],
    );
    return rows.map((r) => ({ kind: r.kind as "service" | "model", key: r.key as string, totals: toTotals(r) }));
  }
  async recent(limit: number) {
    return (await this.q.query("SELECT * FROM ai_runs ORDER BY created_at DESC, id LIMIT $1", [Math.max(1, Math.min(500, limit))])).map(toRun);
  }
}

export class PostgresWebhooks implements WebhookRepository {
  constructor(private readonly q: Queryable) {}
  async recordOnce(source: string, deliveryId: string, topic: string, at: string) {
    const rows = await this.q.query(
      `INSERT INTO webhook_events (source, delivery_id, topic, received_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (source, delivery_id) DO NOTHING RETURNING delivery_id`,
      [source, deliveryId, topic, at],
    );
    return rows.length === 1;
  }
}

export class PostgresOps implements OpsRepository {
  constructor(private readonly q: Queryable) {}
  async getStop(): Promise<EmergencyStopState> {
    const [r] = await this.q.query<Row>("SELECT * FROM ops_flags WHERE key = 'emergency_stop'");
    return r ? { active: r.active as boolean, reason: (r.reason as string | null) ?? null, changedBy: (r.changed_by as string | null) ?? null, changedAt: isoOrNull(r.changed_at) }
      : { active: false, reason: null, changedBy: null, changedAt: null };
  }
  async setStop(s: { active: boolean; reason: string | null; changedBy: string; changedAt: string }) {
    await this.q.query(
      `INSERT INTO ops_flags (key, active, reason, changed_by, changed_at) VALUES ('emergency_stop', $1, $2, $3, $4)
       ON CONFLICT (key) DO UPDATE SET active = EXCLUDED.active, reason = EXCLUDED.reason, changed_by = EXCLUDED.changed_by, changed_at = EXCLUDED.changed_at`,
      [s.active, s.reason?.slice(0, 500) ?? null, s.changedBy, s.changedAt],
    );
  }
  async claimJob(job: string, slot: string, at: string) {
    const rows = await this.q.query<{ id: string }>(
      `INSERT INTO job_runs (job, slot, status, started_at) VALUES ($1, $2, 'running', $3)
       ON CONFLICT (job, slot) DO NOTHING RETURNING id::text AS id`,
      [job, slot, at],
    );
    return rows[0]?.id ?? null;
  }
  async finishJob(id: string, status: Exclude<JobStatus, "running">, detail: string | null, at: string, attempt?: number) {
    const rows = attempt === undefined
      ? await this.q.query("UPDATE job_runs SET status = $2, detail = $3, finished_at = $4 WHERE id = $1::bigint RETURNING id", [id, status, detail?.slice(0, 2000) ?? null, at])
      : await this.q.query(
        "UPDATE job_runs SET status = $2, detail = $3, finished_at = $4 WHERE id = $1::bigint AND status = 'running' AND attempts = $5 RETURNING id",
        [id, status, detail?.slice(0, 2000) ?? null, at, attempt],
      );
    return rows.length === 1;
  }
  async failStaleJobs(job: string, staleBefore: string, at: string, detail: string) {
    const rows = await this.q.query<Row>(
      `UPDATE job_runs SET status = 'failed', detail = $4, finished_at = GREATEST($3::timestamptz, started_at)
        WHERE job = $1 AND status = 'running' AND started_at < $2 RETURNING slot, attempts`,
      [job, staleBefore, at, detail.slice(0, 2000)],
    );
    return rows.map((r) => ({ slot: r.slot as string, attempts: Number(r.attempts) }));
  }
  async retryJob(job: string, slot: string, at: string, opts: { failedBefore: string; maxAttempts: number }) {
    // One UPDATE: concurrent callers (two ticks, two servers) cannot both win the same attempt.
    const rows = await this.q.query<Row>(
      `UPDATE job_runs SET status = 'running', attempts = attempts + 1, started_at = $3, finished_at = NULL, detail = NULL
        WHERE job = $1 AND slot = $2 AND status = 'failed' AND attempts < $5 AND finished_at <= $4
        RETURNING id::text AS id, attempts`,
      [job, slot, at, opts.failedBefore, opts.maxAttempts],
    );
    return rows[0] ? { id: rows[0].id as string, attempt: Number(rows[0].attempts) } : null;
  }
  async recentJobs(limit: number): Promise<JobRunRecord[]> {
    const rows = await this.q.query<Row>("SELECT * FROM job_runs ORDER BY started_at DESC, id DESC LIMIT $1", [Math.max(1, Math.min(500, limit))]);
    return rows.map((r) => ({
      id: String(r.id), job: r.job as string, slot: r.slot as string, status: r.status as JobStatus,
      startedAt: iso(r.started_at), finishedAt: isoOrNull(r.finished_at), detail: (r.detail as string | null) ?? null,
      attempts: Number(r.attempts ?? 1),
    }));
  }
}

export function postgresRepositories(db: Db): Repositories {
  return {
    commerce: new PostgresCommerce(db, db),
    approvals: new PostgresApprovals(db),
    audit: new PostgresAudit(db),
    users: new PostgresUsers(db),
    sessions: new PostgresSessions(db),
    apiTokens: new PostgresApiTokens(db),
    rateLimits: new PostgresRateLimits(db),
    oneTimeTokens: new PostgresOneTimeTokens(db),
    aiUsage: new PostgresAiUsage(db),
    webhooks: new PostgresWebhooks(db),
    ops: new PostgresOps(db),
    recoveryCodes: new PostgresRecoveryCodes(db),
  };
}
