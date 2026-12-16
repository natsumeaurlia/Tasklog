-- Older receipts cannot prove that an undo is still safe.
ALTER TABLE comment_reply_requests ADD COLUMN read_version INTEGER;
--> statement-breakpoint
ALTER TABLE notifications ADD COLUMN reply_email_claim TEXT;
--> statement-breakpoint
-- Keep the original request bytes only while a delivery is pending.
ALTER TABLE pending_reply_webhooks ADD COLUMN request_body TEXT;
