CREATE TABLE feishu_intake_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES feishu_links(user_id) ON DELETE CASCADE,
  app_id TEXT NOT NULL,
  tenant_key TEXT NOT NULL,
  open_id TEXT NOT NULL,
  linked_at TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  message_text TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  acknowledged_at INTEGER
);

CREATE INDEX feishu_intake_actor_chat ON feishu_intake_events (user_id, app_id, chat_id, received_at, id)
  WHERE acknowledged_at IS NULL;
CREATE INDEX feishu_intake_received_at ON feishu_intake_events (received_at);
