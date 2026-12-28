-- Short handoff records with one exact audience each. The scope key is derived on the server, never taken from a request.
CREATE TABLE IF NOT EXISTS shared_memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('personal', 'org', 'project', 'bot')),
  scope_key TEXT NOT NULL,
  scope_generation INTEGER NOT NULL DEFAULT 1,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  connector_grant_id INTEGER REFERENCES mcp_grants(id) ON DELETE CASCADE,
  is_internal INTEGER NOT NULL DEFAULT 0 CHECK (is_internal IN (0, 1)),
  kind TEXT NOT NULL DEFAULT 'handoff' CHECK (kind IN ('handoff', 'decision', 'rule', 'exception', 'observation', 'denial')),
  authority TEXT NOT NULL DEFAULT 'user_confirmed' CHECK (authority IN ('user_confirmed', 'candidate', 'system_observed')),
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'superseded', 'revoked')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  applies_to TEXT NOT NULL DEFAULT '',
  source_issue_id INTEGER REFERENCES issues(id) ON DELETE SET NULL,
  source_wiki_id INTEGER REFERENCES wikis(id) ON DELETE SET NULL,
  source_wiki_version INTEGER,
  source_document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
  source_section TEXT NOT NULL DEFAULT '',
  source_fingerprint TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  effective_from TEXT,
  expires_at TEXT,
  superseded_by INTEGER REFERENCES shared_memories(id) ON DELETE SET NULL,
  approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approved_at TEXT,
  revoked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  revoked_at TEXT,
  index_key TEXT UNIQUE,
  external_memory_id TEXT UNIQUE,
  sync_state TEXT NOT NULL DEFAULT 'local_only' CHECK (sync_state IN ('local_only', 'pending', 'synced', 'stale', 'failed')),
  sync_error TEXT NOT NULL DEFAULT '',
  synced_at TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shared_memories_scope ON shared_memories(scope_key, status, expires_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shared_memories_project ON shared_memories(project_id, status);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shared_memories_issue ON shared_memories(source_issue_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shared_memories_wiki ON shared_memories(source_wiki_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shared_memories_grant ON shared_memories(connector_grant_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS shared_memory_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id INTEGER NOT NULL REFERENCES shared_memories(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  is_internal INTEGER NOT NULL DEFAULT 0 CHECK (is_internal IN (0, 1)),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  applies_to TEXT NOT NULL DEFAULT '',
  source_section TEXT NOT NULL DEFAULT '',
  source_wiki_version INTEGER,
  effective_from TEXT,
  expires_at TEXT,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(memory_id, version)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS shared_memory_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id INTEGER NOT NULL REFERENCES shared_memories(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('issue', 'wiki', 'document', 'memory')),
  target_id INTEGER NOT NULL,
  relation TEXT NOT NULL CHECK (relation IN ('derived_from', 'implements', 'observes', 'evidenced_by', 'supersedes', 'contradicts')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(memory_id, target_type, target_id, relation)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shared_memory_links_target ON shared_memory_links(target_type, target_id);
--> statement-breakpoint
CREATE VIRTUAL TABLE IF NOT EXISTS shared_memory_fts USING fts5(title_tokens, body_tokens, tokenize='unicode61');
--> statement-breakpoint
-- A cascade from a project, user or connection removes the row without the application seeing it. The object it put in
-- cloud storage is queued for deletion here, and its full-text row goes with it.
CREATE TRIGGER IF NOT EXISTS shared_memories_cleanup
AFTER DELETE ON shared_memories
BEGIN
  INSERT OR IGNORE INTO pending_storage_deletes (r2_key) SELECT OLD.index_key WHERE OLD.index_key IS NOT NULL;
  DELETE FROM shared_memory_fts WHERE rowid = OLD.id;
END;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN memory_ai_search_enabled INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN memory_r2_sync_enabled INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN memory_match_threshold REAL NOT NULL DEFAULT 0.4;
