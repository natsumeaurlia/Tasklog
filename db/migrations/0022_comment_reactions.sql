CREATE TABLE IF NOT EXISTS comment_reactions (
  comment_id INTEGER NOT NULL REFERENCES issue_comments(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  PRIMARY KEY (comment_id, user_id)
);
--> statement-breakpoint
-- Changing a reaction updates the same bell entry, even on a retried swipe.
CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_reaction
  ON notifications(comment_id, sender_id) WHERE reason = 'reaction';
