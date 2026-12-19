import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error("Invalid base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

/** RFC 4226 HOTP. */
export function hotp(secret: Buffer, counter: number, digits = 6, algo: "sha1" | "sha256" | "sha512" = "sha1"): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(algo, secret).update(msg).digest();
  const offset = h[h.length - 1]! & 0x0f;
  const bin = ((h[offset]! & 0x7f) << 24) | (h[offset + 1]! << 16) | (h[offset + 2]! << 8) | h[offset + 3]!;
  return String(bin % 10 ** digits).padStart(digits, "0");
}

export const TOTP_STEP_SECONDS = 30;
export const timeStep = (at: Date) => Math.floor(at.getTime() / 1000 / TOTP_STEP_SECONDS);

/** RFC 6238 TOTP at a given time. */
export function totp(secret: Buffer, at: Date, digits = 6, algo: "sha1" | "sha256" | "sha512" = "sha1"): string {
  return hotp(secret, timeStep(at), digits, algo);
}

/**
 * Verify a 6-digit code allowing one step of clock drift either way. Returns the
 * matched time step (store it and pass it as `afterStep` next time, so a code
 * cannot be replayed), or null.
 */
export function verifyTotp(secret: Buffer, code: string, at: Date, afterStep: number | null = null): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = timeStep(at);
  let matched: number | null = null;
  for (const step of [now - 1, now, now + 1]) {
    const ok = timingSafeEqual(Buffer.from(hotp(secret, step)), Buffer.from(code));
    if (ok && (afterStep == null || step > afterStep)) matched = step;
  }
  return matched;
}

/**
 * Like verifyTotp, but tells a reused code (valid for this secret, but at or before the last accepted
 * step) apart from a wrong one. Only call it after the password has been checked.
 */
export function checkTotpCode(secret: Buffer, code: string, at: Date, afterStep: number | null): { status: "ok"; step: number } | { status: "reused" | "invalid" } {
  const step = verifyTotp(secret, code, at, afterStep);
  if (step != null) return { status: "ok", step };
  if (afterStep != null && verifyTotp(secret, code, at, null) != null) return { status: "reused" };
  return { status: "invalid" };
}

export function newTotpSecret(): Buffer {
  return randomBytes(20);
}

export function otpauthUri(secret: Buffer, account: string, issuer = "MBT Global Commerce"): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${base32Encode(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=${TOTP_STEP_SECONDS}`;
}
