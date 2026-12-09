-- Login-less share links for files of the project file screen.
CREATE TABLE IF NOT EXISTS file_share_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  allow_download INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_accessed_at TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_file_share_links_project ON file_share_links(project_id, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS file_share_link_items (
  link_id INTEGER NOT NULL REFERENCES file_share_links(id) ON DELETE CASCADE,
  attachment_id INTEGER NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  display_dir TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (link_id, attachment_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_file_share_link_items_attachment ON file_share_link_items(attachment_id);
--> statement-breakpoint
-- Password attempts on share links, one row each while it counts toward the limits per address and per link.
-- A right password deletes its own row and marks the earlier rows of its address forgiven for the address only.
-- A deleted link leaves its rows, without the link, to count for their address until they expire.
CREATE TABLE IF NOT EXISTS file_share_unlock_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  link_id INTEGER REFERENCES file_share_links(id) ON DELETE SET NULL,
  ip TEXT NOT NULL,
  ip_forgiven INTEGER NOT NULL DEFAULT 0,
  -- Milliseconds since the Unix epoch, so each attempt counts for the whole window.
  created_ms INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_file_share_unlock_attempts_ip ON file_share_unlock_attempts(ip, created_ms);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_file_share_unlock_attempts_link ON file_share_unlock_attempts(link_id, created_ms);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_file_share_unlock_attempts_created ON file_share_unlock_attempts(created_ms);
--> statement-breakpoint
-- The shared files of a folder for a share link, read without passing the folders below it. Partial, so only a
-- shared file pays for it on write. The read compares folder_path, which a NULL never matches, so requiring
-- folder_path IS NOT NULL drops no row it needs. It keeps the files page's recent files, the one existing query
-- that states both other terms but no folder_path condition, on its own plan whatever the statistics.
CREATE INDEX IF NOT EXISTS idx_attachments_shared_files ON attachments(project_id, folder_path)
  WHERE is_shared_file = 1 AND is_folder = 0 AND folder_path IS NOT NULL;
