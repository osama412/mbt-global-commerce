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
- **Your security → Signed-in devices** lists your own live sessions (device, IP address, last active), with this
  device marked. You can sign out any other device, or all of them at once. Each row has an opaque reference,
  never the cookie or its stored hash. The current session can't be ended from that list: use **Sign out**, so
  a stray tap can't lock you out.

## Step-up re-authentication
Approving or rejecting requests, managing users, replacing the authenticator, creating recovery codes and
signing out devices need a password (and code) check within the last 10 minutes. A recovery code can stand in
for the 6-digit code there (it is used up). The dashboard asks for it in place and then retries the action.

## Two-step verification (TOTP, RFC 6238)
- Works with any authenticator app. The secret is encrypted at rest with AES-256-GCM, keyed by `MFA_ENCRYPTION_KEY`, which never goes in the database.
- **Key check.** At start-up the server checks, read-only, that `MFA_ENCRYPTION_KEY` opens every stored two-step secret. If it
  does not (for example after a restore with a different key), the deploy log names the affected roles with masked
  emails and the owners get an email. Sign-in for those accounts is refused with a clear message (HTTP 503,
  `mfa_unavailable`); it is not counted as a failed attempt, never locks the account, changes nothing and is recorded as
  `auth.mfa_key_mismatch`. The fix is to restore the original key, never to reset two-step verification.
- One step of clock drift is allowed. A code can't be used twice.
- **Mandatory for owners and managers** (`mfaRequiredRoles`). Until they enrol, every API call except
  enrolment, sign-out and `/api/me` answers `403 mfa_enrollment_required`, and they can't turn it off for themselves.
- The dashboard does not offer **Turn off** to those roles, and the server refuses it (`409 mfa_required`), even
  through the user-management route. Enrolment can't overwrite a working authenticator either.
- An owner can reset it for another user who lost their device. That person's recovery codes stop working, other
  sessions end, and they get an email. They set it up again at their next sign-in.

### Replacing the authenticator (new phone or app)
**Your security → Replace authenticator** creates a new secret and gives it to the browser sealed
(AES-256-GCM, bound to your account and this session, valid for 10 minutes). Nothing is stored until you enter a
code from the new entry, so your current authenticator keeps working the whole time. On confirmation the secret is
swapped in one update, other devices are signed out, the event is audited, and you get an email. Two-step
verification is never off at any point.

### Recovery codes
- **Your security → Create recovery codes** makes 10 single-use codes: 16 characters from an alphabet without
  look-alikes (0/O, 1/I/L), shown as `XXXX-XXXX-XXXX-XXXX`, about 79 bits each.
- They are shown once. Only an HMAC-SHA256 of each code is stored (`recovery_codes`), keyed with a key derived
  from `MFA_ENCRYPTION_KEY` and bound to the user, so the table alone can't be used to sign in.
- On the sign-in page, **Lost your phone? Use a recovery code** takes one in place of the 6-digit code (spaces,
  dashes and letter case don't matter). Each code works once, even when two attempts arrive together. A wrong code
  counts toward the 5-attempt lock. A recovery code also works for step-up and for a password-reset link.
- **Create a new set** revokes every unused code from the old set in the same transaction. Rows are marked used
  or revoked, never deleted.
- A request to create codes names the set it replaces (`replaces`: that set's time, or null for none). If another
  tap, tab or device changed the set first, the request is refused (409) and changes nothing, so you are never
  shown codes that were already replaced. The button also ignores taps while a request is running. Revocation
  and use times are never dated before the set, even if the clock is behind.
- A reminder appears above every page while you have no codes, or 3 or fewer.

## Alerts
Lockouts, password changes, completed owner setup, emergency stop changes and AI budget warnings are emailed to the owners
(or `ALERT_EMAILS`). Security changes go to the account's own address:
- two-step verification turned on, reset by an owner, or its authenticator replaced;
- recovery codes created, or one used to sign in (with the number left);
- one device, or all other devices, signed out.

These emails never contain codes, secrets or session references. Email failures never block sign-in.

### Checking that an email went out
Every email attempt leaves a record, without the address or the content:
- Activity lists each one as System, `email.sent`, `email.failed` or `email.not_configured`, with the email's
  category (for example `security_recovery_codes_generated`). The full audit record (`/api/audit`) adds
  Resend's message id, the reason for a failure and the number of attempts.
- The Railway log has one line per email: `Email "<category>" accepted by Resend (id ...)`,
  `Email "<category>" not delivered after N attempts: <reason>` or `... not sent: email is not configured`.
- Temporary failures are retried up to 3 times with the same `Idempotency-Key`, Resend's mechanism for safe
  retries, so a retry never sends a duplicate: server errors (5xx), the per-second rate limit (429), timeouts,
  network errors, and an earlier attempt still being processed (409 `concurrent_idempotent_requests`).
  Other refusals (401, 403, 422, a daily or monthly quota) are not retried.

"Accepted by Resend" means Resend took the email for sending. Whether it reached the inbox (delivered,
bounced, marked as spam) is shown only in Resend's Emails list, under the same message id.

To trace a missing email, find its category in Activity, then match the message id in Resend's Emails list,
or the time in Resend's API Logs if it was not delivered.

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
are not included, and neither are recovery codes: after a restore, create a new set. Restore with `npm run db:restore`. The full pre-deployment review is in
[`security-review.md`](security-review.md).

## Audit
Sign-ins, failures, lockouts, re-authentication, every user and token change, and every approval step go
into the hash-chained `audit_log`, which the database won't let anyone edit or delete. Secrets are redacted before writing.
