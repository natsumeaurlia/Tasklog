-- An installation owner grants access in D1. No application role can grant this permission.
CREATE TABLE IF NOT EXISTS update_operators (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE
);
--> statement-breakpoint
-- Shared by manual deploys and updater configuration. Never expire a lock during a slow deployment.
CREATE TABLE IF NOT EXISTS update_maintenance (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT NOT NULL,
  started_at INTEGER NOT NULL DEFAULT (unixepoch())
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS update_install (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  runner_id TEXT NOT NULL,
  last_seen INTEGER,
  worker_version TEXT NOT NULL,
  build_id TEXT NOT NULL,
  candidate_id TEXT,
  target_version TEXT,
  target_build TEXT,
  integrity TEXT,
  checked_at INTEGER,
  reason TEXT
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS update_notices (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_version TEXT NOT NULL,
  PRIMARY KEY (user_id, target_version)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS update_jobs (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL UNIQUE,
  actor INTEGER NOT NULL,
  session_id INTEGER NOT NULL,
  source_worker TEXT NOT NULL,
  source_build TEXT NOT NULL,
  target_version TEXT NOT NULL,
  target_build TEXT NOT NULL,
  integrity TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','checking','switching','verifying','done','failed','restored','unknown')),
  target_worker TEXT,
  run_id TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS update_jobs_running ON update_jobs((1))
  WHERE status IN ('queued','checking','switching','verifying','unknown');
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS finish_update
AFTER UPDATE OF status ON update_jobs
WHEN NEW.status = 'done'
BEGIN
  UPDATE update_install
     SET worker_version = NEW.target_worker, build_id = NEW.target_build,
         candidate_id = NULL, target_version = NULL, target_build = NULL,
         integrity = NULL, checked_at = unixepoch(), reason = NULL
   WHERE id = 1 AND worker_version = NEW.source_worker AND build_id = NEW.source_build;
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT, 'installation changed') END;
END;
