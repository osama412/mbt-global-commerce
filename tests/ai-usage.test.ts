import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MeteredLlm, budgetFromEnv, costMicroUsd, priceFor, type BudgetStatus } from "../src/ai/usage.js";
import type { LlmRequest, LlmResult, StructuredLlm } from "../src/ai/llm.js";
import { MemoryAiUsage } from "../src/db/memory.js";

/** A model stand-in that reports fixed usage, like the real API does. */
class BillingLlm implements StructuredLlm {
  calls = 0;
  constructor(readonly model = "claude-opus-5-5", private readonly result?: Partial<LlmResult<unknown>>) {}
  async generate<S extends z.ZodType>(_req: LlmRequest<S>): Promise<LlmResult<z.infer<S>>> {
    this.calls++;
    return {
      status: "ok", data: {} as z.infer<S>, model: this.model, inputTokens: 100_000, outputTokens: 10_000,
      usage: { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ...this.result,
    } as LlmResult<z.infer<S>>;
  }
}

const req: LlmRequest<z.ZodType> = { task: "listing_generation", system: "s", prompt: "p", schema: z.object({}) };

describe("Claude cost calculation", () => {
  it("prices Claude Opus 5.5 at $4 / $20 per million tokens, in integer micro-dollars", () => {
    const { price, known } = priceFor("claude-opus-5-5");
    expect(known).toBe(true);
    // 100k input = $0.40, 10k output = $0.20
    expect(costMicroUsd({ inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0 }, price)).toBe(600_000);
    // cache reads at $0.20 and 5-minute writes at 1.25x input
    expect(costMicroUsd({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 }, price)).toBe(200_000 + 5_000_000);
    // rounds up: one input token costs 4 micro-dollars; never zero for a billed call
    expect(costMicroUsd({ inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, priceFor("claude-haiku-5-5").price)).toBe(1);
  });

  it("matches dated snapshots and charges unknown models at the highest known rate", () => {
    expect(priceFor("claude-sonnet-5-5-20261101").known).toBe(true);
    const unknown = priceFor("claude-future-9");
    expect(unknown.known).toBe(false);
    expect(unknown.price.output).toBeGreaterThanOrEqual(priceFor("claude-opus-5-5").price.output);
  });

  it("reads budgets from the environment and rejects nonsense", () => {
    expect(budgetFromEnv({})).toEqual({ monthlyCents: 2000, dailyCents: 300, alertAtBps: 8000 });
    expect(budgetFromEnv({ AI_MONTHLY_BUDGET_CENTS: "5000", AI_DAILY_BUDGET_CENTS: "0" })).toMatchObject({ monthlyCents: 5000, dailyCents: 0 });
    expect(() => budgetFromEnv({ AI_MONTHLY_BUDGET_CENTS: "12.5" })).toThrow(/whole/);
    expect(() => budgetFromEnv({ AI_DAILY_BUDGET_CENTS: "-1" })).toThrow();
  });
});

describe("MeteredLlm (spending limits)", () => {
  const at = (iso: string) => () => new Date(iso);

  it("records every call with tokens and cost", async () => {
    const usage = new MemoryAiUsage();
    const llm = new MeteredLlm(new BillingLlm(), { usage, budget: { monthlyCents: 10_000, dailyCents: 1_000, alertAtBps: 8000 }, now: at("2026-12-14T10:00:00Z") });
    await llm.generate(req);
    const [run] = await usage.recent(1);
    expect(run).toMatchObject({ service: "listing_generation", model: "claude-opus-5-5", status: "succeeded", inputTokens: 100_000, outputTokens: 10_000, costMicroUsd: 600_000, priceKnown: true });
  });

  it("bills refused and truncated responses too, and the dearer model when a fallback served the request", async () => {
    const usage = new MemoryAiUsage();
    const inner = new BillingLlm("claude-opus-5-5", { status: "refused", reason: "declined", model: "claude-opus-4-8" } as Partial<LlmResult<unknown>>);
    const llm = new MeteredLlm(inner, { usage, budget: { monthlyCents: 10_000, dailyCents: 1_000, alertAtBps: 8000 }, now: at("2026-12-14T10:00:00Z") });
    const r = await llm.generate(req);
    expect(r.status).toBe("refused");
    const [run] = await usage.recent(1);
    // Opus 4.8: $5 / $25 -> 0.5 + 0.25
    expect(run).toMatchObject({ status: "refused", model: "claude-opus-4-8", costMicroUsd: 750_000, note: "declined" });
  });

  it("stops calling Claude once today's budget is spent, and resumes the next day", async () => {
    const usage = new MemoryAiUsage();
    const inner = new BillingLlm();
    let now = new Date("2026-12-14T10:00:00Z");
    const llm = new MeteredLlm(inner, { usage, budget: { monthlyCents: 100_000, dailyCents: 100, alertAtBps: 8000 }, now: () => now });
    expect((await llm.generate(req)).status).toBe("ok");   // $0.60 spent, daily cap $1.00
    expect((await llm.generate(req)).status).toBe("ok");   // $1.20: over the cap after this call
    const blocked = await llm.generate(req);
    expect(blocked).toMatchObject({ status: "budget_exceeded" });
    expect(inner.calls).toBe(2);                            // the API was not called
    expect((await usage.recent(5)).filter((r) => r.status === "budget_exceeded")).toMatchObject([{ costMicroUsd: 0 }]);
    now = new Date("2026-12-15T00:00:01Z");
    expect((await llm.generate(req)).status).toBe("ok");
    expect(inner.calls).toBe(3);
  });

  it("enforces the monthly cap across days and treats 0 as AI off", async () => {
    const usage = new MemoryAiUsage();
    await usage.record({ service: "x", model: "claude-opus-5-5", status: "succeeded", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costMicroUsd: 20_000_000, priceKnown: true, note: null, createdAt: "2026-12-02T00:00:00.000Z" });
    const inner = new BillingLlm();
    const llm = new MeteredLlm(inner, { usage, budget: { monthlyCents: 2_000, dailyCents: 300, alertAtBps: 8000 }, now: at("2026-12-14T10:00:00Z") });
    expect((await llm.generate(req)).status).toBe("budget_exceeded");
    expect((await llm.status()).reason).toMatch(/monthly/);
    const off = new MeteredLlm(inner, { usage: new MemoryAiUsage(), budget: { monthlyCents: 0, dailyCents: 0, alertAtBps: 8000 }, now: at("2026-12-14T10:00:00Z") });
    expect((await off.generate(req)).status).toBe("budget_exceeded");
    expect(inner.calls).toBe(0);
  });

  it("alerts the owner exactly once when the month crosses the threshold", async () => {
    const usage = new MemoryAiUsage();
    const alerts: BudgetStatus[] = [];
    // $1.00 monthly, alert at 80% -> the second $0.60 call crosses it
    const llm = new MeteredLlm(new BillingLlm(), { usage, budget: { monthlyCents: 100, dailyCents: 1_000, alertAtBps: 8000 }, now: at("2026-12-14T10:00:00Z"), onAlert: (s) => alerts.push(s) });
    await llm.generate(req);
    expect(alerts).toHaveLength(0);
    await llm.generate(req);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.month.spentMicroUsd).toBe(1_200_000);
    await llm.generate(req); // blocked now; no second alert
    expect(alerts).toHaveLength(1);
  });

  it("passes offline mode straight through without recording", async () => {
    const usage = new MemoryAiUsage();
    const offline: StructuredLlm = { model: "offline", generate: async () => ({ status: "offline", reason: "no key" }) };
    const llm = new MeteredLlm(offline, { usage, budget: { monthlyCents: 0, dailyCents: 0, alertAtBps: 8000 } });
    expect((await llm.generate(req)).status).toBe("offline");
    expect(await usage.recent(5)).toEqual([]);
  });
});
