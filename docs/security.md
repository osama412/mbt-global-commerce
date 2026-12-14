# Security: sign-in, roles and rate limits

## Who signs in and how
| Who | How | Notes |
|---|---|---|
| People (owner, manager, analyst) | Email + password, optional authenticator code | Session cookie only; the browser script never sees a credential |
| Service accounts (AI engine, integrations) | `Authorization: Bearer mbt_…` API token | Issued by the owner, shown once, revocable, default expiry 90 days |

The first owner is created in the browser. In production the owner chooses a **setup token** (at least
16 characters) and stores it in the `OWNER_SETUP_TOKEN` variable; the server keeps only its SHA-256 hash and
never prints it or any generated code. With no token set, setup stays closed. If `OWNER_EMAIL` is set, only
that address can become the owner. (In development a random code is printed to the log instead.)
"Set up owner account" asks for the token, enrols two-step verification and creates the owner in one step;
afterwards setup closes and the dashboard reminds the owner to delete the variable. Then add everyone else under **Users and access**.
(`npm run user:create-owner` still works locally.)

## Password reset
- "Forgot password?" emails a link valid for 30 minutes and usable once (only its hash is stored). The answer
  is the same whether or not the email exists, and per-email and per-IP limits apply.
- If the account uses two-step verification, the authenticator code is also required.
- A reset ends every session, clears any lockout, and emails the owner a notice. Requesting a new link voids older ones.

## Passwords
- scrypt (N=2^15, r=8, p=1) with a random salt. The parameters are stored with each hash, so they can be raised later; logins upgrade old hashes.
- Policy (NIST SP 800-63B): 12–256 characters, not a known-common password, not containing the email name. No composition rules.
- 5 failed attempts lock the account for 15 minutes. Unknown emails, wrong passwords and locked accounts get the same answer and the same timing.

## Sessions
- 256-bit random id in a cookie: `__Host-mbt_session`, `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/`. Only its SHA-256 is stored.
- Ends after 30 minutes idle or 12 hours in total. Sign-out revokes the session server-side.
- A password change signs out other sessions. A role change or deactivation signs out every session at once.

## Step-up re-authentication
Approving or rejecting requests, managing users and turning off two-step verification need a password
(and code) check within the last 10 minutes. The dashboard asks for it in place and then retries the action.

## Two-step verification (TOTP, RFC 6238)
- Works with any authenticator app. The secret is encrypted at rest with AES-256-GCM, keyed by `MFA_ENCRYPTION_KEY`, which never goes in the database.
- One step of clock drift is allowed. A code can't be used twice.
- **Mandatory for owners and managers** (`mfaRequiredRoles`). Until they enrol, every API call except
  enrolment, sign-out and `/api/me` answers `403 mfa_enrollment_required`, and they can't turn it off for themselves.
- An owner can turn it off for a user who lost their device.

## Alerts
Lockouts, password changes, completed owner setup, emergency stop changes and AI budget warnings are emailed to the owners
(or `ALERT_EMAILS`). Email failures never block sign-in.

## Webhooks
`POST /webhooks/shopify` is outside `/api` (no cookies). Each delivery must carry a valid
`X-Shopify-Hmac-SHA256` over the raw body (timing-safe comparison) and come from the configured shop;
deliveries are processed once (`webhook_events`). Order data only updates local orders and stock.

## Roles
| Permission | owner | manager | analyst | ai_agent |
|---|:-:|:-:|:-:|:-:|
| View products, orders, inventory | ✓ | ✓ | ✓ | ✓ |
| Finance (costs, profit) | ✓ | | ✓ | |
| Edit products / inventory | ✓ | ✓ | | |
| Run AI services | ✓ | ✓ | | |
| Raise approval requests | ✓ | ✓ | | ✓ |
| Decide / execute approvals | ✓ | | | |
| Configure marketplaces, read audit log, manage users | ✓ | | | |

There is always at least one active owner. Owners can't demote or deactivate themselves.

## CSRF
State-changing requests must be `application/json`. They are refused when `Sec-Fetch-Site` is cross-site
or same-site, or when `Origin` differs from the host (or from `PUBLIC_ORIGIN` behind a proxy). This applies to sign-in too.

## Rate limits (HTTP 429 with `Retry-After` and `RateLimit-*` headers)
| Scope | Limit |
|---|---|
| Any `/api` request, per IP | 600 / minute |
| Sign-in, per IP | 20 / 15 minutes |
| Sign-in, per email | 10 / 15 minutes |
| Signed-in user | 120 / minute |
| AI runs, per user | 10 / minute |
| Approvals, re-auth, account changes, per user | 30 / minute |

Counters are kept in PostgreSQL, so they hold across server processes. Behind a reverse proxy, set
`TRUST_PROXY=true` so the client IP comes from the proxy's `X-Forwarded-For` entry.

## Emergency stop
The red **Emergency stop** button (owner or manager) immediately blocks Claude calls, scheduled jobs, the
`/api/ai/*` routes (HTTP 423) and execution of approved actions. Only the owner can resume, after step-up.
If the stop flag cannot be read, the system treats itself as stopped. Every change is emailed and audited.

## Backups
`BACKUP_PASSPHRASE` turns on a nightly encrypted backup (AES-256-GCM, scrypt-derived key, random salt) emailed
to the owner, and an owner-only download (step-up, audited). Sessions, login tokens and rate-limit counters
are not included. Restore with `npm run db:restore`. The full pre-deployment review is in
[`security-review.md`](security-review.md).

## Audit
Sign-ins, failures, lockouts, re-authentication, every user and token change, and every approval step go
into the hash-chained `audit_log`, which the database won't let anyone edit or delete. Secrets are redacted before writing.
