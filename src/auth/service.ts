import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import type { AuditLog } from "../core/audit.js";
import { ROLES, type Principal, type Role } from "../core/rbac.js";
import type { ApiTokenRepository, OneTimeTokenRepository, SessionRecord, SessionRepository, UserRecord, UserRepository } from "../db/repositories.js";
import { DEFAULT_SCRYPT, generatePassword, hashPassword, needsRehash, passwordProblems, verifyPassword } from "./passwords.js";
import { open, seal } from "./secretbox.js";
import type { SignInRefusal } from "./diagnostics.js";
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
};

/** Security emails the auth service triggers. Implemented by the Notifier; all best-effort. */
export interface AuthNotifications {
  accountLocked(user: UserRecord): Promise<unknown>;
  passwordChanged(user: UserRecord): Promise<unknown>;
  passwordResetLink(user: { email: string; displayName: string }, token: string, minutes: number): Promise<unknown>;
  ownerSetupCompleted(user: UserRecord): Promise<unknown>;
}

/** Unambiguous characters for codes a person may copy by hand (no 0/O, 1/I/L). */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
/** 25 characters from a 31-symbol alphabet: about 124 bits. Shown as five groups of five. */
export function newSetupCode(): string {
  const chars = Array.from({ length: 25 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]!);
  return [0, 5, 10, 15, 20].map((i) => chars.slice(i, i + 5).join("")).join("-");
}
export const normalizeSetupCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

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

export class AuthError extends Error {
  constructor(public readonly code: string, message: string, public readonly status: 400 | 401 | 403 | 404 | 409 = 400) {
    super(message);
    this.name = "AuthError";
  }
}

export type LoginResult =
  | { ok: true; sessionToken: string; session: SessionRecord; user: PublicUser }
  | { ok: false; reason: "invalid_credentials" | "mfa_required" | "invalid_code" | "code_reused" };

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

  async login(input: { email: string; password: string; totp?: string | undefined; ip?: string | null; userAgent?: string | null }): Promise<LoginResult> {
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
    if (user.mfaEnabled) {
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
    return this.startSession(updated, input.ip, input.userAgent);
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
    try { void fn(this.deps.notify).catch(() => undefined); } catch { /* ignore */ }
  }

  private async checkTotp(user: UserRecord, code: string): Promise<boolean> {
    return (await this.checkTotpDetailed(user, code)) === "ok";
  }

  private async checkTotpDetailed(user: UserRecord, code: string): Promise<"ok" | "reused" | "invalid"> {
    if (!user.mfaSecretEnc || !this.deps.mfaKey) return "invalid";
    const secret = open(this.deps.mfaKey, user.mfaSecretEnc, `mfa:${user.id}`);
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
   * True when this person must turn on two-step verification before doing anything else.
   * Enforced only when MFA is available on the server (production refuses to start without it).
   */
  mfaEnrolmentRequired(user: UserRecord): boolean {
    return this.mfaAvailable && !user.isServiceAccount && !user.mfaEnabled && this.config.mfaRequiredRoles.includes(user.role);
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
    const ok = (await verifyPassword(password, user.passwordHash ?? "")) && (!user.mfaEnabled || (!!code && (await this.checkTotp(user, code))));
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
  }

  async disableMfa(ctx: SessionContext, targetUserId = ctx.user.id): Promise<void> {
    const target = targetUserId === ctx.user.id ? ctx.user : await this.deps.users.findById(targetUserId);
    if (!target) throw new AuthError("not_found", "User not found.", 404);
    // Required roles may reset (owner-assisted recovery, then re-enrol at next sign-in) but not opt out themselves.
    if (targetUserId === ctx.user.id && this.mfaAvailable && this.config.mfaRequiredRoles.includes(target.role)) {
      throw new AuthError("mfa_required", "Two-step verification is required for your role and cannot be turned off.", 409);
    }
    await this.deps.users.update(targetUserId, { mfaEnabled: false, mfaSecretEnc: null, mfaLastStep: null });
    await this.deps.audit.record(ctx.user.id, "auth.mfa_disabled", targetUserId);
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
      if (!(await this.checkTotp(user, input.totp))) {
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
