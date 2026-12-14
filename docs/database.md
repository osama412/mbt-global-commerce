# Database design

PostgreSQL 16+. The full DDL is `db/migrations/001_initial_schema.sql`, and `tests/schema.test.ts` applies it to a real
Postgres (PGlite) and checks constraints and views.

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
