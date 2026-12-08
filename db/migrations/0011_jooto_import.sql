-- Where an imported project came from, so the same export is not imported twice and a stopped import can resume.
CREATE TABLE IF NOT EXISTS import_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  source_project_key TEXT NOT NULL,
  project_id INTEGER NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL DEFAULT '',
  has_ids INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'importing' CHECK (status IN ('importing', 'done')),
  user_links_json TEXT NOT NULL DEFAULT '{}',
  summary_json TEXT NOT NULL DEFAULT '{}',
  started_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (source, source_project_key)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS import_refs (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('issue', 'comment', 'attachment')),
  source_key TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  PRIMARY KEY (project_id, kind, source_key)
) WITHOUT ROWID;
--> statement-breakpoint
-- A multipart upload of one large attachment that has not been completed yet.
CREATE TABLE IF NOT EXISTS import_uploads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id INTEGER NOT NULL REFERENCES import_sources(id) ON DELETE CASCADE,
  source_key TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  upload_id TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  parts_json TEXT NOT NULL DEFAULT '[]',
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (import_id, source_key)
);
--> statement-breakpoint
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
CREATE TABLE IF NOT EXISTS issue_checklist_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checklist_id INTEGER NOT NULL REFERENCES issue_checklists(id) ON DELETE CASCADE,
  content TEXT NOT NULL DEFAULT '',
  checked INTEGER NOT NULL DEFAULT 0,
  assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  start_date TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_issue_checklist_items_checklist ON issue_checklist_items(checklist_id, position);
