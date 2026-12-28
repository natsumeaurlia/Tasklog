-- Hardening and query-tuning indexes for shared memories and knowledge automation.
-- Non-destructive and safe on databases that already ran 0042 and 0043.
ALTER TABLE org_settings ADD COLUMN brain_consent_generation INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE org_settings SET memory_ai_search_enabled = 0 WHERE id = 1 AND brain_consent_at IS NULL;
--> statement-breakpoint
-- Per-target execution lease so concurrent queue passes never run old and new generations of the same item together.
CREATE TABLE IF NOT EXISTS brain_queue_locks (
  task TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  lease_id TEXT NOT NULL,
  lease_until TEXT NOT NULL,
  PRIMARY KEY (task, target_type, target_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_queue_locks_until ON brain_queue_locks(lease_until);
--> statement-breakpoint
-- Write-ahead R2 delete intents so crashes or concurrent consent revocation during STORAGE.put never orphan objects.
CREATE TABLE IF NOT EXISTS brain_r2_intents (
  r2_key TEXT PRIMARY KEY,
  memory_id INTEGER NOT NULL,
  run_after TEXT NOT NULL DEFAULT (datetime('now', '+5 minutes'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_r2_intents_due ON brain_r2_intents(run_after);
--> statement-breakpoint
-- Issues created directly in a closed status are queued for ingestion as well.
CREATE TRIGGER IF NOT EXISTS brain_issue_added AFTER INSERT ON issues
WHEN (SELECT brain_enabled FROM org_settings WHERE id = 1) = 1
  AND EXISTS (SELECT 1 FROM statuses st WHERE st.id = NEW.status_id AND st.is_closed = 1)
  AND EXISTS (SELECT 1 FROM brain_project_settings WHERE project_id = NEW.project_id AND issues > 0)
BEGIN
  INSERT INTO brain_queue (task, target_type, target_id, run_after) VALUES ('ingest', 'issue', NEW.id, datetime('now', '+2 minutes'))
  ON CONFLICT (task, target_type, target_id) DO UPDATE SET run_after = excluded.run_after, generation = generation + 1, state = 'pending', attempts = 0
  WHERE brain_queue.target_id = excluded.target_id;
END;
--> statement-breakpoint
-- At most one active (proposed or approved) space-wide promotion per source memory.
CREATE UNIQUE INDEX IF NOT EXISTS idx_shared_memories_promoted_active
  ON shared_memories(promoted_from)
  WHERE promoted_from IS NOT NULL AND status IN ('proposed', 'approved');
--> statement-breakpoint
-- Query tuning: avoid full scans and temporary B-tree sorts on memory lists, contradiction checks, links, usage, skills and deletes.
CREATE INDEX IF NOT EXISTS idx_shared_memories_status_updated ON shared_memories(status, updated_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shared_memories_project_status_updated ON shared_memories(project_id, status, updated_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_shared_memories_title_lookup ON shared_memories(project_id, scope_type, status, is_internal, title);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_usage_type_day ON brain_usage(target_type, day, target_id, event, count);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_usage_event_day ON brain_usage(event, day, target_type, target_id, count);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_skills_status_updated ON brain_skills(status, updated_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_skills_project_status_updated ON brain_skills(project_id, status, updated_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_skill_versions_skill_status ON brain_skill_versions(skill_id, status, version);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_brain_external_deletes_due ON brain_external_deletes(target, run_after, attempts, id);
