-- Login-less links to chosen shared files. Only the SHA-256 of the token is stored, as for issue_share_links.
CREATE TABLE IF NOT EXISTS file_share_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_file_share_links_project ON file_share_links(project_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS file_share_link_items (
  link_id INTEGER NOT NULL REFERENCES file_share_links(id) ON DELETE CASCADE,
  attachment_id INTEGER NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  PRIMARY KEY (link_id, attachment_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_file_share_link_items_attachment ON file_share_link_items(attachment_id);
