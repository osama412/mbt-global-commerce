import type { z } from "zod";
import type { AiRunStatus, AiUsageRepository, AiUsageTotals } from "../db/repositories.js";
import { MAX_BILLED_ATTEMPTS, MAX_OUTPUT_TOKENS, type LlmRequest, type LlmResult, type StructuredLlm, type TokenUsage } from "./llm.js";

/**
 * Claude usage monitoring and spending limits.
 *
 * Every model call made by the AI operations engine goes through MeteredLlm, which
 *   1. refuses to call the API once the daily or monthly budget is spent (services then run offline),
 *   2. records tokens and cost for every call in ai_runs,
 *   3. tells the owner once when the month passes the alert threshold.
 *
 * Costs are computed in code from the token counts the API returns and the price table below,
 * in micro-dollars (1 USD = 1,000,000). They are an estimate of the Anthropic invoice, which
 * remains the source of truth; set a spend limit in the Anthropic Console as a second safeguard.
 */

/** Price in micro-dollars per million tokens (equivalently: USD per million tokens x 1,000,000). */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache writes (1.25x input). */
  cacheWrite: number;
}

const usd = (input: number, output: number, cacheRead: number): ModelPrice => ({
  input: Math.round(input * 1e6), output: Math.round(output * 1e6), cacheRead: Math.round(cacheRead * 1e6), cacheWrite: Math.round(input * 1.25 * 1e6),
});

/**
 * Anthropic first-party API list prices (USD per million tokens), checked December 2026.
 * Includes the models the server-side refusal fallback may route to. Update when prices change.
 */
export const MODEL_PRICES: Record<string, ModelPrice> = {
  "claude-opus-5-5": usd(4, 20, 0.2),
  "claude-opus-5": usd(5, 25, 0.5),
  "claude-opus-4-8": usd(5, 25, 0.5),
  "claude-sonnet-5-5": usd(2, 10, 0.1),
  "claude-sonnet-5": usd(2, 10, 0.2),
  "claude-haiku-5-5": usd(0.1, 0.5, 0.01),
};

/** Unknown models are charged at the most expensive known rate, so estimates err high. */
const FALLBACK_PRICE: ModelPrice = Object.values(MODEL_PRICES).reduce((a, b) => (b.output > a.output ? b : a));

export function priceFor(model: string): { price: ModelPrice; known: boolean } {
  // Responses may name a dated snapshot of a model; match the longest known prefix.
  const key = Object.keys(MODEL_PRICES).filter((k) => model === k || model.startsWith(`${k}-`)).sort((a, b) => b.length - a.length)[0];
  return key ? { price: MODEL_PRICES[key]!, known: true } : { price: FALLBACK_PRICE, known: false };
}

/** Cost of one call in micro-dollars, rounded up. Integer arithmetic only. */
export function costMicroUsd(usage: TokenUsage, price: ModelPrice): number {
  const total =
    BigInt(usage.inputTokens) * BigInt(price.input) +
    BigInt(usage.outputTokens) * BigInt(price.output) +
    BigInt(usage.cacheReadTokens) * BigInt(price.cacheRead) +
    BigInt(usage.cacheWriteTokens) * BigInt(price.cacheWrite);
  return Number((total + 999_999n) / 1_000_000n);
}

export const MICRO_PER_CENT = 10_000;

export interface AiBudget {
  /** Hard monthly cap in cents (UTC calendar month). 0 disables AI calls. */
  monthlyCents: number;
  /** Hard daily cap in cents (UTC day). 0 disables AI calls. */
  dailyCents: number;
  /** Notify the owner once when month-to-date spend crosses this share of the monthly cap (basis points). */
  alertAtBps: number;
}

export const DEFAULT_BUDGET: AiBudget = { monthlyCents: 2_000, dailyCents: 300, alertAtBps: 8_000 };

export function budgetFromEnv(env: NodeJS.ProcessEnv): AiBudget {
  const int = (v: string | undefined, d: number) => {
    if (v === undefined || v.trim() === "") return d;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new Error(`Budget values must be whole, non-negative numbers of cents (got "${v}")`);
    return n;
  };
  return {
    monthlyCents: int(env.AI_MONTHLY_BUDGET_CENTS, DEFAULT_BUDGET.monthlyCents),
    dailyCents: int(env.AI_DAILY_BUDGET_CENTS, DEFAULT_BUDGET.dailyCents),
    alertAtBps: Math.min(10_000, int(env.AI_BUDGET_ALERT_BPS, DEFAULT_BUDGET.alertAtBps)),
  };
}

export const monthStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
export const dayStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();

export interface BudgetStatus {
  month: { since: string; spentMicroUsd: number; limitMicroUsd: number };
  day: { since: string; spentMicroUsd: number; limitMicroUsd: number };
  blocked: boolean;
  reason: string | null;
}

export interface MeteredDeps {
  usage: AiUsageRepository;
  budget: AiBudget;
  now?: () => Date;
  /** Called once when month-to-date spend crosses the alert threshold. Must not throw. */
  onAlert?: (s: BudgetStatus) => void;
  /** Emergency stop: when this resolves true, no call is made. */
  isStopped?: () => Promise<boolean>;
}

/**
 * The most a request can cost: input estimated generously (2 characters per token plus room for the
 * system rules and output schema), output at the cap, times the attempts a refusal fallback may bill.
 */
export function worstCaseMicroUsd(req: { system: string; prompt: string }, model: string): number {
  const inputTokens = Math.ceil((req.system.length + req.prompt.length) / 2) + 4000;
  const one = costMicroUsd({ inputTokens, outputTokens: MAX_OUTPUT_TOKENS, cacheReadTokens: 0, cacheWriteTokens: 0 }, priceFor(model).price);
  return one * MAX_BILLED_ATTEMPTS;
}

const STATUS_FOR: Record<LlmResult<unknown>["status"], AiRunStatus> = {
  ok: "succeeded", refused: "refused", offline: "offline", invalid: "invalid", error: "failed", budget_exceeded: "budget_exceeded", stopped: "stopped",
};

const ZERO: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

export class MeteredLlm implements StructuredLlm {
  private readonly now: () => Date;
  /** Worst-case cost of calls in flight. Counted against the limits so parallel calls cannot overshoot. */
  private reservedMicroUsd = 0;
  private gate: Promise<unknown> = Promise.resolve();

  constructor(private readonly inner: StructuredLlm, private readonly deps: MeteredDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  get model() { return this.inner.model; }

  async status(): Promise<BudgetStatus> {
    const now = this.now();
    const m = monthStart(now), d = dayStart(now);
    const [month, day] = await Promise.all([this.deps.usage.totals(m), this.deps.usage.totals(d)]);
    const mLimit = this.deps.budget.monthlyCents * MICRO_PER_CENT, dLimit = this.deps.budget.dailyCents * MICRO_PER_CENT;
    const reason = month.costMicroUsd >= mLimit ? "The monthly AI budget is used up."
      : day.costMicroUsd >= dLimit ? "Today's AI budget is used up."
      : null;
    return {
      month: { since: m, spentMicroUsd: month.costMicroUsd, limitMicroUsd: mLimit },
      day: { since: d, spentMicroUsd: day.costMicroUsd, limitMicroUsd: dLimit },
      blocked: reason !== null,
      reason,
    };
  }

  /** Check the stop switch and the limits, and reserve the worst case, as one serialised step. */
  private admit(estimate: number): Promise<{ ok: true; before: BudgetStatus } | { ok: false; status: "stopped" | "budget_exceeded"; reason: string }> {
    const step = this.gate.then(async () => {
      if (await this.deps.isStopped?.()) return { ok: false as const, status: "stopped" as const, reason: "The emergency stop is on. An owner must resume operations first." };
      const before = await this.status();
      if (before.blocked) return { ok: false as const, status: "budget_exceeded" as const, reason: `${before.reason} Raise the limit in the server settings or wait for the next period.` };
      const over = (w: { spentMicroUsd: number; limitMicroUsd: number }) => w.spentMicroUsd + this.reservedMicroUsd + estimate > w.limitMicroUsd;
      if (over(before.day) || over(before.month)) {
        return { ok: false as const, status: "budget_exceeded" as const, reason: "Not enough AI budget left for this request's maximum possible cost. Raise the limit or wait for the next period." };
      }
      this.reservedMicroUsd += estimate;
      return { ok: true as const, before };
    });
    this.gate = step.catch(() => undefined);
    return step;
  }

  async generate<S extends z.ZodType>(req: LlmRequest<S>): Promise<LlmResult<z.infer<S>>> {
    if (this.inner.model === "offline") return this.inner.generate(req); // nothing to meter
    const estimate = worstCaseMicroUsd(req, this.inner.model);
    const admitted = await this.admit(estimate);
    if (!admitted.ok) {
      await this.record(req.task, this.inner.model, admitted.status, ZERO, admitted.reason);
      return { status: admitted.status, reason: `${admitted.reason} AI ran offline; deterministic checks still ran.` };
    }
    const { before } = admitted;
    let result: LlmResult<z.infer<S>>;
    let cost: number;
    try {
      result = await this.inner.generate(req);
      const usage = result.usage ?? (result.status === "ok" ? { ...ZERO, inputTokens: result.inputTokens, outputTokens: result.outputTokens } : ZERO);
      const model = result.model ?? this.inner.model;
      cost = await this.record(req.task, model, STATUS_FOR[result.status], usage, result.status === "ok" ? null : result.reason.slice(0, 300));
    } finally {
      // Released only after the real cost is recorded, so no other call sees a gap.
      this.reservedMicroUsd -= estimate;
    }

    const threshold = Math.floor((before.month.limitMicroUsd * this.deps.budget.alertAtBps) / 10_000);
    if (this.deps.onAlert && before.month.limitMicroUsd > 0 && before.month.spentMicroUsd < threshold && before.month.spentMicroUsd + cost >= threshold) {
      try { this.deps.onAlert(await this.status()); } catch { /* alerts never break a run */ }
    }
    return result;
  }

  private async record(service: string, model: string, status: AiRunStatus, usage: TokenUsage, note: string | null): Promise<number> {
    // The served model can differ from the requested one (refusal fallback); bill the dearer of the two.
    const served = priceFor(model), requested = priceFor(this.inner.model);
    const price = served.price.output >= requested.price.output ? served : requested;
    const cost = costMicroUsd(usage, price.price);
    await this.deps.usage.record({
      service: service.slice(0, 80), model, status, ...usage, costMicroUsd: cost, priceKnown: price.known, note,
      createdAt: this.now().toISOString(),
    });
    return cost;
  }
}

export interface UsageReport {
  budget: BudgetStatus;
  monthTotals: AiUsageTotals;
  todayTotals: AiUsageTotals;
  breakdown: Awaited<ReturnType<AiUsageRepository["breakdown"]>>;
  recent: Awaited<ReturnType<AiUsageRepository["recent"]>>;
  prices: Record<string, ModelPrice>;
  model: string;
}

export async function usageReport(llm: MeteredLlm, usage: AiUsageRepository, now: Date): Promise<UsageReport> {
  const budget = await llm.status();
  return {
    budget,
    monthTotals: await usage.totals(budget.month.since),
    todayTotals: await usage.totals(budget.day.since),
    breakdown: await usage.breakdown(budget.month.since),
    recent: (await usage.recent(20)).filter((r) => Date.parse(r.createdAt) <= now.getTime()),
    prices: MODEL_PRICES,
    model: llm.model,
  };
}
