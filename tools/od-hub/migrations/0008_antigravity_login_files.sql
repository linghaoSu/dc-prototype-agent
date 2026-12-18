-- Antigravity CLI (`antigravity`) joins the login-file table
-- (`antigravity/antigravity-oauth-token`, written when
-- `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`).
-- SQLite cannot alter a CHECK constraint in place, so the table is rebuilt
-- with the expanded agent allowlist while preserving all existing rows.
CREATE TABLE user_credential_files_v8 (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent TEXT NOT NULL CHECK (agent IN ('codex', 'claude', 'cursor-agent', 'antigravity')),
  file_key TEXT NOT NULL CHECK (length(file_key) BETWEEN 1 AND 64),
  method TEXT NOT NULL CHECK (method IN ('oauth_file', 'config')),
  value_enc BLOB NOT NULL,
  key_id TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL CHECK (updated_by IN ('control', 'run')),
  disabled_reason TEXT CHECK (disabled_reason IS NULL OR disabled_reason IN ('owner_blocked', 'owner_deleted', 'unavailable')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, agent, file_key)
);
INSERT INTO user_credential_files_v8
  SELECT user_id, agent, file_key, method, value_enc, key_id, bytes, fingerprint, revision,
         updated_by, disabled_reason, created_at, updated_at
  FROM user_credential_files;
DROP TABLE user_credential_files;
ALTER TABLE user_credential_files_v8 RENAME TO user_credential_files;
CREATE INDEX user_credential_files_key_id ON user_credential_files (key_id);
