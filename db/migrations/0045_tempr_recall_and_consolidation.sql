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
--> statement-breakpoint
-- The versions a nightly digest was written from. memory_id has no foreign key, so the row of a deleted member stays
-- and the digest can no longer be read.
CREATE TABLE IF NOT EXISTS brain_digest_members (
  digest_id INTEGER NOT NULL REFERENCES shared_memories(id) ON DELETE CASCADE,
  memory_id INTEGER NOT NULL,
  memory_version INTEGER NOT NULL,
  PRIMARY KEY (digest_id, memory_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_digest_members_memory ON brain_digest_members(memory_id);
--> statement-breakpoint
-- Digests a person deleted or revoked, by fingerprint, so the same members are not summed up again.
CREATE TABLE IF NOT EXISTS brain_digest_dismissed (
  fingerprint TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
-- The hash of the title, body, applies_to and source_section a person approved although they read like an instruction.
ALTER TABLE shared_memories ADD COLUMN injection_approved_hash TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_entity_aliases_entity ON brain_entity_aliases(entity_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_entities_project ON brain_entities(project_id);
--> statement-breakpoint
-- A member of a digest got a new version, left approval, changed audience or was deleted: in the same statement the
-- digest goes back to review and leaves every outside copy (R2 here, vectors and Agent Memory through
-- brain_copies_replaced). Reads already stop through the member check in audience().
CREATE TRIGGER IF NOT EXISTS brain_digest_member_changed AFTER UPDATE OF version, status, is_internal, scope_key ON shared_memories
WHEN (OLD.version <> NEW.version OR OLD.status <> NEW.status OR OLD.is_internal <> NEW.is_internal OR OLD.scope_key <> NEW.scope_key)
  AND EXISTS (SELECT 1 FROM brain_digest_members WHERE memory_id = NEW.id)
BEGIN
  INSERT OR IGNORE INTO pending_storage_deletes (r2_key)
    SELECT index_key FROM shared_memories WHERE index_key IS NOT NULL
      AND id IN (SELECT digest_id FROM brain_digest_members WHERE memory_id = NEW.id);
  UPDATE shared_memories SET status = 'proposed', approved_by = NULL, approved_at = NULL, vector_id = NULL,
    external_memory_id = NULL, index_key = NULL, sync_state = 'local_only'
    WHERE id IN (SELECT digest_id FROM brain_digest_members WHERE memory_id = NEW.id) AND status IN ('approved', 'proposed');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS brain_digest_member_deleted AFTER DELETE ON shared_memories
WHEN EXISTS (SELECT 1 FROM brain_digest_members WHERE memory_id = OLD.id)
BEGIN
  INSERT OR IGNORE INTO pending_storage_deletes (r2_key)
    SELECT index_key FROM shared_memories WHERE index_key IS NOT NULL
      AND id IN (SELECT digest_id FROM brain_digest_members WHERE memory_id = OLD.id);
  UPDATE shared_memories SET status = 'proposed', approved_by = NULL, approved_at = NULL, vector_id = NULL,
    external_memory_id = NULL, index_key = NULL, sync_state = 'local_only'
    WHERE id IN (SELECT digest_id FROM brain_digest_members WHERE memory_id = OLD.id) AND status IN ('approved', 'proposed');
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS brain_digest_deleted AFTER DELETE ON shared_memories
WHEN OLD.source_fingerprint LIKE 'digest:%'
BEGIN
  INSERT OR IGNORE INTO brain_digest_dismissed (fingerprint) VALUES (OLD.source_fingerprint);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS brain_digest_revoked AFTER UPDATE OF status ON shared_memories
WHEN NEW.status = 'revoked' AND OLD.status <> 'revoked' AND NEW.source_fingerprint LIKE 'digest:%'
BEGIN
  INSERT OR IGNORE INTO brain_digest_dismissed (fingerprint) VALUES (NEW.source_fingerprint);
END;
--> statement-breakpoint
-- An entity no memory mentions any more is forgotten with its aliases, so a deleted or changed memory leaves no name.
CREATE TRIGGER IF NOT EXISTS brain_entity_unmentioned AFTER DELETE ON brain_entity_mentions
WHEN NOT EXISTS (SELECT 1 FROM brain_entity_mentions WHERE entity_id = OLD.entity_id)
BEGIN
  DELETE FROM brain_entities WHERE id = OLD.entity_id;
END;
--> statement-breakpoint
-- A nightly project card ("dream:card:") a person deleted or revoked is not drafted again from the same versions.
CREATE TRIGGER IF NOT EXISTS brain_dream_deleted AFTER DELETE ON shared_memories
WHEN OLD.source_fingerprint LIKE 'dream:%'
BEGIN
  INSERT OR IGNORE INTO brain_digest_dismissed (fingerprint) VALUES (OLD.source_fingerprint);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS brain_dream_revoked AFTER UPDATE OF status ON shared_memories
WHEN NEW.status = 'revoked' AND OLD.status <> 'revoked' AND NEW.source_fingerprint LIKE 'dream:%'
BEGIN
  INSERT OR IGNORE INTO brain_digest_dismissed (fingerprint) VALUES (NEW.source_fingerprint);
END;
--> statement-breakpoint
ALTER TABLE brain_consolidation_state ADD COLUMN last_dream_day TEXT;
--> statement-breakpoint
ALTER TABLE brain_consolidation_state ADD COLUMN dream_cursor TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
-- Pairs of memories the nightly pass has read for a relation, at both versions and whatever it found, so an unchanged
-- pair is read once.
CREATE TABLE IF NOT EXISTS brain_pair_reads (
  memory_id INTEGER NOT NULL REFERENCES shared_memories(id) ON DELETE CASCADE,
  target_id INTEGER NOT NULL REFERENCES shared_memories(id) ON DELETE CASCADE,
  memory_version INTEGER NOT NULL,
  target_version INTEGER NOT NULL,
  PRIMARY KEY (memory_id, target_id)
);
--> statement-breakpoint
-- Next tasks the nightly pass proposes from a project's shared memories, for a project member to turn into an issue.
CREATE TABLE IF NOT EXISTS brain_task_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  is_internal INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  rationale TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'proposed',
  created_issue_id INTEGER REFERENCES issues(id) ON DELETE SET NULL,
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_task_proposals_project_state ON brain_task_proposals(project_id, state, created_at);
--> statement-breakpoint
-- The memory versions a proposal stands on. memory_id has no foreign key, so a deleted memory leaves its row and the
-- proposal can no longer be shown or accepted.
CREATE TABLE IF NOT EXISTS brain_task_proposal_sources (
  proposal_id INTEGER NOT NULL REFERENCES brain_task_proposals(id) ON DELETE CASCADE,
  memory_id INTEGER NOT NULL,
  memory_version INTEGER NOT NULL,
  PRIMARY KEY (proposal_id, memory_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_task_proposal_sources_memory ON brain_task_proposal_sources(memory_id);
--> statement-breakpoint
-- Whether the model named this memory as the ground of a proposal. A proposal also stands on every memory the model
-- read (cited = 0), so a change to any of them withdraws it; only the cited ones are shown.
ALTER TABLE brain_task_proposal_sources ADD COLUMN cited INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
-- Before brain_user_suspended clears the R2 key, the rows that had a copy in R2 are marked, so resuming the member
-- asks for a sync of those rows only and leaves the ones that were in D1 alone.
CREATE TRIGGER IF NOT EXISTS brain_user_suspending BEFORE UPDATE OF status ON users
WHEN OLD.status = 'active' AND NEW.status <> 'active'
BEGIN
  UPDATE shared_memories SET sync_error = 'ユーザー停止により同期を解除しました' WHERE index_key IS NOT NULL
    AND ((scope_type = 'personal' AND owner_user_id = NEW.id)
      OR (scope_type = 'bot' AND connector_grant_id IN (SELECT id FROM mcp_grants WHERE user_id = NEW.id)));
END;
