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
-- Invalidate earlier completion and undo requests even on the first handoff.
CREATE TRIGGER IF NOT EXISTS reopen_personal_work_insert
AFTER INSERT ON issue_ball_holders WHEN NEW.user_id IS NOT NULL
BEGIN
  INSERT INTO personal_work (user_id, issue_id) VALUES (NEW.user_id, NEW.issue_id)
  ON CONFLICT(user_id, issue_id) DO UPDATE SET completed = 0, version = personal_work.version + 1
  WHERE personal_work.user_id = NEW.user_id AND personal_work.issue_id = NEW.issue_id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS reopen_personal_work_update
AFTER UPDATE OF user_id ON issue_ball_holders WHEN NEW.user_id IS NOT NULL AND NEW.user_id IS NOT OLD.user_id
BEGIN
  INSERT INTO personal_work (user_id, issue_id) VALUES (NEW.user_id, NEW.issue_id)
  ON CONFLICT(user_id, issue_id) DO UPDATE SET completed = 0, version = personal_work.version + 1
  WHERE personal_work.user_id = NEW.user_id AND personal_work.issue_id = NEW.issue_id;
END;
