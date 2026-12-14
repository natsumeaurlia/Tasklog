-- Several categories per issue. `issues.category_id` stays the primary one, and `issue_categories` holds the others.
-- Readers merge the two, so the category an old Worker clears or replaces in `issues.category_id` during a deploy
-- rollout is not kept in a row here.
CREATE TABLE IF NOT EXISTS issue_categories (
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  PRIMARY KEY (issue_id, category_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_issue_categories_category ON issue_categories(category_id, issue_id);
