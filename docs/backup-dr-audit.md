# Backup and disaster recovery audit (December 2026)

Scope: the encrypted backup (`src/ops/backup.ts`), the restore command, and what a full recovery needs. Every test ran on isolated databases: in-memory PGlite, plus two empty PostgreSQL 16 databases on a local test server. Production data was never read, changed or restored.

The owner's step-by-step guide is `docs/disaster-recovery.md`. The tests are in `tests/backup-recovery.test.ts`.

## What was tested

| # | Test | Result |
|---|---|---|
| 1–2 | Simulated business (owner with two-step verification and recovery codes, manager, analyst, AI agent, orders, stock and movements, approvals approved and rejected, emergency stop and resume, AI runs, marketplace account, scheduled job history). Backed up and restored into a separate empty database. Every row of every table compared. | Pass. All 19 backed-up tables identical row for row |
| 1–2 | The table list is taken from the database catalogue, not from the backup's own list. A deliberate break (one table removed from the backup) was caught. | Pass |
| 1–2 | Same drill across two real PostgreSQL 16 databases | Pass |
| 1–2 | Restored system works: owner signs in with the same password and authenticator; old sessions are refused; roles still apply; new rows and scheduled jobs work (sequences reset) | Pass |
| 1–2 | Audit log hash chain verifies after restore | Pass |
| 1–2 | Restore with a different `MFA_ENCRYPTION_KEY`: two-step sign-in refused | Pass, with a finding (F1): the refusal is a server error (500), not a clear message |
| 3 | 17 kinds of damage: wrong passphrase, passphrase one character off, bit flips in header, salt, iv, tag and data, truncations, an extra byte, two files spliced together, empty, random bytes, a PDF. Each refused by decrypt, restore and the verify check | Pass. Target database unchanged in every case |
| 3 | Valid encryption but wrong schema version, or a row that breaks a foreign key | Pass. Rolled back, nothing changed |
| 3 | Crafted file with extra table names, odd column names and SQL-looking values | Pass. Table and column names never come from the file; values are inert |
| 4 | No readable data in the file; fresh salt and iv each time; no TOTP secret, password, recovery code or server key inside; tokens stored only as hashes | Pass |
| 7 | `npm run backup:verify`: restores into a temporary in-memory database, reports each check, never prints the passphrase, refuses to run if `DATABASE_URL` is set | Pass |

Full suite (`npm run check`): see the pull request.

## Encryption

- **Cipher:** AES-256-GCM (authenticated). The file header is bound in as associated data, so it cannot be swapped.
- **Key:** derived from `BACKUP_PASSPHRASE` with scrypt (N = 2^15, r = 8, p = 1) and a random 16-byte salt per file. 12-byte random iv per file.
- **Contents:** gzip-compressed JSON of the 19 business tables, read in one consistent read-only snapshot.
- **Passphrase rule:** at least 20 characters with at least 10 different ones.
- **Inside a backup (only after decryption):** email addresses, scrypt password hashes, the authenticator secrets encrypted with `MFA_ENCRYPTION_KEY`, hashes of API tokens, and all business data.
- **Never inside a backup:** passwords, authenticator secrets in readable form, recovery codes, sessions, one-time sign-in and reset links, rate-limit counters, webhook ids, and any server variable or API key.
- **Outside the file:** the nightly email body shows only the file name, its size and the total record count.

## Findings

| ID | Finding | Impact | Recommended fix |
|---|---|---|---|
| F1 | If `MFA_ENCRYPTION_KEY` differs from the one used when the authenticator was set up, sign-in fails with a server error (500) instead of a clear refusal | Confusing during a recovery; looks like an outage | Catch the decryption failure, refuse with a clear message, record it in the audit log; add a start-up self-check that tells the owner the key does not match the stored secrets |
| F2 | No break-glass way to clear two-step verification if the MFA key is lost | Owner lockout after a restore with the wrong key | An audited command, run only with database access, that clears two-step verification for one named owner and emails all owners |
| F3 | The restore command cannot use an encrypted connection to Railway's public database address (`DATABASE_SSL=true` insists on a fully verified certificate, which Railway's database proxy is not expected to present; not tested against Railway) | Data crosses the internet unencrypted during a restore from a laptop | Support `sslmode=require` or Railway's CA, or document a Railway shell restore |
| F4 | A scheduled job interrupted by a restart stays "running" and is not retried that day | A missed nightly backup or daily summary after an unlucky deploy | Mark stale "running" rows as failed after a timeout and allow a retry |
| F5 | The daily summary job is recorded as "succeeded" even when its email fails (detail "Email failed.") | Failures are easy to miss on the Activity page | Record the job as failed when the email fails, as the backup job already does |
| F6 | Backups exist only as email attachments | Losing the mailbox loses the history; attachments over 40 MB will be refused by Resend as data grows | Save copies to a second place monthly; later, optional object storage with a size alert |
| F7 | (Improved in a follow-up PR: every backup now records its code commit and schema.) A restore requires exactly the same migrations as the backup | An old backup needs the matching code version first | Documented in the guide; later, let restore migrate forward automatically |
| F8 | scrypt cost N = 2^15 | Adequate with a long passphrase; a higher cost slows guessing further | Raise to 2^17 in a new file format version, keeping old files readable |

No backed-up table was missing, no restore left partial data, and no tampered file was accepted.
