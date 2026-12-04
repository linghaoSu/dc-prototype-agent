-- docs/next/feishu.md §2: Feishu (Lark) account links, slice 1.
-- One link per hub user; one hub user per Feishu account.
--   method 'qr_app': the user scanned a QR code; Feishu's app-registration
--     device flow created a personal agent app for them. app_id is that app's
--     client_id, app_secret_enc its sealed client_secret; no user token.
--   method 'oauth': authorization-code flow against the deployment's own
--     self-built app (optional, FEISHU_APP_ID); user tokens are sealed.
-- Envelopes are TokenCipher blobs whose AAD binds them to this user's row;
-- nothing here is ever returned on the wire.
CREATE TABLE feishu_links (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  method TEXT NOT NULL CHECK (method IN ('qr_app', 'oauth')),
  tenant_brand TEXT NOT NULL CHECK (tenant_brand IN ('feishu', 'lark')),
  app_id TEXT NOT NULL CHECK (length(app_id) BETWEEN 1 AND 128),
  app_secret_enc BLOB,
  open_id TEXT NOT NULL UNIQUE CHECK (length(open_id) BETWEEN 1 AND 128),
  union_id TEXT,
  tenant_key TEXT,
  name TEXT,
  avatar_url TEXT,
  email TEXT,
  scope TEXT NOT NULL DEFAULT '',
  access_token_enc BLOB,
  refresh_token_enc BLOB,
  key_id TEXT NOT NULL,
  access_expires_at TEXT,
  refresh_expires_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('linked', 'needs_reauth')),
  reauth_reason TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  linked_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((method = 'qr_app' AND app_secret_enc IS NOT NULL) OR (method = 'oauth' AND access_token_enc IS NOT NULL AND access_expires_at IS NOT NULL))
);
CREATE INDEX feishu_links_union_id ON feishu_links (union_id);
CREATE INDEX feishu_links_key_id ON feishu_links (key_id);

-- OAuth method only: pending authorizations (hashed state, owner, sealed PKCE
-- verifier). Single use (DELETE ... RETURNING), 10-minute lifetime. The QR
-- method keeps its device code in hub memory only.
CREATE TABLE feishu_link_states (
  state_hash TEXT PRIMARY KEY CHECK (length(state_hash) = 64),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verifier_enc BLOB NOT NULL,
  key_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX feishu_link_states_expires_at ON feishu_link_states (expires_at);
