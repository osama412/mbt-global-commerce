# Deploying the owner dashboard on Railway (from an iPhone)

Everything below can be done on an iPhone with Safari and the **Passwords** app (iOS 18 and later). No terminal
is needed, and no password, key or setup code ever appears in a log.

Steps that cost money are marked 💳. The step that gives the dashboard a web address is marked 🌐. Each of these
is your decision; nothing here happens on its own.

> Prices were checked on 14 December 2026 and change from time to time. Confirm them on the providers' own pages
> before subscribing.

## What it costs per month

| Service | Plan | Monthly cost | Needed for |
|---|---|---|---|
| Railway | Hobby | **$5 subscription, which includes $5 of usage.** This app is expected to need **$5–7 a month** in total | Dashboard and PostgreSQL |
| Railway | Pro (optional, later) | $20 a month, which includes $20 of usage | Railway's own scheduled database backups (not available on Hobby) |
| Resend | Free | **$0** for up to 3,000 emails a month (100 a day) | Password resets, alerts, nightly backup email |
| Anthropic (Claude) | Pay as you go | **At most $20 a month and $3 a day**, enforced by the app | AI operations |
| Shopify | Development store | **$0** | Building and testing the store |
| Shopify | Basic (at launch) | $39 billed monthly, or $29 a month billed yearly | Selling to customers |
| Domain name | Any registrar | About $1–2 a month | Needed to email anyone other than yourself through Resend |

**How the Railway estimate works.** Railway bills usage at these rates:
- memory: $10 per GB per month;
- CPU: $20 per vCPU per month;
- storage: $0.15 per GB per month;
- outbound traffic: $0.05 per GB.

Traffic between the app and its database over Railway's private network is free. This app needs about 0.15 GB of
memory and the database about 0.2 GB plus 1 GB of storage.

Sources:
- [Railway plans](https://docs.railway.com/pricing/plans)
- [Understanding your Railway bill](https://docs.railway.com/reference/pricing/understanding-your-bill)
- [Railway volume backups](https://docs.railway.com/volumes/backups)
- [Resend pricing](https://resend.com/pricing)
- [Anthropic pricing](https://www.anthropic.com/pricing)
- [Shopify pricing](https://www.shopify.com/pricing)

## Before you start
1. Merge the pull request on GitHub, so `main` has this code.
2. Open the **Passwords** app and create four entries now. You will paste each one into Railway.
   For each entry, tap **+**, type the label below, keep the **strong password** the app suggests, and tap
   **Save**. To copy one later, tap the entry and then the password.

   | Label in Passwords | What it becomes | Notes |
   |---|---|---|
   | `MBT setup token` | `OWNER_SETUP_TOKEN` | Used once to create your owner account |
   | `MBT encryption key A` and `MBT encryption key B` | `MFA_ENCRYPTION_KEY` | Paste A and B one after the other with no space between them (about 40 characters) |
   | `MBT backup passphrase` | `BACKUP_PASSPHRASE` | Needed to open any backup. **Never lose it** |

   Keep the encryption key and the backup passphrase forever. If the encryption key changes, every authenticator
   entry must be set up again. A backup is unreadable without its passphrase.

## 1. Create the project and database 💳
1. Open **https://railway.com**, then **Login → Continue with GitHub**.
2. Go to **Account → Plans** and choose **Hobby** ($5 a month).
3. Tap **New Project → Deploy from GitHub repo**, then choose `osama412/mbt-global-commerce` and branch `main`.
   Railway reads `railway.json` from the repository. That file tells it to:
   - build the app;
   - apply database migrations before each release;
   - start the server;
   - switch traffic to a new release only once `/health` answers. Otherwise the previous release keeps running.
4. In the project, tap **+ Create → Database → PostgreSQL**.
5. The first deploy stops with "Refusing to start in production". That is expected until the variables are set.

## 2. Set the variables
Open the app service (not the database) and go to **Variables → Raw Editor**. Paste the following and replace
each `<…>` placeholder. Values are copied from Passwords: tap the entry, tap the password, tap **Copy**.

```
NODE_ENV=production
DATABASE_URL=${{Postgres.DATABASE_URL}}
TRUST_PROXY=true
PUBLIC_ORIGIN=<filled in at step 3>
MFA_ENCRYPTION_KEY=<MBT encryption key A followed by key B>
OWNER_SETUP_TOKEN=<MBT setup token>
OWNER_EMAIL=<the email you will sign in with>
BACKUP_PASSPHRASE=<MBT backup passphrase>
CLAUDE_MODEL=claude-opus-5-5
AI_MONTHLY_BUDGET_CENTS=2000
AI_DAILY_BUDGET_CENTS=300
AI_BUDGET_ALERT_BPS=8000
MARKETPLACE_LIVE_MODE=false
```

Then **seal** the secret ones. For each of `MFA_ENCRYPTION_KEY`, `OWNER_SETUP_TOKEN` and `BACKUP_PASSPHRASE`
(and later the API keys), tap **⋯ → Seal**. A sealed value still reaches the app, but it can never be shown again in
Railway or read through its API. You still have every value in Passwords.

### Every variable and what it does
**Required in production.** The server refuses to start without these and names the missing one in the log. It never
prints a value.

| Variable | Example | Purpose |
|---|---|---|
| `NODE_ENV` | `production` | Turns on the production safety checks and turns off demonstration data |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` | Connects to Railway's PostgreSQL over the private network |
| `PUBLIC_ORIGIN` | `https://mbt-….up.railway.app` | The dashboard's address. Used for links in emails and to reject requests from other sites. Must start with `https://` and have no trailing slash |
| `MFA_ENCRYPTION_KEY` | two Passwords suggestions joined | Encrypts the two-step verification secrets stored in the database. 64 hex characters or a passphrase of at least 40 characters. Seal it |
| `TRUST_PROXY` | `true` | Reads the visitor's real IP address from Railway's proxy, so the sign-in rate limits work per person |

**Owner setup.** Remove both once your account exists; the dashboard reminds you.

| Variable | Purpose |
|---|---|
| `OWNER_SETUP_TOKEN` | The one-time setup code you chose. Without it, setup stays closed in production. It is never printed. It needs at least 16 letters or digits |
| `OWNER_EMAIL` | Optional. Setup only accepts this email address |

**Email (Resend).**

| Variable | Purpose |
|---|---|
| `RESEND_API_KEY` | Sends email. Without it, production sends nothing (the log records only that an email was skipped). Seal it |
| `EMAIL_FROM` | Sender, e.g. `MBT Global Commerce <alerts@mail.yourdomain.com>`. Required when `RESEND_API_KEY` is set |
| `ALERT_EMAILS` | Optional comma-separated list of alert recipients. By default, every owner's email |

**Claude.**

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Turns Claude on. Without it, AI runs offline and the deterministic checks still run. Seal it |
| `CLAUDE_MODEL` | `claude-opus-5-5` |
| `AI_MONTHLY_BUDGET_CENTS` | Hard monthly limit in cents. `2000` = $20 |
| `AI_DAILY_BUDGET_CENTS` | Hard daily limit in cents. `300` = $3 |
| `AI_BUDGET_ALERT_BPS` | Sends you an email at this share of the monthly limit. `8000` = 80 % |

**Backups.**

| Variable | Purpose |
|---|---|
| `BACKUP_PASSPHRASE` | Turns on encrypted backups: a nightly email at 03:00 UTC (needs Resend) and a download button. At least 20 varied characters. Seal it |

**Shopify.**

| Variable | Purpose |
|---|---|
| `SHOPIFY_STORE_DOMAIN` | `your-store.myshopify.com` |
| `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` | The Dev Dashboard app's credentials. The server exchanges them for short-lived tokens with read-only scopes. Seal the secret |
| `SHOPIFY_WEBHOOK_SECRET` | Checks that order notifications really come from Shopify. Defaults to the client secret. Seal it |
| `SHOPIFY_API_VERSION` | `2026-10` |

**Safety switches.**

| Variable | Purpose |
|---|---|
| `MARKETPLACE_LIVE_MODE` | Must be `false`. Production refuses `true` until a later, approved release |
| `SCHEDULER_ENABLED` | `false` turns off all scheduled jobs. The emergency stop does the same without a redeploy |

**Optional; normally leave unset.**

| Variable | Purpose |
|---|---|
| `COOKIE_SECURE` | Never `false` in production; the server refuses to start if it is |
| `DATABASE_SSL` | Only for a database reached over the public internet. Railway's private network doesn't need it |
| `PORT`, `HOST` | Railway sets `PORT`. `HOST` defaults to `0.0.0.0` in production |
| `DEMO_DATA` | Development only. Production never loads demonstration data |

## 3. Give the dashboard an address 🌐
This makes the sign-in page reachable on the internet. Everything behind it needs your password and your
authenticator code. Sessions end after 30 minutes of inactivity. Search engines are told not to index the page.

1. Open the app service and go to **Settings → Networking → Generate Domain**.
2. Copy the address, then go to **Variables** and set `PUBLIC_ORIGIN` to `https://` followed by that address.
   Railway redeploys automatically.
3. Check **Deployments**. The newest deploy shows **Active**. Its log says "Owner setup is open". It does not show
   the token.

## 4. Activate your owner account (on the iPhone)
1. Open the address in Safari and tap **Set up owner account**.
2. Paste your setup token from Passwords and tap **Continue**.
3. Tap **Open in authenticator app**. The Passwords app (or Google Authenticator or 1Password) offers to save a
   verification code for MBT. If nothing opens, add the key shown below the button by hand.
4. Enter your name, the email set as `OWNER_EMAIL`, a new password of 12 characters or more (let Safari suggest
   one), and the 6-digit code.
5. Tap **Create owner account**. You are signed in.
6. In Railway, delete `OWNER_SETUP_TOKEN` and `OWNER_EMAIL`. Setup can't be used again anyway, because an owner
   now exists.
7. In Safari, tap **Share → Add to Home Screen**.

## 5. Email with Resend (free)
1. Sign up at **https://resend.com/signup**.
2. Go to **Domains → Add Domain**, enter e.g. `mail.yourdomain.com`, add the DNS records Resend shows at your
   domain registrar, and wait until the domain shows **Verified**.
3. Go to **API Keys → Create API Key** with **Sending access** for that domain.
4. In Railway, set `RESEND_API_KEY` (seal it) and `EMAIL_FROM`.
5. To test, open **Connections → Send today's summary now**.

### If email does not arrive
After every deploy, the log shows two lines about email. They never contain the key, only its length and its last
4 characters:

```
Email: Resend key 36 characters, ends in AB12, format looks right; sender domain resend.dev.
Email: Resend accepts this key (sending access).
```

| Log says | Meaning | What to do |
|---|---|---|
| `invisible character(s) at the ends were removed` | The paste added a space or line break. The app now removes it | Nothing |
| `PROBLEM: it contains a quotation mark` / `a space…` | The value has extra characters inside | Paste the key again, on its own |
| `ends in XXXX` differs from your saved copy | Railway is using a different value from the one you saved | Look for a second `RESEND_API_KEY` under **Shared Variables**, which a service variable overrides |
| `did not accept this key: rejected (401), validation_error: API key is invalid` | Resend has no active key with this value | Create a key, save it in Passwords first, then paste it into Railway |
| `rejected (401), missing_api_key` | The key did not reach Resend | Report it; this would be an app problem |
| `inactive (403)` | The key was disabled in Resend | Create a new key |
| `Resend returned 403 (validation_error…)` when sending | The test sender can only email the Resend account's own address | Use the same email for Resend and your owner account, or verify a domain |

With the Railway CLI on a computer, `railway ssh` and then `npm run email:check:prod` prints the same check from the
running service. It sends no email.

### If you cannot sign in
The browser always shows the same message, so nobody can probe for accounts or passwords. The real reason is in the
app's **Deploy Logs** in Railway, which only you can see. No database commands are needed.

- **At every start**, the log shows the owner account's status and the latest sign-in events, for example:
  `Owner account: active, two-step verification on, email m•••@g•••.com (24 characters), password set, 0 failed attempt(s)…, not locked, password last changed …`
- **At every refused sign-in**, one line names the reason:

| Log says | Meaning | What to do |
|---|---|---|
| `no active account uses the email typed (x•••@y•••.com, N characters)` | The email typed is not the account's email | Compare with the masked email and length in the `Owner account:` line |
| `wrong password for the owner account (failure 2 of 5…)` | The email is right, the password is not | Reset the password; save the new one in Passwords first, then paste it into both boxes |
| `locked until 18:55 UTC… The password was not checked` | Too many failures | Wait until that time, then try once |
| `password correct, but the 6-digit code…` | Only the code was wrong or reused | Wait for a new code |

Passwords, codes, full email addresses and IP addresses are never written to the log.

## 6. Claude with a $20 monthly / $3 daily limit 💳
1. Go to **https://console.anthropic.com**, then **Billing**, and add credit.
2. Go to **Limits** and set a monthly spend limit of $25. This is a second safety net above the app's $20.
3. Go to **API Keys → Create Key**, then in Railway set `ANTHROPIC_API_KEY` (seal it).
4. In the dashboard, **AI usage and limits** shows spend today and this month, broken down by task.

How the limit holds:
- Before each call, the app reserves the most that call could possibly cost.
- Calls that would cross $3 for the day or $20 for the month are refused.
- Calls running at the same time cannot overshoot the limit.

## 7. Scheduled operations, activity and the emergency stop
**Activity and schedule** lists what runs on its own (all times UTC). Nothing on this list buys, publishes or
messages a customer.

| Job | When | Claude |
|---|---|---|
| Import Shopify orders (read-only) | Every 15 minutes, once Shopify is set up | No |
| Stock check and reorder proposals | 06:00 | Yes |
| Order problems check | Every 12 hours | Yes |
| Yesterday's financial report | 06:30 | Yes |
| Daily summary email | 07:00 | No |
| Encrypted backup by email | 03:00, with `BACKUP_PASSPHRASE` and Resend set | No |

**If a job is interrupted or fails.** A run still marked running after 30 minutes (for example, because a deploy
restarted the server) is recorded as failed, "Interrupted". The daily summary and the nightly backup only send an
owner email, so they are tried again 30 minutes after a failure, up to 3 attempts in all, by one server only.
Jobs that use Claude, spend money or could touch a marketplace are **never** retried automatically. When a daily job
fails for the last time, the owners get an email. Retries never run during an emergency stop.

**Emergency stop.** The red button in the menu or on the Activity page pauses:
- Claude;
- every scheduled job;
- execution of approved actions.

The owners get an email. Signing in, reading data and deciding approvals keep working. An owner resumes from the
Activity page, after confirming their password.

## 8. Backups
- **Free (Hobby):** with `BACKUP_PASSPHRASE` and Resend set, an encrypted copy of all business data is emailed to
  the owners every night. The owner can also tap **Download encrypted backup** on the Activity page at any time;
  the file saves to the Files app. Sign-in sessions and one-time links are left out on purpose.
- **Railway Pro (optional, $20 a month):** adds Railway's own scheduled volume backups (daily, weekly or monthly),
  restored from the database's **Backups** tab. Worth it once sales start.
- **Restoring an emailed backup** needs a computer and takes a few minutes. Claude can run it for you in a session:
  `npm run db:restore -- --file <backup> --yes-replace-all-data` with `BACKUP_PASSPHRASE` set. It replaces the data
  in one transaction; if anything fails, nothing changes.
- **Checking a backup without sharing it:** `npm run backup:verify -- --file <backup>` on your own computer. The full
  recovery procedure, and what to keep outside Railway, is in `docs/disaster-recovery.md`.

## 9. Shopify development store (free)
1. Sign up at **https://www.shopify.com/partners** and create a **development store**.
2. At **https://dev.shopify.com**, create an app with the read scopes `read_orders`, `read_products` and
   `read_inventory`, then install it on the store.
3. In Railway, set `SHOPIFY_STORE_DOMAIN`, `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` (seal the secret).
4. In the dashboard, go to **Connections → Test connection**. Orders then import every 15 minutes.
5. Optional, for instant orders: in the Shopify admin, open **Settings → Notifications → Webhooks**.
   1. Create **Order creation** and **Order update** webhooks in JSON format, pointing to `https://<your address>/webhooks/shopify`.
   2. Put the signing key that page shows into `SHOPIFY_WEBHOOK_SECRET`.

Checkout always stays on Shopify's own checkout. Product, price and stock changes remain dry runs until you
approve live mode in a later release.

## Day to day
- **Updates:** merging a pull request into `main` redeploys automatically. Migrations run first, and a failing
  release never replaces the running one.
- **Recovery codes:** in **Your security**, create recovery codes once and save them in your password manager or on
  paper, away from your phone. Each works once in place of the 6-digit code.
- **New phone:** in **Your security**, tap **Replace authenticator**, add the new entry, and enter its code. The old
  entry keeps working until then; afterwards you can delete it.
- **Lost phone:** on the sign-in page, tap **Lost your phone? Use a recovery code**, then replace the
  authenticator and create a new set of codes. Your authenticator entries may also be in the Passwords app on your
  other Apple devices. With a second owner, they can reset your two-step verification in **Users and access**.
- **Forgot password:** use **Forgot password?** on the sign-in page. The link lasts 30 minutes and also asks for
  your authenticator code.
- **Rotating an API key:** create the new key, update the sealed variable (**⋯ → Edit**), and Railway redeploys.
