-- P5 follow-up: an owner who is out of good standing (GitLab blocked them, or
-- they were removed) — recorded by the owner sweep / a revoked session and
-- cleared by a fresh grant. Migration-view F11 secrets (`legacy:secret:…`)
-- have no status of their own; their derived status reads this row.
CREATE TABLE credential_owner_standing (
  user_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL CHECK (reason IN ('owner_blocked', 'owner_deleted')),
  updated_at TEXT NOT NULL
);
