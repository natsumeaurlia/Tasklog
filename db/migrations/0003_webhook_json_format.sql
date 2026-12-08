-- void:allow-destructive
-- Rebuilds project_webhooks so payload_format is constrained to ('json', 'slack', 'discord'), normalizing any other
-- stored format name to 'json' while preserving row ids and setting webhook_deliveries aside across DROP TABLE.
CREATE TABLE webhook_deliveries_kept AS SELECT * FROM webhook_deliveries;
--> statement-breakpoint
DROP TABLE webhook_deliveries;
--> statement-breakpoint
CREATE TABLE project_webhooks_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT DEFAULT '',
  payload_format TEXT NOT NULL DEFAULT 'json' CHECK (payload_format IN ('json', 'slack', 'discord')),
  events_json TEXT NOT NULL DEFAULT '["issue.created","issue.updated","issue.commented","issue.deleted","wiki.created","wiki.updated","file.uploaded"]',
  active INTEGER NOT NULL DEFAULT 1,
  last_status INTEGER,
  last_error TEXT DEFAULT '',
  last_triggered_at TEXT DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
INSERT INTO project_webhooks_next (id, project_id, name, url, secret, payload_format, events_json, active, last_status, last_error, last_triggered_at, created_by, created_at)
SELECT id, project_id, name, url, secret, CASE WHEN payload_format IN ('slack', 'discord') THEN payload_format ELSE 'json' END, events_json, active, last_status, last_error, last_triggered_at, created_by, created_at
FROM project_webhooks;
--> statement-breakpoint
DROP TABLE project_webhooks;
--> statement-breakpoint
ALTER TABLE project_webhooks_next RENAME TO project_webhooks;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_project_webhooks_project ON project_webhooks(project_id);
--> statement-breakpoint
CREATE TABLE webhook_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  webhook_id INTEGER NOT NULL REFERENCES project_webhooks(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  status_code INTEGER DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 0,
  response_excerpt TEXT DEFAULT '',
  duration_ms INTEGER DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
INSERT INTO webhook_deliveries (id, webhook_id, event, status_code, ok, response_excerpt, duration_ms, created_at)
SELECT id, webhook_id, event, status_code, ok, response_excerpt, duration_ms, created_at FROM webhook_deliveries_kept;
--> statement-breakpoint
DROP TABLE webhook_deliveries_kept;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_wh ON webhook_deliveries(webhook_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_wh_id ON webhook_deliveries(webhook_id, id DESC);
