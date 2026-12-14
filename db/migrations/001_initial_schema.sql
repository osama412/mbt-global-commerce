-- MBT Global Commerce: initial schema (PostgreSQL 16+)
-- Money: integer cents (BIGINT). Rates: basis points (INTEGER, 1 bp = 0.01%).
-- Profit margin is DERIVED in v_product_unit_economics, never stored, so it cannot drift.

BEGIN;

CREATE EXTENSION IF NOT EXISTS citext;

CREATE TYPE user_role          AS ENUM ('owner', 'manager', 'analyst', 'ai_agent');
CREATE TYPE sales_channel      AS ENUM ('shopify', 'amazon', 'walmart', 'ebay');
CREATE TYPE fulfillment_method AS ENUM ('merchant', 'dropship', 'fba', 'wfs', '3pl');
CREATE TYPE product_status     AS ENUM ('research', 'draft', 'pending_approval', 'active', 'paused', 'archived');
CREATE TYPE listing_status     AS ENUM ('not_listed', 'draft', 'pending_approval', 'live', 'suppressed', 'ended');
CREATE TYPE order_status       AS ENUM ('pending', 'paid', 'fulfilled', 'partially_refunded', 'refunded', 'cancelled');
CREATE TYPE approval_status    AS ENUM ('pending', 'approved', 'rejected', 'expired', 'executed');

-- ---------------------------------------------------------------- people
CREATE TABLE users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         CITEXT UNIQUE,                 -- requires citext; nullable for service accounts
  display_name  TEXT NOT NULL,
  role          user_role NOT NULL,
  token_hash    TEXT UNIQUE,                   -- SHA-256 of API token; raw token never stored
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- catalog
CREATE TABLE categories (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  parent_id  INTEGER REFERENCES categories(id),
  slug       TEXT NOT NULL UNIQUE
);

CREATE TABLE suppliers (
  id                SERIAL PRIMARY KEY,
  name              TEXT NOT NULL UNIQUE,
  country_code      CHAR(2),
  contact_email     TEXT,
  default_lead_days INTEGER NOT NULL DEFAULT 14 CHECK (default_lead_days >= 0),
  is_verified       BOOLEAN NOT NULL DEFAULT FALSE,
  notes             TEXT
);

CREATE TABLE products (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sku                  TEXT NOT NULL UNIQUE CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{1,38}[A-Z0-9]$'),
  title                TEXT NOT NULL CHECK (length(title) BETWEEN 3 AND 255),
  category_id          INTEGER NOT NULL REFERENCES categories(id),
  supplier_id          INTEGER NOT NULL REFERENCES suppliers(id),
  purchase_cost_cents  BIGINT NOT NULL CHECK (purchase_cost_cents >= 0),
  inbound_freight_cents BIGINT NOT NULL DEFAULT 0 CHECK (inbound_freight_cents >= 0),
  duties_cents         BIGINT NOT NULL DEFAULT 0 CHECK (duties_cents >= 0),
  other_cost_cents     BIGINT NOT NULL DEFAULT 0 CHECK (other_cost_cents >= 0),
  landed_cost_cents    BIGINT GENERATED ALWAYS AS
                         (purchase_cost_cents + inbound_freight_cents + duties_cents + other_cost_cents) STORED,
  selling_price_cents  BIGINT NOT NULL CHECK (selling_price_cents >= 0),
  shipping_cost_cents  BIGINT NOT NULL DEFAULT 0 CHECK (shipping_cost_cents >= 0),
  fulfillment_method   fulfillment_method NOT NULL,
  status               product_status NOT NULL DEFAULT 'draft',
  shopify_product_id   TEXT UNIQUE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (status <> 'active' OR selling_price_cents > 0)
);
CREATE INDEX products_category_idx ON products(category_id);
CREATE INDEX products_status_idx   ON products(status);

-- Per-channel listing + fee schedule (marketplace fees vary by channel and category).
CREATE TABLE channel_listings (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id       UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  channel          sales_channel NOT NULL,
  external_id      TEXT,                                   -- ASIN / Walmart item id / eBay item id / Shopify GID
  fee_rate_bps     INTEGER NOT NULL CHECK (fee_rate_bps BETWEEN 0 AND 10000),
  fixed_fee_cents  BIGINT NOT NULL DEFAULT 0 CHECK (fixed_fee_cents >= 0),
  price_override_cents BIGINT CHECK (price_override_cents >= 0),
  status           listing_status NOT NULL DEFAULT 'not_listed',
  last_synced_at   TIMESTAMPTZ,
  UNIQUE (product_id, channel),
  UNIQUE (channel, external_id)
);

-- ---------------------------------------------------------------- inventory
CREATE TABLE locations (
  id     SERIAL PRIMARY KEY,
  name   TEXT NOT NULL UNIQUE,
  kind   fulfillment_method NOT NULL
);

CREATE TABLE inventory_levels (
  product_id    UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  location_id   INTEGER NOT NULL REFERENCES locations(id),
  on_hand       INTEGER NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  reserved      INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  safety_stock  INTEGER NOT NULL DEFAULT 0 CHECK (safety_stock >= 0),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, location_id),
  CHECK (reserved <= on_hand)
);

-- Append-only movement ledger; inventory_levels is the running balance.
CREATE TABLE inventory_movements (
  id           BIGSERIAL PRIMARY KEY,
  product_id   UUID NOT NULL REFERENCES products(id),
  location_id  INTEGER NOT NULL REFERENCES locations(id),
  delta        INTEGER NOT NULL CHECK (delta <> 0),
  reason       TEXT NOT NULL CHECK (reason IN ('receipt','sale','return','adjustment','cancellation','transfer')),
  reference    TEXT,                       -- order id, PO id, approval id
  actor_id     UUID REFERENCES users(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- orders
CREATE TABLE orders (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel           sales_channel NOT NULL,
  external_id       TEXT NOT NULL,
  status            order_status NOT NULL,
  currency          CHAR(3) NOT NULL DEFAULT 'USD',
  subtotal_cents    BIGINT NOT NULL CHECK (subtotal_cents >= 0),
  shipping_charged_cents BIGINT NOT NULL DEFAULT 0,
  tax_cents         BIGINT NOT NULL DEFAULT 0,
  fees_cents        BIGINT NOT NULL DEFAULT 0,
  refunded_cents    BIGINT NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
  placed_at         TIMESTAMPTZ NOT NULL,
  synced_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Customer PII is NOT copied here; we keep the channel's customer reference only.
  customer_ref      TEXT,
  UNIQUE (channel, external_id)            -- idempotent order sync
);
CREATE INDEX orders_placed_idx ON orders(placed_at);

CREATE TABLE order_lines (
  id                  BIGSERIAL PRIMARY KEY,
  order_id            UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id          UUID REFERENCES products(id),
  sku                 TEXT NOT NULL,
  quantity            INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents    BIGINT NOT NULL CHECK (unit_price_cents >= 0),
  unit_landed_cost_cents BIGINT NOT NULL CHECK (unit_landed_cost_cents >= 0), -- snapshot at sale time
  fulfillment_method  fulfillment_method NOT NULL
);

-- ---------------------------------------------------------------- research & AI
CREATE TABLE research_candidates (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title              TEXT NOT NULL,
  category_id        INTEGER REFERENCES categories(id),
  source             TEXT NOT NULL,             -- 'ai', 'manual'
  est_cost_cents     BIGINT,
  est_price_cents    BIGINT,
  est_margin_bps     INTEGER,
  demand_score       SMALLINT CHECK (demand_score BETWEEN 0 AND 100),
  risk_notes         TEXT,
  decision           TEXT NOT NULL DEFAULT 'open' CHECK (decision IN ('open','shortlisted','rejected','converted')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE ai_runs (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  service        TEXT NOT NULL,                 -- 'product_research', 'listing_generation', ...
  model          TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('succeeded','failed','refused','offline')),
  input_tokens   INTEGER,
  output_tokens  INTEGER,
  output         JSONB,
  approval_ids   UUID[] NOT NULL DEFAULT '{}',   -- approvals this run requested
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- governance
CREATE TABLE approval_requests (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  action          TEXT NOT NULL,
  category        TEXT NOT NULL CHECK (category IN ('financial','sensitive')),
  risk            TEXT NOT NULL CHECK (risk IN ('low','medium','high')),
  summary         TEXT NOT NULL,
  payload         JSONB NOT NULL,
  payload_hash    CHAR(64) NOT NULL,
  amount_cents    BIGINT CHECK (amount_cents >= 0),
  rationale       TEXT NOT NULL,
  requested_by    UUID NOT NULL REFERENCES users(id),
  status          approval_status NOT NULL DEFAULT 'pending',
  decided_by      UUID REFERENCES users(id),
  decided_at      TIMESTAMPTZ,
  decision_note   TEXT,
  executed_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL,
  CHECK (status = 'pending' OR status = 'expired' OR decided_by IS NOT NULL),
  CHECK (status <> 'executed' OR executed_at IS NOT NULL)
);
CREATE INDEX approval_status_idx ON approval_requests(status);

CREATE TABLE marketplace_accounts (
  channel          sales_channel PRIMARY KEY,
  seller_id        TEXT,
  -- Pointer into the secrets manager, never the secret itself.
  credentials_ref  TEXT,
  is_approved      BOOLEAN NOT NULL DEFAULT FALSE,   -- seller account approved by the marketplace
  live_enabled     BOOLEAN NOT NULL DEFAULT FALSE,   -- owner turned on live writes (via approval)
  enabled_by_approval UUID REFERENCES approval_requests(id),
  CHECK (NOT live_enabled OR (is_approved AND credentials_ref IS NOT NULL AND enabled_by_approval IS NOT NULL))
);

-- Hash-chained, append-only audit log.
CREATE TABLE audit_log (
  seq        BIGSERIAL PRIMARY KEY,
  at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_id   TEXT NOT NULL,
  action     TEXT NOT NULL,
  target     TEXT NOT NULL,
  details    JSONB NOT NULL DEFAULT '{}',
  prev_hash  CHAR(64) NOT NULL,
  hash       CHAR(64) NOT NULL UNIQUE
);
CREATE RULE audit_log_no_update AS ON UPDATE TO audit_log DO INSTEAD NOTHING;
CREATE RULE audit_log_no_delete AS ON DELETE TO audit_log DO INSTEAD NOTHING;

-- ---------------------------------------------------------------- derived views
-- Unit economics per product per channel. Margin is computed, never stored.
CREATE VIEW v_product_unit_economics AS
SELECT
  p.sku,
  p.title,
  cl.channel,
  COALESCE(cl.price_override_cents, p.selling_price_cents)                          AS price_cents,
  p.landed_cost_cents,
  ROUND(COALESCE(cl.price_override_cents, p.selling_price_cents) * cl.fee_rate_bps / 10000.0)::BIGINT
    + cl.fixed_fee_cents                                                             AS marketplace_fees_cents,
  p.shipping_cost_cents,
  COALESCE(cl.price_override_cents, p.selling_price_cents)
    - p.landed_cost_cents - p.shipping_cost_cents - cl.fixed_fee_cents
    - ROUND(COALESCE(cl.price_override_cents, p.selling_price_cents) * cl.fee_rate_bps / 10000.0)::BIGINT
                                                                                     AS net_profit_cents
FROM products p
JOIN channel_listings cl ON cl.product_id = p.id;

CREATE VIEW v_inventory_available AS
SELECT p.sku, il.location_id, il.on_hand, il.reserved, il.safety_stock,
       GREATEST(0, il.on_hand - il.reserved - il.safety_stock) AS available_to_sell
FROM inventory_levels il JOIN products p ON p.id = il.product_id;

COMMIT;
