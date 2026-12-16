ALTER TABLE notifications ADD COLUMN reply_email_origin TEXT;
--> statement-breakpoint
ALTER TABLE notifications ADD COLUMN reply_email_due INTEGER;
--> statement-breakpoint
ALTER TABLE notifications ADD COLUMN reply_email_attempts INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE notifications ADD COLUMN reply_email_key TEXT;
--> statement-breakpoint
CREATE INDEX idx_pending_reply_mail_due ON notifications(reply_email_due) WHERE reply_email_pending = 1;
--> statement-breakpoint
-- A delayed notification must never send the edited text or use a changed audience.
CREATE TRIGGER discard_edited_reply_mail
AFTER UPDATE OF content, is_internal ON issue_comments
WHEN OLD.content IS NOT NEW.content OR OLD.is_internal IS NOT NEW.is_internal
BEGIN
  UPDATE notifications SET reply_email_pending = 0, reply_email_claim = NULL,
    reply_email_due = NULL, reply_email_origin = NULL, reply_email_key = NULL
  WHERE comment_id = OLD.id AND reply_email_pending = 1;
END;
