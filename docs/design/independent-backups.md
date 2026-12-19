# Design: independent encrypted backups, 3-2-1 (F6)

**Status: proposal for the owner's review. Nothing here is implemented, and no account or paid resource has been
created.** Building it needs the owner's approval of this design and of any provider sign-up.

## 1. Today

| Copy | Where | Independent of Railway? |
|---|---|---|
| Live database | Railway PostgreSQL | No |
| Nightly encrypted `.mbtbak` | Email attachment (owner's mailbox) | Yes, but one mailbox, no retention rules, and a 40 MB attachment limit |
| Occasional download | Wherever the owner saves it | Yes, manual |

The 3-2-1 rule asks for **3** copies, on **2** different kinds of storage, **1** of them off-site, and here it should
also be with a different company. Today's email copy is a good start but is a single point of failure, so it does
not meet the rule.

## 2. Proposed design

| Copy | Kind | Company | How |
|---|---|---|---|
| 1. Live database | Database | Railway | As today |
| 2. Nightly encrypted file in object storage | Object storage, versioned and locked | Backblaze B2 (recommended) or Cloudflare R2 | New: uploaded by the nightly backup job |
| 3. Nightly email attachment | Email | The owner's mail provider | As today, kept while backups are small |
| 4. Monthly offline copy | USB drive or laptop | The owner | Manual, checked with `npm run backup:verify` |

**Upload.** The nightly job (03:00 UTC) already creates the encrypted file. It would also:
1. check the file it just made with `verifyBackup` in memory, so a broken backup is never stored as a good one;
2. upload it to `daily/mbt-backup-YYYY-MM-DD-HH-MM.mbtbak`, and on the 1st of each month also to `monthly/…`;
3. record the object's name and checksum in the job result (Activity page).

**Encryption.** Files are already encrypted before they leave the server (AES-256-GCM; see F8 for key strength). The
provider never sees the passphrase. Provider-side encryption at rest is enabled as well.

**Credentials.** The server gets an **upload-only** key: it can add files, but cannot read, list, overwrite or
delete them. A stolen server or Railway account therefore cannot destroy the off-site copies. The owner keeps a
separate read key in the password manager, for restores only. Keys live only in Railway's sealed variables and the
password manager; they never enter the code or the repository.

**Versioning, retention and deletion protection.**
- Bucket versioning on.
- Object Lock (B2) or Bucket Locks (R2): every object is locked against deletion and overwrite for its retention
  period, even by the account owner (compliance mode). Proposed periods:
  - daily copies kept 35 days;
  - monthly copies kept 13 months.
- Lifecycle rules remove objects only after their lock expires.
- The storage account has its own two-step verification, and is not shared with anything else.

**Failure alerts.**
- Upload failure fails the backup job. With F4 it is retried (up to 3 attempts), then all owners are emailed.
- A daily freshness check: if the newest uploaded backup is older than 26 hours, the owners are emailed. This
  catches the job silently not running.
- The daily summary gains one line: "Last off-site backup: <time>, <size>."

**Restore.** Download with the read key (provider web console or `b2`/`aws` command line), then follow
`docs/disaster-recovery.md` as today.

## 3. Storage size and cost estimates

Backups are small: today's file is a few kilobytes, because the business has little data yet. For planning:

| Stage | One backup | Kept (35 daily + 13 monthly) | Total stored |
|---|---|---|---|
| Today | under 1 MB | 48 | under 50 MB |
| Growing (about 10,000 orders) | about 20 MB | 48 | about 1 GB |
| Large (about 100,000 orders) | about 200 MB | 48 | about 10 GB |

Monthly cost by provider (list prices; confirm on each provider's pricing page before signing up):

| Provider | Price | Free allowance | Lock against deletion | Today | Growing (1 GB) | Large (10 GB) |
|---|---|---|---|---|---|---|
| **Backblaze B2** (recommended) | $6.95 per TB-month ([pricing](https://www.backblaze.com/cloud-storage/pricing)) | First 10 GB free; downloads free up to 3× stored | Object Lock, no extra cost | **$0** | **$0** | **$0** (about $0.07 beyond 10 GB) |
| **Cloudflare R2** | $0.015 per GB-month ([pricing](https://developers.cloudflare.com/r2/pricing/)) | 10 GB-month free; downloads always free | Bucket Locks (confirm current support on Cloudflare's docs) | $0 | $0 | $0 to $0.15 |
| Amazon S3 Standard | about $0.023 per GB-month (from memory; confirm) | Limited, depends on account age | Object Lock | about $0.01 | about $0.03 | about $0.25 |
| Wasabi | about $7 per TB-month with a 1 TB minimum (from memory; confirm) | None | Object Lock | about $7 | about $7 | about $7 |
| Railway Pro (volume backups) | $20 per month plan | Includes $20 usage | Not independent: same company | $20 | $20 | $20 |

Request charges (uploads, checks) at one or two uploads a day are far inside every provider's free allowance.

**Recommendation:** Backblaze B2.
- It is free at today's size and likely to stay under $1 a month for years.
- It offers Object Lock at no extra cost and has a simple upload-only key type.
- It is a different company from Railway and from the mail provider.

A payment card is usually required to enable Object Lock and to go beyond the free tier. Nothing is created
until you approve.

## 4. What implementation would add (for review, not built)

- A small S3-compatible upload client.
  - Either the official `@aws-sdk/client-s3` package (works with B2 and R2), or a signed `fetch` with no new
    dependency. I recommend the official package for correctness.
  - Tests use an injected fake, per the project rule that tests never touch the network.
- Variables:
  - `OFFSITE_BACKUP_ENDPOINT`, `OFFSITE_BACKUP_BUCKET`, `OFFSITE_BACKUP_KEY_ID`;
  - `OFFSITE_BACKUP_KEY` (sealed);
  - no read or delete key on the server.
- Backup job: verify, then upload daily (and monthly on the 1st), then email; any failure fails the job (and with
  F4 it is retried, then the owners are told).
- A freshness job and an "off-site backup" line in the daily summary.
- `docs/disaster-recovery.md`: how to download from B2 and restore.
- Tests:
  - upload naming and monthly copies;
  - verify-before-upload, where a broken file is never uploaded;
  - failure handling and the freshness alert;
  - no key ever appears in logs or the Activity page.

## 5. Your manual steps, only after approval

1. Create a Backblaze account with two-step verification on. Add a card only if you choose to enable Object Lock
   or expect to pass 10 GB.
2. Create a private bucket with versioning and Object Lock on (default retention 35 days, compliance mode).
3. Create two application keys:
   - an upload-only key limited to that bucket, which goes into Railway's sealed variables;
   - a read-only key, which goes into your password manager.
4. Give me only the bucket name and endpoint. The keys go straight into Railway and your password manager, never
   into chat.

## 6. Decisions for the owner

1. Approve this design, change it, or reject it.
2. Provider: Backblaze B2 (recommended), Cloudflare R2, or another.
3. Retention: 35 daily and 13 monthly (recommended), or other periods.
4. Keep the nightly email copy as well? (Recommended: yes, while backups are under 20 MB.)
