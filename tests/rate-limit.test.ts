import { describe, expect, it } from "vitest";
import { RateLimiter } from "../src/api/rate-limit.js";
import { MemoryRateLimits } from "../src/db/memory.js";
import { EMAILS, PASSWORD, makeApp } from "./api-fixture.js";

describe("rate limiter", () => {
  it("counts per subject in fixed windows and reports reset time", async () => {
    let now = new Date("2026-12-14T12:00:10Z");
    const rl = new RateLimiter(new MemoryRateLimits(), () => now);
    const rule = { name: "t", limit: 2, windowMs: 60_000 };
    expect((await rl.check(rule, "a")).allowed).toBe(true);
    const second = await rl.check(rule, "a");
    expect(second).toMatchObject({ allowed: true, remaining: 0, resetSeconds: 50 });
    expect((await rl.check(rule, "a")).allowed).toBe(false);
    expect((await rl.check(rule, "b")).allowed).toBe(true);
    now = new Date("2026-12-14T12:01:00Z");
    expect((await rl.check(rule, "a")).allowed).toBe(true);
  });
});

describe("dashboard rate limits", () => {
  it("login attempts are limited per IP with 429 and Retry-After", async () => {
    const f = await makeApp({ rateRules: { loginIp: { name: "login-ip", limit: 3, windowMs: 15 * 60_000 } } });
    const attempt = (ip: string) => f.raw("POST", "/api/auth/login", { body: { email: "x@mbt.test", password: "nope nope nope" }, headers: { "x-test-ip": ip } });
    for (let i = 0; i < 3; i++) expect((await attempt("198.51.100.7")).status).toBe(401);
    const blocked = await attempt("198.51.100.7");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await blocked.json()).error).toBe("rate_limited");
    expect((await attempt("198.51.100.8")).status).toBe(401); // other clients unaffected
  });

  it("login attempts are limited per email across IPs (credential stuffing)", async () => {
    const f = await makeApp({ rateRules: { loginEmail: { name: "login-email", limit: 2, windowMs: 15 * 60_000 } } });
    const attempt = (ip: string) => f.raw("POST", "/api/auth/login", { body: { email: EMAILS.analyst, password: PASSWORD }, headers: { "x-test-ip": ip } });
    expect((await attempt("192.0.2.1")).status).toBe(200);
    expect((await attempt("192.0.2.2")).status).toBe(200);
    expect((await attempt("192.0.2.3")).status).toBe(429);
  });

  it("authenticated API calls are limited per user and expose RateLimit headers", async () => {
    const f = await makeApp({ rateRules: { user: { name: "user", limit: 5, windowMs: 60_000 } } });
    const ok = await f.call("GET", "/api/products", "manager");
    expect(ok.headers.get("ratelimit-limit")).toBe("5");
    expect(ok.headers.get("ratelimit-policy")).toBe("5;w=60");
    for (let i = 0; i < 4; i++) await f.call("GET", "/api/products", "manager");
    expect((await f.call("GET", "/api/products", "manager")).status).toBe(429);
    expect((await f.call("GET", "/api/products", "analyst")).status).toBe(200);
  });

  it("AI runs have their own, tighter limit", async () => {
    const f = await makeApp({ rateRules: { ai: { name: "ai", limit: 2, windowMs: 60_000 } } });
    expect((await f.call("POST", "/api/ai/order-monitor", "manager")).status).toBe(200);
    expect((await f.call("POST", "/api/ai/order-monitor", "manager")).status).toBe(200);
    expect((await f.call("POST", "/api/ai/order-monitor", "manager")).status).toBe(429);
    expect((await f.call("GET", "/api/products", "manager")).status).toBe(200);
  });

  it("unauthenticated floods are limited per IP before any work is done", async () => {
    const f = await makeApp({ rateRules: { ipGlobal: { name: "ip", limit: 3, windowMs: 60_000 } } });
    for (let i = 0; i < 3; i++) expect((await f.raw("GET", "/api/me")).status).toBe(401);
    expect((await f.raw("GET", "/api/me")).status).toBe(429);
  });
});

describe("CSRF protection", () => {
  it("refuses cross-site state changes even with a valid session", async () => {
    const f = await makeApp();
    await f.call("GET", "/api/me", "owner");
    expect((await f.call("POST", "/api/ai/order-monitor", "owner", {}, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await f.call("POST", "/api/ai/order-monitor", "owner", {}, { "Sec-Fetch-Site": "same-site" })).status).toBe(403);
    expect((await f.call("POST", "/api/ai/order-monitor", "owner", {}, { Origin: "https://evil.example", Host: "admin.mbt.test" })).status).toBe(403);
    expect((await f.call("POST", "/api/ai/order-monitor", "owner", {}, { Origin: "null", Host: "admin.mbt.test" })).status).toBe(403);
    expect((await f.call("POST", "/api/ai/order-monitor", "owner", {}, { Origin: "https://admin.mbt.test", Host: "admin.mbt.test", "Sec-Fetch-Site": "same-origin" })).status).toBe(200);
  });

  it("refuses form-encoded and text bodies (simple cross-site requests)", async () => {
    const f = await makeApp();
    await f.call("GET", "/api/me", "owner");
    for (const ct of ["application/x-www-form-urlencoded", "text/plain", "multipart/form-data; boundary=x"]) {
      const res = await f.app.request("/api/auth/logout", { method: "POST", headers: { "Content-Type": ct, Cookie: `__Host-mbt_session=${f.cookies.owner}` }, body: "a=b" });
      expect(res.status, ct).toBe(415);
    }
    expect((await f.call("GET", "/api/me", "owner")).status).toBe(200); // still signed in
  });

  it("login itself is protected against login CSRF", async () => {
    const f = await makeApp();
    const res = await f.raw("POST", "/api/auth/login", { body: { email: EMAILS.owner, password: PASSWORD }, headers: { "Sec-Fetch-Site": "cross-site" } });
    expect(res.status).toBe(403);
  });
});
