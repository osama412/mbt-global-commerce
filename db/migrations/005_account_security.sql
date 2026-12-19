-- MBT Global Commerce: account security
-- Single-use emergency recovery codes for two-step verification.
-- Additive only: no existing table, row or column is changed.
-- Never edit this file once applied; add 006_... instead.

BEGIN;

-- ---------------------------------------------------------------- recovery codes
-- Only a keyed hash of each code is stored (HMAC-SHA256 under a key derived from
-- MFA_ENCRYPTION_KEY), so the table alone cannot be used to sign in. A code is used at
-- most once (used_at), and generating a new set revokes the old one (revoked_at).
-- Rows are never deleted by the application, so the history stays auditable.
CREATE TABLE recovery_codes (
  id          BIGSERIAL PRIMARY KEY,
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash   CHAR(64) NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  created_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  revoked_at  TIMESTAMPTZ,
  UNIQUE (user_id, code_hash),
  CHECK (used_at IS NULL OR used_at >= created_at),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);
CREATE INDEX recovery_codes_live_idx ON recovery_codes(user_id) WHERE used_at IS NULL AND revoked_at IS NULL;

COMMIT;
