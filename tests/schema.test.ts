import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { unitEconomics } from "../src/core/profit.js";
import { loadMigrations, migrate } from "../src/db/migrate.js";
import { pgliteDb, type Db } from "../src/db/sql.js";

let db: Db;
let applied: string[];

beforeAll(async () => {
  db = await pgliteDb();
  applied = await migrate(db);
  await db.exec(`
    INSERT INTO categories (name, slug) VALUES ('Watches', 'watches');
    INSERT INTO suppliers (name) VALUES ('Demo Supplier A');
    INSERT INTO locations (name, kind) VALUES ('Main', 'merchant');
    INSERT INTO users (display_name, role) VALUES ('Owner', 'owner');
  `);
}, 30_000);
afterAll(async () => { await db.close(); });

const insertProduct = (overrides: Record<string, string | number> = {}) => {
  const v = { sku: "'MBT-WAT-0001'", status: "'draft'", selling: 54900, purchase: 18500, ...overrides };
  return db.query(`INSERT INTO products (sku, title, category_id, supplier_id, purchase_cost_cents, inbound_freight_cents, duties_cents, selling_price_cents, shipping_cost_cents, fulfillment_method, status)
    VALUES (${v.sku}, 'Meridian Automatic Watch', 1, 1, ${v.purchase}, 1700, 1000, ${v.selling}, 1200, 'merchant', ${v.status}) RETURNING id, landed_cost_cents`);
};

describe("database schema (PostgreSQL via PGlite)", () => {
  it("computes landed cost as a generated column", async () => {
    const r = await insertProduct();
    expect(Number((r[0] as { landed_cost_cents: number }).landed_cost_cents)).toBe(18500 + 1700 + 1000);
  });

  it("enforces SKU format, uniqueness and non-negative money", async () => {
    await expect(insertProduct({ sku: "'bad sku'" })).rejects.toThrow();
    await expect(insertProduct()).rejects.toThrow(/duplicate/);
    await expect(insertProduct({ sku: "'MBT-NEG-0001'", purchase: -1 })).rejects.toThrow();
  });

  it("active products must have a price", async () => {
    await expect(insertProduct({ sku: "'MBT-ZERO-001'", status: "'active'", selling: 0 })).rejects.toThrow();
  });

  it("reserved stock cannot exceed on-hand", async () => {
    await expect(db.query(`INSERT INTO inventory_levels (product_id, location_id, on_hand, reserved) SELECT id, 1, 2, 3 FROM products WHERE sku='MBT-WAT-0001'`)).rejects.toThrow();
  });

  it("unit-economics view matches the TypeScript profit engine", async () => {
    await db.exec(`INSERT INTO channel_listings (product_id, channel, fee_rate_bps, fixed_fee_cents) SELECT id, 'shopify', 290, 30 FROM products WHERE sku='MBT-WAT-0001'`);
    const row = (await db.query(`SELECT * FROM v_product_unit_economics WHERE sku='MBT-WAT-0001'`))[0] as Record<string, number>;
    const ts = unitEconomics({ sellingPriceCents: 54_900, landedCostCents: 21_200, shippingCostCents: 1_200, channelFees: [{ channel: "shopify", feeRateBps: 290, fixedFeeCents: 30 }] }, "shopify");
    expect(Number(row.marketplace_fees_cents)).toBe(ts.marketplaceFeesCents);
    expect(Number(row.net_profit_cents)).toBe(ts.netProfitCents);
  });

  it("order sync is idempotent at the database level", async () => {
    const ins = `INSERT INTO orders (channel, external_id, status, subtotal_cents, placed_at) VALUES ('shopify', 'gid://shopify/Order/1', 'paid', 54900, now())`;
    await db.exec(ins);
    await expect(db.exec(ins)).rejects.toThrow(/duplicate/);
  });

  it("live marketplace mode requires approval, credentials and an approval record", async () => {
    await expect(db.exec(`INSERT INTO marketplace_accounts (channel, live_enabled) VALUES ('amazon', true)`)).rejects.toThrow();
    await expect(db.exec(`INSERT INTO marketplace_accounts (channel, is_approved, credentials_ref, live_enabled) VALUES ('amazon', true, 'vault://amazon', true)`)).rejects.toThrow();
    await db.exec(`INSERT INTO marketplace_accounts (channel) VALUES ('ebay')`);
  });

  it("approvals cannot be marked approved without a decider", async () => {
    await expect(db.exec(`INSERT INTO approval_requests (action, category, risk, summary, payload, payload_hash, rationale, requested_by, requested_by_role, status, expires_at)
      SELECT 'refund', 'financial', 'high', 'x', '{}', repeat('a', 64), 'x', id, role, 'approved', now() + interval '1 day' FROM users WHERE role = 'owner' LIMIT 1`)).rejects.toThrow(/check constraint/);
  });

  it("audit log is append-only", async () => {
    await db.exec(`INSERT INTO audit_log (actor_id, action, target, prev_hash, hash) VALUES ('owner', 'x', 't', repeat('0', 64), repeat('1', 64))`);
    await db.exec(`UPDATE audit_log SET action = 'tampered'`);
    await db.exec(`DELETE FROM audit_log`);
    expect(await db.query(`SELECT action FROM audit_log`)).toEqual([{ action: "x" }]);
  });
});

describe("migrations", () => {
  it("applies every numbered migration once, in order, and records it", async () => {
    expect(applied).toEqual(loadMigrations().map((m) => `${m.version}_${m.name}`));
    expect(applied[0]).toBe("001_initial_schema");
    expect(applied).toContain("002_auth_and_operations");
    expect(await migrate(db)).toEqual([]); // idempotent
    const rows = await db.query<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version");
    expect(rows.map((r) => r.version)).toEqual(loadMigrations().map((m) => m.version));
  });

  it("a failing migration leaves no partial state", async () => {
    const fresh = await pgliteDb();
    const bad = [...loadMigrations(), { version: "999", name: "broken", sql: "BEGIN;\nCREATE TABLE half_done (id int);\nSELECT * FROM no_such_table;\nCOMMIT;" }];
    await expect(migrate(fresh, bad)).rejects.toThrow(/999_broken/);
    expect(await fresh.query("SELECT to_regclass('half_done') AS t")).toEqual([{ t: null }]);
    expect((await fresh.query("SELECT version FROM schema_migrations WHERE version = '999'"))).toHaveLength(0);
    await fresh.close();
  });
});

describe("authentication schema (migration 002)", () => {
  it("creates the AI service account and the default stock location", async () => {
    expect(await db.query("SELECT role, is_service_account FROM users WHERE id = '00000000-0000-4000-8000-00000000a1a1'"))
      .toEqual([{ role: "ai_agent", is_service_account: true }]);
    expect(await db.query("SELECT kind FROM locations WHERE name = 'Primary'")).toEqual([{ kind: "merchant" }]);
  });

  it("emails are unique regardless of case", async () => {
    await db.exec("INSERT INTO users (email, display_name, role) VALUES ('Case@Example.com', 'A', 'manager')");
    await expect(db.exec("INSERT INTO users (email, display_name, role) VALUES ('case@example.COM', 'B', 'manager')")).rejects.toThrow(/duplicate/);
  });

  it("enforces account invariants", async () => {
    // owners are people; ai_agent is always a service account; service accounts have no password
    await expect(db.exec("INSERT INTO users (display_name, role, is_service_account) VALUES ('svc', 'owner', true)")).rejects.toThrow(/users_owner_is_human/);
    await expect(db.exec("INSERT INTO users (email, display_name, role) VALUES ('bot@x.test', 'bot', 'ai_agent')")).rejects.toThrow(/users_ai_agent_is_service/);
    await expect(db.exec("INSERT INTO users (display_name, role, is_service_account, password_hash) VALUES ('svc', 'analyst', true, 'scrypt$x')")).rejects.toThrow(/users_service_no_password|users_password_needs_email/);
    await expect(db.exec("INSERT INTO users (email, display_name, role, mfa_enabled) VALUES ('m@x.test', 'm', 'analyst', true)")).rejects.toThrow(/users_mfa_needs_secret/);
  });

  it("orders record stock state with a closed set of values", async () => {
    await expect(db.exec(`INSERT INTO orders (channel, external_id, status, subtotal_cents, placed_at, stock_applied) VALUES ('ebay', 'E1', 'paid', 1, now(), 'half')`)).rejects.toThrow(/check constraint/);
  });

  it("sessions store only a hash and must expire after they start", async () => {
    const [u] = await db.query<{ id: string }>("SELECT id FROM users WHERE role = 'owner' LIMIT 1");
    await expect(db.query("INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, expires_at, reauthenticated_at) VALUES ($1, $2, now(), now(), now() - interval '1 hour', now())", ["a".repeat(64), u!.id])).rejects.toThrow(/check constraint/);
    const cols = await db.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name = 'sessions'");
    expect(cols.map((c) => c.column_name)).not.toContain("token");
  });
});

describe("setup, reset, usage and webhook schema (migration 003)", () => {
  it("one-time tokens: setup codes have no user, resets need one, expiry after creation", async () => {
    const [u] = await db.query<{ id: string }>("SELECT id FROM users WHERE role = 'owner' LIMIT 1");
    await expect(db.query("INSERT INTO auth_tokens (token_hash, purpose, user_id, created_at, expires_at) VALUES ($1, 'setup', $2, now(), now() + interval '1 hour')", ["1".repeat(64), u!.id])).rejects.toThrow(/check constraint/);
    await expect(db.query("INSERT INTO auth_tokens (token_hash, purpose, created_at, expires_at) VALUES ($1, 'password_reset', now(), now() + interval '1 hour')", ["2".repeat(64)])).rejects.toThrow(/check constraint/);
    await expect(db.query("INSERT INTO auth_tokens (token_hash, purpose, created_at, expires_at) VALUES ($1, 'setup', now(), now() - interval '1 minute')", ["3".repeat(64)])).rejects.toThrow(/check constraint/);
    await expect(db.query("INSERT INTO auth_tokens (token_hash, purpose, created_at, expires_at) VALUES ($1, 'invite', now(), now() + interval '1 hour')", ["4".repeat(64)])).rejects.toThrow(/check constraint/);
  });

  it("AI runs record non-negative cost and a closed set of statuses", async () => {
    await expect(db.exec("INSERT INTO ai_runs (service, model, status, cost_micro_usd) VALUES ('x', 'm', 'succeeded', -1)")).rejects.toThrow(/check constraint/);
    await expect(db.exec("INSERT INTO ai_runs (service, model, status) VALUES ('x', 'm', 'maybe')")).rejects.toThrow(/ai_runs_status_check/);
    await db.exec("INSERT INTO ai_runs (service, model, status) VALUES ('x', 'm', 'budget_exceeded')");
  });

  it("webhook deliveries are unique per source", async () => {
    await db.exec("INSERT INTO webhook_events (source, delivery_id, topic, received_at) VALUES ('shopify', 'd1', 'orders/create', now())");
    await expect(db.exec("INSERT INTO webhook_events (source, delivery_id, topic, received_at) VALUES ('shopify', 'd1', 'orders/create', now())")).rejects.toThrow(/duplicate/);
  });
});

describe("emergency stop and scheduled jobs (migration 004)", () => {
  it("only the emergency_stop switch exists, with a bounded reason", async () => {
    await db.exec("INSERT INTO ops_flags (key, active, changed_at) VALUES ('emergency_stop', true, now())");
    await expect(db.exec("INSERT INTO ops_flags (key, active, changed_at) VALUES ('live_mode', true, now())")).rejects.toThrow(/check constraint/);
    await expect(db.query("UPDATE ops_flags SET reason = $1", ["x".repeat(501)])).rejects.toThrow(/check constraint/);
  });

  it("a job runs once per slot, with a closed set of statuses", async () => {
    await db.exec("INSERT INTO job_runs (job, slot, status, started_at) VALUES ('inventory-monitor', 'daily:2026-12-14', 'running', now())");
    await expect(db.exec("INSERT INTO job_runs (job, slot, status, started_at) VALUES ('inventory-monitor', 'daily:2026-12-14', 'running', now())")).rejects.toThrow(/duplicate/);
    await expect(db.exec("INSERT INTO job_runs (job, slot, status, started_at) VALUES ('x', 's', 'paused', now())")).rejects.toThrow(/check constraint/);
    await expect(db.exec("INSERT INTO job_runs (job, slot, status, started_at, finished_at) VALUES ('x', 's2', 'failed', now(), now() - interval '1 hour')")).rejects.toThrow(/check constraint/);
  });

  it("AI runs can be recorded as stopped", async () => {
    await db.exec("INSERT INTO ai_runs (service, model, status) VALUES ('x', 'm', 'stopped')");
  });
});

describe("scheduled-job recovery (migration 006)", () => {
  it("counts attempts per slot, starting at 1, bounded", async () => {
    await db.exec("INSERT INTO job_runs (job, slot, status, started_at) VALUES ('daily-summary', 'daily:2026-12-20', 'running', now())");
    const [r] = await db.query<{ attempts: number }>("SELECT attempts FROM job_runs WHERE slot = 'daily:2026-12-20'");
    expect(r!.attempts).toBe(1);
    await expect(db.exec("UPDATE job_runs SET attempts = 0 WHERE slot = 'daily:2026-12-20'")).rejects.toThrow(/check constraint/);
    await expect(db.exec("UPDATE job_runs SET attempts = 11 WHERE slot = 'daily:2026-12-20'")).rejects.toThrow(/check constraint/);
  });
});

describe("recovery codes (migration 005)", () => {
  it("stores only well-formed hashes, once per user, with ordered timestamps", async () => {
    const [u] = await db.query<{ id: string }>("INSERT INTO users (display_name, role, email) VALUES ('R', 'owner', 'r5@example.com') RETURNING id");
    const h = "a".repeat(64);
    await db.query("INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES ($1, $2, now())", [u!.id, h]);
    await expect(db.query("INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES ($1, $2, now())", [u!.id, h])).rejects.toThrow(/duplicate/);
    await expect(db.query("INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES ($1, $2, now())", [u!.id, "ABCD-EFGH"])).rejects.toThrow(/check constraint|value too long/);
    await expect(db.query("INSERT INTO recovery_codes (user_id, code_hash, created_at, used_at) VALUES ($1, $2, now(), now() - interval '1 hour')", [u!.id, "b".repeat(64)])).rejects.toThrow(/check constraint/);
    await expect(db.query("INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES (gen_random_uuid(), $1, now())", ["c".repeat(64)])).rejects.toThrow(/foreign key/);
  });

  it("is additive: the users table keeps its columns", async () => {
    expect(applied).toContain("005_account_security");
    const cols = (await db.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name = 'users'")).map((r) => r.column_name);
    expect(cols).toEqual(expect.arrayContaining(["password_hash", "mfa_secret_enc", "mfa_enabled", "mfa_last_step"]));
  });
});
