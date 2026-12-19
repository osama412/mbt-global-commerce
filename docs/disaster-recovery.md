# Disaster recovery

This guide is for the owner. It covers three things:

1. What you must keep safe, outside Railway, so the business can be rebuilt.
2. How to check a real backup on your own computer, without sharing it with anyone.
3. How to rebuild everything if Railway or the database is lost for good.

Read it once now and fill in the checklist in section 1. A recovery is far easier to do calmly from a list than from memory.

## 1. What you must keep outside Railway

If Railway disappears, everything stored only in Railway disappears with it. That includes its variables. Keep each item below in your Passwords app (or another password manager with two-step verification), and keep the backups in at least two places.

### Secrets the system cannot be rebuilt without

| Item | Where it is used | What happens if it is lost |
|---|---|---|
| **A recent `.mbtbak` backup file** | The nightly email, or **Download encrypted backup** on the Activity page | All business data since the last backup you still have is gone. |
| **`BACKUP_PASSPHRASE`** | Railway variable, needed to open any backup | **Every backup is unreadable.** No one, including the developer, can open them. There is no recovery. |
| **`MFA_ENCRYPTION_KEY`** | Railway variable, encrypts the authenticator secrets in the database | After a restore, **no one with two-step verification can sign in**. Your password still works but your authenticator code is refused. See section 4. |
| **Your password and authenticator** | Signing in | The restored database has your account, password and authenticator exactly as they were. Without them you are locked out. |
| **GitHub account access** (`osama412`, with two-step verification) | The code, at `github.com/osama412/mbt-global-commerce` | The code cannot be redeployed. Keep GitHub's own recovery codes too. |

Backups do **not** contain recovery codes, sessions or one-time links, by design. After a restore you sign in with your password and authenticator, then create a new set of recovery codes.

### Credentials that can be re-issued (but you need the account)

| Item | Where to get a new one | Notes |
|---|---|---|
| `RESEND_API_KEY`, `EMAIL_FROM` | Resend dashboard, API Keys | Keep access to the Resend account and to the domain's DNS settings. The sending domain stays verified there. |
| `ANTHROPIC_API_KEY` | Claude Console | Optional. Without it the AI features run offline. Spending limits are set in the app variables below. |
| `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`, `SHOPIFY_WEBHOOK_SECRET`, `SHOPIFY_STORE_DOMAIN` | Shopify Dev Dashboard, your app | Webhooks point at the dashboard's address. If the address changes, update them there. |
| Railway account | railway.com | A new project can be made under any account. |

### Settings (not secret, but write them down)

| Variable | Current value to restore |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (Railway fills this in) |
| `PUBLIC_ORIGIN` | The dashboard's address, `https://…`, no trailing slash. Changes if the Railway address changes |
| `TRUST_PROXY` | `true` |
| `COOKIE_SECURE` | Leave unset (on in production) |
| `ALERT_EMAILS` | Optional list of alert recipients |
| `CLAUDE_MODEL` | `claude-opus-5-5` |
| `AI_ENABLED` | Your current value (keep AI spending off until you choose otherwise) |
| `AI_MONTHLY_BUDGET_CENTS`, `AI_DAILY_BUDGET_CENTS`, `AI_BUDGET_ALERT_BPS` | `2000`, `300`, `8000` unless you changed them |
| `SHOPIFY_API_VERSION` | `2026-10` |
| `MARKETPLACE_LIVE_MODE` | **`false`** |
| `SCHEDULER_ENABLED` | `false` during a recovery, then remove it (or `true`) once checked |
| `OWNER_SETUP_TOKEN`, `OWNER_EMAIL`, `OWNER_PASSWORD` | **Do not set** during a recovery. Your owner account comes back from the backup |
| `DEMO_DATA` | **Do not set** |

The full list, with what each one does, is in `docs/deployment-railway.md`, section 4.

**Checklist** (tick each one in your Passwords app notes):

- [ ] `BACKUP_PASSPHRASE` saved outside Railway
- [ ] `MFA_ENCRYPTION_KEY` saved outside Railway, exactly as entered in Railway
- [ ] Password and authenticator for the owner account
- [ ] GitHub sign-in and GitHub recovery codes
- [ ] Resend, Shopify and Claude Console sign-ins
- [ ] The settings table above copied with your own values
- [ ] At least one backup saved somewhere other than the email inbox (for example iCloud Drive and a USB drive)
- [ ] A backup checked with section 2 in the last month

## 2. Check a real backup on your own computer

This check opens a backup **only on your computer**. It decrypts the file, restores it into a temporary database that exists only in memory, and reports what it found. It never connects to Railway or any other database, sends nothing anywhere and saves nothing. The temporary database is thrown away when it finishes. You do not need to share the file or the passphrase with anyone, including Claude.

### One-time setup (Windows laptop)

1. Install **Node.js 22 LTS** from nodejs.org (the Windows installer, default options).
2. Install **Git for Windows** from git-scm.com (default options).
3. Open **PowerShell** and run:

   ```powershell
   cd $HOME
   git clone https://github.com/osama412/mbt-global-commerce.git
   cd mbt-global-commerce
   npm ci
   ```

   The check is added by the backup audit pull request. Until that is merged, also run `git checkout audit/backup-dr` before `npm ci`.

### Each time you want to check a backup

1. Save the `.mbtbak` attachment from the nightly email to your laptop, for example to `Downloads`.
2. In PowerShell:

   ```powershell
   cd $HOME\mbt-global-commerce
   git pull
   npm run backup:verify -- --file "$HOME\Downloads\mbt-backup-2026-12-19-03-00.mbtbak"
   ```

   Use your file's real name. Drag the file onto the PowerShell window to paste its full path.
3. It asks `Backup passphrase:`. Paste or type it. Nothing appears while you type, which is intended. Press Enter.

You will see lines like these:

```
PASS  Decrypt: The passphrase is right and the file is intact (AES-256-GCM authentication passed).
PASS  Schema: Migrations 001_initial_schema, …, 005_account_security.
PASS  Restore: Every table restored in one transaction into a temporary database.
PASS  Row counts: 1234 records in 19 tables, all as in the file.
PASS  Audit log: The tamper-evident chain of 210 entries verifies.
PASS  Owner account: m•••@g•••.com: active, password set, two-step verification on
PASS  Freshness: Made 2026-12-19 03:00 UTC. Latest order: …. Latest audit entry: ….

Result: this backup can be restored.
```

Your email is shown masked. If anything fails, the line says **FAIL** and the last line says the backup did not pass. Keep the file and ask for help, quoting only the FAIL line. Never paste the passphrase.

You can share the PASS/FAIL output, because it contains no secrets and no business data beyond record counts and dates.

If the check stops at once with *"DATABASE_URL is set in this shell"*, you have a database address set in that PowerShell window. Close it and open a new one. The check refuses to run while one is set, so it can never touch a real database by mistake.

## 3. Rebuild after losing Railway or the database

Expect about an hour. You need the laptop, your Passwords app and a backup that passed section 2.

**Before you start:** do not reuse the old project if part of it still works. Build the new one beside it, check it, then switch over. Nothing in these steps touches the old database.

### Step 1. Choose the backup and note its migrations

Run section 2 on the newest backup you have. Note two lines:

- **Schema**, for example `Migrations 001, 002, 003, 004, 005`. A backup can only be restored into a database at exactly the same migrations. Step 3 makes sure of that.
- **Version**, for example `Made by code commit 028b9b4d… (schema 005_account_security)`. This is the exact code that made the backup. The nightly backup email shows the same line, so you can see it without decrypting anything. Backups made before this was recorded say "not recorded"; for those, use the Schema line as described in Step 3.

To look at or download that exact code, open `https://github.com/osama412/mbt-global-commerce/tree/<commit>` in a browser, or on the laptop run `git fetch` then `git checkout <commit>`.

### Step 2. Create the new Railway project

1. In Railway, **New Project**, then **Deploy from GitHub repo**, and choose `osama412/mbt-global-commerce`.
2. Add **PostgreSQL** to the project (**New**, **Database**, **PostgreSQL**).
3. Open the app service, **Variables**, and add the variables from section 1. Use **exactly the same** `MFA_ENCRYPTION_KEY` and `BACKUP_PASSPHRASE` as before. Seal the secret ones.
   - Set `SCHEDULER_ENABLED=false` for now, so no scheduled job runs on a half-restored system.
   - Set `MARKETPLACE_LIVE_MODE=false`.
   - Do **not** set `OWNER_SETUP_TOKEN`, so nobody can create a new owner on the empty database.
   - Leave `ANTHROPIC_API_KEY` and Shopify unset for now if you prefer. They can be added after the restore.
4. Under **Settings**, **Networking**, generate a domain. Set `PUBLIC_ORIGIN` to that address.

### Step 3. Deploy the matching code version

Railway deploys the newest code and runs the database migrations before starting.

- If the newest code has **the same** migrations as the backup (compare `db/migrations` on GitHub with the Schema line), the normal deploy is right.
- If the newest code has **more** migrations than the backup, deploy the backup's own code version first: the commit on the **Version** line. (For an older backup without one, use the last commit whose `db/migrations` folder ends at the backup's newest migration.) Ask for help pinning a Railway deploy to a commit if needed, or create a branch at that commit on GitHub and point the service at it. Deploy, restore (Step 4), then switch back to `main`. The newer migrations then run on your restored data.
- After any deploy, the deploy log's start-up line ends with `code: <commit>`, so you can confirm which version is running.

Wait for the deployment to show **Active**, then open `https://<new address>/health`. It should say `ok`. The dashboard will offer no sign-in yet, because the database is empty.

### Step 4. Restore the backup

This replaces the new, empty database with the backup's contents. It runs from your laptop.

1. In Railway, open the **PostgreSQL** service, **Variables**, and copy `DATABASE_PUBLIC_URL`. It is a secret: do not paste it into chat.
2. Check once more that this is the **new** project's database, not the old one.
3. In a new PowerShell window:

   ```powershell
   cd $HOME\mbt-global-commerce
   git checkout <the commit on the backup's Version line, or the one deployed in Step 3>
   npm ci
   $env:DATABASE_URL = "<paste DATABASE_PUBLIC_URL>"
   $env:BACKUP_PASSPHRASE = Read-Host "Backup passphrase" -MaskInput
   npm run db:restore -- --file "$HOME\Downloads\<backup>.mbtbak" --yes-replace-all-data
   ```

   It refuses to run if the database's migrations do not match the backup, or if the passphrase is wrong. It restores every table in a single transaction: if anything goes wrong, nothing is changed.
4. Close the PowerShell window afterwards, which clears both values.

Note: Railway's public database address does not use an encrypted connection with this tool today, so the restored data crosses the internet without transport encryption for those few minutes. See the improvements in `docs/backup-dr-audit.md`. If you prefer, ask for help running it from a Railway shell instead.

### Step 5. Sign in and check

1. Open the new address and sign in with your email, password and authenticator code.
2. Go to **Your Security** and **create a new set of recovery codes**. Save them. Old codes are not in backups.
3. Check the Overview figures, orders, stock and the Activity page against what you expect.
4. The audit log's tamper check was already run on this backup in Step 1 (the **Audit log** line).

### Step 6. Reconnect outside services and turn things back on

1. Shopify Dev Dashboard: if the address changed, update the webhook and app URLs to the new address.
2. Resend: nothing to change unless you created a new key.
3. Remove `SCHEDULER_ENABLED=false` (or set it to `true`). Nightly backups and the daily summary start again.
4. The next morning, check that the nightly backup email and the daily summary arrived.
5. Keep live selling, purchasing, advertising and AI spending off until you choose to turn them on.

## 4. If the MFA encryption key is lost

The restored database still has your account, but your authenticator secret is encrypted with the old key. With a different key the server cannot read it, and sign-in is refused. Today that refusal shows as a server error rather than a clear message.

There is no self-service way out of this today. Recovery codes are not in backups, and a password reset also asks for the authenticator code. A developer would have to clear two-step verification for the owner directly in the database, and you would set up the authenticator again. A safer, audited "break-glass" command for this is listed in the improvements in `docs/backup-dr-audit.md`.

**Keep `MFA_ENCRYPTION_KEY` safe and you never need this section.**
