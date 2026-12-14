-- MBT Global Commerce: Stage 2
-- Password + MFA authentication, server-side sessions, service-account API tokens,
-- rate-limit counters, demand history, and order fields the order sync needs.
-- Never edit this file once applied; add 003_... instead.

BEGIN;

-- ---------------------------------------------------------------- users
-- API tokens move to their own table (several per service account, revocable).
ALTER TABLE users DROP COLUMN token_hash;

ALTER TABLE users
  ADD COLUMN is_service_account   BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN password_hash        TEXT,          -- scrypt, self-describing (algo$params$salt$hash)
  ADD COLUMN mfa_secret_enc       TEXT,          -- TOTP secret, AES-256-GCM encrypted with MFA_ENCRYPTION_KEY
  ADD COLUMN mfa_enabled          BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN mfa_last_step        BIGINT,        -- last accepted TOTP time step (replay protection)
  ADD COLUMN failed_login_count   INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_count >= 0),
  ADD COLUMN locked_until         TIMESTAMPTZ,
  ADD COLUMN last_login_at        TIMESTAMPTZ,
  ADD COLUMN password_changed_at  TIMESTAMPTZ,
  ADD CONSTRAINT users_password_needs_email   CHECK (password_hash IS NULL OR email IS NOT NULL),
  ADD CONSTRAINT users_service_no_password    CHECK (NOT is_service_account OR password_hash IS NULL),
  ADD CONSTRAINT users_owner_is_human         CHECK (role <> 'owner' OR NOT is_service_account),
  ADD CONSTRAINT users_ai_agent_is_service    CHECK (role <> 'ai_agent' OR is_service_account),
  ADD CONSTRAINT users_mfa_needs_secret       CHECK (NOT mfa_enabled OR mfa_secret_enc IS NOT NULL);

-- The AI operations engine is a service account so its approval requests are attributable.
INSERT INTO users (id, email, display_name, role, is_service_account)
VALUES ('00000000-0000-4000-8000-00000000a1a1', NULL, 'MBT AI Operations', 'ai_agent', TRUE)
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------- sessions
-- Only a SHA-256 of the session id is stored; the raw id lives in the browser cookie.
CREATE TABLE sessions (
  id_hash             CHAR(64) PRIMARY KEY,
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at          TIMESTAMPTZ NOT NULL,
  last_seen_at        TIMESTAMPTZ NOT NULL,
  expires_at          TIMESTAMPTZ NOT NULL,         -- absolute lifetime
  reauthenticated_at  TIMESTAMPTZ NOT NULL,         -- step-up for approvals and user management
  revoked_at          TIMESTAMPTZ,
  ip                  TEXT,
  user_agent          TEXT,
  CHECK (expires_at > created_at)
);
CREATE INDEX sessions_user_active_idx ON sessions(user_id) WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------- API tokens (service accounts)
CREATE TABLE api_tokens (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  token_hash    CHAR(64) NOT NULL UNIQUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ,
  expires_at    TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ
);

-- ---------------------------------------------------------------- rate limits (fixed window counters)
CREATE TABLE rate_limits (
  key           TEXT NOT NULL,
  window_start  TIMESTAMPTZ NOT NULL,
  count         INTEGER NOT NULL CHECK (count > 0),
  PRIMARY KEY (key, window_start)
);
CREATE INDEX rate_limits_window_idx ON rate_limits(window_start);

-- ---------------------------------------------------------------- demand history (inventory planning)
CREATE TABLE product_demand (
  product_id       UUID PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  avg_daily_sales  NUMERIC(10,3) NOT NULL DEFAULT 0 CHECK (avg_daily_sales >= 0),
  lead_time_days   INTEGER NOT NULL DEFAULT 14 CHECK (lead_time_days >= 0),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- orders
ALTER TABLE orders
  ADD COLUMN shipping_cost_cents BIGINT NOT NULL DEFAULT 0 CHECK (shipping_cost_cents >= 0),  -- our outbound cost
  ADD COLUMN stock_applied TEXT NOT NULL DEFAULT 'none'
    CHECK (stock_applied IN ('none', 'reserved', 'fulfilled', 'released'));                  -- idempotent re-sync

-- ---------------------------------------------------------------- approvals
ALTER TABLE approval_requests ADD COLUMN requested_by_role user_role;
UPDATE approval_requests a SET requested_by_role = u.role FROM users u WHERE u.id = a.requested_by;
ALTER TABLE approval_requests ALTER COLUMN requested_by_role SET NOT NULL;
-- Separation of duties, enforced by the database as well as the service:
-- only an owner may decide on a request they raised themselves.
ALTER TABLE approval_requests ADD CONSTRAINT approvals_no_self_decision
  CHECK (decided_by IS NULL OR decided_by <> requested_by OR requested_by_role = 'owner');
CREATE INDEX approval_created_idx ON approval_requests(created_at DESC);

-- ---------------------------------------------------------------- default stock location
INSERT INTO locations (name, kind) VALUES ('Primary', 'merchant') ON CONFLICT (name) DO NOTHING;

COMMIT;
