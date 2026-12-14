-- Sign-in requests started by the tasklog CLI and approved in a signed-in browser.
CREATE TABLE IF NOT EXISTS cli_auth_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_code_hash TEXT NOT NULL UNIQUE,
  user_code_hash TEXT NOT NULL UNIQUE,
  client_name TEXT NOT NULL DEFAULT '',
  client_version TEXT NOT NULL DEFAULT '',
  requester_ip TEXT NOT NULL DEFAULT '',
  requester_location TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),
  approved_by INTEGER REFERENCES users(id) ON DELETE CASCADE,
  key_expires_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_cli_auth_requests_expires ON cli_auth_requests(expires_at);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS revoke_cli_auth_on_user_suspend
AFTER UPDATE OF status ON users
WHEN NEW.status != 'active' AND OLD.status = 'active'
BEGIN
  UPDATE cli_auth_requests SET status = 'denied' WHERE approved_by = NEW.id AND status = 'approved';
END;
