-- v2 hardening (plan 3.1): refresh-token families, member token cut-offs, per-handle login lockout,
-- and dynamic client registration limits. Every statement is idempotent where SQLite allows it: the two
-- columns are added once, by this file, to a database built from 0001.

ALTER TABLE oauth_refresh_tokens ADD COLUMN family_id TEXT;
ALTER TABLE members ADD COLUMN tokens_valid_after TEXT;

-- Tokens issued before the family was introduced belong to a family of one.
UPDATE oauth_refresh_tokens SET family_id = token_hash WHERE family_id IS NULL;

CREATE INDEX IF NOT EXISTS oauth_refresh_tokens_family ON oauth_refresh_tokens(family_id);

-- Per-handle sign-in failures: after five, the handle is locked for an exponentially growing time.
CREATE TABLE IF NOT EXISTS login_failures (
  handle       TEXT PRIMARY KEY,
  failures     INTEGER NOT NULL,
  locked_until TEXT,
  last_failure TEXT NOT NULL
);

-- Per-address dynamic client registrations in the current hour.
CREATE TABLE IF NOT EXISTS dcr_limits (
  bucket     TEXT PRIMARY KEY,
  attempts   INTEGER NOT NULL,
  expires_at TEXT NOT NULL
);
