# Deploying the owner dashboard on Railway (from an iPhone)

Everything below can be done in Safari on an iPhone. No terminal is needed.
Nothing here is done for you automatically: **each paid step and the step that makes the dashboard reachable
on the internet are your decision.** They are marked 💳 and 🌐.

> Prices were checked on 14 December 2026 and can change. Confirm them on each provider's pricing page
> before you subscribe.

## What it costs per month

| Service | Plan | Monthly cost | Needed for |
|---|---|---|---|
| Railway | Hobby | **$5 subscription, which includes $5 of usage.** You pay more only if usage goes over $5 | Hosting the dashboard and the PostgreSQL database |
| Resend | Free | **$0** for up to 3,000 emails a month (100 a day). Pro is about $20 a month for 50,000 | Password-reset emails and owner alerts |
| Anthropic (Claude API) | Pay as you go | **You choose the ceiling.** The app's own default limit is $20 a month and $3 a day | AI operations. Claude Opus 5.5 costs $4 per million input tokens and $20 per million output tokens |
| Shopify | Basic | **$39 billed monthly, or $29 a month billed yearly.** A development store is free | The store. Not needed until launch |
| Domain name | Any registrar | About $1 to $2 a month (≈ $10 to $20 a year) | Optional for Railway. Needed for Resend to email anyone other than you |

**Railway estimate for this app.** Railway bills by usage: memory $10 per GB per month, CPU $20 per vCPU per month,
storage $0.15 per GB per month and outbound traffic $0.05 per GB. Traffic between the app and its database on
Railway's private network is free.
- The dashboard uses about 0.15 GB of memory and very little CPU.
- PostgreSQL uses about 0.2 GB of memory and 1 GB of storage.

That comes to about $4 to $6 a month of usage, so the expected bill is **$5 to $7 a month**.

Sources:
- [Railway plans](https://docs.railway.com/pricing/plans)
- [Understanding your Railway bill](https://docs.railway.com/reference/pricing/understanding-your-bill)
- [Resend pricing](https://resend.com/pricing)
- [Anthropic pricing](https://www.anthropic.com/pricing)
- [Shopify pricing](https://www.shopify.com/pricing)

## Before you start
1. Merge the pull request on GitHub, so that the `main` branch has this code.
2. Have your authenticator app ready. Apple Passwords (iOS 18 and later), Google Authenticator and 1Password all work.

## 1. Create the Railway project 💳
1. Open **https://railway.com** and choose **Login → Continue with GitHub**.
2. Choose the **Hobby** plan under **Account → Plans**. This is the $5 a month step.
3. Tap **New Project → Deploy from GitHub repo**, choose `osama412/mbt-global-commerce`, then branch `main`.
   Railway reads `railway.json` from the repository, which tells it to:
   - build with `npm run build`;
   - run database migrations before each deploy;
   - start with `npm start`;
   - only switch traffic to a new version once `/health` answers.
4. The first deploy is **expected to stop**: production refuses to start until it is configured.
   Open the service, then **Deployments → View logs**. The log lists what is missing and prints a freshly
   generated `MFA_ENCRYPTION_KEY`.
   - Copy that key now.
   - It encrypts two-step verification secrets.
   - Don't share it or paste it anywhere else.

## 2. Add the database
1. In the project, tap **+ Create → Database → PostgreSQL**.
2. Railway creates it on the private network. Backups are under the database's **Backups** tab.

## 3. Set the variables
Open the app service and go to **Variables → Raw Editor**. Paste the following, replacing the two placeholders:

```
NODE_ENV=production
DATABASE_URL=${{Postgres.DATABASE_URL}}
MFA_ENCRYPTION_KEY=<the key from the log in step 1.4>
TRUST_PROXY=true
PUBLIC_ORIGIN=<filled in after step 4>
MARKETPLACE_LIVE_MODE=false
CLAUDE_MODEL=claude-opus-5-5
AI_MONTHLY_BUDGET_CENTS=2000
AI_DAILY_BUDGET_CENTS=300
AI_BUDGET_ALERT_BPS=8000
```

Railway keeps variables encrypted and out of the repository. Never put these values in a file on GitHub.

## 4. Give the dashboard an address 🌐
This step makes the sign-in page reachable on the internet. Every page and API call behind it needs:
- your password;
- your authenticator code;
- a session that expires after 30 minutes of inactivity.

Search engines are told not to index it.

1. Open the app service and go to **Settings → Networking → Generate Domain**. You get an address like
   `mbt-dashboard-production.up.railway.app`.
2. Set `PUBLIC_ORIGIN` to that address with `https://` in front and no trailing slash. Railway redeploys automatically.
3. Open **Deployments → View logs**. Look for the **OWNER SETUP** box and copy the one-time code.
   - The code works once and expires after an hour.
   - Opening the dashboard after that prints a new code in the log.

## 5. Create your owner account (on the iPhone)
1. Open the address in Safari and tap **Set up owner account**.
2. Enter the setup code.
3. Tap **Open in authenticator app** and save the entry. If the app doesn't open, type in the key shown under the button instead.
4. Enter your name, email, a password of 12 characters or more, and the 6-digit code from the app.
5. Tap **Create owner account**. The setup code stops working, and you're signed in.
6. Tap Safari's **Share → Add to Home Screen**. The dashboard then opens full screen like an app.

Two-step verification is mandatory for owners and managers.

## 6. Email with Resend (free plan)
1. Open **https://resend.com/signup** and create an account.
2. Go to **Domains → Add Domain** and enter a subdomain you own, for example `mail.yourdomain.com`.
   - Add the DNS records Resend shows at your domain registrar.
   - Wait until the domain shows **Verified**.
3. Go to **API Keys → Create API Key**. Choose permission **Sending access**, limited to that domain, then copy the key.
4. In Railway Variables add the following:
   - `RESEND_API_KEY` = the key
   - `EMAIL_FROM` = `MBT Global Commerce <alerts@mail.yourdomain.com>`
   - Optionally, `ALERT_EMAILS` = addresses for alerts (by default, the owners' emails)
5. Test it by signing out, tapping **Forgot password?**, and checking that the email arrives.

If you don't have a domain yet, Resend can only send to your own account email from its test address.
Password resets to other people need a verified domain.

The app sends these emails:
- password-reset links;
- account-lockout and password-change alerts;
- approval requests, batched once a minute;
- the AI budget alert at 80 %;
- the optional daily summary.

## 7. Claude API with a spending limit 💳
1. Open **https://console.anthropic.com** and sign up.
2. Under **Billing**, add credit. This is a purchase.
3. Under **Limits**, set a monthly spend limit, for example $25. This is the second safety net.
   The app's own budget (`AI_MONTHLY_BUDGET_CENTS`) stops calls first.
4. Under **API Keys → Create Key**, copy the key and add it in Railway as `ANTHROPIC_API_KEY`.
5. In the dashboard, open **AI usage and limits**. It shows:
   - spend this month and today against your limits;
   - cost by service and by model;
   - every recent run.

When a limit is reached, AI calls stop until the next day or month. Nothing else stops.

## 8. Shopify (development store first, free)
1. Open **https://www.shopify.com/partners**, create a free Partner account, and create a **development store**.
2. Open **https://dev.shopify.com** (the Dev Dashboard) and create an app.
   - Give it only the read scopes `read_orders`, `read_products` and `read_inventory`.
   - Install it on the development store.
3. Copy the app's **Client ID** and **Client secret** into Railway as `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET`.
   Also set `SHOPIFY_STORE_DOMAIN` to `your-store.myshopify.com`.
4. In the dashboard, open **Connections → Test connection**. It shows the store name if the connection works.
5. Order webhooks let new orders arrive without waiting:
   1. In the Shopify admin, open **Settings → Notifications → Webhooks**.
   2. Create webhooks for **Order creation** and **Order update**. Use format **JSON** and the URL `https://<your address>/webhooks/shopify`.
   3. Copy the signing key that page shows into `SHOPIFY_WEBHOOK_SECRET`.
   4. Every delivery is checked against that key. Duplicate deliveries are ignored.

Checkout always stays on Shopify's own checkout. Product, price and stock changes to Shopify remain dry runs
until you approve live mode.

## 9. Optional: daily summary email
In the project:
1. Tap **+ Create → GitHub Repo** and choose the same repository again.
2. In that new service's **Settings**, set the **Start Command** to `npm run notify:daily:prod`.
3. Set the **Cron Schedule** to `0 7 * * *` (07:00 UTC).
4. In its Variables, copy the same `DATABASE_URL`, `MFA_ENCRYPTION_KEY`, `RESEND_API_KEY`, `EMAIL_FROM` and `PUBLIC_ORIGIN`.

The service runs for a few seconds a day and costs a few cents a month. You can also send the summary on
demand from **Connections**.

## Day to day
- **Updates:** merging a pull request into `main` redeploys automatically. Migrations run first. If the new
  version fails its health check, the old one keeps running.
- **Lost phone:** another owner can turn off your two-step verification from **Users and access**. With one
  owner, keep the authenticator entry in a synced app such as Apple Passwords or 1Password.
- **Forgot password:** use **Forgot password?** on the sign-in page. The link lasts 30 minutes and also needs
  your authenticator code.
- **Rotate a key:** change the variable in Railway, which redeploys automatically. Don't rotate
  `MFA_ENCRYPTION_KEY`: doing so turns off every enrolled authenticator.

## Security notes
- Secrets live only in Railway Variables. `.env.example` lists the names with empty values.
- The server refuses to start in production if any of these is true:
  - the database URL or the encryption key is missing;
  - `PUBLIC_ORIGIN` is not `https`;
  - secure cookies are off;
  - `MARKETPLACE_LIVE_MODE=true` is set.
- The one-time setup code and the generated encryption key appear only in your Railway logs, which only
  members of your Railway project can see.
