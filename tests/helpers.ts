import type { z } from "zod";
import { ApprovalService } from "../src/core/approvals.js";
import type { Principal } from "../src/core/rbac.js";
import { seedDemoStore } from "../src/db/seed.js";
import { MemoryCommerce } from "../src/db/memory.js";
import type { LlmRequest, LlmResult, StructuredLlm } from "../src/ai/llm.js";
import { AI_AGENT, type AiContext } from "../src/ai/context.js";
import type { ExternalOrder, MarketplaceAdapter } from "../src/marketplaces/types.js";
import { BaseAdapter } from "../src/marketplaces/adapters/base.js";
import { migrate } from "../src/db/migrate.js";
import { pgliteDb, type Db } from "../src/db/sql.js";

// Fixed UUIDs so the same principals work against Postgres (users.id is a UUID with FKs).
export const OWNER: Principal = { id: "00000000-0000-4000-8000-000000000001", role: "owner", displayName: "Owner" };
export const MANAGER: Principal = { id: "00000000-0000-4000-8000-000000000002", role: "manager", displayName: "Manager" };
export const ANALYST: Principal = { id: "00000000-0000-4000-8000-000000000003", role: "analyst", displayName: "Analyst" };
export const AGENT = AI_AGENT;

/** Fast scrypt parameters for tests only (production uses DEFAULT_SCRYPT). */
export const TEST_SCRYPT = { N: 2 ** 10, r: 8, p: 1 };

/** A fresh, fully migrated in-memory Postgres (PGlite) with the test principals as users. */
export async function freshPostgres(): Promise<Db> {
  const db = await pgliteDb();
  await migrate(db);
  for (const p of [OWNER, MANAGER, ANALYST]) {
    await db.query("INSERT INTO users (id, email, display_name, role) VALUES ($1, $2, $3, $4)", [p.id, `${p.role}@test.invalid`, p.displayName, p.role]);
  }
  return db;
}

/** Scripted LLM: returns canned data per task and records every prompt it saw. */
export class FakeLlm implements StructuredLlm {
  readonly model = "fake";
  readonly calls: LlmRequest<z.ZodType>[] = [];
  constructor(private readonly responses: Record<string, unknown | ((req: LlmRequest<z.ZodType>) => unknown)> = {}) {}
  async generate<S extends z.ZodType>(req: LlmRequest<S>): Promise<LlmResult<z.infer<S>>> {
    this.calls.push(req);
    const r = this.responses[req.task];
    if (r === undefined) return { status: "offline", reason: "no fake response" };
    const value = typeof r === "function" ? (r as (q: LlmRequest<z.ZodType>) => unknown)(req) : r;
    if (value && typeof value === "object" && "status" in value) return value as LlmResult<z.infer<S>>;
    // Validate like the real SDK does, so fakes can't hide schema bugs.
    const parsed = req.schema.safeParse(value);
    if (!parsed.success) return { status: "invalid", reason: parsed.error.message };
    return { status: "ok", data: parsed.data, model: "fake", inputTokens: 0, outputTokens: 0 };
  }
}

export async function makeCtx(llm: StructuredLlm = new FakeLlm(), now = () => new Date("2026-12-14T12:00:00Z")): Promise<AiContext> {
  return { llm, store: await seedDemoStore(new MemoryCommerce()), approvals: new ApprovalService({ now }), agent: AGENT, now };
}

export class FakeAdapter extends BaseAdapter implements MarketplaceAdapter {
  readonly channel = "shopify" as const;
  readonly configured = true;
  constructor(public orders: ExternalOrder[] = []) { super(); }
  async fetchOrders() { return structuredClone(this.orders); }
  protected listingRequest(l: unknown) { return l; }
  protected inventoryRequest(sku: string, quantity: number) { return { sku, quantity }; }
}

export function order(partial: Partial<ExternalOrder> & { externalId: string }): ExternalOrder {
  return {
    channel: "shopify", status: "paid", placedAt: "2026-12-14T09:00:00.000Z", subtotalCents: 54_900,
    feesCents: null, shippingCostCents: 1_200, refundedCents: 0,
    lines: [{ sku: "MBT-WAT-0001", quantity: 1, unitPriceCents: 54_900 }],
    ...partial,
  };
}
