# Pre-deployment security review (Stage 4)

Scope: the `development` branch as of Stage 4, before the first Railway deployment. Four areas were checked as requested:
exposed credentials, unauthorized access, insecure API endpoints and spending-limit bypasses. Each finding lists the
control and the test that proves it. Residual risks are listed at the end with the decision they need.

## 1. Exposed credentials

| Check | Result | Evidence |
|---|---|---|
| Secrets in the repository | None found. `.env.example` has empty values for every secret | `tests/deployment.test.ts` ("secret variables are empty"); secret-pattern scan of the staged diff before commit |
| Every variable the code reads is documented | Yes; dev-only variables (`AI_ENABLED`, `PGLITE_DIR`, `OWNER_PASSWORD`) are allow-listed | `tests/deployment.test.ts` (env-var completeness test) |
| Owner setup code in logs | In production no code is generated or printed. The owner picks `OWNER_SETUP_TOKEN`; the server stores only its sha256 hash | `tests/onboarding.test.ts` ("owner setup without secrets in logs"); end-to-end run on iPhone 15 emulation: 0 matches for the token, backup passphrase or MFA key in the server log |
| Generated encryption key in logs | Removed. The server names missing variables only and points to `docs/deployment-railway.md` | `src/api/server.ts` |
| Passwords, tokens, cookies in logs | Not logged; tokens are stored hashed | `tests/auth.test.ts` |
| Secrets at rest on Railway | Sealed variables are recommended for every secret (cannot be viewed again from the UI or API) | `docs/deployment-railway.md` |
| Backups | AES-256-GCM, key derived from `BACKUP_PASSPHRASE` with scrypt and a random salt; sessions, login tokens and rate-limit data are excluded | `tests/backup.test.ts` |
| Setup token left behind | The dashboard warns the owner to delete `OWNER_SETUP_TOKEN` once an owner exists; the token is useless after that (setup closes) | `/api/integrations` `setupTokenStillSet`; `tests/onboarding.test.ts` |

## 2. Unauthorized access

| Check | Result | Evidence |
|---|---|---|
| Every `/api/*` route needs a session, except login, password reset and owner setup | Yes | `tests/access-control.test.ts` (route list + role matrix, including the Stage 4 routes) |
| Owner setup | Works once only, needs the setup token in production, optional `OWNER_EMAIL` binding, mandatory 2FA | `tests/onboarding.test.ts` |
| Two-factor authentication | Mandatory for the owner; TOTP secret encrypted with `MFA_ENCRYPTION_KEY` | `tests/auth.test.ts` |
| Step-up (re-enter password / 2FA within the last few minutes) | Required for approvals, account changes, resuming after an emergency stop and downloading a backup | `tests/ops.test.ts`, `tests/backup.test.ts` |
| Role limits | Owner: everything. Manager: day-to-day work and the emergency stop, but no approvals, finance, users, backups or resume. Analyst: read-only. AI agent: research and approval *requests* only | `src/core/rbac.ts`, `tests/access-control.test.ts` |
| AI cannot approve its own proposals | `ai_agent` lacks `approvals:decide`, which `ApprovalService` checks on every decision; non-owners cannot approve their own requests | `tests/approvals.test.ts` |

## 3. Insecure API endpoints

Public routes (no session): `/health`, `/`, `/static/*`, `/manifest.webmanifest`, `/webhooks/shopify`,
`/api/auth/login`, `/api/auth/password-reset/*`, `/api/setup/*`.

| Check | Result |
|---|---|
| CSRF | State-changing requests must be same-origin (Sec-Fetch-Site / Origin checked against `PUBLIC_ORIGIN`) and JSON; anything else gets 403/415 |
| Brute force | Rate limits per IP and per account on login, reset and setup; a stricter "sensitive" limit on step-up routes, emergency stop and backup download; an AI limit on `/api/ai/*` |
| Shopify webhooks | Refused unless `SHOPIFY_API_SECRET` is set; HMAC over the raw body, constant-time comparison; replayed webhooks ignored; 1 MB body limit |
| Backup download | POST (not a link that can be prefetched or leaked), owner-only, step-up, rate-limited, audited (`backup.downloaded`) |
| Input validation | Zod on every body and query; AI output validated before use; third-party text wrapped in `untrusted()` |
| Security headers | CSP without inline scripts or styles and `frame-ancestors 'none'` (no framing), `Referrer-Policy: no-referrer`, HSTS in production, cookies `HttpOnly; Secure; SameSite=Strict` |
| Health check | Returns status only, no version numbers or configuration |

## 4. Spending-limit bypasses

| Possible bypass | Control | Evidence |
|---|---|---|
| Calling Claude without the meter | Only `llmFromEnv` builds the Claude client, and runtime wraps it in `MeteredLlm` | `tests/ai-usage.test.ts` |
| Parallel requests each passing the check | `MeteredLlm.admit()` is serialized and reserves the worst-case cost of each call before it starts; the reservation is released only after the real cost is recorded | `tests/ops.test.ts` ("parallel reservation") |
| One very long answer | `max_tokens` is capped at 8,000 and the worst case includes the refusal fallback (2 billed attempts) | `src/ai/llm.ts`, `src/ai/usage.ts` |
| Budget of $0 or not set | Zero means no calls at all | `tests/ops.test.ts` ("zero budget") |
| Scheduled jobs running up a bill | Jobs use the same metered client; the emergency stop skips every job | `tests/ops.test.ts` |
| Emergency stop failing open | If the stop flag can't be read, everything is treated as stopped | `tests/ops.test.ts` ("fails closed") |
| Approved purchase executed during an emergency | `ApprovalService.consume()` refuses while the stop is on | `tests/ops.test.ts` |
| Limits in code only | Backstop: set a $20 monthly spend limit on the Anthropic Console as well (owner task) | `docs/deployment-railway.md` |

## Business controls already in place
- Approvals: purchases (`purchase_order`), advertising (`ad_spend`), new suppliers (`supplier_onboard`), publishing
  (`publish_listing`), and financial decisions (`price_change`, `refund`, `app_subscription`), plus `marketplace_connect`.
  Each approval is owner-only, single-use, expires and is bound to the exact payload.
- Inventory, orders and hybrid fulfilment (`3pl`, `dropship`, `in_house`) live in one database; marketplace writes are dry-run.
- Every approval, stop, resume and backup download is written to a hash-chained audit log and emailed to the owner.

## Residual risks and decisions

| Risk | Impact | Recommendation |
|---|---|---|
| Spending reservation is held in memory, so it assumes a single app instance | Two instances could each reserve up to the limit | `railway.json` pins 1 replica (tested). The Anthropic Console limit is the backstop |
| Usage reporting on refusal-fallback calls is not verified against a real bill | Cost could be under-recorded | The worst-case estimate already counts 2 attempts; compare the first week's Console usage with the dashboard |
| Railway's own volume backups need the Pro plan ($20/month) | Hobby plan has no platform backups | Nightly encrypted backup by email is built in and free; Pro is optional |
| Restoring a backup needs a computer (`npm run db:restore`) | Cannot restore from the iPhone | Acceptable for a rare event; steps are in `docs/deployment-railway.md` |
| The nightly backup email carries encrypted business data | Anyone with the mailbox and the passphrase could read it | Keep `BACKUP_PASSPHRASE` only in the Passwords app and in Railway, and protect the mailbox with 2FA |
| docs.railway.com could not be fetched from the build environment | Plan details may change | Confirm prices on the Railway pricing page before subscribing |

No paid service, live checkout or marketplace connection is enabled by this build.
