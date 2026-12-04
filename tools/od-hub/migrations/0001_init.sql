-- Design Loom Hub schema epoch 2.
--
-- Epoch 2 is fresh-only: sqlite-store.ts accepts an empty database or one
-- carrying the exact epoch-2 marker. This file therefore declares the current
-- schema directly; it contains no historical table rebuilds, data backfills,
-- or retired collaboration-provider structures.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  gitlab_id BIGINT UNIQUE,
  gitlab_username TEXT,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  avatar_url TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE oauth_grants (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  access_token_enc BLOB,
  refresh_token_enc BLOB,
  key_id TEXT,
  access_expires_at TEXT,
  scope TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('control', 'runtime')),
  device_label TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  expires_at TEXT,
  revoked_at TEXT
);

CREATE TABLE device_auths (
  device_code_hash TEXT PRIMARY KEY,
  user_code TEXT NOT NULL UNIQUE,
  gitlab_device_code_enc BLOB,
  key_id TEXT,
  verification_uri TEXT,
  verification_uri_complete TEXT,
  interval_s INTEGER NOT NULL DEFAULT 5,
  status TEXT NOT NULL,
  user_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_polled_at TEXT
);

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  gitlab_kind TEXT NOT NULL CHECK (gitlab_kind IN ('personal', 'team')),
  gitlab_id BIGINT UNIQUE,
  name TEXT NOT NULL,
  icon_key TEXT,
  lifecycle_state TEXT NOT NULL DEFAULT 'active'
    CHECK (lifecycle_state IN ('active', 'locked', 'deleting', 'deleted')),
  updated_at TEXT NOT NULL
);

CREATE TABLE workspace_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  member_id TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  gitlab_access_level INTEGER NOT NULL CHECK (gitlab_access_level IN (20, 30, 40, 50)),
  display_name TEXT,
  avatar_url TEXT,
  seen_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE workspace_settings (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  merge_policy TEXT NOT NULL CHECK (merge_policy IN ('direct_merge', 'requires_approval')),
  required_approvals INTEGER NOT NULL DEFAULT 1 CHECK (required_approvals BETWEEN 1 AND 10),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  updated_by TEXT NOT NULL REFERENCES users(id),
  updated_at TEXT NOT NULL
);

CREATE TABLE adopted_groups (
  gitlab_group_id BIGINT PRIMARY KEY,
  adopted_by TEXT NOT NULL REFERENCES users(id),
  adopted_at TEXT NOT NULL
);

CREATE TABLE blobs (
  sha256 TEXT PRIMARY KEY,
  size BIGINT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE resources (
  workspace_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  owner_member_id TEXT,
  metadata TEXT,
  published_version INTEGER NOT NULL DEFAULT 0,
  published_version_id TEXT,
  manifest_digest TEXT,
  manifest_entry_count INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT,
  deleted_at TEXT,
  PRIMARY KEY (workspace_id, resource_id)
);

CREATE TABLE resource_versions (
  workspace_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  version_id TEXT NOT NULL,
  manifest TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  entry_count INTEGER NOT NULL,
  created_by_member_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, resource_id, version),
  UNIQUE (workspace_id, resource_id, version_id)
);

CREATE TABLE team_projects (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  owner_member_id TEXT,
  display_name TEXT,
  sync_state TEXT,
  last_synced_version_id TEXT,
  published_version_id TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (workspace_id, project_id)
);

CREATE TABLE pull_receipts (
  nonce TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  resource_id TEXT,
  viewer_member_id TEXT NOT NULL,
  owner_member_id TEXT,
  version INTEGER NOT NULL,
  version_id TEXT,
  manifest_digest TEXT,
  authorized_at TEXT,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);

CREATE TABLE comments (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  body TEXT NOT NULL,
  author_member_id TEXT,
  ref TEXT,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL,
  server_received_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, project_id, id),
  UNIQUE (workspace_id, project_id, seq)
);

CREATE TABLE comment_seq (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  latest_seq BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, project_id)
);

CREATE TABLE events_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT,
  user_id TEXT,
  topic TEXT NOT NULL,
  event_name TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  published_at TEXT
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor_user_id TEXT,
  actor_member_id TEXT,
  workspace_id TEXT,
  action TEXT NOT NULL,
  target TEXT,
  ip TEXT,
  user_agent TEXT,
  details TEXT
);

CREATE TABLE browser_sessions (
  code_hash TEXT PRIMARY KEY,
  code_challenge TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  redirect_uri TEXT NOT NULL,
  device_label TEXT NOT NULL,
  control_key_id TEXT REFERENCES api_keys(id),
  runtime_key_id TEXT REFERENCES api_keys(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  consumed_result TEXT CHECK (consumed_result IN ('exchanged', 'pkce_mismatch', 'redirect_mismatch', 'expired'))
);

CREATE TABLE user_secrets (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  value_enc BLOB NOT NULL,
  key_id TEXT NOT NULL,
  tail TEXT NOT NULL CHECK (length(tail) <= 4),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, name)
);

CREATE TABLE user_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  settings_json TEXT NOT NULL CHECK (length(settings_json) <= 32768),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at TEXT NOT NULL
);

CREATE TABLE user_credential_files (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent TEXT NOT NULL CHECK (agent IN ('codex', 'opencode', 'claude')),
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

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  workspace_id TEXT,
  message_key TEXT,
  type_name TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  cta_label TEXT,
  cta_url TEXT,
  payload TEXT,
  published_at TEXT NOT NULL,
  read_at TEXT
);

CREATE TABLE sync_digests (
  workspace_id TEXT PRIMARY KEY,
  catalog_token TEXT NOT NULL,
  members_token TEXT NOT NULL,
  context_token TEXT NOT NULL
);

CREATE INDEX events_outbox_unpublished ON events_outbox (published_at, id);
CREATE INDEX api_keys_user ON api_keys (user_id, revoked_at);
CREATE INDEX workspace_members_user ON workspace_members (user_id);
CREATE INDEX resources_workspace_live ON resources (workspace_id, deleted_at);
CREATE INDEX team_projects_resource ON team_projects (workspace_id, resource_id);
CREATE INDEX pull_receipts_project ON pull_receipts (workspace_id, project_id, viewer_member_id);
CREATE INDEX comments_project_seq ON comments (workspace_id, project_id, seq);
CREATE INDEX comments_ref ON comments (workspace_id, project_id, ref, seq);
CREATE INDEX audit_log_at ON audit_log (at, id);
CREATE INDEX audit_log_workspace ON audit_log (workspace_id, id);
CREATE INDEX audit_log_actor ON audit_log (actor_user_id, id);
CREATE INDEX audit_log_action ON audit_log (action, id);
CREATE INDEX browser_sessions_expires ON browser_sessions (expires_at);
CREATE INDEX browser_sessions_control_key ON browser_sessions (control_key_id);
CREATE INDEX browser_sessions_runtime_key ON browser_sessions (runtime_key_id);
CREATE INDEX user_secrets_key_id ON user_secrets (key_id);
CREATE INDEX user_credential_files_key_id ON user_credential_files (key_id);
CREATE INDEX messages_user_read_published ON messages (user_id, read_at, published_at);
CREATE INDEX messages_user_key ON messages (user_id, message_key);
