-- Recall by several candidate legs fused in TypeScript, a search budget apart from background work, business entities,
-- relation proposals a person decides, and a nightly digest of old observations. Every switch keeps today's behavior:
-- reranking is off and no table holds a question, a user or a person's name. Vocabularies such as relation, kind,
-- state and rerank_mode are checked in TypeScript so later values need no table rebuild.
ALTER TABLE org_settings ADD COLUMN brain_search_daily_calls INTEGER NOT NULL DEFAULT 1000;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_search_daily_tokens INTEGER NOT NULL DEFAULT 2000000;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_rerank_mode TEXT NOT NULL DEFAULT 'off';
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_rerank_paused_until TEXT;
--> statement-breakpoint
-- Consecutive reranker failures across every Worker isolate; the third one pauses reranking for 15 minutes.
ALTER TABLE org_settings ADD COLUMN brain_rerank_failures INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE org_settings ADD COLUMN brain_consolidation_enabled INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE brain_budget ADD COLUMN search_calls INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE brain_budget ADD COLUMN search_tokens INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE brain_budget ADD COLUMN estimated_micro_usd INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
-- How many candidates each leg found and how many reached the answer, per UTC day. Never a question or a user.
CREATE TABLE IF NOT EXISTS brain_leg_stats (
  day TEXT NOT NULL,
  leg TEXT NOT NULL,
  found INTEGER NOT NULL DEFAULT 0,
  kept INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, leg)
);
--> statement-breakpoint
-- Systems, components, processes, topics, terms, teams and services. Never a person; names are stored redacted.
CREATE TABLE IF NOT EXISTS brain_entities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  norm TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  merged_into INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_brain_entities_norm ON brain_entities(COALESCE(project_id, 0), norm);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS brain_entity_aliases (
  norm TEXT NOT NULL,
  entity_id INTEGER NOT NULL REFERENCES brain_entities(id) ON DELETE CASCADE,
  PRIMARY KEY (norm, entity_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS brain_entity_mentions (
  entity_id INTEGER NOT NULL REFERENCES brain_entities(id) ON DELETE CASCADE,
  memory_id INTEGER NOT NULL REFERENCES shared_memories(id) ON DELETE CASCADE,
  memory_version INTEGER NOT NULL,
  weight REAL NOT NULL DEFAULT 1,
  PRIMARY KEY (entity_id, memory_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_entity_mentions_memory ON brain_entity_mentions(memory_id, entity_id);
--> statement-breakpoint
-- Relations proposed between two versions of memories of one audience. A proposal stops applying once either side
-- gets a new version, and only a person accepts it.
CREATE TABLE IF NOT EXISTS brain_edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id INTEGER NOT NULL REFERENCES shared_memories(id) ON DELETE CASCADE,
  target_id INTEGER NOT NULL REFERENCES shared_memories(id) ON DELETE CASCADE,
  memory_version INTEGER NOT NULL,
  target_version INTEGER NOT NULL,
  relation TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'proposed',
  quote_a TEXT NOT NULL DEFAULT '',
  quote_b TEXT NOT NULL DEFAULT '',
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (memory_id, target_id, relation)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_edges_target ON brain_edges(target_id, state);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_edges_state ON brain_edges(state, created_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS brain_memory_state (
  memory_id INTEGER PRIMARY KEY REFERENCES shared_memories(id) ON DELETE CASCADE,
  relations_version INTEGER NOT NULL DEFAULT 0,
  lease_until TEXT
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS brain_consolidation_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_nightly_day TEXT,
  topic_cursor TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
-- Searches per UTC day: all of them, those answered from D1 because an outside service failed or was held back, those
-- with no answer, and those that failed. Counts only.
ALTER TABLE brain_budget ADD COLUMN search_total INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE brain_budget ADD COLUMN search_fallback INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE brain_budget ADD COLUMN search_empty INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE brain_budget ADD COLUMN search_error INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
-- A suspended member's personal memories and the memories of their AI connections leave every outside copy at once:
-- the R2 file is queued for deletion, and clearing the vector and Agent Memory ids queues those through
-- brain_copies_replaced. Reading already stops with the account; the rows stay for a later decision.
CREATE TRIGGER IF NOT EXISTS brain_user_suspended AFTER UPDATE OF status ON users
WHEN OLD.status = 'active' AND NEW.status <> 'active'
BEGIN
  INSERT OR IGNORE INTO pending_storage_deletes (r2_key)
    SELECT index_key FROM shared_memories WHERE index_key IS NOT NULL
      AND ((scope_type = 'personal' AND owner_user_id = NEW.id)
        OR (scope_type = 'bot' AND connector_grant_id IN (SELECT id FROM mcp_grants WHERE user_id = NEW.id)));
  UPDATE shared_memories SET vector_id = NULL, external_memory_id = NULL, index_key = NULL, sync_state = 'local_only'
    WHERE (scope_type = 'personal' AND owner_user_id = NEW.id)
      OR (scope_type = 'bot' AND connector_grant_id IN (SELECT id FROM mcp_grants WHERE user_id = NEW.id));
END;
