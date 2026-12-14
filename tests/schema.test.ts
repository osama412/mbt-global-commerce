import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { beforeAll, describe, expect, it } from "vitest";
import { unitEconomics } from "../src/core/profit.js";

let db: PGlite;

beforeAll(async () => {
  db = new PGlite({ extensions: { citext } });
  await db.exec(readFileSync("db/migrations/001_initial_schema.sql", "utf8"));
  await db.exec(`
    INSERT INTO categories (name, slug) VALUES ('Watches', 'watches');
    INSERT INTO suppliers (name) VALUES ('Demo Supplier A');
    INSERT INTO locations (name, kind) VALUES ('Main', 'merchant');
    INSERT INTO users (display_name, role) VALUES ('Owner', 'owner');
  `);
}, 30_000);

const insertProduct = (overrides: Record<string, string | number> = {}) => {
  const v = { sku: "'MBT-WAT-0001'", status: "'draft'", selling: 54900, purchase: 18500, ...overrides };
  return db.query(`INSERT INTO products (sku, title, category_id, supplier_id, purchase_cost_cents, inbound_freight_cents, duties_cents, selling_price_cents, shipping_cost_cents, fulfillment_method, status)
    VALUES (${v.sku}, 'Meridian Automatic Watch', 1, 1, ${v.purchase}, 1700, 1000, ${v.selling}, 1200, 'merchant', ${v.status}) RETURNING id, landed_cost_cents`);
};

describe("database schema (PostgreSQL via PGlite)", () => {
  it("computes landed cost as a generated column", async () => {
    const r = await insertProduct();
    expect(Number((r.rows[0] as { landed_cost_cents: number }).landed_cost_cents)).toBe(18500 + 1700 + 1000);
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
    const row = (await db.query(`SELECT * FROM v_product_unit_economics WHERE sku='MBT-WAT-0001'`)).rows[0] as Record<string, number>;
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
    await expect(db.exec(`INSERT INTO approval_requests (action, category, risk, summary, payload, payload_hash, rationale, requested_by, status, expires_at)
      SELECT 'refund', 'financial', 'high', 'x', '{}', repeat('a', 64), 'x', id, 'approved', now() + interval '1 day' FROM users LIMIT 1`)).rejects.toThrow();
  });

  it("audit log is append-only", async () => {
    await db.exec(`INSERT INTO audit_log (actor_id, action, target, prev_hash, hash) VALUES ('owner', 'x', 't', repeat('0', 64), repeat('1', 64))`);
    await db.exec(`UPDATE audit_log SET action = 'tampered'`);
    await db.exec(`DELETE FROM audit_log`);
    const r = await db.query(`SELECT action FROM audit_log`);
    expect(r.rows).toEqual([{ action: "x" }]);
  });
});
