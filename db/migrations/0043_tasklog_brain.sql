-- Tasklog Brain: knowledge taken from issues, comments, wiki pages and documents on top of shared memories, reusable
-- procedures (skills) with versions, and usage counted per day without who searched or what was asked. Every switch
-- that sends text outside D1 starts off, so an upgrade changes nothing until an administrator turns it on.
ALTER TABLE shared_memories ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual', 'source', 'ai', 'connector'));
--> statement-breakpoint
ALTER TABLE shared_memories ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
-- unchecked: saved before the privacy check existed, so it is checked again before it leaves D1.
-- held: the check found something it could not remove with certainty; the text never leaves D1 and is never approved on its own.
ALTER TABLE shared_memories ADD COLUMN privacy_state TEXT NOT NULL DEFAULT 'unchecked' CHECK (privacy_state IN ('unchecked', 'clean', 'redacted', 'held'));
--> statement-breakpoint
ALTER TABLE shared_memories ADD COLUMN vector_id TEXT;
--> statement-breakpoint
ALTER TABLE shared_memories ADD COLUMN promoted_from INTEGER;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shared_memories_vector ON shared_memories(vector_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shared_memories_external ON shared_memories(external_memory_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shared_memories_promoted ON shared_memories(promoted_from);
--> statement-breakpoint
-- The originals a taken memory was made from. No foreign key: a deleted original leaves its row here, so every read,
-- which requires each original to exist and be readable by the reader, stops returning the memory at once.
CREATE TABLE IF NOT EXISTS brain_sources (
  memory_id INTEGER NOT NULL REFERENCES shared_memories(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('issue', 'comment', 'wiki', 'document')),
  source_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL,
  source_version TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (memory_id, source_type, source_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_sources_source ON brain_sources(source_type, source_id);
--> statement-breakpoint
-- Per project and kind of original: 0 off, 1 taken as candidates a person approves, 2 trusted, where text quoted from
-- the original is approved on its own. AI summaries, conflicts and wider audiences stay candidates either way.
CREATE TABLE IF NOT EXISTS brain_project_settings (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  issues INTEGER NOT NULL DEFAULT 0 CHECK (issues IN (0, 1, 2)),
  wikis INTEGER NOT NULL DEFAULT 0 CHECK (wikis IN (0, 1, 2)),
  documents INTEGER NOT NULL DEFAULT 0 CHECK (documents IN (0, 1, 2)),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
-- Work for the scheduled worker. A change waits a few minutes, so a page saved several times in a row is read once.
CREATE TABLE IF NOT EXISTS brain_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task TEXT NOT NULL CHECK (task IN ('ingest', 'forget', 'sync')),
  target_type TEXT NOT NULL CHECK (target_type IN ('issue', 'comment', 'wiki', 'document', 'memory')),
  target_id INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  run_after TEXT NOT NULL DEFAULT (datetime('now')),
  last_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (task, target_type, target_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_queue_due ON brain_queue(state, run_after);
--> statement-breakpoint
-- Copies outside D1 that must be deleted: a Vectorize vector or an Agent Memory session.
CREATE TABLE IF NOT EXISTS brain_external_deletes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target TEXT NOT NULL CHECK (target IN ('vector', 'agent_memory')),
  scope_key TEXT NOT NULL,
  ref TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  run_after TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (target, ref)
);
--> statement-breakpoint
-- Calls and tokens spent on external AI per UTC day, against the organization's daily budget.
CREATE TABLE IF NOT EXISTS brain_budget (
  day TEXT PRIMARY KEY,
  calls INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
-- Counters only: no user, no question text. Readers see the counts of what they may read.
CREATE TABLE IF NOT EXISTS brain_usage (
  day TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('memory', 'skill', 'project', 'space')),
  target_id INTEGER NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('search', 'retrieved', 'viewed', 'used', 'skill_fetched', 'skill_success', 'skill_failure', 'skill_partial')),
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, target_type, target_id, event)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS brain_skills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  is_internal INTEGER NOT NULL DEFAULT 0 CHECK (is_internal IN (0, 1)),
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'retired')),
  current_version INTEGER,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_brain_skills_name ON brain_skills(COALESCE(project_id, 0), name);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS brain_skill_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  skill_id INTEGER NOT NULL REFERENCES brain_skills(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'rejected', 'superseded')),
  description TEXT NOT NULL,
  body TEXT NOT NULL,
  change_note TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('user', 'ai', 'template', 'rollback')),
  checks_json TEXT NOT NULL DEFAULT '[]',
  checks_passed INTEGER NOT NULL DEFAULT 0 CHECK (checks_passed IN (0, 1)),
  proposed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (skill_id, version)
);
--> statement-breakpoint
-- The memories a version was written from. No foreign key: a deleted or withdrawn memory withdraws the version.
CREATE TABLE IF NOT EXISTS brain_skill_sources (
  skill_version_id INTEGER NOT NULL REFERENCES brain_skill_versions(id) ON DELETE CASCADE,
  memory_id INTEGER NOT NULL,
  memory_version INTEGER NOT NULL,
  PRIMARY KEY (skill_version_id, memory_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_skill_sources_memory ON brain_skill_sources(memory_id);
--> statement-breakpoint
-- Outcome reports on a version. The note is checked for personal data before it is saved, and the author is not kept.
CREATE TABLE IF NOT EXISTS brain_skill_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  skill_version_id INTEGER NOT NULL REFERENCES brain_skill_versions(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'partial')),
  note TEXT NOT NULL DEFAULT '',
  day TEXT NOT NULL DEFAULT (date('now'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_skill_feedback_version ON brain_skill_feedback(skill_version_id);
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_enabled INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_ai_enabled INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_vector_enabled INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_agent_memory_enabled INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_consent_by INTEGER;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_consent_at TEXT;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_daily_calls INTEGER NOT NULL DEFAULT 200;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_daily_tokens INTEGER NOT NULL DEFAULT 200000;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_paused INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_paused_until TEXT;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_pause_reason TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
-- Words an administrator never wants shared, such as customer names, one per line.
ALTER TABLE org_settings ADD COLUMN brain_private_terms TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
-- A change to an original queues it for the scheduled worker, only for kinds an administrator switched on.
CREATE TRIGGER IF NOT EXISTS brain_issue_changed AFTER UPDATE OF summary, description, status_id, resolution_id, project_id ON issues
WHEN (SELECT brain_enabled FROM org_settings WHERE id = 1) = 1
  AND (EXISTS (SELECT 1 FROM brain_project_settings WHERE project_id IN (NEW.project_id, OLD.project_id) AND issues > 0)
    OR EXISTS (SELECT 1 FROM brain_sources WHERE source_type = 'issue' AND source_id = NEW.id))
BEGIN
  INSERT INTO brain_queue (task, target_type, target_id, run_after) VALUES ('ingest', 'issue', NEW.id, datetime('now', '+2 minutes'))
  ON CONFLICT (task, target_type, target_id) DO UPDATE SET run_after = excluded.run_after, generation = generation + 1, state = 'pending', attempts = 0
  WHERE brain_queue.target_id = excluded.target_id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS brain_comment_added AFTER INSERT ON issue_comments
WHEN (SELECT brain_enabled FROM org_settings WHERE id = 1) = 1
  AND EXISTS (SELECT 1 FROM issues i JOIN brain_project_settings b ON b.project_id = i.project_id WHERE i.id = NEW.issue_id AND b.issues > 0)
BEGIN
  INSERT INTO brain_queue (task, target_type, target_id, run_after) VALUES ('ingest', 'issue', NEW.issue_id, datetime('now', '+2 minutes'))
  ON CONFLICT (task, target_type, target_id) DO UPDATE SET run_after = excluded.run_after, generation = generation + 1, state = 'pending', attempts = 0
  WHERE brain_queue.target_id = excluded.target_id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS brain_comment_changed AFTER UPDATE OF content, is_internal ON issue_comments
WHEN (SELECT brain_enabled FROM org_settings WHERE id = 1) = 1
BEGIN
  INSERT INTO brain_queue (task, target_type, target_id, run_after)
    SELECT 'ingest', 'issue', NEW.issue_id, datetime('now', '+2 minutes') WHERE
      EXISTS (SELECT 1 FROM issues i JOIN brain_project_settings b ON b.project_id = i.project_id WHERE i.id = NEW.issue_id AND b.issues > 0)
      OR EXISTS (SELECT 1 FROM brain_sources WHERE source_type = 'comment' AND source_id = NEW.id)
  ON CONFLICT (task, target_type, target_id) DO UPDATE SET run_after = excluded.run_after, generation = generation + 1, state = 'pending', attempts = 0
  WHERE brain_queue.target_id = excluded.target_id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS brain_wiki_added AFTER INSERT ON wikis
WHEN (SELECT brain_enabled FROM org_settings WHERE id = 1) = 1
  AND EXISTS (SELECT 1 FROM brain_project_settings WHERE project_id = NEW.project_id AND wikis > 0)
BEGIN
  INSERT INTO brain_queue (task, target_type, target_id, run_after) VALUES ('ingest', 'wiki', NEW.id, datetime('now', '+2 minutes'))
  ON CONFLICT (task, target_type, target_id) DO UPDATE SET run_after = excluded.run_after, generation = generation + 1, state = 'pending', attempts = 0
  WHERE brain_queue.target_id = excluded.target_id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS brain_wiki_changed AFTER UPDATE OF name, content, is_internal, project_id ON wikis
WHEN (SELECT brain_enabled FROM org_settings WHERE id = 1) = 1
  AND (EXISTS (SELECT 1 FROM brain_project_settings WHERE project_id IN (NEW.project_id, OLD.project_id) AND wikis > 0)
    OR EXISTS (SELECT 1 FROM brain_sources WHERE source_type = 'wiki' AND source_id = NEW.id))
BEGIN
  INSERT INTO brain_queue (task, target_type, target_id, run_after) VALUES ('ingest', 'wiki', NEW.id, datetime('now', '+2 minutes'))
  ON CONFLICT (task, target_type, target_id) DO UPDATE SET run_after = excluded.run_after, generation = generation + 1, state = 'pending', attempts = 0
  WHERE brain_queue.target_id = excluded.target_id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS brain_document_added AFTER INSERT ON documents
WHEN (SELECT brain_enabled FROM org_settings WHERE id = 1) = 1
  AND EXISTS (SELECT 1 FROM brain_project_settings WHERE project_id = NEW.project_id AND documents > 0)
BEGIN
  INSERT INTO brain_queue (task, target_type, target_id, run_after) VALUES ('ingest', 'document', NEW.id, datetime('now', '+2 minutes'))
  ON CONFLICT (task, target_type, target_id) DO UPDATE SET run_after = excluded.run_after, generation = generation + 1, state = 'pending', attempts = 0
  WHERE brain_queue.target_id = excluded.target_id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS brain_document_changed AFTER UPDATE OF title, content, project_id ON documents
WHEN (SELECT brain_enabled FROM org_settings WHERE id = 1) = 1
  AND (EXISTS (SELECT 1 FROM brain_project_settings WHERE project_id IN (NEW.project_id, OLD.project_id) AND documents > 0)
    OR EXISTS (SELECT 1 FROM brain_sources WHERE source_type = 'document' AND source_id = NEW.id))
BEGIN
  INSERT INTO brain_queue (task, target_type, target_id, run_after) VALUES ('ingest', 'document', NEW.id, datetime('now', '+2 minutes'))
  ON CONFLICT (task, target_type, target_id) DO UPDATE SET run_after = excluded.run_after, generation = generation + 1, state = 'pending', attempts = 0
  WHERE brain_queue.target_id = excluded.target_id;
END;
--> statement-breakpoint
-- A deleted original is forgotten whether or not taking is still on: reads stop at once, and the worker then removes
-- the memories with no original left and their copies outside D1.
CREATE TRIGGER IF NOT EXISTS brain_issue_deleted AFTER DELETE ON issues
WHEN EXISTS (SELECT 1 FROM brain_sources WHERE source_type = 'issue' AND source_id = OLD.id)
BEGIN
  INSERT OR IGNORE INTO brain_queue (task, target_type, target_id) VALUES ('forget', 'issue', OLD.id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS brain_comment_deleted AFTER DELETE ON issue_comments
WHEN EXISTS (SELECT 1 FROM brain_sources WHERE source_type = 'comment' AND source_id = OLD.id)
BEGIN
  INSERT OR IGNORE INTO brain_queue (task, target_type, target_id) VALUES ('forget', 'comment', OLD.id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS brain_wiki_deleted AFTER DELETE ON wikis
WHEN EXISTS (SELECT 1 FROM brain_sources WHERE source_type = 'wiki' AND source_id = OLD.id)
BEGIN
  INSERT OR IGNORE INTO brain_queue (task, target_type, target_id) VALUES ('forget', 'wiki', OLD.id);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS brain_document_deleted AFTER DELETE ON documents
WHEN EXISTS (SELECT 1 FROM brain_sources WHERE source_type = 'document' AND source_id = OLD.id)
BEGIN
  INSERT OR IGNORE INTO brain_queue (task, target_type, target_id) VALUES ('forget', 'document', OLD.id);
END;
--> statement-breakpoint
-- A vector or Agent Memory copy that D1 stops naming, by an edit, a withdrawal or a delete, is queued for deletion.
CREATE TRIGGER IF NOT EXISTS brain_copies_replaced AFTER UPDATE OF vector_id, external_memory_id ON shared_memories
BEGIN
  INSERT OR IGNORE INTO brain_external_deletes (target, scope_key, ref)
    SELECT 'vector', OLD.scope_key, OLD.vector_id WHERE OLD.vector_id IS NOT NULL AND NEW.vector_id IS NOT OLD.vector_id;
  INSERT OR IGNORE INTO brain_external_deletes (target, scope_key, ref)
    SELECT 'agent_memory', OLD.scope_key, OLD.external_memory_id WHERE OLD.external_memory_id IS NOT NULL AND NEW.external_memory_id IS NOT OLD.external_memory_id;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS brain_copies_deleted AFTER DELETE ON shared_memories
BEGIN
  INSERT OR IGNORE INTO brain_external_deletes (target, scope_key, ref) SELECT 'vector', OLD.scope_key, OLD.vector_id WHERE OLD.vector_id IS NOT NULL;
  INSERT OR IGNORE INTO brain_external_deletes (target, scope_key, ref)
    SELECT 'agent_memory', OLD.scope_key, OLD.external_memory_id WHERE OLD.external_memory_id IS NOT NULL;
END;
