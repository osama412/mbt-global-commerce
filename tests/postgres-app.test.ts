import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pgliteDb, type Db } from "../src/db/sql.js";
import { migrate } from "../src/db/migrate.js";
import { makeApp } from "./api-fixture.js";

let db: Db;
beforeAll(async () => { db = await pgliteDb(); await migrate(db); });
afterAll(async () => { await db.close(); });

describe("the full app on PostgreSQL", () => {
  it("sign in, AI proposes, owner approves, all persisted with a verified audit chain", async () => {
    const f = await makeApp({ db, seedOrders: true });
    const overview = await (await f.call("GET", "/api/sales/overview", "owner")).json();
    expect(overview.orders).toBe(9);
    const run = await (await f.call("POST", "/api/ai/inventory-monitor", "manager")).json();
    expect(run.approvalsRequested.length).toBeGreaterThan(0);
    const id = run.approvalsRequested[0].id;
    expect((await f.call("POST", `/api/approvals/${id}/approve`, "manager", {})).status).toBe(403);
    expect((await (await f.call("POST", `/api/approvals/${id}/approve`, "owner", { note: "ok" })).json()).status).toBe("approved");

    const [row] = await db.query<{ status: string; decided_by: string; requested_by_role: string }>(
      "SELECT status, decided_by, requested_by_role FROM approval_requests WHERE id = $1", [id]);
    expect(row).toEqual({ status: "approved", decided_by: f.users.owner, requested_by_role: "ai_agent" });

    const audit = await (await f.call("GET", "/api/audit", "owner")).json();
    expect(audit.verified).toBe(true);
    expect(audit.events.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(["auth.login", "approval.requested", "approval.approved"]));

    const sessions = await db.query<{ id_hash: string }>("SELECT id_hash FROM sessions");
    expect(sessions.length).toBeGreaterThan(0);
    for (const s of sessions) expect(Object.values(f.cookies)).not.toContain(s.id_hash.trim()); // only hashes stored
  });
});
