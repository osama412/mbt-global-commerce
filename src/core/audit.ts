import { createHash } from "node:crypto";

export interface AuditEvent {
  seq: number;
  at: string;
  actorId: string;
  action: string;
  target: string;
  details: Record<string, unknown>;
  /** Hash chain: sha256(prevHash + this event). Detects edits to history. */
  prevHash: string;
  hash: string;
}

const SECRET_KEYS = /(token|secret|password|api[_-]?key|authorization|credential)/i;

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

export class AuditLog {
  private events: AuditEvent[] = [];
  constructor(private readonly now: () => Date = () => new Date()) {}

  record(actorId: string, action: string, target: string, details: Record<string, unknown> = {}): AuditEvent {
    const prevHash = this.events.at(-1)?.hash ?? "GENESIS";
    const base = { seq: this.events.length + 1, at: this.now().toISOString(), actorId, action, target, details: redact(details) as Record<string, unknown> };
    const hash = createHash("sha256").update(prevHash + JSON.stringify(base)).digest("hex");
    const event = Object.freeze({ ...base, prevHash, hash });
    this.events.push(event);
    return event;
  }

  list(): readonly AuditEvent[] {
    return this.events;
  }

  /** Recompute the hash chain; false if any event was altered or removed. */
  verify(): boolean {
    let prev = "GENESIS";
    for (const [i, e] of this.events.entries()) {
      const { prevHash, hash, ...base } = e;
      if (base.seq !== i + 1 || prevHash !== prev) return false;
      const expected = createHash("sha256").update(prev + JSON.stringify(base)).digest("hex");
      if (expected !== hash) return false;
      prev = hash;
    }
    return true;
  }
}
