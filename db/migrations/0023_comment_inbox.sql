ALTER TABLE comment_reactions ADD COLUMN recipient_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE comment_reactions ADD COLUMN responded_at TEXT;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_comment_reactions_recipient ON comment_reactions(recipient_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS comment_inbox_replies (
  notification_id INTEGER PRIMARY KEY REFERENCES notifications(id) ON DELETE CASCADE,
  reply_id INTEGER NOT NULL REFERENCES issue_comments(id) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE notifications ADD COLUMN read_version INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
-- Include changes from the bell, read-all and CLI when checking an inbox undo.
CREATE TRIGGER IF NOT EXISTS notification_read_version
AFTER UPDATE OF is_read ON notifications
WHEN NEW.is_read != OLD.is_read
BEGIN
  UPDATE notifications SET read_version = OLD.read_version + 1 WHERE id = NEW.id;
END;
