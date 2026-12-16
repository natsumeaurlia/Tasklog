-- Keep a private staging namespace until a copy has a committed revision.
CREATE TABLE diagram_copy_jobs (
  actor_id INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  target_id TEXT NOT NULL UNIQUE,
  copied INTEGER NOT NULL DEFAULT 0,
  collecting INTEGER NOT NULL DEFAULT 0,
  touched_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(actor_id,request_id)
);
--> statement-breakpoint
CREATE INDEX dcj_age ON diagram_copy_jobs(touched_at);
