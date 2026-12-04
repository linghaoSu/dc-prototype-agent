-- specs/current/feishu-requirements.md §2: user authorization on top of a QR link.
-- A qr_app row keeps the scanner's USER token in the existing access/refresh
-- columns (0005 already allows them on qr_app rows). The user authorization
-- fails independently of the app link (a dead user token must not stop bot
-- notifications), so it has its own reason column:
--   user_auth_reason NULL  → usable (or never granted: access_token_enc IS NULL)
--   'refresh_rejected' | 'refresh_expired' | 'key_unavailable' → scan again.
-- union_id (tenant-wide person id from user_info) is checked in the store's
-- write transaction: one person, one hub user.
ALTER TABLE feishu_links ADD COLUMN user_auth_reason TEXT;
ALTER TABLE feishu_links ADD COLUMN user_authorized_at TEXT;

-- specs/current/feishu-requirements.md §4: what the section writer last wrote
-- into a document, kept by the hub (never in agent-writable requirement.json).
--   sections_json: { "<headingBlockId>|_preamble": { heading, fp, bodyFp } }
--   snapshots_json: { "<title>": { nodeToken, docToken, complete } } — makes
--     the "vN 已确认" child node idempotent across retries.
-- Keyed by document, not by user: whoever writes the document updates it.
CREATE TABLE feishu_doc_states (
  doc_token TEXT PRIMARY KEY CHECK (length(doc_token) BETWEEN 1 AND 128),
  sections_json TEXT NOT NULL DEFAULT '{}',
  snapshots_json TEXT NOT NULL DEFAULT '{}',
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

-- specs/current/feishu-requirements.md §3a: hard write guards, enforced by the hub.
-- Where this environment may write at all (empty = every write refused).
-- parent_node_token '' = the whole space. 'my_library' = each user's own library.
CREATE TABLE feishu_write_allowlist (
  space_id TEXT NOT NULL CHECK (length(space_id) BETWEEN 1 AND 128),
  parent_node_token TEXT NOT NULL DEFAULT '' CHECK (length(parent_node_token) <= 128),
  added_by TEXT,
  added_at TEXT NOT NULL,
  PRIMARY KEY (space_id, parent_node_token)
);

-- Each project's requirement-document location (a team wiki space + parent node).
CREATE TABLE feishu_project_targets (
  project_key TEXT PRIMARY KEY CHECK (length(project_key) BETWEEN 1 AND 128),
  space_id TEXT NOT NULL,
  parent_node_token TEXT NOT NULL,
  set_by TEXT,
  set_at TEXT NOT NULL
);

-- Documents this system created: the only documents it will ever write to.
CREATE TABLE feishu_doc_registry (
  doc_token TEXT PRIMARY KEY CHECK (length(doc_token) BETWEEN 1 AND 128),
  node_token TEXT,
  -- The real space id Feishu reported at creation; created_in = 'my_library'
  -- when it was created in the creator's own library (allow-list 'my_library'
  -- then covers it only while it is still in that same space).
  space_id TEXT NOT NULL,
  created_in TEXT,
  parent_node_token TEXT,
  project_key TEXT,
  req_id TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL
);
