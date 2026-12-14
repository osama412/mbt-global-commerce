import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

/**
 * AES-256-GCM for small secrets at rest (TOTP seeds). The key comes from the
 * environment or a secrets manager (MFA_ENCRYPTION_KEY: 32 bytes, hex or base64),
 * never from the database. Format: v1.iv.tag.ciphertext (base64url).
 */
export function parseKey(raw: string | undefined): Buffer | null {
  if (!raw) return null;
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, "hex");
  if (/^[A-Za-z0-9+/]{43}=$/.test(raw)) return Buffer.from(raw, "base64");
  // A long passphrase (e.g. two iPhone strong passwords joined) works too: stretched with scrypt.
  // Changing the passphrase later makes existing two-step secrets unreadable, like changing the key.
  if (raw.length >= 40 && new Set(raw).size >= 12) return scryptSync(raw.normalize("NFC"), "mbt-mfa-key-v1", 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  throw new Error("MFA_ENCRYPTION_KEY must be 64 hex characters, or a random passphrase of at least 40 characters");
}

export function seal(key: Buffer, plaintext: Buffer, aad = "mbt"): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

export function open(key: Buffer, sealed: string, aad = "mbt"): Buffer {
  const [v, iv, tag, ct] = sealed.split(".");
  if (v !== "v1" || !iv || !tag || ct === undefined) throw new Error("Unrecognised sealed value");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]);
}
