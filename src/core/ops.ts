import type { OpsRepository, EmergencyStopState } from "../db/repositories.js";
import type { AuditLog } from "./audit.js";

/** Thrown when an automated or AI action is attempted while the emergency stop is on. */
export class EmergencyStopError extends Error {
  readonly code = "emergency_stop";
  constructor(message = "The emergency stop is on. An owner must resume operations first.") {
    super(message);
    this.name = "EmergencyStopError";
  }
}

export interface EmergencyStopDeps {
  repo: OpsRepository;
  audit: AuditLog;
  now?: () => Date;
  /** Told about every change (e.g. to email the owners). Must not throw. */
  onChange?: (s: EmergencyStopState) => void;
}

/**
 * One switch that halts all automated activity: Claude calls, scheduled jobs, AI service runs and
 * execution of approved actions. People can still sign in, read data and decide approvals.
 * Stopping is deliberately easy (owner or manager, no extra check); resuming is owner-only with
 * a recent password check, enforced at the API.
 */
export class EmergencyStop {
  private readonly now: () => Date;
  constructor(private readonly deps: EmergencyStopDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  state(): Promise<EmergencyStopState> { return this.deps.repo.getStop(); }

  async isActive(): Promise<boolean> {
    // Fail closed: if the switch cannot be read, treat automation as stopped.
    try { return (await this.deps.repo.getStop()).active; } catch { return true; }
  }

  async assertRunning(): Promise<void> {
    if (await this.isActive()) throw new EmergencyStopError();
  }

  async stop(actorId: string, reason: string | null): Promise<EmergencyStopState> {
    return this.set(true, actorId, reason?.trim().slice(0, 500) || null, "ops.emergency_stop");
  }

  async resume(actorId: string): Promise<EmergencyStopState> {
    return this.set(false, actorId, null, "ops.resumed");
  }

  private async set(active: boolean, actorId: string, reason: string | null, event: string) {
    const changedAt = this.now().toISOString();
    await this.deps.repo.setStop({ active, reason, changedBy: actorId, changedAt });
    await this.deps.audit.record(actorId, event, "emergency_stop", { reason });
    const s = await this.deps.repo.getStop();
    try { this.deps.onChange?.(s); } catch { /* notifications never block the switch */ }
    return s;
  }
}
