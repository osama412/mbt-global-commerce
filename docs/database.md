# Database design

PostgreSQL 16+. The DDL is in numbered migrations: `001_initial_schema.sql` (catalog, stock, orders, approvals, audit)
and `002_auth_and_operations.sql` (sign-in, sessions, API tokens, rate limits, demand history, order sync fields).
`npm run db:migrate` applies pending files in order. Each file commits in one transaction together with its
`schema_migrations` row, under an advisory lock. `tests/schema.test.ts` runs the migrations on a real Postgres (PGlite)
and checks constraints and views. `tests/repositories.test.ts` checks that the Postgres and in-memory repositories behave the same.

**Conventions:** money is `BIGINT` cents, rates are `INTEGER` basis points, and timestamps are `TIMESTAMPTZ`. **Profit margin is
derived** (view `v_product_unit_economics`), never stored, so it can't drift from costs and prices.

```mermaid
erDiagram
  categories ||--o{ products : contains
  suppliers  ||--o{ products : supplies
  products   ||--o{ channel_listings : "listed on"
  products   ||--o{ inventory_levels : stocked
  locations  ||--o{ inventory_levels : holds
  products   ||--o{ inventory_movements : ledger
  orders     ||--o{ order_lines : has
  products   ||--o{ order_lines : sold
  users      ||--o{ approval_requests : requests
  users      ||--o{ sessions : "signs in"
  users      ||--o{ api_tokens : "service tokens"
  products   ||--o| product_demand : "demand history"
  approval_requests ||--o| marketplace_accounts : "enables live"
  categories ||--o{ research_candidates : "researched in"

  products {
    uuid id PK
    text sku UK "MBT-WAT-0001 format"
    text title
    int category_id FK
    int supplier_id FK
    bigint purchase_cost_cents
    bigint inbound_freight_cents
    bigint duties_cents
    bigint other_cost_cents
    bigint landed_cost_cents "GENERATED"
    bigint selling_price_cents
    bigint shipping_cost_cents
    enum fulfillment_method "merchant|dropship|fba|wfs|3pl"
    enum status "research..archived"
  }
  channel_listings {
    uuid product_id FK
    enum channel "shopify|amazon|walmart|ebay"
    int fee_rate_bps "marketplace fee"
    bigint fixed_fee_cents
    bigint price_override_cents
    enum status
  }
  inventory_levels {
    uuid product_id PK
    int location_id PK
    int on_hand
    int reserved "<= on_hand"
    int safety_stock
  }
  orders {
    uuid id PK
    enum channel
    text external_id "UNIQUE with channel"
    enum status
    bigint subtotal_cents
    bigint fees_cents
    bigint refunded_cents
  }
  approval_requests {
    uuid id PK
    text action
    text category "financial|sensitive"
    jsonb payload
    char payload_hash "SHA-256"
    bigint amount_cents
    enum status
    uuid decided_by FK
  }
```

## Required product fields → columns

| Requirement | Column / source |
|---|---|
| SKU | `products.sku` (unique, format-checked) |
| Product title | `products.title` |
| Category | `products.category_id → categories` |
| Supplier | `products.supplier_id → suppliers` |
| Purchase cost | `products.purchase_cost_cents` |
| Landed cost | `products.landed_cost_cents` (generated: purchase + freight + duties + other) |
| Selling price | `products.selling_price_cents` (+ optional per-channel `price_override_cents`) |
| Marketplace fees | `channel_listings.fee_rate_bps` + `fixed_fee_cents` |
| Shipping cost | `products.shipping_cost_cents` |
| Available inventory | `v_inventory_available.available_to_sell` = on_hand − reserved − safety_stock |
| Fulfillment method | `products.fulfillment_method` |
| Product status | `products.status` |
| Profit margin | `v_product_unit_economics.net_profit_cents / price_cents` |

## Integrity rules enforced in the database
- Active products must have a price above zero. Reserved stock can't exceed on-hand stock.
- `orders (channel, external_id)` is unique, so order sync is idempotent.
- An approval can't be `approved` or `rejected` without `decided_by`, and can't be `executed` without `executed_at`.
- `marketplace_accounts.live_enabled` requires seller approval, a credentials reference (a pointer, never the secret) and an approval record.
- `audit_log` rejects UPDATE and DELETE (rules), and each row carries `prev_hash`/`hash`.
- Customer PII is not copied from channels; orders keep `customer_ref` only.
- Separation of duties: `approvals_no_self_decision` stops anyone but an owner from deciding a request they raised.
- Owners are people (`users_owner_is_human`); the `ai_agent` role is always a service account; service accounts have no password.
- Emails are `CITEXT` and unique regardless of case. Two-step verification can't be on without an encrypted secret.
- Sessions and API tokens store only a SHA-256 hash of the secret. Sessions have an absolute expiry after their start.
- `orders.stock_applied` is one of `none|reserved|fulfilled|released`, so re-syncing an order never double-counts stock.

## Stage 2 tables
| Table | Purpose |
|---|---|
| `users` (extended) | `password_hash` (scrypt), `mfa_secret_enc` (AES-256-GCM), `mfa_last_step` (replay guard), lockout fields |
| `sessions` | Server-side sessions: hash of the cookie, idle/absolute expiry, last step-up time, revocation |
| `api_tokens` | Service-account tokens (hash only), expiry, last use, revocation |
| `rate_limits` | Fixed-window counters shared by all server processes |
| `product_demand` | Average daily sales and lead time for reorder planning |
| `schema_migrations` | Applied migration versions |

## Stage 3 tables (migration 003)
| Table | Purpose |
|---|---|
| `auth_tokens` | One-time owner-setup codes and password-reset links: SHA-256 hash only, purpose, expiry, single use (`used_at`) |
| `ai_runs` (extended) | Tokens in/out, cache read/write tokens, cost in micro-dollars, whether the price was known, status incl. `budget_exceeded` |
| `webhook_events` | `(source, delivery_id)` of processed webhooks, so repeats are ignored |

## Stage 4 tables (migration 004)
| Table | Purpose |
|---|---|
| `ops_flags` | The emergency stop: `active`, `reason`, who changed it and when (one row, key `emergency_stop`) |
| `job_runs` | One row per scheduled job and time slot; `UNIQUE (job, slot)` makes each run happen once; status, start/finish, detail, and `attempts` (1–10, migration 006) for automatic retries of jobs that are safe to repeat |
| `ai_runs` (extended) | Status may also be `stopped` (call refused during an emergency stop) |

## Account security (migration 005)
Additive only: one new table. No existing table, column or row changes.

| Table | Purpose |
|---|---|
| `recovery_codes` | Single-use two-step recovery codes: `user_id`, a keyed HMAC-SHA256 `code_hash` (never the code), `created_at`, `used_at`, `revoked_at`. `UNIQUE (user_id, code_hash)`. Rows are marked used or revoked, never deleted by the app. Not included in backups. |
