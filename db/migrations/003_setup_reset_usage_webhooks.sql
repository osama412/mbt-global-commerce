-- MBT Global Commerce: Stage 3
-- One-time tokens (owner setup codes, password resets), Claude usage and cost tracking,
-- and de-duplication of incoming Shopify webhooks.
-- Never edit this file once applied; add 004_... instead.

BEGIN;

-- ---------------------------------------------------------------- one-time tokens
-- Only a SHA-256 of each token is stored. A token is valid once, until it expires.
--   setup          : first-owner setup code, printed in the server log; no user yet
--   password_reset : emailed reset link for an existing person
CREATE TABLE auth_tokens (
  token_hash  CHAR(64) PRIMARY KEY,
  purpose     TEXT NOT NULL CHECK (purpose IN ('setup', 'password_reset')),
  user_id     UUID REFERENCES users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  CHECK (expires_at > created_at),
  CHECK ((purpose = 'setup') = (user_id IS NULL))
);
CREATE INDEX auth_tokens_live_idx ON auth_tokens(purpose, user_id) WHERE used_at IS NULL;

-- ---------------------------------------------------------------- Claude usage
-- Cost is stored in micro-dollars (1 USD = 1,000,000): a single call usually costs less than a cent.
ALTER TABLE ai_runs
  ADD COLUMN cache_read_tokens   INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  ADD COLUMN cache_write_tokens  INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
  ADD COLUMN cost_micro_usd      BIGINT  NOT NULL DEFAULT 0 CHECK (cost_micro_usd >= 0),
  ADD COLUMN price_known         BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN note                TEXT;
ALTER TABLE ai_runs DROP CONSTRAINT ai_runs_status_check;
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_status_check
  CHECK (status IN ('succeeded', 'failed', 'refused', 'offline', 'invalid', 'budget_exceeded'));
CREATE INDEX ai_runs_created_idx ON ai_runs(created_at);

-- ---------------------------------------------------------------- webhooks
-- Shopify retries deliveries; each webhook id is processed once.
CREATE TABLE webhook_events (
  source       TEXT NOT NULL,
  delivery_id  TEXT NOT NULL CHECK (length(delivery_id) BETWEEN 1 AND 200),
  topic        TEXT NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (source, delivery_id)
);

COMMIT;
