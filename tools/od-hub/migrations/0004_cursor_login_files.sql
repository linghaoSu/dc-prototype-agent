-- docs/next/agent-access.md: the shipped agents are Codex, Claude and Cursor.
-- Cursor (`cursor-agent`) joins the login-file table (`cursor-agent/auth.json`).
-- SQLite cannot alter a CHECK, so the table is rebuilt with the new agent list.
-- OpenCode login files are dropped, not carried over: no daemon reads them, the
-- API can no longer address them (so their owners could not delete them), and
-- `opencode.json` can hold third-party provider keys.
CREATE TABLE user_credential_files_v4 (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent TEXT NOT NULL CHECK (agent IN ('codex', 'claude', 'cursor-agent')),
  file_key TEXT NOT NULL CHECK (length(file_key) BETWEEN 1 AND 64),
  method TEXT NOT NULL CHECK (method IN ('oauth_file', 'config')),
  value_enc BLOB NOT NULL,
  key_id TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes BETWEEN 1 AND 65536),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
  revision INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL CHECK (updated_by IN ('control', 'run')),
  disabled_reason TEXT CHECK (disabled_reason IN ('owner_blocked', 'owner_deleted', 'unavailable')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, agent, file_key)
);
INSERT INTO user_credential_files_v4
  SELECT user_id, agent, file_key, method, value_enc, key_id, bytes, fingerprint, revision,
         updated_by, disabled_reason, created_at, updated_at
  FROM user_credential_files
  WHERE agent IN ('codex', 'claude');
DROP TABLE user_credential_files;
ALTER TABLE user_credential_files_v4 RENAME TO user_credential_files;
CREATE INDEX user_credential_files_key_id ON user_credential_files (key_id);
-- Stored OpenCode login credentials (P1 `native-login-json` tagged for the
-- removed runner) go the same way, with every binding that names them: the
-- daemon can never inject them again and an `opencode.json` may hold
-- third-party provider keys.
DELETE FROM credential_bindings WHERE credential_id IN (
  SELECT id FROM credentials
  WHERE kind = 'native-login-json'
    AND EXISTS (SELECT 1 FROM json_each(credentials.agents_json) WHERE value = 'opencode')
);
DELETE FROM credentials
WHERE kind = 'native-login-json'
  AND EXISTS (SELECT 1 FROM json_each(credentials.agents_json) WHERE value = 'opencode');
-- Bindings of the removed runner can never route a run again.
DELETE FROM credential_bindings WHERE runner = 'opencode';
-- A next-line hub runs on its OWN database. Never point it at the legacy hub's
-- database: this migration deletes the legacy users' OpenCode data
-- (docs/next/agent-access.md).
