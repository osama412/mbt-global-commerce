import { writeFileSync } from "node:fs";
import { fetchServerCertificate } from "../db/tls.js";

// Usage: npm run db:tls-info -- --host <host> --port <port> [--out railway-db.pem]
// Shows a PostgreSQL server's TLS certificate and saves it for DATABASE_SSL_CA. Sends no user name or password.
const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const host = arg("--host"), port = Number(arg("--port") ?? 5432), out = arg("--out");
if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("Usage: npm run db:tls-info -- --host <host> --port <port> [--out railway-db.pem]");
  process.exit(2);
}
try {
  const c = await fetchServerCertificate(host, port);
  console.log(`Server:       ${host}:${port}`);
  console.log(`Subject:      ${c.subject}`);
  console.log(`Issuer:       ${c.issuer}${c.selfSigned ? " (self-signed)" : ""}`);
  console.log(`Valid:        ${c.validFrom} to ${c.validTo}`);
  console.log(`SHA-256:      ${c.fingerprint256}`);
  if (out) { writeFileSync(out, c.pem); console.log(`Saved to:     ${out}`); }
  console.log("\nCheck the SHA-256 line twice, from two different networks (for example home Wi-Fi and your phone's hotspot).");
  console.log("If both match, set DATABASE_SSL_CA to the saved file and DATABASE_SSL_FINGERPRINT to that SHA-256 value.");
} catch (err) {
  console.error(err instanceof Error ? err.message : "Could not read the certificate.");
  process.exitCode = 1;
}
