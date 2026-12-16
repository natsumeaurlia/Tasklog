CREATE TABLE IF NOT EXISTS pending_reply_webhooks (
  reply_id INTEGER NOT NULL REFERENCES issue_comments(id) ON DELETE CASCADE,
  webhook_id INTEGER NOT NULL REFERENCES project_webhooks(id) ON DELETE CASCADE,
  lease_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (reply_id, webhook_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_pending_reply_webhooks_hook ON pending_reply_webhooks(webhook_id);
