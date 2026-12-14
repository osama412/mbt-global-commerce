import { createHash, randomUUID } from "node:crypto";
import { AuditLog } from "./audit.js";
import { canonicalJson } from "./canonical.js";
import { requirePermission, type Principal } from "./rbac.js";
import type { ApprovalRepository } from "../db/repositories.js";
import { MemoryApprovals } from "../db/memory.js";

export { canonicalJson };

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
  supplier_onboard:      { category: "sensitive", risk: "medium" },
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

export function hashPayload(action: string, payload: unknown): string {
  return createHash("sha256").update(`${action}\n${canonicalJson(payload)}`).digest("hex");
}

export interface ApprovalServiceOptions {
  now?: () => Date;
  ttlHours?: number;
  audit?: AuditLog;
  repo?: ApprovalRepository;
  /** Called after a request is stored (e.g. to notify the owner). Must not throw. */
  onRequested?: (req: ApprovalRequest) => void;
  /** Emergency stop: while it resolves true, no approved action can be executed. */
  isStopped?: () => Promise<boolean>;
}

/**
 * The approval workflow. State lives in an ApprovalRepository; every transition is
 * an atomic compare-and-set there, so two concurrent consumers of the same approval
 * cannot both succeed.
 */
export class ApprovalService {
  private readonly repo: ApprovalRepository;
  private readonly now: () => Date;
  private readonly ttlMs: number;
  readonly audit: AuditLog;
  private readonly onRequested: ((req: ApprovalRequest) => void) | undefined;
  private readonly isStopped: (() => Promise<boolean>) | undefined;

  constructor(opts: ApprovalServiceOptions = {}) {
    this.isStopped = opts.isStopped;
    this.onRequested = opts.onRequested;
    this.now = opts.now ?? (() => new Date());
    this.ttlMs = (opts.ttlHours ?? 72) * 3_600_000;
    this.repo = opts.repo ?? new MemoryApprovals();
    this.audit = opts.audit ?? new AuditLog(undefined, this.now);
  }

  async request(
    principal: Principal,
    input: { action: ApprovalAction; summary: string; payload: unknown; rationale: string; amountCents?: number | null },
  ): Promise<ApprovalRequest> {
    requirePermission(principal, "approvals:request");
    const policy = ACTION_POLICY[input.action];
    if (!policy) throw new ApprovalError(`Unknown action ${String(input.action)}`, "unknown_action");
    if (input.amountCents != null && (!Number.isSafeInteger(input.amountCents) || input.amountCents < 0)) {
      throw new ApprovalError("amountCents must be a non-negative integer", "invalid_amount");
    }
    const created = this.now();
    // Store the payload as JSON would see it, so the stored copy and the hash always agree.
    const payload = JSON.parse(canonicalJson(input.payload ?? null)) as unknown;
    const req: ApprovalRequest = {
      id: randomUUID(),
      action: input.action,
      category: policy.category,
      risk: policy.risk,
      summary: input.summary,
      payload,
      payloadHash: hashPayload(input.action, payload),
      amountCents: input.amountCents ?? null,
      requestedBy: principal.id,
      requestedByRole: principal.role,
      rationale: input.rationale,
      status: "pending",
      createdAt: created.toISOString(),
      expiresAt: new Date(created.getTime() + this.ttlMs).toISOString(),
      decidedBy: null, decidedAt: null, decisionNote: null, executedAt: null,
    };
    await this.repo.insert(req);
    await this.audit.record(principal.id, "approval.requested", req.id, { action: req.action, amountCents: req.amountCents });
    try { this.onRequested?.(req); } catch { /* notifications never block a request */ }
    return req;
  }

  async get(id: string): Promise<ApprovalRequest | undefined> {
    await this.expireDue();
    return this.repo.get(id);
  }

  async list(filter?: { status?: ApprovalStatus }): Promise<ApprovalRequest[]> {
    await this.expireDue();
    return this.repo.list(filter);
  }

  approve(principal: Principal, id: string, note = ""): Promise<ApprovalRequest> {
    return this.decide(principal, id, "approved", note);
  }

  reject(principal: Principal, id: string, note = ""): Promise<ApprovalRequest> {
    return this.decide(principal, id, "rejected", note);
  }

  /**
   * Called by the code that performs the action, immediately before it acts.
   * Verifies the payload is exactly what the owner approved, then marks the
   * approval as used so it can never authorise a second action.
   */
  async consume(principal: Principal, id: string, action: ApprovalAction, payload: unknown): Promise<ApprovalRequest> {
    requirePermission(principal, "approvals:execute");
    if (await this.isStopped?.()) throw new ApprovalError("The emergency stop is on: no approved action can run until an owner resumes.", "emergency_stop");
    await this.expireDue();
    const r = await this.mustGet(id);
    if (r.action !== action) throw new ApprovalError("Approval is for a different action", "action_mismatch");
    if (r.status === "executed") throw new ApprovalError("Approval already used", "already_executed");
    if (r.status !== "approved") throw new ApprovalError(`Approval is ${r.status}`, "not_approved");
    const hash = hashPayload(action, payload);
    if (hash !== r.payloadHash) {
      await this.audit.record(principal.id, "approval.tamper_detected", r.id, { action });
      throw new ApprovalError("Payload differs from what was approved", "payload_mismatch");
    }
    const now = this.now().toISOString();
    const done = await this.repo.transition(id, ["approved"], { status: "executed", executedAt: now }, { notExpiredAt: now, payloadHash: hash });
    if (!done) throw new ApprovalError("Approval already used or no longer valid", "already_executed");
    await this.audit.record(principal.id, "approval.executed", r.id, { action });
    return done;
  }

  private async decide(principal: Principal, id: string, outcome: "approved" | "rejected", note: string): Promise<ApprovalRequest> {
    requirePermission(principal, "approvals:decide");
    await this.expireDue();
    const r = await this.mustGet(id);
    if (r.status !== "pending") throw new ApprovalError(`Approval is already ${r.status}`, "not_pending");
    // Separation of duties: nobody but the owner may decide on their own request.
    // (The owner is the final authority, so an owner-raised request is confirmed explicitly instead.)
    if (r.requestedBy === principal.id && principal.role !== "owner") {
      throw new ApprovalError("Requesters cannot approve their own requests", "self_approval");
    }
    const now = this.now().toISOString();
    const done = await this.repo.transition(id, ["pending"], { status: outcome, decidedBy: principal.id, decidedAt: now, decisionNote: note }, { notExpiredAt: now });
    if (!done) throw new ApprovalError("Approval changed while deciding; reload and try again", "not_pending");
    await this.audit.record(principal.id, `approval.${outcome}`, r.id, { action: r.action, note });
    return done;
  }

  private async mustGet(id: string): Promise<ApprovalRequest> {
    const r = await this.repo.get(id);
    if (!r) throw new ApprovalError("Approval not found", "not_found");
    return r;
  }

  private async expireDue() {
    for (const r of await this.repo.expireDue(this.now().toISOString())) {
      await this.audit.record("system", "approval.expired", r.id, { action: r.action });
    }
  }
}
