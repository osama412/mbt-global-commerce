import { createHash, createHmac, hkdfSync, randomBytes, randomInt, randomUUID } from "node:crypto";
import type { AuditLog } from "../core/audit.js";
import { ROLES, type Principal, type Role } from "../core/rbac.js";
import type {
  ApiTokenRepository, OneTimeTokenRepository, RecoveryCodeRepository, RecoveryCodeStatus, SessionRecord, SessionRepository, UserRecord, UserRepository,
} from "../db/repositories.js";
import { DEFAULT_SCRYPT, generatePassword, hashPassword, needsRehash, passwordProblems, verifyPassword } from "./passwords.js";
import { open, seal } from "./secretbox.js";
import { maskEmail, type SignInRefusal } from "./diagnostics.js";
import { base32Encode, newTotpSecret, otpauthUri, verifyTotp, checkTotpCode } from "./totp.js";

export const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");
/** 256-bit random opaque token (session ids, API tokens). */
export const newToken = (prefix = "") => prefix + randomBytes(32).toString("base64url");

export interface AuthConfig {
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
  /** Approvals and user management need a password check within this window. */
  reauthWindowMs: number;
  maxFailedLogins: number;
  lockoutMs: number;
  scrypt: typeof DEFAULT_SCRYPT;
  /** People in these roles must turn on two-step verification before using the dashboard. */
  mfaRequiredRoles: readonly Role[];
  passwordResetTtlMs: number;
  setupCodeTtlMs: number;
  /** How long a started authenticator replacement stays valid before it must be confirmed. */
  mfaReplaceTtlMs: number;
}

export const DEFAULT_AUTH_CONFIG: AuthConfig = {
  idleTimeoutMs: 30 * 60_000,
  absoluteTimeoutMs: 12 * 3_600_000,
  reauthWindowMs: 10 * 60_000,
  maxFailedLogins: 5,
  lockoutMs: 15 * 60_000,
  scrypt: DEFAULT_SCRYPT,
  mfaRequiredRoles: ["owner", "manager"],
  passwordResetTtlMs: 30 * 60_000,
  setupCodeTtlMs: 60 * 60_000,
  mfaReplaceTtlMs: 10 * 60_000,
};

/** Security emails the auth service triggers. Implemented by the Notifier; all best-effort. */
export interface AuthNotifications {
  accountLocked(user: UserRecord): Promise<unknown>;
  passwordChanged(user: UserRecord): Promise<unknown>;
  passwordResetLink(user: { email: string; displayName: string }, token: string, minutes: number): Promise<unknown>;
  ownerSetupCompleted(user: UserRecord): Promise<unknown>;
  /** Important changes to an account's sign-in protection, sent to that account's own address. */
  securityChange(user: UserRecord, event: SecurityEvent): Promise<unknown>;
}

/** Security changes that trigger an email. Never carries codes, secrets, tokens or session ids. */
export type SecurityEvent =
  | { kind: "mfa_enabled" }
  | { kind: "mfa_replaced"; otherSessionsSignedOut: number }
  | { kind: "mfa_reset_by_owner"; byName: string }
  | { kind: "recovery_codes_generated"; count: number; previousRevoked: number }
  | { kind: "recovery_code_used"; remaining: number; ip: string | null }
  | { kind: "session_revoked"; device: string }
  | { kind: "sessions_revoked"; count: number };

/** Unambiguous characters for codes a person may copy by hand (no 0/O, 1/I/L). */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
/** 25 characters from a 31-symbol alphabet: about 124 bits. Shown as five groups of five. */
export function newSetupCode(): string {
  const chars = Array.from({ length: 25 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]!);
  return [0, 5, 10, 15, 20].map((i) => chars.slice(i, i + 5).join("")).join("-");
}
export const normalizeSetupCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Emergency recovery codes: how many per set, and their shape (16 characters, about 79 bits each). */
export const RECOVERY_CODE_COUNT = 10;
const RECOVERY_CODE_LENGTH = 16;
const RECOVERY_CODE_SHAPE = new RegExp(`^[${CODE_ALPHABET}]{${RECOVERY_CODE_LENGTH}}$`);
/** Shown as four groups of four, for example 7KQM-R2XH-W9CB-PT4E. */
export function newRecoveryCode(): string {
  const chars = Array.from({ length: RECOVERY_CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]!);
  return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join("")).join("-");
}
/** Ignores spaces, dashes and letter case, so a code can be typed however it was written down. */
export const normalizeRecoveryCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const looksLikeRecoveryCode = (code: string) => RECOVERY_CODE_SHAPE.test(normalizeRecoveryCode(code));

/** A short, non-identifying description of a browser, from its User-Agent ("Safari on iPhone"). */
export function describeDevice(userAgent: string | null): string {
  const ua = userAgent ?? "";
  if (!ua) return "Unknown device";
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android"
    : /Macintosh|Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /CrOS/.test(ua) ? "Chromebook" : /Linux/.test(ua) ? "Linux" : "";
  const browser = /Edg\//.test(ua) ? "Edge" : /CriOS|Chrome\//.test(ua) ? "Chrome" : /FxiOS|Firefox\//.test(ua) ? "Firefox"
    : /Safari\//.test(ua) ? "Safari" : "";
  if (browser && os) return `${browser} on ${os}`;
  return browser || os || "Unknown device";
}

export interface SessionSummary {
  /** Opaque reference for revoking this session; not the session cookie and not its stored hash. */
  id: string;
  current: boolean;
  device: string;
  ip: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
}
const sessionRef = (idHash: string) => sha256Hex(`session-ref:${idHash}`).slice(0, 32);

/**
 * An owner-chosen setup token (OWNER_SETUP_TOKEN) must be long and varied enough to resist guessing
 * behind the setup rate limit. An iPhone "strong password" (for example abcdef-ghijkl-mnopq1) passes.
 */
export function setupTokenProblem(token: string): string | null {
  const n = normalizeSetupCode(token);
  if (n.length < 16) return "OWNER_SETUP_TOKEN must have at least 16 letters or digits.";
  if (new Set(n).size < 8) return "OWNER_SETUP_TOKEN is too repetitive: use a generated strong password.";
  return null;
}

export const MFA_KEY_MISMATCH_MESSAGE =
  "Two-step verification cannot be checked: the server's MFA encryption key is not the one this authenticator was set up with. " +
  "Nothing was changed and this was not counted as a failed attempt. The owner must restore the original MFA_ENCRYPTION_KEY in Railway.";

export interface MfaKeyStatus {
  keySet: boolean;
  /** Accounts with two-step verification turned on. */
  accounts: number;
  /** Accounts whose stored secret this key cannot open: role and masked email only. */
  mismatched: { role: Role; email: string }[];
}
const describeAccount = (u: UserRecord) => ({ role: u.role, email: u.email ? maskEmail(u.email) : "(no email)" });

/** Start-up log lines for `mfaKeyStatus()`. No key, secret or full email address. */
export function mfaKeyReport(s: MfaKeyStatus): string[] {
  if (!s.accounts) return ["MFA key check: no account has two-step verification turned on yet."];
  if (!s.mismatched.length) return [`MFA key check: MFA_ENCRYPTION_KEY opens the two-step secrets of all ${s.accounts} account(s).`];
  const who = s.mismatched.map((m) => `${m.role} ${m.email}`).join(", ");
  return [
    `WARNING MFA key check: MFA_ENCRYPTION_KEY ${s.keySet ? "does not match" : "is not set, so it cannot open"} the stored two-step secrets of ${s.mismatched.length} of ${s.accounts} account(s): ${who}.`,
    "Those accounts cannot sign in with their authenticator until the original key is restored in Railway. No data was changed.",
  ];
}

export class AuthError extends Error {
  constructor(public readonly code: string, message: string, public readonly status: 400 | 401 | 403 | 404 | 409 | 503 = 400) {
    super(message);
    this.name = "AuthError";
  }
}

export type LoginResult =
  | { ok: true; sessionToken: string; session: SessionRecord; user: PublicUser; recoveryCodesRemaining?: number }
  | { ok: false; reason: "invalid_credentials" | "mfa_required" | "invalid_code" | "code_reused" | "invalid_recovery_code" };

export interface PublicUser {
  id: string;
  email: string | null;
  displayName: string;
  role: Role;
  isServiceAccount: boolean;
  isActive: boolean;
  mfaEnabled: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

export const toPublicUser = (u: UserRecord): PublicUser => ({
  id: u.id, email: u.email, displayName: u.displayName, role: u.role, isServiceAccount: u.isServiceAccount,
  isActive: u.isActive, mfaEnabled: u.mfaEnabled, lastLoginAt: u.lastLoginAt, createdAt: u.createdAt,
});

export const toPrincipal = (u: UserRecord): Principal => ({ id: u.id, role: u.role, displayName: u.displayName });

export interface AuthDeps {
  users: UserRepository;
  sessions: SessionRepository;
  apiTokens: ApiTokenRepository;
  audit: AuditLog;
  /** AES-256 key for TOTP secrets. MFA enrolment is unavailable without it. */
  mfaKey: Buffer | null;
  /** Owner setup codes and password-reset links. Required for those flows. */
  oneTimeTokens?: OneTimeTokenRepository;
  /** Emergency recovery codes for two-step verification. Required for those flows. */
  recoveryCodes?: RecoveryCodeRepository;
  notify?: AuthNotifications;
  now?: () => Date;
  config?: Partial<AuthConfig>;
  /**
   * Owner setup without secrets in logs: the owner chooses this token and stores it as a hidden
   * hosting variable. When set, it is the only setup code and is never printed.
   */
  setupToken?: string | undefined;
  /** Generate a random setup code for the server log when no token is set. Off in production. */
  generateSetupCodes?: boolean;
  /** If set, owner setup only accepts this email (OWNER_EMAIL). */
  ownerEmail?: string | undefined;
  /** Private diagnostics (server log only): why a sign-in was refused. The browser still gets a generic answer. */
  onSignInRefused?: (r: SignInRefusal) => void;
  /** Where a failure to prepare a security email is reported (default: server log). */
  onNotifyError?: (line: string) => void;
}

export interface SessionContext {
  user: UserRecord;
  principal: Principal;
  session: SessionRecord;
}

/**
 * Authentication and account management. Passwords: scrypt. Sessions: opaque random
 * ids, only their SHA-256 stored, idle + absolute expiry, revocable. Optional TOTP.
 * Failed logins lock the account temporarily; responses never reveal whether an
 * email exists.
 */
export class AuthService {
  readonly config: AuthConfig;
  private readonly now: () => Date;
  private dummyHash: Promise<string> | null = null;
  private recoveryKeyCache: Buffer | null = null;

  constructor(private readonly deps: AuthDeps) {
    this.config = { ...DEFAULT_AUTH_CONFIG, ...deps.config };
    this.now = deps.now ?? (() => new Date());
  }

  private nowIso() { return this.now().toISOString(); }

  /** Spend the same scrypt work for unknown users, so timing does not reveal which emails exist. */
  private async burnPasswordCheck(password: string) {
    this.dummyHash ??= hashPassword(generatePassword(), this.config.scrypt);
    await verifyPassword(password, await this.dummyHash);
  }

  // ------------------------------------------------------------------ login & sessions

  async login(input: {
    email: string; password: string; totp?: string | undefined; recoveryCode?: string | undefined; ip?: string | null; userAgent?: string | null;
  }): Promise<LoginResult> {
    const { users, audit } = this.deps;
    const user = await users.findByEmail(input.email.trim());
    const now = this.now();
    const usable = user && user.isActive && !user.isServiceAccount && user.passwordHash;
    if (!usable) {
      await this.burnPasswordCheck(input.password);
      await audit.record("anonymous", "auth.login_failed", "user", { reason: "unknown_or_inactive", ip: input.ip ?? null });
      this.refused(!user ? { kind: "unknown_email", typedEmail: input.email }
        : user.isServiceAccount ? { kind: "service_account", role: user.role }
        : !user.isActive ? { kind: "inactive", role: user.role } : { kind: "no_password", role: user.role });
      return { ok: false, reason: "invalid_credentials" };
    }
    if (user.lockedUntil && Date.parse(user.lockedUntil) > now.getTime()) {
      await this.burnPasswordCheck(input.password);
      await audit.record(user.id, "auth.login_failed", user.id, { reason: "locked", ip: input.ip ?? null });
      this.refused({ kind: "locked", role: user.role, lockedUntil: user.lockedUntil });
      return { ok: false, reason: "invalid_credentials" };
    }
    if (!(await verifyPassword(input.password, user.passwordHash!))) {
      const after = await this.failed(user, "bad_password", input.ip);
      this.refused({ kind: "bad_password", role: user.role, ...after });
      return { ok: false, reason: "invalid_credentials" };
    }
    let recoveryCodesRemaining: number | undefined;
    if (user.mfaEnabled && input.recoveryCode && !input.totp) {
      // Lost phone: a single-use recovery code replaces the 6-digit code. A wrong one counts toward the lock.
      const used = await this.useRecoveryCode(user, input.recoveryCode, input.ip ?? null);
      if (used === null) {
        const after = await this.failed(user, "bad_recovery_code", input.ip);
        this.refused({ kind: "bad_recovery_code", role: user.role, ...after });
        return { ok: false, reason: after.lockedUntil ? "invalid_credentials" : "invalid_recovery_code" };
      }
      recoveryCodesRemaining = used;
    } else if (user.mfaEnabled) {
      // The password is already proven here (the code prompt itself says so), so naming the code
      // problem reveals nothing new. A reused code is not a guess: it is refused but not counted.
      if (!input.totp) return { ok: false, reason: "mfa_required" };
      const code = await this.checkTotpDetailed(user, input.totp);
      if (code === "reused") {
        await audit.record(user.id, "auth.login_failed", user.id, { reason: "totp_reused", ip: input.ip ?? null });
        this.refused({ kind: "code_reused", role: user.role });
        return { ok: false, reason: "code_reused" };
      }
      if (code === "invalid") {
        const after = await this.failed(user, "bad_totp", input.ip);
        this.refused({ kind: "bad_code", role: user.role, ...after });
        return { ok: false, reason: after.lockedUntil ? "invalid_credentials" : "invalid_code" };
      }
    }

    const patch: Parameters<UserRepository["update"]>[1] = { failedLoginCount: 0, lockedUntil: null, lastLoginAt: now.toISOString() };
    if (needsRehash(user.passwordHash!, this.config.scrypt)) patch.passwordHash = await hashPassword(input.password, this.config.scrypt);
    const updated = (await users.update(user.id, patch))!;
    const started = await this.startSession(updated, input.ip, input.userAgent);
    return recoveryCodesRemaining === undefined ? started : { ...started, recoveryCodesRemaining };
  }

  /** Records a failed attempt. Returns the counter and, if this attempt locked the account, the lock's end. */
  private async failed(user: UserRecord, reason: string, ip?: string | null) {
    const lockUntil = new Date(this.now().getTime() + this.config.lockoutMs).toISOString();
    const after = await this.deps.users.recordFailedLogin(user.id, this.config.maxFailedLogins, lockUntil);
    const locked = after?.lockedUntil === lockUntil;
    await this.deps.audit.record(user.id, locked ? "auth.account_locked" : "auth.login_failed", user.id, { reason, ip: ip ?? null });
    if (locked) this.notify((n) => n.accountLocked(user));
    return {
      failedCount: after?.failedLoginCount ?? 0, maxAttempts: this.config.maxFailedLogins,
      lockedUntil: locked ? lockUntil : null, lockMinutes: Math.round(this.config.lockoutMs / 60_000),
    };
  }

  private refused(r: SignInRefusal) {
    try { this.deps.onSignInRefused?.(r); } catch { /* diagnostics never affect sign-in */ }
  }

  /** Fire-and-forget: security emails never block or fail the request. */
  private notify(fn: (n: AuthNotifications) => Promise<unknown>) {
    if (!this.deps.notify) return;
    // Never blocks or fails the action, but a failure is always reported (server log), never hidden.
    const report = (err: unknown) => {
      try { (this.deps.onNotifyError ?? ((m: string) => console.warn(m)))(`Security email could not be prepared: ${err instanceof Error ? err.name : "unknown error"}`); }
      catch { /* reporting must not throw */ }
    };
    try { void fn(this.deps.notify).catch(report); } catch (err) { report(err); }
  }

  private async checkTotp(user: UserRecord, code: string): Promise<boolean> {
    return (await this.checkTotpDetailed(user, code)) === "ok";
  }

  /**
   * The second step for confirming identity (step-up, password reset): the 6-digit code, or
   * a recovery code when the phone is not available. A recovery code is used up either way.
   */
  private async checkSecondFactor(user: UserRecord, code: string, ip: string | null = null): Promise<boolean> {
    if (/^\d{6}$/.test(code.trim())) return this.checkTotp(user, code);
    return (await this.useRecoveryCode(user, code, ip)) !== null;
  }

  private recoveryKey(): Buffer {
    if (!this.deps.mfaKey) throw new AuthError("mfa_unavailable", "MFA is not configured on this server (MFA_ENCRYPTION_KEY).", 409);
    // A separate key derived from MFA_ENCRYPTION_KEY: recovery-code hashes are useless without the server key.
    this.recoveryKeyCache ??= Buffer.from(hkdfSync("sha256", this.deps.mfaKey, Buffer.alloc(0), "mbt recovery codes v1", 32));
    return this.recoveryKeyCache;
  }

  private recoveryHash(userId: string, code: string): string {
    return createHmac("sha256", this.recoveryKey()).update(`${userId}:${normalizeRecoveryCode(code)}`).digest("hex");
  }

  private requireRecoveryCodes(): RecoveryCodeRepository {
    if (!this.deps.recoveryCodes || !this.deps.mfaKey) throw new AuthError("unavailable", "Recovery codes are not available on this server.", 409);
    return this.deps.recoveryCodes;
  }

  /** Use up one recovery code. Returns how many remain, or null if the code is not live for this user. */
  private async useRecoveryCode(user: UserRecord, code: string, ip: string | null): Promise<number | null> {
    if (!this.deps.recoveryCodes || !this.deps.mfaKey || !user.mfaEnabled || !looksLikeRecoveryCode(code)) return null;
    // Recovery-code hashes are keyed from MFA_ENCRYPTION_KEY too: with the wrong key every code would look
    // wrong and lock the account. Detect that first and refuse clearly instead.
    await this.assertMfaKeyOpens(user);
    if (!(await this.deps.recoveryCodes.consume(user.id, this.recoveryHash(user.id, code), this.nowIso()))) return null;
    const { remaining } = await this.deps.recoveryCodes.status(user.id);
    await this.deps.audit.record(user.id, "auth.recovery_code_used", user.id, { remaining, ip });
    this.notify((n) => n.securityChange(user, { kind: "recovery_code_used", remaining, ip }));
    return remaining;
  }

  /**
   * The user's stored secret, opened with this server's MFA_ENCRYPTION_KEY. If the key cannot open it, that is a
   * configuration problem, not a wrong code: refuse clearly (503), never count it as a failed attempt, and never
   * reveal the key or the secret. Recorded in the audit log.
   */
  private async openMfaSecret(user: UserRecord): Promise<Buffer> {
    try {
      return open(this.deps.mfaKey!, user.mfaSecretEnc!, `mfa:${user.id}`);
    } catch {
      await this.deps.audit.record(user.id, "auth.mfa_key_mismatch", user.id, {});
      throw new AuthError("mfa_unavailable", MFA_KEY_MISMATCH_MESSAGE, 503);
    }
  }

  private async assertMfaKeyOpens(user: UserRecord): Promise<void> {
    if (user.mfaSecretEnc && this.deps.mfaKey) await this.openMfaSecret(user);
  }

  private async checkTotpDetailed(user: UserRecord, code: string): Promise<"ok" | "reused" | "invalid"> {
    if (!user.mfaSecretEnc || !this.deps.mfaKey) return "invalid";
    const secret = await this.openMfaSecret(user);
    const r = checkTotpCode(secret, code.trim(), this.now(), user.mfaLastStep);
    if (r.status !== "ok") return r.status;
    await this.deps.users.update(user.id, { mfaLastStep: r.step });
    return "ok";
  }

  /** Resolve a session cookie. Returns null if missing, revoked, idle too long, past its absolute lifetime, or the user is inactive. */
  async authenticateSession(rawToken: string | undefined | null): Promise<SessionContext | null> {
    if (!rawToken || rawToken.length < 32 || rawToken.length > 128) return null;
    const session = await this.deps.sessions.get(sha256Hex(rawToken));
    if (!session || session.revokedAt) return null;
    const now = this.now().getTime();
    if (Date.parse(session.expiresAt) <= now || Date.parse(session.lastSeenAt) + this.config.idleTimeoutMs <= now) {
      await this.deps.sessions.revoke(session.idHash, this.nowIso());
      return null;
    }
    const user = await this.deps.users.findById(session.userId);
    if (!user || !user.isActive) return null;
    if (now - Date.parse(session.lastSeenAt) > 60_000) await this.deps.sessions.touch(session.idHash, this.nowIso()); // limit writes
    return { user, principal: toPrincipal(user), session };
  }

  /** Bearer tokens are for service accounts only (integrations, schedulers), never for people. */
  async authenticateApiToken(rawToken: string | undefined | null): Promise<{ user: UserRecord; principal: Principal } | null> {
    if (!rawToken || rawToken.length < 32 || rawToken.length > 200) return null;
    const token = await this.deps.apiTokens.findByHash(sha256Hex(rawToken));
    if (!token || token.revokedAt) return null;
    if (token.expiresAt && Date.parse(token.expiresAt) <= this.now().getTime()) return null;
    const user = await this.deps.users.findById(token.userId);
    if (!user || !user.isActive || !user.isServiceAccount) return null;
    await this.deps.apiTokens.touch(token.id, this.nowIso());
    return { user, principal: toPrincipal(user) };
  }

  /** Two-step verification needs MFA_ENCRYPTION_KEY to store secrets encrypted. */
  get mfaAvailable(): boolean {
    return this.deps.mfaKey !== null;
  }

  /**
   * Read-only start-up check: can this server's MFA_ENCRYPTION_KEY open every stored two-step secret?
   * Reports roles and masked emails only, never a key, secret or full address. Changes nothing.
   */
  async mfaKeyStatus(): Promise<MfaKeyStatus> {
    const key = this.deps.mfaKey;
    const withMfa = (await this.deps.users.list()).filter((u) => u.mfaEnabled && u.mfaSecretEnc);
    if (!key) return { keySet: false, accounts: withMfa.length, mismatched: withMfa.map(describeAccount) };
    const mismatched = withMfa.filter((u) => {
      try { open(key, u.mfaSecretEnc!, `mfa:${u.id}`); return false; } catch { return true; }
    }).map(describeAccount);
    return { keySet: true, accounts: withMfa.length, mismatched };
  }

  /**
   * True when this person must turn on two-step verification before doing anything else.
   * Enforced only when MFA is available on the server (production refuses to start without it).
   */
  mfaEnrolmentRequired(user: UserRecord): boolean {
    return this.mfaAvailable && !user.isServiceAccount && !user.mfaEnabled && this.config.mfaRequiredRoles.includes(user.role);
  }

  /** False for roles that must keep two-step verification on (owners and managers): the button is not offered. */
  canTurnOffOwnMfa(user: UserRecord): boolean {
    return user.mfaEnabled && !(this.mfaAvailable && this.config.mfaRequiredRoles.includes(user.role));
  }

  isRecentlyAuthenticated(session: SessionRecord): boolean {
    return this.now().getTime() - Date.parse(session.reauthenticatedAt) < this.config.reauthWindowMs;
  }

  async logout(ctx: SessionContext) {
    await this.deps.sessions.revoke(ctx.session.idHash, this.nowIso());
    await this.deps.audit.record(ctx.user.id, "auth.logout", ctx.user.id);
  }

  /** Step-up: confirm the password (and TOTP when enrolled) before sensitive actions. */
  async reauthenticate(ctx: SessionContext, password: string, code?: string): Promise<void> {
    const user = (await this.deps.users.findById(ctx.user.id))!;
    if (user.lockedUntil && Date.parse(user.lockedUntil) > this.now().getTime()) throw new AuthError("locked", "Too many attempts. Try again later.", 401);
    const ok = (await verifyPassword(password, user.passwordHash ?? "")) && (!user.mfaEnabled || (!!code && (await this.checkSecondFactor(user, code))));
    if (!ok) {
      await this.failed(user, "bad_reauth");
      throw new AuthError("invalid_credentials", "Password or code is incorrect.", 401);
    }
    await this.deps.sessions.markReauthenticated(ctx.session.idHash, this.nowIso());
    await this.deps.audit.record(user.id, "auth.reauthenticated", user.id);
  }

  async changePassword(ctx: SessionContext, current: string, next: string): Promise<void> {
    const user = (await this.deps.users.findById(ctx.user.id))!;
    if (!(await verifyPassword(current, user.passwordHash ?? ""))) {
      await this.failed(user, "bad_password_change");
      throw new AuthError("invalid_credentials", "Current password is incorrect.", 401);
    }
    this.assertPolicy(next, user.email);
    if (await verifyPassword(next, user.passwordHash ?? "")) throw new AuthError("password_reused", "Choose a different password.");
    await this.deps.users.update(user.id, { passwordHash: await hashPassword(next, this.config.scrypt), passwordChangedAt: this.nowIso() });
    const revoked = await this.deps.sessions.revokeAllForUser(user.id, this.nowIso(), ctx.session.idHash);
    await this.deps.audit.record(user.id, "auth.password_changed", user.id, { otherSessionsRevoked: revoked });
    this.notify((n) => n.passwordChanged(user));
  }

  private assertPolicy(password: string, email: string | null) {
    const problems = passwordProblems(password, email);
    if (problems.length) throw new AuthError("weak_password", problems.join(". "));
  }

  // ------------------------------------------------------------------ MFA

  async beginMfaEnrolment(ctx: SessionContext): Promise<{ secret: string; otpauthUri: string }> {
    if (!this.deps.mfaKey) throw new AuthError("mfa_unavailable", "MFA is not configured on this server (MFA_ENCRYPTION_KEY).", 409);
    if (ctx.user.mfaEnabled) throw new AuthError("mfa_already_enabled", "Two-step verification is already on.", 409);
    const secret = newTotpSecret();
    await this.deps.users.update(ctx.user.id, { mfaSecretEnc: seal(this.deps.mfaKey, secret, `mfa:${ctx.user.id}`), mfaEnabled: false, mfaLastStep: null });
    return { secret: base32Encode(secret), otpauthUri: otpauthUri(secret, ctx.user.email ?? ctx.user.displayName) };
  }

  async confirmMfaEnrolment(ctx: SessionContext, code: string): Promise<void> {
    const user = (await this.deps.users.findById(ctx.user.id))!;
    if (user.mfaEnabled || !user.mfaSecretEnc) throw new AuthError("mfa_not_pending", "Start enrolment first.", 409);
    if (!(await this.checkTotp(user, code))) throw new AuthError("invalid_code", "That code is not valid. Check the device clock and try again.", 400);
    await this.deps.users.update(user.id, { mfaEnabled: true });
    await this.deps.sessions.revokeAllForUser(user.id, this.nowIso(), ctx.session.idHash);
    await this.deps.audit.record(user.id, "auth.mfa_enabled", user.id);
    this.notify((n) => n.securityChange(user, { kind: "mfa_enabled" }));
  }

  /**
   * Move two-step verification to a new phone or app without ever turning it off. Step 1 creates
   * the new secret and returns it sealed to this user and this session; nothing is stored, so the
   * current authenticator keeps working until step 2 proves the new one.
   */
  async beginMfaReplacement(ctx: SessionContext): Promise<{ secret: string; otpauthUri: string; pending: string; expiresAt: string }> {
    if (!this.deps.mfaKey) throw new AuthError("mfa_unavailable", "MFA is not configured on this server (MFA_ENCRYPTION_KEY).", 409);
    const user = (await this.deps.users.findById(ctx.user.id))!;
    if (!user.mfaEnabled) throw new AuthError("mfa_not_enabled", "Turn on two-step verification first.", 409);
    const secret = newTotpSecret();
    const expires = this.now().getTime() + this.config.mfaReplaceTtlMs;
    const stamp = Buffer.alloc(8); stamp.writeBigUInt64BE(BigInt(expires));
    const pending = seal(this.deps.mfaKey, Buffer.concat([stamp, secret]), `mfa-replace:${user.id}:${ctx.session.idHash}`);
    await this.deps.audit.record(user.id, "auth.mfa_replace_started", user.id);
    return { secret: base32Encode(secret), otpauthUri: otpauthUri(secret, user.email ?? user.displayName), pending, expiresAt: new Date(expires).toISOString() };
  }

  /** Step 2: a code from the new authenticator swaps it in, in one update. Other devices are signed out. */
  async confirmMfaReplacement(ctx: SessionContext, pending: string, code: string): Promise<{ otherSessionsSignedOut: number }> {
    if (!this.deps.mfaKey) throw new AuthError("mfa_unavailable", "MFA is not configured on this server (MFA_ENCRYPTION_KEY).", 409);
    const user = (await this.deps.users.findById(ctx.user.id))!;
    if (!user.mfaEnabled) throw new AuthError("mfa_not_enabled", "Turn on two-step verification first.", 409);
    const expired = () => new AuthError("replace_expired", "This replacement expired or was started elsewhere. Start again; your current authenticator still works.", 409);
    let plain: Buffer;
    try { plain = open(this.deps.mfaKey, pending, `mfa-replace:${user.id}:${ctx.session.idHash}`); } catch { throw expired(); }
    if (plain.length < 9 || Number(plain.readBigUInt64BE(0)) <= this.now().getTime()) throw expired();
    const secret = plain.subarray(8);
    const step = verifyTotp(secret, code.trim(), this.now(), null);
    if (step == null) {
      throw new AuthError("invalid_code", "That code is not from the new authenticator entry, or the phone's clock is off. Your current authenticator still works.", 400);
    }
    await this.deps.users.update(user.id, { mfaSecretEnc: seal(this.deps.mfaKey, secret, `mfa:${user.id}`), mfaLastStep: step, mfaEnabled: true });
    const n = await this.deps.sessions.revokeAllForUser(user.id, this.nowIso(), ctx.session.idHash);
    await this.deps.audit.record(user.id, "auth.mfa_replaced", user.id, { otherSessionsSignedOut: n });
    this.notify((x) => x.securityChange(user, { kind: "mfa_replaced", otherSessionsSignedOut: n }));
    return { otherSessionsSignedOut: n };
  }

  // ------------------------------------------------------------------ recovery codes

  async recoveryCodeStatus(ctx: SessionContext): Promise<RecoveryCodeStatus & { available: boolean }> {
    if (!this.deps.recoveryCodes || !this.deps.mfaKey) return { available: false, remaining: 0, total: 0, createdAt: null };
    return { available: true, ...(await this.deps.recoveryCodes.status(ctx.user.id)) };
  }

  /**
   * Create a new set of single-use recovery codes. They are returned once, here, and only their
   * keyed hashes are stored. Any previous set stops working at the same moment.
   *
   * `replaces` is the `createdAt` of the set the person was looking at (null for none). If another tap,
   * tab or device changed the set in the meantime, nothing is changed and the request is refused (409),
   * so overlapping requests never hand out codes that were already replaced.
   */
  async generateRecoveryCodes(ctx: SessionContext, replaces: string | null): Promise<{ codes: string[]; createdAt: string; previousRevoked: number }> {
    const repo = this.requireRecoveryCodes();
    const user = (await this.deps.users.findById(ctx.user.id))!;
    if (!user.mfaEnabled) throw new AuthError("mfa_not_enabled", "Turn on two-step verification first.", 409);
    const codes = new Set<string>();
    while (codes.size < RECOVERY_CODE_COUNT) codes.add(newRecoveryCode());
    const list = [...codes];
    const r = await repo.replaceForUser(user.id, list.map((c) => this.recoveryHash(user.id, c)), this.nowIso(), replaces);
    if (!r.ok) {
      throw new AuthError("recovery_codes_changed", "Your recovery codes were just changed on another device, tab or tap, so no new codes were created here. The page now shows the current set.", 409);
    }
    const { createdAt, previousRevoked } = r;
    await this.deps.audit.record(user.id, "auth.recovery_codes_generated", user.id, { count: list.length, previousRevoked });
    this.notify((n) => n.securityChange(user, { kind: "recovery_codes_generated", count: list.length, previousRevoked }));
    return { codes: list, createdAt, previousRevoked };
  }

  // ------------------------------------------------------------------ own sessions (signed-in devices)

  async listSessions(ctx: SessionContext): Promise<SessionSummary[]> {
    const now = this.now().getTime();
    return (await this.deps.sessions.listActiveForUser(ctx.user.id, this.nowIso()))
      .filter((s) => Date.parse(s.lastSeenAt) + this.config.idleTimeoutMs > now)
      .map((s) => ({
        id: sessionRef(s.idHash), current: s.idHash === ctx.session.idHash, device: describeDevice(s.userAgent), ip: s.ip,
        createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, expiresAt: s.expiresAt,
      }));
  }

  /** Sign out one other device. The current session ends with Sign out, so a tap here cannot lock you out. */
  async revokeSession(ctx: SessionContext, id: string): Promise<void> {
    const all = await this.deps.sessions.listActiveForUser(ctx.user.id, this.nowIso());
    const target = all.find((s) => sessionRef(s.idHash) === id);
    if (!target) throw new AuthError("not_found", "That session has already ended.", 404);
    if (target.idHash === ctx.session.idHash) throw new AuthError("current_session", "This is the device you are using. Use Sign out instead.", 409);
    await this.deps.sessions.revoke(target.idHash, this.nowIso());
    const device = describeDevice(target.userAgent);
    await this.deps.audit.record(ctx.user.id, "auth.session_revoked", ctx.user.id, { device });
    this.notify((n) => n.securityChange(ctx.user, { kind: "session_revoked", device }));
  }

  async revokeOtherSessions(ctx: SessionContext): Promise<number> {
    const count = await this.deps.sessions.revokeAllForUser(ctx.user.id, this.nowIso(), ctx.session.idHash);
    await this.deps.audit.record(ctx.user.id, "auth.sessions_revoked", ctx.user.id, { count });
    if (count > 0) this.notify((n) => n.securityChange(ctx.user, { kind: "sessions_revoked", count }));
    return count;
  }

  async disableMfa(ctx: SessionContext, targetUserId = ctx.user.id): Promise<void> {
    const target = targetUserId === ctx.user.id ? ctx.user : await this.deps.users.findById(targetUserId);
    if (!target) throw new AuthError("not_found", "User not found.", 404);
    // Required roles may reset (owner-assisted recovery, then re-enrol at next sign-in) but not opt out themselves.
    if (targetUserId === ctx.user.id && !this.canTurnOffOwnMfa(target) && target.mfaEnabled) {
      throw new AuthError("mfa_required", "Two-step verification is required for your role and cannot be turned off.", 409);
    }
    await this.deps.users.update(targetUserId, { mfaEnabled: false, mfaSecretEnc: null, mfaLastStep: null });
    // The old recovery codes belonged to the old authenticator; the person re-enrols and makes new ones.
    const codesRevoked = (await this.deps.recoveryCodes?.revokeAllForUser(targetUserId, this.nowIso())) ?? 0;
    await this.deps.audit.record(ctx.user.id, "auth.mfa_disabled", targetUserId, { recoveryCodesRevoked: codesRevoked });
    if (targetUserId !== ctx.user.id) this.notify((n) => n.securityChange(target, { kind: "mfa_reset_by_owner", byName: ctx.user.displayName }));
  }

  // ------------------------------------------------------------------ user management (owner only; checked by the caller)

  async createUser(actor: Principal, input: { email: string; displayName: string; role: Role; password?: string | undefined }): Promise<{ user: PublicUser; temporaryPassword: string | null }> {
    if (input.role === "ai_agent") throw new AuthError("invalid_role", "The ai_agent role is for service accounts only.");
    if (!ROLES.includes(input.role)) throw new AuthError("invalid_role", "Unknown role.");
    if (await this.deps.users.findByEmail(input.email)) throw new AuthError("email_taken", "A user with that email already exists.", 409);
    const temporary = input.password ? null : generatePassword();
    const password = input.password ?? temporary!;
    this.assertPolicy(password, input.email);
    const user = await this.deps.users.create({
      email: input.email, displayName: input.displayName, role: input.role,
      passwordHash: await hashPassword(password, this.config.scrypt), passwordChangedAt: this.nowIso(),
    });
    await this.deps.audit.record(actor.id, "user.created", user.id, { role: user.role, email: user.email });
    return { user: toPublicUser(user), temporaryPassword: temporary };
  }

  async createServiceAccount(actor: Principal, input: { displayName: string; role: Exclude<Role, "owner"> }): Promise<PublicUser> {
    if (input.role === ("owner" as Role)) throw new AuthError("invalid_role", "Service accounts cannot be owners.");
    const user = await this.deps.users.create({ email: null, displayName: input.displayName, role: input.role, isServiceAccount: true });
    await this.deps.audit.record(actor.id, "user.service_account_created", user.id, { role: user.role });
    return toPublicUser(user);
  }

  async issueApiToken(actor: Principal, userId: string, name: string, expiresInDays: number | null): Promise<{ id: string; token: string; expiresAt: string | null }> {
    const user = await this.deps.users.findById(userId);
    if (!user || !user.isServiceAccount) throw new AuthError("not_service_account", "API tokens are issued to service accounts only.", 409);
    if (!user.isActive) throw new AuthError("inactive", "The account is deactivated.", 409);
    const token = newToken("mbt_");
    const expiresAt = expiresInDays ? new Date(this.now().getTime() + expiresInDays * 86_400_000).toISOString() : null;
    const rec = await this.deps.apiTokens.create({ userId, name, tokenHash: sha256Hex(token), expiresAt });
    await this.deps.audit.record(actor.id, "user.api_token_issued", userId, { tokenId: rec.id, name, expiresAt });
    return { id: rec.id, token, expiresAt };
  }

  async revokeApiToken(actor: Principal, userId: string, tokenId: string): Promise<void> {
    const tokens = await this.deps.apiTokens.listForUser(userId);
    if (!tokens.some((t) => t.id === tokenId)) throw new AuthError("not_found", "Token not found.", 404);
    await this.deps.apiTokens.revoke(tokenId, this.nowIso());
    await this.deps.audit.record(actor.id, "user.api_token_revoked", userId, { tokenId });
  }

  async listUsers(): Promise<(PublicUser & { apiTokens?: { id: string; name: string; lastUsedAt: string | null; expiresAt: string | null; revoked: boolean }[] })[]> {
    const out = [];
    for (const u of await this.deps.users.list()) {
      const pub = toPublicUser(u);
      if (u.isServiceAccount) {
        const tokens = await this.deps.apiTokens.listForUser(u.id);
        out.push({ ...pub, apiTokens: tokens.map((t) => ({ id: t.id, name: t.name, lastUsedAt: t.lastUsedAt, expiresAt: t.expiresAt, revoked: !!t.revokedAt })) });
      } else out.push(pub);
    }
    return out;
  }

  async updateUser(actor: Principal, userId: string, patch: { role?: Role | undefined; isActive?: boolean | undefined; displayName?: string | undefined }): Promise<PublicUser> {
    const user = await this.deps.users.findById(userId);
    if (!user) throw new AuthError("not_found", "User not found.", 404);
    if (userId === actor.id && (patch.role !== undefined || patch.isActive === false)) {
      throw new AuthError("self_change", "You cannot change your own role or deactivate yourself.", 409);
    }
    if (patch.role === "ai_agent" && !user.isServiceAccount) throw new AuthError("invalid_role", "The ai_agent role is for service accounts only.");
    if (patch.role === "owner" && user.isServiceAccount) throw new AuthError("invalid_role", "Service accounts cannot be owners.");
    const losingOwner = user.role === "owner" && user.isActive && ((patch.role && patch.role !== "owner") || patch.isActive === false);
    if (losingOwner && (await this.deps.users.countActiveOwners()) <= 1) {
      throw new AuthError("last_owner", "There must always be at least one active owner.", 409);
    }
    const updated = (await this.deps.users.update(userId, patch))!;
    if (patch.role !== undefined || patch.isActive === false) {
      // Permissions changed: end existing sessions and tokens so they pick up the change.
      await this.deps.sessions.revokeAllForUser(userId, this.nowIso());
      if (patch.isActive === false) for (const t of await this.deps.apiTokens.listForUser(userId)) await this.deps.apiTokens.revoke(t.id, this.nowIso());
    }
    await this.deps.audit.record(actor.id, "user.updated", userId, { from: { role: user.role, isActive: user.isActive }, to: patch });
    return toPublicUser(updated);
  }

  async resetPassword(actor: Principal, userId: string): Promise<string> {
    const user = await this.deps.users.findById(userId);
    if (!user || user.isServiceAccount) throw new AuthError("not_found", "User not found.", 404);
    const temporary = generatePassword();
    await this.deps.users.update(userId, { passwordHash: await hashPassword(temporary, this.config.scrypt), passwordChangedAt: this.nowIso(), failedLoginCount: 0, lockedUntil: null });
    await this.deps.sessions.revokeAllForUser(userId, this.nowIso());
    await this.deps.audit.record(actor.id, "user.password_reset", userId);
    return temporary;
  }

  async revokeSessions(actor: Principal, userId: string): Promise<number> {
    const n = await this.deps.sessions.revokeAllForUser(userId, this.nowIso());
    await this.deps.audit.record(actor.id, "user.sessions_revoked", userId, { count: n });
    return n;
  }

  // ------------------------------------------------------------------ password reset (email link)

  private requireTokens(): OneTimeTokenRepository {
    if (!this.deps.oneTimeTokens) throw new AuthError("unavailable", "This server is not configured for one-time links.", 409);
    return this.deps.oneTimeTokens;
  }

  /**
   * Email a single-use reset link. Always behaves the same whether or not the email exists,
   * so the response never reveals which addresses have accounts.
   */
  async requestPasswordReset(email: string, ip?: string | null): Promise<void> {
    const tokens = this.requireTokens();
    const user = await this.deps.users.findByEmail(email.trim());
    if (!user || !user.isActive || user.isServiceAccount || !user.email) {
      await this.deps.audit.record("anonymous", "auth.password_reset_requested", "user", { known: false, ip: ip ?? null });
      return;
    }
    const now = this.now();
    await tokens.invalidate("password_reset", user.id, now.toISOString()); // only the newest link works
    const token = newToken();
    await tokens.create({
      tokenHash: sha256Hex(token), purpose: "password_reset", userId: user.id,
      createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + this.config.passwordResetTtlMs).toISOString(),
    });
    await this.deps.audit.record(user.id, "auth.password_reset_requested", user.id, { known: true, ip: ip ?? null });
    const minutes = Math.round(this.config.passwordResetTtlMs / 60_000);
    this.notify((n) => n.passwordResetLink({ email: user.email!, displayName: user.displayName }, token, minutes));
  }

  /** Does this reset link still work, and does the account need a 2-step code too? */
  async inspectPasswordReset(token: string): Promise<{ valid: boolean; mfaRequired: boolean }> {
    if (!token || token.length > 128) return { valid: false, mfaRequired: false };
    const rec = await this.requireTokens().peek(sha256Hex(token), "password_reset", this.nowIso());
    const user = rec?.userId ? await this.deps.users.findById(rec.userId) : undefined;
    return user && user.isActive ? { valid: true, mfaRequired: user.mfaEnabled } : { valid: false, mfaRequired: false };
  }

  /**
   * Set a new password from a reset link. If the account uses two-step verification, the
   * code is required as well, so a stolen inbox alone cannot take over the account.
   */
  async completePasswordReset(input: { token: string; newPassword: string; totp?: string | undefined; ip?: string | null }): Promise<void> {
    const tokens = this.requireTokens();
    const invalid = () => new AuthError("invalid_link", "This link is invalid or has expired. Request a new one.", 400);
    if (!input.token || input.token.length > 128) throw invalid();
    const hash = sha256Hex(input.token);
    const rec = await tokens.peek(hash, "password_reset", this.nowIso());
    const user = rec?.userId ? await this.deps.users.findById(rec.userId) : undefined;
    if (!rec || !user || !user.isActive) throw invalid();
    this.assertPolicy(input.newPassword, user.email);
    if (user.mfaEnabled) {
      if (!input.totp) throw new AuthError("mfa_required", "Enter the 6-digit code from your authenticator app.", 401);
      if (!(await this.checkSecondFactor(user, input.totp, input.ip ?? null))) {
        await this.failed(user, "bad_reset_totp", input.ip);
        throw new AuthError("invalid_code", "That code is not valid.", 401);
      }
    }
    if (!(await tokens.consume(hash, "password_reset", this.nowIso()))) throw invalid(); // single use, even under races
    await this.deps.users.update(user.id, {
      passwordHash: await hashPassword(input.newPassword, this.config.scrypt), passwordChangedAt: this.nowIso(),
      failedLoginCount: 0, lockedUntil: null,
    });
    const revoked = await this.deps.sessions.revokeAllForUser(user.id, this.nowIso());
    await this.deps.audit.record(user.id, "auth.password_reset_completed", user.id, { sessionsRevoked: revoked, ip: input.ip ?? null });
    this.notify((n) => n.passwordChanged(user));
  }

  // ------------------------------------------------------------------ first-owner setup (no terminal needed)

  async setupNeeded(): Promise<boolean> {
    return (await this.deps.users.countActiveOwners()) === 0;
  }

  /**
   * Create a fresh one-time setup code if no owner exists. The caller prints it to the server
   * log (visible only to whoever controls the hosting account). Returns null when no code is
   * needed, or when a live code exists and `rotate` is false.
   */
  /** Whether owner setup can start: true with an owner-chosen token, or where generated codes are allowed. */
  get setupTokenConfigured(): boolean { return !!this.deps.setupToken; }

  get setupConfigured(): boolean {
    return !!this.deps.setupToken || this.deps.generateSetupCodes !== false;
  }

  async issueSetupCode(opts: { rotate: boolean }): Promise<{ code: string; expiresAt: string; provided: boolean } | null> {
    const tokens = this.requireTokens();
    if (!(await this.setupNeeded())) {
      await tokens.invalidate("setup", null, this.nowIso());
      return null;
    }
    const now = this.now();
    if (!opts.rotate && (await tokens.hasLive("setup", now.toISOString()))) return null;
    await tokens.invalidate("setup", null, now.toISOString());
    const provided = !!this.deps.setupToken;
    if (!provided && this.deps.generateSetupCodes === false) return null; // production: never invent a code for the log
    const code = this.deps.setupToken ?? newSetupCode();
    const expiresAt = new Date(now.getTime() + this.config.setupCodeTtlMs).toISOString();
    await tokens.create({ tokenHash: sha256Hex(normalizeSetupCode(code)), purpose: "setup", userId: null, createdAt: now.toISOString(), expiresAt });
    await this.deps.audit.record("system", "auth.setup_code_issued", "setup", { expiresAt, source: provided ? "OWNER_SETUP_TOKEN" : "generated" });
    return { code, expiresAt, provided };
  }

  private async liveSetupHash(code: string): Promise<string> {
    const hash = sha256Hex(normalizeSetupCode(code));
    const ok = (await this.setupNeeded()) && (await this.requireTokens().peek(hash, "setup", this.nowIso()));
    if (!ok) throw new AuthError("invalid_setup_code", "That setup code is not valid or has expired.", 400);
    return hash;
  }

  /**
   * Step 1: check the setup code and start two-step verification. The new secret is returned
   * to the browser sealed (encrypted and bound to this setup code), so the server keeps no
   * half-finished state and the secret cannot be swapped.
   */
  async beginOwnerSetup(code: string): Promise<{ secret: string; otpauthUri: string; pending: string; mfaRequired: boolean }> {
    const hash = await this.liveSetupHash(code);
    if (!this.deps.mfaKey) return { secret: "", otpauthUri: "", pending: "", mfaRequired: false };
    const secret = newTotpSecret();
    return { secret: base32Encode(secret), otpauthUri: otpauthUri(secret, "Owner"), pending: seal(this.deps.mfaKey, secret, `setup:${hash}`), mfaRequired: true };
  }

  /** Step 2: create the owner with two-step verification on, then sign them in. */
  async completeOwnerSetup(input: {
    code: string; email: string; displayName: string; password: string; pending?: string | undefined; totp?: string | undefined;
    ip?: string | null; userAgent?: string | null;
  }): Promise<LoginResult & { ok: true }> {
    const hash = await this.liveSetupHash(input.code);
    if (this.deps.ownerEmail && this.deps.ownerEmail.trim().toLowerCase() !== input.email.trim().toLowerCase()) {
      throw new AuthError("owner_email_mismatch", "Use the email address set as OWNER_EMAIL on the server.", 400);
    }
    this.assertPolicy(input.password, input.email);
    let secret: Buffer | null = null;
    if (this.deps.mfaKey) {
      try { secret = open(this.deps.mfaKey, input.pending ?? "", `setup:${hash}`); }
      catch { throw new AuthError("invalid_setup_state", "Setup expired in this browser. Start again with the same code.", 400); }
      if (!input.totp || verifyTotp(secret, input.totp.trim(), this.now(), null) == null) {
        throw new AuthError("invalid_code", "That 6-digit code is not valid. Check the time on your phone and try again.", 400);
      }
    }
    if (await this.deps.users.findByEmail(input.email)) throw new AuthError("email_taken", "A user with that email already exists.", 409);
    // Consume last, after every check passed: a typo does not burn the code; a race has one winner.
    if (!(await this.requireTokens().consume(hash, "setup", this.nowIso())) || !(await this.setupNeeded())) {
      throw new AuthError("invalid_setup_code", "That setup code is not valid or has expired.", 400);
    }
    const id = randomUUID();
    const user = await this.deps.users.create({
      id, email: input.email, displayName: input.displayName, role: "owner",
      passwordHash: await hashPassword(input.password, this.config.scrypt), passwordChangedAt: this.nowIso(),
    });
    if (secret && this.deps.mfaKey) {
      await this.deps.users.update(id, {
        mfaSecretEnc: seal(this.deps.mfaKey, secret, `mfa:${id}`), mfaEnabled: true,
        mfaLastStep: verifyTotp(secret, input.totp!.trim(), this.now(), null),
      });
    }
    await this.requireTokens().invalidate("setup", null, this.nowIso());
    await this.deps.audit.record("setup", "user.owner_bootstrapped", user.id, { email: user.email, via: "setup_code", mfa: !!secret, ip: input.ip ?? null });
    this.notify((n) => n.ownerSetupCompleted(user));
    return this.startSession((await this.deps.users.findById(id))!, input.ip, input.userAgent);
  }

  private async startSession(user: UserRecord, ip?: string | null, userAgent?: string | null): Promise<LoginResult & { ok: true }> {
    const now = this.now();
    const sessionToken = newToken();
    const session: SessionRecord = {
      idHash: sha256Hex(sessionToken), userId: user.id, createdAt: now.toISOString(), lastSeenAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.config.absoluteTimeoutMs).toISOString(), reauthenticatedAt: now.toISOString(),
      revokedAt: null, ip: ip ?? null, userAgent: userAgent?.slice(0, 300) ?? null,
    };
    await this.deps.sessions.create(session);
    await this.deps.audit.record(user.id, "auth.login", user.id, { ip: ip ?? null, mfa: user.mfaEnabled });
    return { ok: true, sessionToken, session, user: toPublicUser(user) };
  }

  /** Bootstrap: create the first owner (CLI only). Refuses if an active owner exists unless forced. */
  async bootstrapOwner(input: { email: string; displayName: string; password: string }): Promise<PublicUser> {
    if ((await this.deps.users.countActiveOwners()) > 0) throw new AuthError("owner_exists", "An owner already exists; add users from the dashboard.", 409);
    this.assertPolicy(input.password, input.email);
    const user = await this.deps.users.create({
      email: input.email, displayName: input.displayName, role: "owner",
      passwordHash: await hashPassword(input.password, this.config.scrypt), passwordChangedAt: this.nowIso(),
    });
    await this.deps.audit.record("cli", "user.owner_bootstrapped", user.id, { email: user.email });
    return toPublicUser(user);
  }
}
