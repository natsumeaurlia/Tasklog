-- A deleted comment must not make an old request eligible to post again.
CREATE TABLE comment_reply_requests (
  notification_id INTEGER NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  reply_id INTEGER NOT NULL,
  PRIMARY KEY (notification_id, request_id)
);
--> statement-breakpoint
ALTER TABLE notifications ADD COLUMN reply_email_pending INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE INDEX idx_pending_reply_mail ON notifications(comment_id) WHERE reply_email_pending = 1;
--> statement-breakpoint
ALTER TABLE pending_reply_webhooks ADD COLUMN delivery_id TEXT;
--> statement-breakpoint
UPDATE pending_reply_webhooks SET delivery_id = lower(hex(randomblob(16))) WHERE delivery_id IS NULL;
--> statement-breakpoint
ALTER TABLE pending_reply_webhooks ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE INDEX idx_pending_reply_due ON pending_reply_webhooks(lease_until);
--> statement-breakpoint
ALTER TABLE webhook_deliveries ADD COLUMN delivery_id TEXT;
--> statement-breakpoint
-- Do not transfer an old reply to a changed subscription, even if it is later re-enabled.
CREATE TRIGGER discard_reconfigured_reply_webhooks
AFTER UPDATE OF url, secret, active, events_json, payload_format, project_id ON project_webhooks
WHEN OLD.url IS NOT NEW.url OR OLD.secret IS NOT NEW.secret OR OLD.active IS NOT NEW.active
  OR OLD.events_json IS NOT NEW.events_json OR OLD.payload_format IS NOT NEW.payload_format OR OLD.project_id IS NOT NEW.project_id
BEGIN
  DELETE FROM pending_reply_webhooks WHERE webhook_id = OLD.id;
END;
--> statement-breakpoint
UPDATE comment_reactions SET recipient_id = (
  SELECT cm.created_by FROM issue_comments cm WHERE cm.id = comment_id AND cm.created_by != comment_reactions.user_id
) WHERE recipient_id IS NULL;
