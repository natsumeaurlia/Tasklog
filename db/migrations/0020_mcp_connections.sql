CREATE TABLE mcp_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  project_ids TEXT NOT NULL,
  scope TEXT NOT NULL,
  auth_method TEXT NOT NULL,
  code_hash TEXT UNIQUE,
  challenge TEXT,
  access_hash TEXT UNIQUE,
  refresh_hash TEXT UNIQUE,
  access_until INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX mcp_grants_user ON mcp_grants(user_id);
--> statement-breakpoint
CREATE TABLE mcp_subscriptions (
  id TEXT PRIMARY KEY,
  grant_id INTEGER NOT NULL REFERENCES mcp_grants(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  destination_hash TEXT NOT NULL,
  sealed TEXT NOT NULL,
  verified_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX mcp_subscriptions_match ON mcp_subscriptions(project_id, name, expires_at);
--> statement-breakpoint
CREATE INDEX mcp_subscriptions_owner ON mcp_subscriptions(grant_id, destination_hash);
--> statement-breakpoint
CREATE TABLE mcp_deliveries (
  subscription_id TEXT NOT NULL REFERENCES mcp_subscriptions(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  body TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL,
  PRIMARY KEY(subscription_id, event_id)
);
--> statement-breakpoint
CREATE INDEX mcp_deliveries_due ON mcp_deliveries(due_at);
