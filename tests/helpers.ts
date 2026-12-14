import type { z } from "zod";
import { ApprovalService } from "../src/core/approvals.js";
import type { Principal } from "../src/core/rbac.js";
import { seedDemoStore } from "../src/db/seed.js";
import type { LlmRequest, LlmResult, StructuredLlm } from "../src/ai/llm.js";
import { AI_AGENT, type AiContext } from "../src/ai/context.js";
import type { ExternalOrder, MarketplaceAdapter } from "../src/marketplaces/types.js";
import { BaseAdapter } from "../src/marketplaces/adapters/base.js";

export const OWNER: Principal = { id: "owner", role: "owner", displayName: "Owner" };
export const MANAGER: Principal = { id: "mgr", role: "manager", displayName: "Manager" };
export const ANALYST: Principal = { id: "analyst", role: "analyst", displayName: "Analyst" };
export const AGENT = AI_AGENT;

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

export function makeCtx(llm: StructuredLlm = new FakeLlm(), now = () => new Date("2026-12-14T12:00:00Z")): AiContext {
  return { llm, store: seedDemoStore(), approvals: new ApprovalService({ now }), agent: AGENT, now };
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
    channel: "shopify", status: "paid", placedAt: "2026-12-14T09:00:00Z", subtotalCents: 54_900,
    feesCents: null, shippingCostCents: 1_200, refundedCents: 0,
    lines: [{ sku: "MBT-WAT-0001", quantity: 1, unitPriceCents: 54_900 }],
    ...partial,
  };
}
