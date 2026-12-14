import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";

const scrypt = (pw: string, salt: Buffer, len: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(pw, salt, len, opts, (err, key) => (err ? reject(err) : resolve(key))));

/** scrypt cost. N = 2^15, r = 8 (about 32 MiB and ~100 ms per hash): OWASP's recommended minimum. */
export const DEFAULT_SCRYPT = { N: 2 ** 15, r: 8, p: 1 };
const KEY_LEN = 32;

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 256;

/** Hash format: scrypt$N$r$p$salt$hash (base64url), so parameters can be raised later. */
export async function hashPassword(password: string, params = DEFAULT_SCRYPT): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password.normalize("NFKC"), salt, KEY_LEN, { ...params, maxmem: 256 * params.N * params.r });
  return ["scrypt", params.N, params.r, params.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [N, r, p] = parts.slice(1, 4).map(Number) as [number, number, number];
  if (![N, r, p].every((n) => Number.isInteger(n) && n > 0) || N > 2 ** 20) return false;
  const salt = Buffer.from(parts[4]!, "base64url");
  const expected = Buffer.from(parts[5]!, "base64url");
  const key = await scrypt(password.normalize("NFKC"), salt, expected.length, { N, r, p, maxmem: 256 * N * r });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/** True when a stored hash uses weaker parameters than the current default. */
export function needsRehash(stored: string, params = DEFAULT_SCRYPT): boolean {
  const [, N, r] = stored.split("$");
  return Number(N) < params.N || Number(r) < params.r;
}

const COMMON = new Set([
  "password1234", "123456789012", "qwertyuiop12", "letmein12345", "welcome12345", "administrator", "passw0rd1234",
  "iloveyou1234", "changeme1234", "mbtglobalcommerce", "mbt-global-commerce",
]);

/** Length-based policy (NIST SP 800-63B): 12-256 chars, not a known-common password, not the email. */
export function passwordProblems(password: string, email?: string | null): string[] {
  const problems: string[] = [];
  const len = [...password].length;
  if (len < PASSWORD_MIN) problems.push(`Use at least ${PASSWORD_MIN} characters`);
  if (len > PASSWORD_MAX) problems.push(`Use at most ${PASSWORD_MAX} characters`);
  const lower = password.toLowerCase();
  if (COMMON.has(lower)) problems.push("This password is too common");
  const local = email?.split("@")[0]?.toLowerCase();
  if (local && local.length >= 4 && lower.includes(local)) problems.push("Do not include your email name in the password");
  if (/^(.)\1+$/.test(password)) problems.push("Do not repeat a single character");
  return problems;
}

/** A random password for invitations and resets (shown once, must be changed). */
export function generatePassword(): string {
  return randomBytes(18).toString("base64url");
}
