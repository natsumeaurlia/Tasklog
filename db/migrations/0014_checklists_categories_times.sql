-- Statuses kept off the board, coloured and ordered categories, several categories per issue, issue checklists,
-- and an optional time of day for start and due dates. Everything is added with defaults; existing rows keep their meaning.
ALTER TABLE statuses ADD COLUMN hidden_on_board INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE categories ADD COLUMN color TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE categories ADD COLUMN display_order INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS issue_categories (
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  PRIMARY KEY (issue_id, category_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_issue_categories_category ON issue_categories(category_id, issue_id);
--> statement-breakpoint
INSERT OR IGNORE INTO issue_categories (issue_id, category_id)
SELECT id, category_id FROM issues WHERE category_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS issue_checklists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_issue_checklists_issue ON issue_checklists(issue_id, position);
--> statement-breakpoint
-- '' in a time column means the date has no time.
CREATE TABLE IF NOT EXISTS issue_checklist_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checklist_id INTEGER NOT NULL REFERENCES issue_checklists(id) ON DELETE CASCADE,
  content TEXT NOT NULL DEFAULT '',
  checked INTEGER NOT NULL DEFAULT 0,
  assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  start_date TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL DEFAULT '',
  start_time TEXT NOT NULL DEFAULT '',
  due_time TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_issue_checklist_items_checklist ON issue_checklist_items(checklist_id, position);
--> statement-breakpoint
ALTER TABLE issues ADD COLUMN start_time TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE issues ADD COLUMN due_time TEXT NOT NULL DEFAULT '';
