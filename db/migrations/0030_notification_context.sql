-- A single notification can represent both an assignment and a request for review.
ALTER TABLE notifications ADD COLUMN review_requested INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE notifications SET review_requested = 1 WHERE reason = 'review';
--> statement-breakpoint
-- Retain the posted text until delivery, even if the reply is edited before the first claim.
ALTER TABLE pending_reply_webhooks ADD COLUMN posted_content TEXT;
