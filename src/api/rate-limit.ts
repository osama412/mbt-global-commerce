import type { Context, MiddlewareHandler } from "hono";
import type { RateLimitRepository } from "../db/repositories.js";

export interface RateRule {
  /** Short name, part of the counter key and the RateLimit-Policy header. */
  name: string;
  limit: number;
  windowMs: number;
}

export interface RateDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the window resets. */
  resetSeconds: number;
}

/**
 * Fixed-window counters kept in a RateLimitRepository (Postgres in production, so
 * limits hold across processes). Small and predictable rather than exact.
 */
export class RateLimiter {
  private hits = 0;
  constructor(private readonly repo: RateLimitRepository, private readonly now: () => Date = () => new Date()) {}

  async check(rule: RateRule, subject: string): Promise<RateDecision> {
    const now = this.now().getTime();
    const windowStart = Math.floor(now / rule.windowMs) * rule.windowMs;
    const count = await this.repo.hit(`${rule.name}:${subject}`, new Date(windowStart).toISOString());
    if (++this.hits % 500 === 0) await this.repo.prune(new Date(now - 86_400_000).toISOString()).catch(() => undefined);
    return {
      allowed: count <= rule.limit,
      limit: rule.limit,
      remaining: Math.max(0, rule.limit - count),
      resetSeconds: Math.max(1, Math.ceil((windowStart + rule.windowMs - now) / 1000)),
    };
  }
}

export const RATE_RULES = {
  /** Every /api request, per client IP, before authentication. */
  ipGlobal: { name: "ip", limit: 600, windowMs: 60_000 },
  /** Login attempts per IP and per email (lockout also applies per account). */
  loginIp: { name: "login-ip", limit: 20, windowMs: 15 * 60_000 },
  loginEmail: { name: "login-email", limit: 10, windowMs: 15 * 60_000 },
  /** Authenticated API calls per user. */
  user: { name: "user", limit: 120, windowMs: 60_000 },
  /** AI runs per user (each may call the paid Claude API). */
  ai: { name: "ai", limit: 10, windowMs: 60_000 },
  /** Approval decisions and other sensitive writes per user. */
  sensitive: { name: "sensitive", limit: 30, windowMs: 60_000 },
} satisfies Record<string, RateRule>;

export type RateRules = typeof RATE_RULES;

export function applyHeaders(c: Context, d: RateDecision, rule: RateRule) {
  c.header("RateLimit-Limit", String(d.limit));
  c.header("RateLimit-Remaining", String(d.remaining));
  c.header("RateLimit-Reset", String(d.resetSeconds));
  c.header("RateLimit-Policy", `${rule.limit};w=${Math.round(rule.windowMs / 1000)}`);
}

export function tooMany(c: Context, d: RateDecision) {
  c.header("Retry-After", String(d.resetSeconds));
  return c.json({ error: "rate_limited", retryAfterSeconds: d.resetSeconds }, 429);
}

/** Middleware form: subject(c) picks the key (IP, user id). */
export function rateLimit(limiter: RateLimiter, rule: RateRule, subject: (c: Context) => string): MiddlewareHandler {
  return async (c, next) => {
    const d = await limiter.check(rule, subject(c));
    applyHeaders(c, d, rule);
    if (!d.allowed) return tooMany(c, d);
    await next();
  };
}
