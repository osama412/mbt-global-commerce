import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical.js";
import type { AuditRepository } from "../db/repositories.js";
import { MemoryAudit } from "../db/memory.js";

export interface AuditEvent {
  seq: number;
  at: string;
  actorId: string;
  action: string;
  target: string;
  details: Record<string, unknown>;
  /** Hash chain: sha256(prevHash + canonical event). Detects edits to history. */
  prevHash: string;
  hash: string;
}

const SECRET_KEYS = /(token|secret|password|api[_-]?key|authorization|credential|cookie|session|totp|mfa)/i;

/** Remove anything that looks like a secret before it reaches the log. */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, SECRET_KEYS.test(k) ? "[REDACTED]" : redact(v)]),
    );
  }
  return value;
}

const GENESIS = "0".repeat(64);
const hashEvent = (prev: string, base: Omit<AuditEvent, "prevHash" | "hash">) =>
  createHash("sha256").update(prev + canonicalJson(base)).digest("hex");

/** Append-only, hash-chained audit trail. The database also refuses UPDATE and DELETE on audit_log. */
export class AuditLog {
  constructor(
    private readonly repo: AuditRepository = new MemoryAudit(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  record(actorId: string, action: string, target: string, details: Record<string, unknown> = {}): Promise<AuditEvent> {
    // Round-trip through JSON so what we hash is exactly what JSONB will store.
    const clean = JSON.parse(JSON.stringify(redact(details) ?? {})) as Record<string, unknown>;
    return this.repo.append((head) => {
      const base = { seq: (head?.seq ?? 0) + 1, at: this.now().toISOString(), actorId, action, target, details: clean };
      const prevHash = head?.hash ?? GENESIS;
      return { ...base, prevHash, hash: hashEvent(prevHash, base) };
    });
  }

  /** Most recent first. */
  list(limit = 200): Promise<AuditEvent[]> {
    return this.repo.list({ limit });
  }

  /** Recompute the whole hash chain; false if any event was altered, inserted or removed. */
  async verify(): Promise<boolean> {
    let prev = GENESIS;
    for (const [i, e] of (await this.repo.all()).entries()) {
      const { prevHash, hash, ...base } = e;
      if (base.seq !== i + 1 || prevHash !== prev) return false;
      if (hashEvent(prev, base) !== hash) return false;
      prev = hash;
    }
    return true;
  }
}
