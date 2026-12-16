-- Personal follow-up is independent of the shared status, assignees and ball holder.
CREATE TABLE IF NOT EXISTS personal_work (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  pinned INTEGER NOT NULL DEFAULT 0,
  completed INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, issue_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_personal_work_issue ON personal_work(issue_id);
--> statement-breakpoint
-- A newly handed-off turn must not be hidden by an earlier completion.
CREATE TRIGGER IF NOT EXISTS reopen_personal_work_insert
AFTER INSERT ON issue_ball_holders
BEGIN
  UPDATE personal_work SET completed = 0, version = version + 1
  WHERE user_id = NEW.user_id AND issue_id = NEW.issue_id AND completed = 1;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS reopen_personal_work_update
AFTER UPDATE OF user_id ON issue_ball_holders WHEN NEW.user_id IS NOT OLD.user_id
BEGIN
  UPDATE personal_work SET completed = 0, version = version + 1
  WHERE user_id = NEW.user_id AND issue_id = NEW.issue_id AND completed = 1;
END;
