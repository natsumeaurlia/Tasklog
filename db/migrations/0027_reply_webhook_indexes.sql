CREATE INDEX IF NOT EXISTS idx_reply_webhooks_ready ON pending_reply_webhooks(lease_until) WHERE attempts < 3;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_reply_webhooks_exhausted ON pending_reply_webhooks(lease_until) WHERE attempts >= 3;
