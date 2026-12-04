-- P1 credential scopes: stored credentials, scope bindings. Audit rows reuse
-- audit_log (action 'credential_*', target = credential id).

CREATE TABLE credentials (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('native-api-key', 'native-login-json', 'copilot', 'custom-provider')),
  agents_json TEXT NOT NULL DEFAULT '[]',
  env_name TEXT,
  settings_json TEXT NOT NULL DEFAULT '{}',
  value_enc BLOB NOT NULL,
  key_id TEXT NOT NULL,
  tail TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  disabled_reason TEXT,
  verification_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- credential_id may name a migration-view id (`legacy:secret:…`, `legacy:file:…`),
-- so it carries no foreign key; deleting a stored credential removes its bindings
-- in the same transaction.
CREATE TABLE credential_bindings (
  id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('project', 'workspace', 'system')),
  scope_ref TEXT NOT NULL,
  workspace_id TEXT,
  runner TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  model_mapping_json TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (scope_kind, scope_ref, runner, credential_id)
);

CREATE INDEX credentials_owner ON credentials (owner_user_id, created_at);
CREATE INDEX credentials_key_id ON credentials (key_id);
CREATE INDEX credential_bindings_scope ON credential_bindings (scope_kind, scope_ref, runner, position);
CREATE INDEX credential_bindings_credential ON credential_bindings (credential_id);
CREATE INDEX audit_log_target ON audit_log (target, id);
