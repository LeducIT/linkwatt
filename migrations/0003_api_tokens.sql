-- Revocable Bearer tokens for programmatic read-only (API/MCP) and push-ingest clients.
-- Additive migration: preserves all existing v1 and v2 tables.

CREATE TABLE api_token (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
  token_prefix TEXT NOT NULL CHECK (length(token_prefix) BETWEEN 1 AND 32),
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  scope TEXT NOT NULL CHECK (scope IN ('read', 'push')),
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE INDEX idx_api_token_active_prefix ON api_token (token_prefix) WHERE revoked_at IS NULL;
