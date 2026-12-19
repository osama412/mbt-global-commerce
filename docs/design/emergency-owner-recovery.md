# Design: emergency owner recovery (F2)

**Status: proposal for the owner's review. Nothing in this document is implemented.** No command, endpoint, variable
or table described here exists. Building any of it needs the owner's separate approval of this design.

## 1. The problem

The owner signs in with a password and an authenticator code. Today there are three ways back in when the
authenticator is unavailable:

1. one of the 10 single-use recovery codes;
2. another owner resets the account's two-step verification from the dashboard (audited and emailed);
3. nothing else.

So a **sole owner** is locked out for good if any of these happens:

| Scenario | Why today's tools do not help |
|---|---|
| A. Phone lost or wiped **and** recovery codes lost | No other owner exists to reset two-step verification |
| B. Restore with a different `MFA_ENCRYPTION_KEY` (original key lost) | The stored secret cannot be opened, and recovery codes are keyed from the same key; F1 now refuses clearly, but still refuses |
| C. The owner's email account is lost | Password reset needs the authenticator code anyway, so this alone is not a lockout; combined with A it is |
| D. The owner is unavailable for a long time (illness, emergency) | No second person can act, by design |

## 2. Goals and non-goals

**Goals**
- A sole owner who still controls the **infrastructure** (Railway and GitHub accounts, both with their own
  two-step verification) can regain access to the dashboard.
- Every step is slow on purpose, loud (emails to every owner and alert address), and recorded in the tamper-evident
  audit log.
- Nobody who controls only the dashboard, only the email inbox, or only a backup file can use it.

**Non-goals (never built)**
- No master password, universal code, or "support" account.
- No HTTP endpoint for recovery: it cannot be reached from the internet.
- No environment variable that turns two-step verification off or skips the password.
- No recovery by email link or SMS alone (email or phone-number takeover would become account takeover).
- No way to create a second owner while one exists, other than the existing dashboard flow.

## 3. Root of trust

Whoever controls the Railway project can already read and change the database directly. Recovery therefore adds no
new power if it **requires that same access**, and it adds safety by making the change visible and delayed rather
than a silent database edit. The design makes the Railway account (and GitHub, which deploys the code) the root of
trust, so those accounts must be protected:

- Railway: two-step verification on, no shared logins, no other project members.
- GitHub: two-step verification on, GitHub's own recovery codes kept offline.

## 4. Proposed procedure

A command-line tool, `npm run owner:recover`, that runs only where the database is directly reachable (a Railway
shell for the app service, or the owner's laptop over the verified TLS connection from F3). It is never part of the
web server.

**Step 1: request** (`owner:recover -- request --email <owner email>`)
- Checks that the email belongs to an active owner. Refuses for any other role (owners already reset other people
  from the dashboard).
- Creates a pending request: a random 128-bit completion code is shown **once** on the terminal; only its hash is
  stored, with the time and the earliest completion time.
- Immediately emails **every owner and every alert address**: "An emergency two-step reset was requested for
  <masked email> from server access at <time>. It takes effect after <time>. If this was not you, someone has access
  to your Railway project: sign in and cancel it, then secure Railway." The email has no code and no link that acts.
- Writes `auth.emergency_recovery_requested` to the audit log.

**Waiting period: 24 hours (proposed; the owner chooses)**
- Any owner who can still sign in sees a red banner and can **cancel** with one tap (needs step-up). Cancelling is
  audited and emailed.
- A reminder email goes out halfway through.

**Step 2: complete** (`owner:recover -- complete --email <owner email> --code <code>`), only after the wait
- Requires the same code. Five wrong codes cancel the request.
- For that one owner, in one transaction:
  - clears the stored two-step secret;
  - revokes every recovery code;
  - signs out every session;
  - marks two-step verification as required again.
- **The password is not changed and is still required.** The owner signs in with the password and must immediately
  set up a new authenticator (the existing enrolment flow), then create new recovery codes.
- Emails every owner and alert address, and writes `auth.emergency_recovery_completed`.

**Scenario B (key lost):** the same procedure works, because it clears the secret instead of reading it.
The owner then sets `MFA_ENCRYPTION_KEY` to a new value, saves it in the password manager, and re-enrols.

**Scenario D (owner unavailable):** deliberately not solved by software. Recommended instead: name a trusted
person as a second owner now (they need their own sign-in and authenticator), or keep a sealed envelope with the
recovery codes and Railway access in a safe or with a lawyer.

## 5. Threats considered

| Attacker has | Can they use this? | Why |
|---|---|---|
| The owner's password only | No | Needs Railway access to run the command |
| The owner's email inbox | No | The email carries no code or link; it only warns |
| A backup file and its passphrase | No | Backups contain no recovery state; the command needs the live database |
| Railway access (stolen account) | Only after 24 hours, with every owner warned at once | They could already edit the database directly; recovery makes that visible and delayed. The real defence is Railway's own two-step verification |
| A dashboard session (stolen cookie) | No | No dashboard path starts a recovery; cancelling is the only dashboard action |
| Someone reading the server logs | No | The code is printed only on the operator's terminal, never logged; only its hash is stored |

## 6. What it would add (for review, not built)

- Migration: `owner_recovery_requests` (user, code hash, requested/earliest/completed/cancelled times, attempts).
- CLI `src/cli/owner-recover.ts`, with `request`, `complete`, `status` and `cancel` subcommands.
- Dashboard: banner and cancel button (owner-only, step-up, access-control test).
- Notifier: three emails (requested, reminder, completed or cancelled).
- Tests: the delay is enforced; a wrong code fails; cancel works; the email and audit content holds no secrets;
  non-owners are refused; the password is still required; it never runs from the web server.

## 7. Decisions for the owner

1. Approve this design, change it, or reject it.
2. Waiting period: 24 hours (recommended), 72 hours, or another value.
3. Should completing also require choosing a new password? (Recommended: no. The password was never lost, and
   changing it adds a second thing to remember during an emergency.)
4. Do you want to add a second owner, or a second authenticator device using the same setup code, so this is
   rarely needed?

## 8. Things you can do today, with no code

- Store the setup code of your authenticator in a password manager that supports one-time codes, as a second
  device. Ask before doing this; it changes nothing in production but should be a deliberate choice.
- Print the 10 recovery codes and keep them somewhere safe, away from the phone.
- Keep `MFA_ENCRYPTION_KEY` and `BACKUP_PASSPHRASE` in the password manager (see `docs/disaster-recovery.md`).
- Turn on two-step verification for Railway, GitHub, Resend and the email account.
