import { createHash, randomUUID } from "node:crypto";
import { AuditLog } from "./audit.js";
import { requirePermission, type Principal } from "./rbac.js";

/**
 * Every action that moves money, changes what customers see, or touches credentials
 * is an approval-gated action. Code that performs these actions must call
 * ApprovalService.consume() first; consume() fails unless the owner approved
 * this exact payload, it has not expired, and it has not been used before.
 */
export const ACTION_POLICY = {
  // financial
  purchase_order:        { category: "financial", risk: "high" },
  price_change:          { category: "financial", risk: "medium" },
  refund:                { category: "financial", risk: "high" },
  ad_spend:              { category: "financial", risk: "high" },
  app_subscription:      { category: "financial", risk: "medium" },
  // sensitive
  publish_listing:       { category: "sensitive", risk: "medium" },
  marketplace_connect:   { category: "sensitive", risk: "high" },
  enable_live_checkout:  { category: "sensitive", risk: "high" },
  customer_message_send: { category: "sensitive", risk: "medium" },
  credential_change:     { category: "sensitive", risk: "high" },
  inventory_adjustment:  { category: "sensitive", risk: "low" },
} as const;

export type ApprovalAction = keyof typeof ACTION_POLICY;
export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "executed";

export interface ApprovalRequest {
  id: string;
  action: ApprovalAction;
  category: "financial" | "sensitive";
  risk: "low" | "medium" | "high";
  summary: string;
  payload: unknown;
  payloadHash: string;
  /** Money at stake, if any (cents). Shown to the owner. */
  amountCents: number | null;
  requestedBy: string;
  requestedByRole: Principal["role"];
  rationale: string;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  executedAt: string | null;
}

export class ApprovalError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
    this.name = "ApprovalError";
  }
}

/** Deterministic JSON: object keys sorted so that hashing does not depend on key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function hashPayload(action: string, payload: unknown): string {
  return createHash("sha256").update(`${action}\n${canonicalJson(payload)}`).digest("hex");
}

export interface ApprovalServiceOptions {
  now?: () => Date;
  ttlHours?: number;
  audit?: AuditLog;
}

export class ApprovalService {
  private readonly requests = new Map<string, ApprovalRequest>();
  private readonly now: () => Date;
  private readonly ttlMs: number;
  readonly audit: AuditLog;

  constructor(opts: ApprovalServiceOptions = {}) {
    this.now = opts.now ?? (() => new Date());
    this.ttlMs = (opts.ttlHours ?? 72) * 3_600_000;
    this.audit = opts.audit ?? new AuditLog(this.now);
  }

  request(
    principal: Principal,
    input: { action: ApprovalAction; summary: string; payload: unknown; rationale: string; amountCents?: number | null },
  ): ApprovalRequest {
    requirePermission(principal, "approvals:request");
    const policy = ACTION_POLICY[input.action];
    if (!policy) throw new ApprovalError(`Unknown action ${String(input.action)}`, "unknown_action");
    if (input.amountCents != null && (!Number.isSafeInteger(input.amountCents) || input.amountCents < 0)) {
      throw new ApprovalError("amountCents must be a non-negative integer", "invalid_amount");
    }
    const created = this.now();
    const req: ApprovalRequest = {
      id: randomUUID(),
      action: input.action,
      category: policy.category,
      risk: policy.risk,
      summary: input.summary,
      // Freeze a copy so later mutation of the caller's object can't change what was approved.
      payload: structuredClone(input.payload),
      payloadHash: hashPayload(input.action, input.payload),
      amountCents: input.amountCents ?? null,
      requestedBy: principal.id,
      requestedByRole: principal.role,
      rationale: input.rationale,
      status: "pending",
      createdAt: created.toISOString(),
      expiresAt: new Date(created.getTime() + this.ttlMs).toISOString(),
      decidedBy: null, decidedAt: null, decisionNote: null, executedAt: null,
    };
    this.requests.set(req.id, req);
    this.audit.record(principal.id, "approval.requested", req.id, { action: req.action, amountCents: req.amountCents });
    return structuredClone(req);
  }

  get(id: string): ApprovalRequest | undefined {
    const r = this.requests.get(id);
    if (r) this.expireIfDue(r);
    return r ? structuredClone(r) : undefined;
  }

  list(filter?: { status?: ApprovalStatus }): ApprovalRequest[] {
    return [...this.requests.values()]
      .map((r) => (this.expireIfDue(r), r))
      .filter((r) => !filter?.status || r.status === filter.status)
      .map((r) => structuredClone(r));
  }

  approve(principal: Principal, id: string, note = ""): ApprovalRequest {
    return this.decide(principal, id, "approved", note);
  }

  reject(principal: Principal, id: string, note = ""): ApprovalRequest {
    return this.decide(principal, id, "rejected", note);
  }

  /**
   * Called by the code that performs the action, immediately before it acts.
   * Verifies the payload is byte-for-byte what the owner approved, then marks
   * the approval as used so it can never authorise a second action.
   */
  consume(principal: Principal, id: string, action: ApprovalAction, payload: unknown): ApprovalRequest {
    requirePermission(principal, "approvals:execute");
    const r = this.mustGet(id);
    this.expireIfDue(r);
    if (r.action !== action) throw new ApprovalError("Approval is for a different action", "action_mismatch");
    if (r.status === "executed") throw new ApprovalError("Approval already used", "already_executed");
    if (r.status !== "approved") throw new ApprovalError(`Approval is ${r.status}`, "not_approved");
    if (hashPayload(action, payload) !== r.payloadHash) {
      this.audit.record(principal.id, "approval.tamper_detected", r.id, { action });
      throw new ApprovalError("Payload differs from what was approved", "payload_mismatch");
    }
    r.status = "executed";
    r.executedAt = this.now().toISOString();
    this.audit.record(principal.id, "approval.executed", r.id, { action });
    return structuredClone(r);
  }

  private decide(principal: Principal, id: string, outcome: "approved" | "rejected", note: string): ApprovalRequest {
    requirePermission(principal, "approvals:decide");
    const r = this.mustGet(id);
    this.expireIfDue(r);
    if (r.status !== "pending") throw new ApprovalError(`Approval is already ${r.status}`, "not_pending");
    // Separation of duties: nobody but the owner may decide on their own request.
    // (The owner is the final authority, so an owner-raised request is confirmed explicitly instead.)
    if (r.requestedBy === principal.id && principal.role !== "owner") {
      throw new ApprovalError("Requesters cannot approve their own requests", "self_approval");
    }
    r.status = outcome;
    r.decidedBy = principal.id;
    r.decidedAt = this.now().toISOString();
    r.decisionNote = note;
    this.audit.record(principal.id, `approval.${outcome}`, r.id, { action: r.action, note });
    return structuredClone(r);
  }

  private mustGet(id: string): ApprovalRequest {
    const r = this.requests.get(id);
    if (!r) throw new ApprovalError("Approval not found", "not_found");
    return r;
  }

  private expireIfDue(r: ApprovalRequest) {
    if ((r.status === "pending" || r.status === "approved") && this.now().getTime() > Date.parse(r.expiresAt)) {
      r.status = "expired";
      this.audit.record("system", "approval.expired", r.id, { action: r.action });
    }
  }
}
