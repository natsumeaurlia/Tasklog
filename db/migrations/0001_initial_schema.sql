-- Tasklog D1 / SQLite Schema
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS space_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  space_name TEXT NOT NULL DEFAULT 'Tasklog Space',
  theme TEXT NOT NULL DEFAULT 'indigo',
  allow_signup INTEGER NOT NULL DEFAULT 1,
  github_default_token TEXT DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO space_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member', 'guest')),
  avatar_color TEXT NOT NULL DEFAULT '#4655C4',
  avatar_url TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  email_notifications INTEGER NOT NULL DEFAULT 1,
  -- pending: signed up, and waits for a space administrator's approval.
  -- invited: added by an import, and joins by setting a password through an invite link.
  -- suspended: deactivated by the identity provider through SCIM. Only an active account can sign in.
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending', 'invited', 'suspended')),
  invite_token_hash TEXT,
  invite_expires_at TEXT,
  -- Two-step verification is off while mfa_secret is NULL, pending while a secret waits for its first code, and on once
  -- mfa_enabled_at is set. mfa_recovery_json holds SHA-256 hashes of the unused recovery codes. mfa_last_counter is the
  -- last accepted TOTP time step, so a code is accepted once.
  mfa_secret TEXT,
  mfa_enabled_at TEXT,
  mfa_recovery_json TEXT,
  mfa_last_counter INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_invite_token ON users(invite_token_hash);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- SSO sessions skip the organization's two-step requirement: the identity provider owns the second factor.
  auth_method TEXT NOT NULL DEFAULT 'password' CHECK (auth_method IN ('password', 'sso'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- A password that was accepted for a user with two-step verification on, waiting for the code.
-- A challenge with 5 failed attempts is dead. It stays until it expires so repeated failures can be counted per user.
CREATE TABLE IF NOT EXISTS mfa_challenges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mfa_challenges_user ON mfa_challenges(user_id, created_at);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user ON password_reset_tokens(user_id);

-- A user holds any number of API keys, each with a memo and an optional expiry.
-- expires_at and last_used_at are UTC in the 'YYYY-MM-DD HH:MM:SS' form. A NULL expires_at never expires.
CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  api_key TEXT NOT NULL UNIQUE,
  memo TEXT NOT NULL DEFAULT '',
  expires_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  icon_color TEXT NOT NULL DEFAULT '#4655C4',
  chart_enabled INTEGER NOT NULL DEFAULT 1,
  subtasking_enabled INTEGER NOT NULL DEFAULT 1,
  wiki_enabled INTEGER NOT NULL DEFAULT 1,
  files_enabled INTEGER NOT NULL DEFAULT 1,
  git_enabled INTEGER NOT NULL DEFAULT 1,
  issue_seq INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  theme TEXT NOT NULL DEFAULT 'indigo'
);

CREATE TABLE IF NOT EXISTS project_members (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member', 'guest')),
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (project_id, user_id)
);

CREATE TABLE IF NOT EXISTS issue_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#1C7ED6',
  display_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_issue_types_project ON issue_types(project_id);

CREATE TABLE IF NOT EXISTS statuses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#E5484D',
  display_order INTEGER NOT NULL DEFAULT 0,
  is_closed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_statuses_project ON statuses(project_id);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_categories_project ON categories(project_id);

CREATE TABLE IF NOT EXISTS milestones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  start_date TEXT DEFAULT '',
  release_due_date TEXT DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  display_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_milestones_project ON milestones(project_id);

CREATE TABLE IF NOT EXISTS custom_fields (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  field_type TEXT NOT NULL DEFAULT 'text' CHECK (field_type IN ('text', 'textarea', 'number', 'date', 'select')),
  options_json TEXT DEFAULT '[]',
  required INTEGER NOT NULL DEFAULT 0,
  display_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key_id INTEGER NOT NULL,
  issue_key TEXT NOT NULL UNIQUE,
  parent_issue_id INTEGER REFERENCES issues(id) ON DELETE SET NULL,
  issue_type_id INTEGER REFERENCES issue_types(id) ON DELETE SET NULL,
  summary TEXT NOT NULL,
  description TEXT DEFAULT '',
  status_id INTEGER REFERENCES statuses(id) ON DELETE SET NULL,
  priority_id INTEGER NOT NULL DEFAULT 3, -- 2: 高, 3: 中, 4: 低
  resolution_id INTEGER DEFAULT NULL, -- 0: 対応済み, 1: 対応しない, 2: 無効, 3: 重複, 4: 再現しない
  assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  milestone_id INTEGER REFERENCES milestones(id) ON DELETE SET NULL,
  start_date TEXT DEFAULT '',
  due_date TEXT DEFAULT '',
  estimated_hours REAL DEFAULT NULL,
  actual_hours REAL DEFAULT NULL,
  custom_fields_json TEXT DEFAULT '{}',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_issues_project ON issues(project_id);
CREATE INDEX IF NOT EXISTS idx_issues_assignee ON issues(assignee_id);
CREATE INDEX IF NOT EXISTS idx_issues_status ON issues(status_id);
CREATE INDEX IF NOT EXISTS idx_issues_parent ON issues(parent_issue_id);
CREATE INDEX IF NOT EXISTS idx_issues_due ON issues(due_date);
CREATE INDEX IF NOT EXISTS idx_issues_updated ON issues(updated_at DESC);

CREATE TABLE IF NOT EXISTS issue_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  content TEXT NOT NULL DEFAULT '',
  change_log_json TEXT DEFAULT '[]',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_comments_issue ON issue_comments(issue_id);

CREATE TABLE IF NOT EXISTS issue_watchers (
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (issue_id, user_id)
);

CREATE TABLE IF NOT EXISTS stars (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type TEXT NOT NULL CHECK (target_type IN ('issue', 'comment', 'wiki', 'activity')),
  target_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_stars_target ON stars(target_type, target_id);

CREATE TABLE IF NOT EXISTS wikis (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  content TEXT DEFAULT '',
  tags_json TEXT DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(project_id, name)
);
CREATE INDEX IF NOT EXISTS idx_wikis_project ON wikis(project_id);

CREATE TABLE IF NOT EXISTS wiki_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wiki_id INTEGER NOT NULL REFERENCES wikis(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  content TEXT DEFAULT '',
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_wiki_revs_wiki ON wiki_revisions(wiki_id);

CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  issue_id INTEGER REFERENCES issues(id) ON DELETE CASCADE,
  wiki_id INTEGER REFERENCES wikis(id) ON DELETE CASCADE,
  folder_path TEXT DEFAULT '/',
  is_shared_file INTEGER NOT NULL DEFAULT 0,
  is_folder INTEGER NOT NULL DEFAULT 0,
  filename TEXT NOT NULL,
  content_type TEXT DEFAULT 'application/octet-stream',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  r2_key TEXT DEFAULT '',
  uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_attachments_project ON attachments(project_id, is_shared_file, folder_path);
CREATE INDEX IF NOT EXISTS idx_attachments_issue ON attachments(issue_id);
CREATE INDEX IF NOT EXISTS idx_attachments_wiki ON attachments(wiki_id);

CREATE TABLE IF NOT EXISTS github_repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  display_name TEXT DEFAULT '',
  access_token TEXT DEFAULT '',
  webhook_secret TEXT DEFAULT '',
  default_branch TEXT DEFAULT 'main',
  auto_close_issues INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- 1 on a link made by a space administrator: it may use the space-wide GitHub token and the deployment-wide webhook
  -- secret. Every other link uses only its own token and secret, because a project administrator can name a repository
  -- that belongs to someone else.
  space_credentials INTEGER NOT NULL DEFAULT 0,
  UNIQUE(project_id, owner, repo)
);

CREATE TABLE IF NOT EXISTS github_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  repo_id INTEGER REFERENCES github_repos(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL, -- 'push', 'pull_request'
  ref_number INTEGER DEFAULT NULL,
  title TEXT NOT NULL,
  body TEXT DEFAULT '',
  author TEXT DEFAULT '',
  url TEXT DEFAULT '',
  sha TEXT DEFAULT '',
  state TEXT DEFAULT '',
  linked_issue_keys_json TEXT DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_github_events_project ON github_events(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  type INTEGER NOT NULL,
  -- 1: issue_created, 2: issue_updated, 3: issue_commented, 4: issue_deleted
  -- 5: wiki_created, 6: wiki_updated, 8: file_added, 12: git_pushed, 18: pr_created, 19: pr_updated
  issue_id INTEGER REFERENCES issues(id) ON DELETE SET NULL,
  wiki_id INTEGER REFERENCES wikis(id) ON DELETE SET NULL,
  comment_id INTEGER REFERENCES issue_comments(id) ON DELETE SET NULL,
  content_json TEXT DEFAULT '{}',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_activities_project ON activities(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activities_created ON activities(created_at DESC);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  issue_id INTEGER REFERENCES issues(id) ON DELETE CASCADE,
  comment_id INTEGER REFERENCES issue_comments(id) ON DELETE CASCADE,
  activity_id INTEGER REFERENCES activities(id) ON DELETE CASCADE,
  reason TEXT NOT NULL DEFAULT 'mention',
  is_read INTEGER NOT NULL DEFAULT 0,
  sender_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read, created_at DESC);

CREATE TABLE IF NOT EXISTS saved_filters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  query_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS recently_viewed (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('issue', 'wiki', 'project')),
  target_id INTEGER NOT NULL,
  viewed_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, target_type, target_id)
);

CREATE TABLE IF NOT EXISTS issue_relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  related_issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  relation_type TEXT NOT NULL DEFAULT 'relates',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(issue_id, related_issue_id)
);
CREATE INDEX IF NOT EXISTS idx_issue_relations_issue ON issue_relations(issue_id);
CREATE INDEX IF NOT EXISTS idx_issue_relations_related ON issue_relations(related_issue_id);

CREATE TABLE IF NOT EXISTS issue_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  issue_type_id INTEGER REFERENCES issue_types(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  summary_template TEXT DEFAULT '',
  description_template TEXT DEFAULT '',
  default_priority_id INTEGER DEFAULT 3,
  default_assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_issue_templates_project ON issue_templates(project_id);

CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  description TEXT DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS team_members (
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (team_id, user_id)
);

CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES documents(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  content TEXT DEFAULT '',
  icon TEXT DEFAULT 'file',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_documents_project ON documents(project_id, parent_id);

CREATE TABLE IF NOT EXISTS project_webhooks (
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
CREATE INDEX IF NOT EXISTS idx_project_webhooks_project ON project_webhooks(project_id);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  webhook_id INTEGER NOT NULL REFERENCES project_webhooks(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  status_code INTEGER DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 0,
  response_excerpt TEXT DEFAULT '',
  duration_ms INTEGER DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_wh ON webhook_deliveries(webhook_id, created_at DESC);

CREATE TABLE IF NOT EXISTS org_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- Access management
  ip_restriction_enabled INTEGER NOT NULL DEFAULT 0,
  allowed_ips_json TEXT DEFAULT '[]',
  session_timeout_days INTEGER NOT NULL DEFAULT 30,
  password_min_length INTEGER NOT NULL DEFAULT 8,
  require_mfa INTEGER NOT NULL DEFAULT 0,
  -- Single sign-on
  sso_enabled INTEGER NOT NULL DEFAULT 0,
  sso_provider_name TEXT DEFAULT '',
  sso_login_url TEXT DEFAULT '',
  sso_enforce INTEGER NOT NULL DEFAULT 0,
  -- SCIM provisioning
  scim_enabled INTEGER NOT NULL DEFAULT 0,
  scim_token_hash TEXT DEFAULT '',
  scim_token_prefix TEXT DEFAULT '',
  -- What notification mails may carry
  email_restrict_content INTEGER NOT NULL DEFAULT 1,
  email_hide_issue_body INTEGER NOT NULL DEFAULT 1,
  email_hide_comment_body INTEGER NOT NULL DEFAULT 1,
  email_allowed_domains_json TEXT DEFAULT '[]',
  -- AI runs on Workers AI (`cloudflare`) or on an OpenAI-compatible Chat Completions endpoint (`openai`).
  ai_enabled INTEGER NOT NULL DEFAULT 1,
  ai_provider TEXT NOT NULL DEFAULT 'cloudflare',
  ai_api_url TEXT DEFAULT '',
  ai_api_key TEXT DEFAULT '',
  ai_model TEXT DEFAULT 'gpt-4o-mini',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  email_provider TEXT NOT NULL DEFAULT 'cloudflare',
  resend_api_key TEXT DEFAULT '',
  sso_client_id TEXT DEFAULT '',
  sso_client_secret TEXT DEFAULT '',
  sso_token_url TEXT DEFAULT '',
  sso_userinfo_url TEXT DEFAULT '',
  -- Resend only accepts a sender on a domain verified in the Resend account, so the organization names one.
  resend_from TEXT NOT NULL DEFAULT '',
  -- Single sign-on is OpenID Connect. sso_issuer is what the ID token's `iss` claim must equal.
  sso_issuer TEXT DEFAULT ''
);

INSERT OR IGNORE INTO org_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_name TEXT DEFAULT 'System',
  actor_email TEXT DEFAULT '',
  action TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general', -- auth | org | user | project | issue | security | ai
  target TEXT DEFAULT '',
  details_json TEXT DEFAULT '{}',
  ip_address TEXT DEFAULT '127.0.0.1',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  user_agent TEXT NOT NULL DEFAULT '',
  -- "City, CC" from the Cloudflare edge (request.cf). It stays empty when the request carries no edge data.
  location TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_category ON audit_logs(category);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ai_prompts_user ON ai_prompts(user_id);
