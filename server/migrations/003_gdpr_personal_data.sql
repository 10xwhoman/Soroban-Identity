-- Issue #1560: off-chain PII tables and the GDPR deletion audit trail.
CREATE TABLE IF NOT EXISTS profiles (
  did         TEXT PRIMARY KEY,
  email       TEXT,
  name        TEXT,
  avatar_url  TEXT,
  avatar_cid  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS linked_accounts (
  id          BIGSERIAL PRIMARY KEY,
  did         TEXT NOT NULL,
  provider    TEXT NOT NULL,
  external_id TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS linked_accounts_did_idx ON linked_accounts (did);

CREATE TABLE IF NOT EXISTS notification_prefs (
  did         TEXT PRIMARY KEY,
  prefs       JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Compliance audit: stores a SHA-256 of the DID, never the plaintext.
CREATE TABLE IF NOT EXISTS gdpr_deletion_audit (
  id          BIGSERIAL PRIMARY KEY,
  did_hash    CHAR(64) NOT NULL,
  actor       TEXT NOT NULL,
  deleted_at  TIMESTAMPTZ NOT NULL,
  tables      JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS gdpr_deletion_audit_did_hash_idx ON gdpr_deletion_audit (did_hash);
