import type { ApprovalRequest } from "../core/approvals.js";
import { formatCents } from "../core/money.js";
import type { UserRepository } from "../db/repositories.js";
import type { SecurityEvent } from "../auth/service.js";
import { esc, type Mailer, type SendResult } from "./email.js";

/**
 * Business notifications for the owner: new approval requests (batched), account lockouts,
 * password changes, AI budget alerts and the daily summary. Email only; every send is
 * best-effort and never blocks or fails the action that triggered it.
 */

export interface NotifierDeps {
  mailer: Mailer;
  users: UserRepository;
  /** Public URL of the dashboard, used in links (e.g. https://mbt-admin.up.railway.app). */
  publicOrigin: string | undefined;
  /** Optional override: comma-separated addresses that receive owner alerts. */
  alertEmails?: string[];
  /** Batch window for approval notifications. */
  batchMs?: number;
  log?: (line: string) => void;
  /**
   * Called once per email with its outcome (never its content), so every send can be recorded
   * where the owner can see it. The runtime writes it to the audit log (Activity page).
   */
  onDelivery?: (d: DeliveryRecord) => void | Promise<void>;
}

/** The outcome of one email, safe to store: a label, the provider's answer and message id, never addresses or content. */
export interface DeliveryRecord {
  tag: string;
  status: SendResult["status"];
  provider: "resend" | "log";
  providerId?: string;
  reason?: string;
  attempts?: number;
}

const BRAND = "MBT Global Commerce";
const fmtUsd = (micro: number) => `$${(micro / 1_000_000).toFixed(2)}`;

function layout(title: string, paragraphs: string[], link?: { href: string; label: string }): { text: string; html: string } {
  const text = [title, "", ...paragraphs, ...(link ? ["", `${link.label}: ${link.href}`] : []), "", `${BRAND} · owner dashboard`].join("\n");
  const html = `<!doctype html><html><body style="margin:0;background:#FAF7F2;font-family:Georgia,serif;color:#1C1A17">
<div style="max-width:560px;margin:0 auto;padding:32px 24px">
<p style="letter-spacing:.2em;font-size:12px;color:#8A6D3B;margin:0 0 24px">${BRAND.toUpperCase()}</p>
<h1 style="font-weight:400;font-size:24px;margin:0 0 16px">${esc(title)}</h1>
${paragraphs.map((p) => `<p style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;margin:0 0 12px">${esc(p)}</p>`).join("\n")}
${link ? `<p style="margin:24px 0"><a href="${esc(link.href)}" style="background:#1C1A17;color:#FAF7F2;padding:12px 20px;text-decoration:none;font-family:Arial,sans-serif;font-size:14px">${esc(link.label)}</a></p>` : ""}
<p style="font-family:Arial,sans-serif;font-size:12px;color:#6B645A;margin-top:32px">Sent by your private owner dashboard. If you did not expect this email, sign in and review Security.</p>
</div></body></html>`;
  return { text, html };
}

export interface DailySummary {
  date: string;
  orders: number;
  revenueCents: number;
  pendingApprovals: number;
  lowStock: { sku: string; title: string | undefined; available: number }[];
  aiSpentMicroUsd: number;
  aiMonthMicroUsd: number;
  aiMonthLimitMicroUsd: number;
}

export class Notifier {
  private pending: ApprovalRequest[] = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: NotifierDeps) {}

  get mailerKind() { return this.deps.mailer.kind; }

  private link(hash: string) {
    return this.deps.publicOrigin ? `${this.deps.publicOrigin.replace(/\/$/, "")}/${hash}` : undefined;
  }

  /** Active owners' addresses, or ALERT_EMAILS when configured. */
  async ownerAddresses(): Promise<string[]> {
    if (this.deps.alertEmails?.length) return this.deps.alertEmails;
    return (await this.deps.users.list()).filter((u) => u.role === "owner" && u.isActive && u.email).map((u) => u.email!);
  }

  private async toOwners(tag: string, subject: string, body: { text: string; html: string }): Promise<SendResult> {
    const to = await this.ownerAddresses();
    if (!to.length) return { status: "failed", reason: "no owner email" };
    return this.deliver({ to, subject, tag, ...body });
  }

  private async deliver(msg: Parameters<Mailer["send"]>[0]): Promise<SendResult> {
    let r: SendResult;
    try {
      r = await this.deps.mailer.send(msg);
    } catch {
      r = { status: "failed", reason: "unexpected error" };
    }
    const log = this.deps.log ?? console.warn;
    const tries = "attempts" in r && r.attempts && r.attempts > 1 ? ` after ${r.attempts} attempts` : "";
    if (r.status === "failed") log(`Email "${msg.tag}" not delivered${tries}: ${r.reason}`);
    else if (r.status === "sent") (this.deps.log ?? console.log)(`Email "${msg.tag}" accepted by Resend${tries} (id ${r.id})`);
    else log(`Email "${msg.tag}" not sent: email is not configured (RESEND_API_KEY)`);
    await this.record(msg.tag, r);
    return r;
  }

  private async record(tag: string, r: SendResult) {
    if (!this.deps.onDelivery) return;
    const d: DeliveryRecord = { tag, status: r.status, provider: this.deps.mailer.kind };
    if (r.status === "sent") d.providerId = r.id;
    if (r.status === "failed") d.reason = r.reason;
    if (r.status !== "logged" && r.attempts) d.attempts = r.attempts;
    try { await this.deps.onDelivery(d); } catch { (this.deps.log ?? console.warn)(`Email "${tag}": could not record the outcome`); }
  }

  // ---------------------------------------------------------------- approvals (batched)

  /** Queue a new approval request; requests within the batch window go out as one email. */
  approvalRequested(req: ApprovalRequest): void {
    this.pending.push(req);
    if (this.timer) return;
    this.timer = setTimeout(() => { void this.flushApprovals(); }, this.deps.batchMs ?? 60_000);
    this.timer.unref?.();
  }

  async flushApprovals(): Promise<SendResult | null> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const batch = this.pending.splice(0);
    if (!batch.length) return null;
    const lines = batch.slice(0, 20).map((r) =>
      `• ${r.summary}${r.amountCents != null ? ` (${formatCents(r.amountCents)})` : ""}. ${r.risk} risk, expires ${r.expiresAt.slice(0, 16).replace("T", " ")} UTC`);
    if (batch.length > 20) lines.push(`…and ${batch.length - 20} more.`);
    const subject = batch.length === 1 ? "An action is waiting for your approval" : `${batch.length} actions are waiting for your approval`;
    const link = this.link("#approvals");
    return this.toOwners("approval_requested", subject, layout(subject, [
      "Nothing happens until you approve. Review each request in the Approval Center:",
      ...lines,
    ], link ? { href: link, label: "Open the Approval Center" } : undefined));
  }

  // ---------------------------------------------------------------- security

  async accountLocked(user: { email: string | null; displayName: string }): Promise<SendResult> {
    const link = this.link("#security");
    return this.toOwners("account_locked", "A dashboard account was locked", layout("A dashboard account was locked", [
      `The account for ${user.displayName} was locked for 15 minutes after repeated failed sign-in attempts.`,
      "If this was not expected, review the audit log and consider resetting that person's password.",
    ], link ? { href: link, label: "Review security" } : undefined));
  }

  async passwordChanged(user: { email: string | null; displayName: string }): Promise<SendResult> {
    if (!user.email) return { status: "failed", reason: "no email" };
    return this.deliver({
      to: [user.email], tag: "password_changed", subject: "Your password was changed",
      ...layout("Your password was changed", [
        `Hello ${user.displayName}, the password for your owner dashboard account was just changed and other devices were signed out.`,
        "If you did not do this, contact the account owner immediately.",
      ]),
    });
  }

  async passwordResetLink(user: { email: string; displayName: string }, token: string, minutes: number): Promise<SendResult> {
    // The token travels in the URL fragment, which browsers never send to servers or in Referer headers.
    const href = this.link(`#reset=${token}`);
    if (!href) return { status: "failed", reason: "PUBLIC_ORIGIN is not set" };
    return this.deliver({
      to: [user.email], tag: "password_reset", subject: "Reset your password",
      ...layout("Reset your password", [
        `Hello ${user.displayName}, use the button below to choose a new password. The link works once and expires in ${minutes} minutes.`,
        "If you did not ask for this, ignore this email; your password stays the same.",
      ], { href, label: "Choose a new password" }),
    });
  }

  async ownerSetupCompleted(user: { email: string | null; displayName: string }): Promise<SendResult> {
    if (!user.email) return { status: "failed", reason: "no email" };
    return this.deliver({
      to: [user.email], tag: "owner_setup", subject: "Your owner account is ready",
      ...layout("Your owner account is ready", [
        `Welcome, ${user.displayName}. Your owner account was created with two-step verification.`,
        "Keep your authenticator app safe: it is required every time you sign in.",
      ]),
    });
  }

  /**
   * Important changes to an account's sign-in protection, sent to that account's own address
   * (and, if it has none, to the owners). Never includes codes, secrets, tokens or session ids.
   */
  async securityChange(user: { email: string | null; displayName: string }, event: SecurityEvent): Promise<SendResult> {
    const notYou = "If this was not you, sign in, open Security, sign out other devices, change your password and replace your authenticator.";
    const c = ((): { subject: string; lines: string[] } => {
      switch (event.kind) {
        case "mfa_enabled":
          return { subject: "Two-step verification is on", lines: ["Two-step verification was turned on for your account. Next, create recovery codes in Security and keep them somewhere safe.", notYou] };
        case "mfa_replaced":
          return { subject: "Your authenticator was replaced", lines: [
            "Two-step verification now uses a new authenticator app or phone. Codes from the previous authenticator no longer work, so you can delete that entry.",
            event.otherSessionsSignedOut ? `${event.otherSessionsSignedOut} other signed-in device(s) were signed out.` : "No other devices were signed in.",
            notYou] };
        case "mfa_reset_by_owner":
          return { subject: "Your two-step verification was reset", lines: [
            `${event.byName} reset two-step verification on your account. You will be asked to set it up again at your next sign-in. Your previous recovery codes no longer work.`,
            "If you did not ask for this, contact the account owner immediately."] };
        case "recovery_codes_generated":
          return { subject: "New recovery codes were created", lines: [
            `${event.count} new single-use recovery codes were created for your account.${event.previousRevoked ? " Any codes from the previous set no longer work." : ""}`,
            "The codes are not in this email. They were shown once, on screen.", notYou] };
        case "recovery_code_used":
          return { subject: "A recovery code was used to sign in", lines: [
            `A recovery code was used to sign in to your account${event.ip ? ` from ${event.ip}` : ""}. ${event.remaining} unused code(s) remain.`,
            event.remaining <= 3 ? "You are running low: create a new set in Security." : "If your phone is lost, replace your authenticator in Security.",
            notYou] };
        case "session_revoked":
          return { subject: "A device was signed out", lines: [`A signed-in device (${event.device}) was signed out of your account from Security.`, notYou] };
        case "sessions_revoked":
          return { subject: "Other devices were signed out", lines: [`${event.count} other signed-in device(s) were signed out of your account from Security.`, notYou] };
      }
    })();
    const link = this.link("#security");
    const body = layout(c.subject, [`Hello ${user.displayName},`, ...c.lines], link ? { href: link, label: "Review security" } : undefined);
    const tag = `security_${event.kind}`;
    if (!user.email) return this.toOwners(tag, c.subject, body);
    return this.deliver({ to: [user.email], subject: c.subject, tag, ...body });
  }

  /** Start-up check found stored two-step secrets this server's key cannot open. No key, secret or address. */
  async mfaKeyMismatch(mismatched: number, accounts: number): Promise<SendResult> {
    const subject = "Action needed: two-step verification key does not match";
    return this.toOwners("mfa_key_mismatch", subject, layout(subject, [
      `The server started with an MFA_ENCRYPTION_KEY that cannot open the stored two-step verification secrets of ${mismatched} of ${accounts} account(s).`,
      "Those accounts cannot sign in with their authenticator until the original key is put back in Railway's variables. Sign-in attempts are refused and are not counted as failures.",
      "No data was changed. Do not reset two-step verification: restoring the original key fixes it.",
    ]));
  }

  // ---------------------------------------------------------------- AI spend & daily summary

  async aiBudgetAlert(s: { month: { spentMicroUsd: number; limitMicroUsd: number } }): Promise<SendResult> {
    const link = this.link("#ai-usage");
    return this.toOwners("ai_budget", "Claude spending reached your alert level", layout("Claude spending reached your alert level", [
      `This month's Claude usage is ${fmtUsd(s.month.spentMicroUsd)} of your ${fmtUsd(s.month.limitMicroUsd)} limit.`,
      "When the limit is reached, the AI services pause and run offline until the next month or until you raise the limit.",
    ], link ? { href: link, label: "View AI usage" } : undefined));
  }

  async emergencyStopChanged(s: { active: boolean; reason: string | null; changedBy: string | null }, actorName: string): Promise<SendResult> {
    const link = this.link("#activity");
    const title = s.active ? "Emergency stop turned on" : "Operations resumed";
    return this.toOwners("emergency_stop", title, layout(title, s.active ? [
      `${actorName} turned on the emergency stop${s.reason ? `: ${s.reason}` : "."}`,
      "Claude, scheduled jobs and execution of approved actions are paused. Signing in, reading data and deciding approvals still work.",
      "An owner can resume from the dashboard.",
    ] : [
      `${actorName} resumed operations. Scheduled jobs and AI services run again.`,
    ], link ? { href: link, label: "Open activity" } : undefined));
  }

  /** Nightly encrypted backup. The passphrase is never in the email; without it the file is unreadable. */
  async backupReady(file: { filename: string; bytes: Buffer; rows: Record<string, number> }): Promise<SendResult> {
    const total = Object.values(file.rows).reduce((a, b) => a + b, 0);
    const body = layout("Your nightly database backup", [
      `Attached: ${file.filename} (${Math.ceil(file.bytes.length / 1024)} KB, ${total} records).`,
      "It is encrypted with your BACKUP_PASSPHRASE, which is not in this email. Keep this email; a restore needs the file and the passphrase.",
    ]);
    const to = await this.ownerAddresses();
    if (!to.length) return { status: "failed", reason: "no owner email" };
    return this.deliver({ to, subject: "Nightly database backup", tag: "backup", ...body, attachments: [{ filename: file.filename, content: file.bytes }] });
  }

  async dailySummary(d: DailySummary): Promise<SendResult> {
    const low = d.lowStock.slice(0, 10).map((s) => `• ${s.title ?? s.sku}: ${s.available} available`);
    const link = this.link("#overview");
    return this.toOwners("daily_summary", `Daily summary for ${d.date}`, layout(`Daily summary for ${d.date}`, [
      `Orders: ${d.orders}. Revenue: ${formatCents(d.revenueCents)}.`,
      `Approvals waiting for you: ${d.pendingApprovals}.`,
      low.length ? `Low stock (${d.lowStock.length}):` : "No low-stock alerts.",
      ...low,
      `Claude usage: ${fmtUsd(d.aiSpentMicroUsd)} yesterday; ${fmtUsd(d.aiMonthMicroUsd)} of ${fmtUsd(d.aiMonthLimitMicroUsd)} this month.`,
    ], link ? { href: link, label: "Open the dashboard" } : undefined));
  }
}
