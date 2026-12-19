/**
 * Sign-in diagnostics for the owner's private hosting logs (Railway). The browser always gets the same
 * generic answer, so nothing here weakens the protection against guessing accounts or passwords.
 * Never logged: passwords, codes, hashes, secrets, full email addresses or IP addresses.
 */
import type { AuditEvent } from "../core/audit.js";
import type { Role } from "../core/rbac.js";
import type { UserRecord } from "../db/repositories.js";

export type SignInRefusal =
  | { kind: "unknown_email"; typedEmail: string }
  | { kind: "inactive" | "service_account" | "no_password"; role: Role }
  | { kind: "locked"; role: Role; lockedUntil: string }
  | { kind: "bad_password" | "bad_code" | "bad_recovery_code"; role: Role; failedCount: number; maxAttempts: number; lockedUntil: string | null; lockMinutes: number }
  | { kind: "code_reused"; role: Role };

/** "m•••@g•••.com": enough to spot a different address, not enough to reveal it. */
export function maskEmail(email: string): string {
  const e = email.trim();
  const at = e.lastIndexOf("@");
  if (at < 1) return `${e.slice(0, 1)}•••`;
  const domain = e.slice(at + 1);
  const dot = domain.lastIndexOf(".");
  const tld = dot > 0 ? domain.slice(dot) : "";
  return `${e.slice(0, 1)}•••@${domain.slice(0, 1)}•••${tld}`;
}

const hhmm = (iso: string) => `${iso.slice(11, 16)} UTC`;
const when = (iso: string | null) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : "never");

export function describeRefusal(r: SignInRefusal): string {
  switch (r.kind) {
    case "unknown_email":
      return `Sign-in refused: no active account uses the email typed (${maskEmail(r.typedEmail)}, ${r.typedEmail.trim().length} characters). Capital letters do not matter.`;
    case "inactive": return `Sign-in refused: the ${r.role} account is deactivated.`;
    case "service_account": return `Sign-in refused: that email belongs to a service account, which cannot sign in with a password.`;
    case "no_password": return `Sign-in refused: the ${r.role} account has no password set.`;
    case "locked":
      return `Sign-in refused: the ${r.role} account is locked until ${hhmm(r.lockedUntil)} after repeated failures. While locked, even the correct password is refused. The password was not checked.`;
    case "code_reused":
      return `Sign-in refused: password correct, but the 6-digit code had already been used for the ${r.role} account (not counted as a failure).`;
    case "bad_password":
    case "bad_code":
    case "bad_recovery_code": {
      const what = r.kind === "bad_password" ? "wrong password"
        : r.kind === "bad_code" ? "password correct, but the 6-digit code was wrong"
        : "password correct, but the recovery code was not valid (wrong, already used or replaced)";
      return r.lockedUntil
        ? `Sign-in refused: ${what} for the ${r.role} account. That was failure ${r.maxAttempts} of ${r.maxAttempts}, so the account is now locked until ${hhmm(r.lockedUntil)}.`
        : `Sign-in refused: ${what} for the ${r.role} account (failure ${r.failedCount} of ${r.maxAttempts} before a ${r.lockMinutes}-minute lock).`;
    }
  }
}

const REASONS: Record<string, string> = {
  unknown_or_inactive: "unknown email or deactivated account", locked: "refused while locked", bad_password: "wrong password",
  bad_totp: "wrong 6-digit code", totp_reused: "6-digit code already used", bad_reset_totp: "wrong 6-digit code during a reset",
  bad_reauth: "wrong password or code when confirming identity", bad_recovery_code: "recovery code not valid",
};

function describeEvent(e: AuditEvent, who: string): string | null {
  const reason = typeof e.details.reason === "string" ? (REASONS[e.details.reason] ?? e.details.reason) : "";
  const text = ({
    "auth.login": "signed in",
    "auth.login_failed": `sign-in refused (${reason})`,
    "auth.account_locked": `account locked (${reason})`,
    "auth.password_reset_requested": e.details.known === false ? "reset link requested for an email with no account" : "reset link requested",
    "auth.password_reset_completed": "password reset completed",
    "auth.password_changed": "password changed",
    "auth.mfa_enabled": "two-step verification turned on",
    "auth.mfa_disabled": "two-step verification turned off",
    "auth.mfa_replaced": "authenticator replaced",
    "auth.recovery_codes_generated": "new recovery codes generated",
    "auth.recovery_code_used": "signed in with a recovery code",
    "auth.session_revoked": "signed out another device",
    "auth.sessions_revoked": "signed out all other devices",
    "user.owner_bootstrapped": "owner account created",
    "email.sent": `email "${e.target}" accepted by Resend`,
    "email.failed": `email "${e.target}" NOT delivered (${typeof e.details.reason === "string" ? e.details.reason : "unknown reason"})`,
    "email.not_configured": `email "${e.target}" not sent: email is not configured`,
  } as Record<string, string>)[e.action];
  return text ? `${when(e.at)} ${text} (${who})` : null;
}

/** Startup summary of the owner account(s) and the latest sign-in events. Read-only. */
export function ownerStatusReport(users: UserRecord[], events: AuditEvent[], now: Date, maxEvents = 12): string[] {
  const owners = users.filter((u) => u.role === "owner" && !u.isServiceAccount);
  const lines: string[] = [];
  if (!owners.length) lines.push("Owner account: none exists.");
  for (const o of owners) {
    const locked = o.lockedUntil && Date.parse(o.lockedUntil) > now.getTime() ? `LOCKED until ${hhmm(o.lockedUntil)}` : "not locked";
    lines.push(`Owner account: ${o.isActive ? "active" : "DEACTIVATED"}, two-step verification ${o.mfaEnabled ? "on" : "off"}, `
      + `email ${o.email ? `${maskEmail(o.email)} (${o.email.length} characters)` : "none"}, ${o.passwordHash ? "password set" : "NO PASSWORD"}, `
      + `${o.failedLoginCount} failed attempt(s) since the last lock or sign-in, ${locked}, password last changed ${when(o.passwordChangedAt)}, last sign-in ${when(o.lastLoginAt)}.`);
  }
  const byId = new Map(users.map((u) => [u.id, u]));
  const recent = events
    .filter((e) => e.action.startsWith("auth.") || e.action.startsWith("email.") || e.action === "user.owner_bootstrapped")
    .map((e) => describeEvent(e, e.actorId === "anonymous" ? "unknown email" : (byId.get(e.actorId)?.role ?? e.actorId)))
    .filter((l): l is string => !!l)
    .slice(0, maxEvents);
  lines.push(recent.length ? `Recent sign-in events, newest first: ${recent.join("; ")}.` : "Recent sign-in events: none.");
  return lines;
}
