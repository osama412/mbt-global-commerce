import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { postgresDb } from "../src/db/sql.js";
import { TlsConfigError, fetchServerCertificate, normalizeFingerprint, planDatabaseTls } from "../src/db/tls.js";

/**
 * F3: restoring into a remote database uses TLS with a verified certificate, or nothing at all.
 * The rules are tested without a network; the real connections run against an isolated local PostgreSQL with TLS
 * (TEST_TLS_DATABASE_URL, using host "localhost", and TEST_TLS_CA, that server's certificate). Never production.
 */
const REMOTE = "postgres://u:secret-pw@db.example.invalid:5432/railway";
const dir = mkdtempSync(join(tmpdir(), "mbt-tls-"));
const pemFile = join(dir, "server.pem");
writeFileSync(pemFile, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
const FP = "5F:63:9D:A7:FA:96:23:01:AA:18:79:A9:F6:17:1B:E5:1D:67:D6:5C:8E:06:90:3E:37:4F:C4:D3:A4:FC:AE:59";

describe("F3: TLS rules for the restore connection (no network)", () => {
  const plan = (url: string, env: NodeJS.ProcessEnv = {}) => planDatabaseTls(url, env, { requireTlsForRemote: true });

  it("refuses a remote database without TLS settings, and names what to set", () => {
    expect(() => plan(REMOTE)).toThrow(TlsConfigError);
    expect(() => plan(REMOTE)).toThrow(/Refusing to connect to db\.example\.invalid without encryption\. Set DATABASE_SSL=true .* DATABASE_SSL_CA and DATABASE_SSL_FINGERPRINT/);
  });

  it("refuses sslmode=disable, allow and prefer for a remote database", () => {
    for (const m of ["disable", "allow", "prefer"]) expect(() => plan(`${REMOTE}?sslmode=${m}`, { DATABASE_SSL_CA: pemFile })).toThrow(new RegExp(`Refusing sslmode=${m}`));
  });

  it("removes every TLS parameter from the connection string, so it cannot weaken verification", () => {
    const p = plan(`${REMOTE}?sslmode=no-verify&sslrootcert=/tmp/x&ssl=0&application_name=restore`, { DATABASE_SSL_CA: pemFile });
    expect(p.url).toBe("postgres://u:secret-pw@db.example.invalid:5432/railway?application_name=restore");
    expect(p.ssl).toMatchObject({ rejectUnauthorized: true });
    // "no-verify" asked for TLS, which is honoured, but always verified.
    expect(plan(`${REMOTE}?sslmode=no-verify`).ssl).toMatchObject({ rejectUnauthorized: true });
  });

  it("always verifies: system authorities, or a given certificate, with the hostname checked or the fingerprint pinned", () => {
    expect(plan(REMOTE, { DATABASE_SSL: "true" })).toMatchObject({ ssl: { rejectUnauthorized: true }, description: expect.stringMatching(/system's trusted authorities, hostname checked/) });
    const p = plan(REMOTE, { DATABASE_SSL_CA: pemFile, DATABASE_SSL_FINGERPRINT: FP });
    expect(p.description).toBe(`db.example.invalid: encrypted (TLS), certificate verified against the certificate in ${pemFile}, fingerprint pinned`);
    expect(p.description).not.toContain("secret-pw");
    expect((p.ssl as { ca: Buffer }).ca.toString()).toContain("BEGIN CERTIFICATE");
  });

  it("rejects unusable settings instead of ignoring them", () => {
    expect(() => plan(REMOTE, { DATABASE_SSL_CA: join(dir, "missing.pem") })).toThrow(/cannot read/);
    const notPem = join(dir, "x.txt"); writeFileSync(notPem, "hello");
    expect(() => plan(REMOTE, { DATABASE_SSL_CA: notPem })).toThrow(/not a PEM certificate/);
    expect(() => plan(REMOTE, { DATABASE_SSL_FINGERPRINT: "abc" })).toThrow(/SHA-256 fingerprint/);
    expect(() => plan("mysql://x@y/z")).toThrow(/postgres:\/\//);
  });

  it("allows an unencrypted connection only to this computer", () => {
    for (const h of ["localhost", "127.0.0.1", "[::1]"]) expect(plan(`postgres://u:p@${h}:5432/db`).ssl).toBe(false);
    expect(() => plan("postgres://u:p@localhost.attacker.example:5432/db")).toThrow(/without encryption/);
  });

  it("normalizes fingerprints written with or without colons", () => {
    expect(normalizeFingerprint(FP)).toBe(normalizeFingerprint(FP.replace(/:/g, "").toLowerCase()));
  });

  it("the restore command refuses a remote database without TLS before connecting, and never prints the password", () => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli/restore-backup.ts", "--file", "x.mbtbak", "--yes-replace-all-data"], {
      env: { PATH: process.env.PATH, DATABASE_URL: REMOTE, BACKUP_PASSPHRASE: "x".repeat(25) }, encoding: "utf8", timeout: 60_000,
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/Refusing to connect to db\.example\.invalid without encryption/);
    expect(r.stdout + r.stderr).not.toContain("secret-pw");
  });
});

const URL_ = process.env.TEST_TLS_DATABASE_URL;
const CA = process.env.TEST_TLS_CA;
describe.runIf(URL_ && CA)("F3: real TLS connections (isolated local PostgreSQL)", () => {
  const u = new URL(URL_ ?? "postgres://x@localhost/x");
  const expectedFp = () => normalizeFingerprint(new X509Certificate(readFileSync(CA!)).fingerprint256);
  const encrypted = async (url: string, env: NodeJS.ProcessEnv) => {
    const p = planDatabaseTls(url, env, { requireTlsForRemote: true });
    const db = postgresDb(p.url, { max: 1, ssl: p.ssl });
    try { return (await db.query<{ ssl: boolean }>("SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()"))[0]!.ssl; }
    finally { await db.close(); }
  };
  const via127 = () => { const x = new URL(URL_!); x.hostname = "127.0.0.1"; return x.toString(); };

  it("reads the server certificate without logging in, and its fingerprint matches", async () => {
    const c = await fetchServerCertificate(u.hostname, Number(u.port || 5432));
    expect(normalizeFingerprint(c.fingerprint256)).toBe(expectedFp());
    expect(c.pem).toContain("BEGIN CERTIFICATE");
  });

  it("connects encrypted with the right certificate (hostname checked, or fingerprint pinned)", async () => {
    expect(await encrypted(URL_!, { DATABASE_SSL_CA: CA })).toBe(true);
    expect(await encrypted(via127(), { DATABASE_SSL_CA: CA, DATABASE_SSL_FINGERPRINT: expectedFp() })).toBe(true);
  });

  it("refuses a certificate that does not verify, a hostname that does not match, and a wrong fingerprint", async () => {
    // With Node's default certificate store (as on the owner's computer) a self-signed certificate is refused.
    // Run in a child process: this container starts Node with --use-openssl-ca, which trusts the test server's
    // certificate through the operating system's store.
    const probe = spawnSync(process.execPath, ["--import", "tsx", "tests/tls-probe.ts", URL_!, JSON.stringify({ DATABASE_SSL: "true" })], {
      env: { PATH: process.env.PATH, NODE_OPTIONS: "" }, encoding: "utf8", timeout: 60_000,
    });
    expect(JSON.parse(probe.stdout)).toEqual({ connected: false, error: expect.stringMatching(/self[- ]signed|unable to verify/i) });
    await expect(encrypted(via127(), { DATABASE_SSL_CA: CA })).rejects.toThrow(/Hostname|IP|altnames|does not match/i);
    await expect(encrypted(URL_!, { DATABASE_SSL_CA: CA, DATABASE_SSL_FINGERPRINT: "00".repeat(32) })).rejects.toThrow(/does not match DATABASE_SSL_FINGERPRINT/);
    await expect(encrypted(URL_!, { DATABASE_SSL_CA: "/etc/ssl/certs/ca-certificates.crt" })).rejects.toThrow(/self[- ]signed|unable to verify|certificate/i);
  });

  it("the restore command connects encrypted and says so (and stops here: this test database is not migrated)", () => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/cli/restore-backup.ts", "--file", "x.mbtbak", "--yes-replace-all-data"], {
      env: { PATH: process.env.PATH, DATABASE_URL: via127(), DATABASE_SSL_CA: CA, DATABASE_SSL_FINGERPRINT: expectedFp(), BACKUP_PASSPHRASE: "x".repeat(25) },
      encoding: "utf8", timeout: 60_000,
    });
    expect(r.stdout).toMatch(/Database: 127\.0\.0\.1: encrypted \(TLS\), certificate verified against the certificate in .*, fingerprint pinned/);
    expect(r.stdout).toMatch(/Connection: encrypted \(TLSv1\.[23]\)\./);
    expect(r.stderr).toMatch(/Restore failed, nothing was changed: Run migrations first/);
    expect(r.stdout + r.stderr).not.toContain("localsim");
  });

  it("a connection string asking for no verification is still verified", async () => {
    await expect(encrypted(`${URL_}?sslmode=no-verify`, { DATABASE_SSL_CA: CA, DATABASE_SSL_FINGERPRINT: "00".repeat(32) })).rejects.toThrow(/does not match/);
  });
});

process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
