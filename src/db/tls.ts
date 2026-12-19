import { readFileSync } from "node:fs";
import net from "node:net";
import tls, { type ConnectionOptions, type PeerCertificate } from "node:tls";

/**
 * Encrypted, verified connections to a remote PostgreSQL server (used by the restore command, which runs from
 * the owner's computer over the internet). The rule: a connection to anything but this computer is TLS with a
 * verified certificate, or it is refused. There is no silent fallback to an unencrypted or unverified connection.
 *
 * Settings (environment):
 * - DATABASE_SSL=true: TLS, certificate verified against the system's trusted authorities, hostname checked.
 * - DATABASE_SSL_CA=<file.pem>: verify against this certificate instead (for a server with its own or a
 *   self-signed certificate, such as a database proxy). Use `npm run db:tls-info` to save it.
 * - DATABASE_SSL_FINGERPRINT=<sha-256>: also pin the server certificate's SHA-256 fingerprint. It replaces the
 *   hostname check, for servers whose certificate names another host (e.g. "localhost").
 */
export class TlsConfigError extends Error {
  constructor(message: string) { super(message); this.name = "TlsConfigError"; }
}

export interface DbTlsPlan {
  /** The connection string with every TLS-related parameter removed: TLS is configured only by `ssl`. */
  url: string;
  ssl: false | ConnectionOptions;
  /** One line for the console. Never contains the password. */
  description: string;
  host: string;
}

/** Connection-string parameters that could change TLS behaviour in node-postgres. Removed, never obeyed. */
const TLS_PARAMS = ["ssl", "sslmode", "sslrootcert", "sslcert", "sslkey", "sslpassword", "sslnegotiation", "uselibpqcompat"];
const UNENCRYPTED_MODES = new Set(["disable", "allow", "prefer"]);

export const isLocalHost = (host: string) => ["localhost", "127.0.0.1", "::1", "[::1]", ""].includes(host.toLowerCase()) || host.startsWith("/");

export const normalizeFingerprint = (fp: string) => fp.replace(/[:\s]/g, "").toLowerCase();

export function planDatabaseTls(rawUrl: string, env: NodeJS.ProcessEnv, opts: { requireTlsForRemote: boolean }): DbTlsPlan {
  let u: URL;
  try { u = new URL(rawUrl); } catch { throw new TlsConfigError("DATABASE_URL is not a valid postgres:// address."); }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") throw new TlsConfigError("DATABASE_URL must start with postgres:// or postgresql://.");
  const host = decodeURIComponent(u.searchParams.get("host") ?? u.hostname);
  const mode = u.searchParams.get("sslmode")?.toLowerCase() ?? null;
  for (const p of TLS_PARAMS) u.searchParams.delete(p);
  const local = isLocalHost(host);
  const caFile = env.DATABASE_SSL_CA?.trim() || null;
  const fpRaw = env.DATABASE_SSL_FINGERPRINT?.trim() || null;
  const wantTls = env.DATABASE_SSL === "true" || !!caFile || !!fpRaw || (mode !== null && !UNENCRYPTED_MODES.has(mode));

  if (!local && opts.requireTlsForRemote && mode !== null && UNENCRYPTED_MODES.has(mode)) {
    throw new TlsConfigError(`Refusing sslmode=${mode} for ${host}: a connection to another computer must be encrypted. Remove sslmode from DATABASE_URL and set DATABASE_SSL_CA (see docs/disaster-recovery.md).`);
  }
  if (!wantTls) {
    if (!local && opts.requireTlsForRemote) {
      throw new TlsConfigError(
        `Refusing to connect to ${host} without encryption. Set DATABASE_SSL=true (certificate from a public authority), ` +
        "or DATABASE_SSL_CA and DATABASE_SSL_FINGERPRINT (run npm run db:tls-info first). See docs/disaster-recovery.md.",
      );
    }
    return { url: u.toString(), ssl: false, host, description: `${host}: not encrypted (this computer only)` };
  }

  let ca: Buffer | undefined;
  if (caFile) {
    try { ca = readFileSync(caFile); } catch { throw new TlsConfigError(`DATABASE_SSL_CA: cannot read ${caFile}.`); }
    if (!ca.toString("utf8").includes("-----BEGIN CERTIFICATE-----")) throw new TlsConfigError(`DATABASE_SSL_CA: ${caFile} is not a PEM certificate.`);
  }
  let fp: string | null = null;
  if (fpRaw) {
    fp = normalizeFingerprint(fpRaw);
    if (!/^[0-9a-f]{64}$/.test(fp)) throw new TlsConfigError("DATABASE_SSL_FINGERPRINT must be a SHA-256 fingerprint (64 hexadecimal characters, colons allowed).");
  }
  const ssl: ConnectionOptions = {
    rejectUnauthorized: true, // never accept a certificate that does not verify
    ...(ca ? { ca } : {}),
    // Runs only after the chain verified. With a pinned fingerprint the exact certificate must match; otherwise
    // the usual hostname check applies.
    checkServerIdentity: (name: string, cert: PeerCertificate) => {
      if (fp) {
        return normalizeFingerprint(cert.fingerprint256 ?? "") === fp
          ? undefined
          : new Error("The server's certificate does not match DATABASE_SSL_FINGERPRINT. Do not continue: this may not be your database.");
      }
      return tls.checkServerIdentity(name, cert);
    },
  };
  const verified = ca ? `the certificate in ${caFile}` : "the system's trusted authorities";
  return { url: u.toString(), ssl, host, description: `${host}: encrypted (TLS), certificate verified against ${verified}, ${fp ? "fingerprint pinned" : "hostname checked"}` };
}

export interface ServerCertificate {
  subject: string;
  issuer: string;
  selfSigned: boolean;
  validFrom: string;
  validTo: string;
  fingerprint256: string;
  pem: string;
}

/**
 * Ask a PostgreSQL server for its TLS certificate, without logging in: only PostgreSQL's SSLRequest is sent,
 * never a user name or password. Used to save the certificate for DATABASE_SSL_CA and show its fingerprint.
 */
export function fetchServerCertificate(host: string, port: number, timeoutMs = 10_000): Promise<ServerCertificate> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const fail = (e: Error) => { socket.destroy(); reject(e); };
    socket.setTimeout(timeoutMs, () => fail(new Error(`No answer from ${host}:${port}.`)));
    socket.once("error", fail);
    socket.once("connect", () => {
      const req = Buffer.alloc(8);
      req.writeInt32BE(8, 0);
      req.writeInt32BE(80877103, 4); // SSLRequest
      socket.write(req);
    });
    socket.once("data", (b) => {
      if (b[0] !== 0x53) return fail(new Error(`${host}:${port} does not offer TLS.`)); // 'S'
      // Verification is deliberately off here: this only reads the certificate so the owner can check it.
      const t = tls.connect({ socket, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false });
      t.once("error", fail);
      t.once("secureConnect", () => {
        const c = t.getPeerCertificate(true);
        const pem = `-----BEGIN CERTIFICATE-----\n${c.raw.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;
        const name = (x: Record<string, unknown> | undefined) => Object.entries(x ?? {}).map(([k, v]) => `${k}=${String(v)}`).join(", ");
        resolve({
          subject: name(c.subject as never), issuer: name(c.issuer as never),
          selfSigned: name(c.subject as never) === name(c.issuer as never),
          validFrom: c.valid_from, validTo: c.valid_to, fingerprint256: c.fingerprint256, pem,
        });
        t.end();
      });
    });
  });
}
