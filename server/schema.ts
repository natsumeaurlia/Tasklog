// The tables as db/migrations leaves them, for typed queries. Migrations stay hand-written SQL: a schema under db/
// would make `void deploy` generate and check Drizzle migrations, and stop every existing deployment.
// Drizzle writes a declared DEFAULT itself, so a column whose DEFAULT differs in older databases is declared without
// one (see DEFAULT_DEPENDS_ON_DB_AGE in tests/unit/schema-parity.test.ts).
import { sql } from 'drizzle-orm';
import type { UpdateJob } from '../spec/updates.ts';
import { check, foreignKey, index, integer, primaryKey, real, sqliteTable, text, unique, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type {
  AiProvider,
  CustomFieldRow,
  MemoryAuthority,
  MemoryKind,
  MemoryLinkRelation,
  MemoryLinkTarget,
  MemoryScopeType,
  MemoryStatus,
  MemoryOrigin,
  MemoryPrivacy,
  MemorySyncState,
  NotificationMode,
  RecentlyViewedRow,
  SessionRow,
  ShareApprovalStatus,
  UserRole,
  UserStatus,
  WebhookPayloadFormat,
} from './types.ts';

const now = sql`(datetime('now'))`;

export const users = sqliteTable('users', {
  id: integer().primaryKey({ autoIncrement: true }),
  user_id: text().notNull(),
  email: text().notNull(),
  name: text().notNull(),
  password_hash: text().notNull(),
  role: text().$type<UserRole>().notNull().default('member'),
  avatar_color: text().notNull(),
  avatar_url: text().default(''),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
  email_notifications: integer().notNull().default(1),
  status: text().$type<UserStatus>().notNull().default('active'),
  invite_token_hash: text(),
  invite_expires_at: text(),
  mfa_secret: text(),
  mfa_enabled_at: text(),
  mfa_recovery_json: text(),
  mfa_last_counter: integer(),
  email_verified: integer().notNull().default(1),
  import_staging: integer().notNull().default(0),
});

export const aiPrompts = sqliteTable('ai_prompts', {
  id: integer().primaryKey({ autoIncrement: true }),
  user_id: integer().notNull(),
  title: text().notNull(),
  prompt: text().notNull(),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
});

export const apiKeys = sqliteTable('api_keys', {
  id: integer().primaryKey({ autoIncrement: true }),
  user_id: integer().notNull(),
  api_key: text().notNull(),
  memo: text().notNull().default(''),
  expires_at: text(),
  last_used_at: text(),
  created_at: text().notNull().default(now),
});

export const auditLogs = sqliteTable('audit_logs', {
  id: integer().primaryKey({ autoIncrement: true }),
  actor_id: integer(),
  actor_name: text().default('System'),
  actor_email: text().default(''),
  action: text().notNull(),
  category: text().notNull().default('general'),
  target: text().default(''),
  details_json: text().default('{}'),
  ip_address: text().default('127.0.0.1'),
  created_at: text().notNull().default(now),
  user_agent: text().notNull().default(''),
  location: text().notNull().default(''),
});

export const mfaChallenges = sqliteTable('mfa_challenges', {
  id: integer().primaryKey({ autoIncrement: true }),
  token_hash: text().notNull(),
  user_id: integer().notNull(),
  failed_attempts: integer().notNull().default(0),
  expires_at: text().notNull(),
  created_at: text().notNull(),
});

export const notifications = sqliteTable('notifications', {
  id: integer().primaryKey({ autoIncrement: true }),
  user_id: integer().notNull(),
  project_id: integer(),
  issue_id: integer(),
  comment_id: integer(),
  activity_id: integer(),
  reason: text().notNull().default('mention'),
  is_read: integer().notNull().default(0),
  sender_id: integer(),
  created_at: text().notNull().default(now),
  read_version: integer().notNull().default(0),
  inbox_action: text(),
  reply_email_pending: integer().notNull().default(0),
  reply_email_claim: text(),
  reply_email_origin: text(),
  reply_email_due: integer(),
  reply_email_attempts: integer().notNull().default(0),
  reply_email_key: text(),
  review_requested: integer().notNull().default(0),
});

export const personalWork = sqliteTable(
  'personal_work',
  {
    user_id: integer().notNull(),
    issue_id: integer().notNull(),
    pinned: integer().notNull().default(0),
    completed: integer().notNull().default(0),
    version: integer().notNull().default(1),
    updated_at: text().notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.user_id, t.issue_id] })]
);

export const notificationSnoozes = sqliteTable('notification_snoozes', {
  notification_id: integer().primaryKey(),
  user_id: integer().notNull(),
  snoozed_until: text().notNull(),
  created_at: text().notNull().default(now),
});

export const orgSettings = sqliteTable('org_settings', {
  id: integer().primaryKey(),
  ip_restriction_enabled: integer().notNull().default(0),
  allowed_ips_json: text().default('[]'),
  session_timeout_days: integer().notNull().default(30),
  password_min_length: integer().notNull().default(8),
  require_mfa: integer().notNull().default(0),
  sso_enabled: integer().notNull().default(0),
  sso_provider_name: text().default(''),
  sso_login_url: text().default(''),
  sso_enforce: integer().notNull().default(0),
  scim_enabled: integer().notNull().default(0),
  scim_token_hash: text().default(''),
  scim_token_prefix: text().default(''),
  email_restrict_content: integer().notNull().default(1),
  email_hide_issue_body: integer().notNull().default(1),
  email_hide_comment_body: integer().notNull().default(1),
  email_allowed_domains_json: text().default('[]'),
  ai_enabled: integer().notNull().default(1),
  ai_provider: text().$type<AiProvider>().notNull().default('cloudflare'),
  ai_api_url: text().default(''),
  ai_api_key: text().default(''),
  ai_model: text().default('gpt-4o-mini'),
  updated_at: text().notNull().default(now),
  email_provider: text().notNull().default('cloudflare'),
  resend_api_key: text().default(''),
  sso_client_id: text().default(''),
  sso_client_secret: text().default(''),
  sso_token_url: text().default(''),
  sso_userinfo_url: text().default(''),
  resend_from: text().notNull().default(''),
  sso_issuer: text().default(''),
  workers_ai_model: text().notNull().default(''),
  memory_ai_search_enabled: integer().notNull().default(0),
  memory_r2_sync_enabled: integer().notNull().default(1),
  memory_match_threshold: real().notNull().default(0.4),
  brain_enabled: integer().notNull().default(0),
  brain_ai_enabled: integer().notNull().default(0),
  brain_vector_enabled: integer().notNull().default(0),
  brain_agent_memory_enabled: integer().notNull().default(0),
  brain_consent_by: integer(),
  brain_consent_at: text(),
  brain_daily_calls: integer().notNull().default(200),
  brain_daily_tokens: integer().notNull().default(200000),
  brain_paused: integer().notNull().default(0),
  brain_paused_until: text(),
  brain_pause_reason: text().notNull().default(''),
  brain_private_terms: text().notNull().default(''),
  brain_consent_generation: integer().notNull().default(0),
  brain_search_daily_calls: integer().notNull().default(1000),
  brain_search_daily_tokens: integer().notNull().default(2000000),
  brain_rerank_mode: text().notNull().default('off'),
  brain_rerank_paused_until: text(),
  brain_rerank_failures: integer().notNull().default(0),
  brain_consolidation_enabled: integer().notNull().default(1),
});

export const passwordResetTokens = sqliteTable('password_reset_tokens', {
  id: integer().primaryKey({ autoIncrement: true }),
  token_hash: text().notNull(),
  user_id: integer().notNull(),
  expires_at: text().notNull(),
  created_at: text().notNull(),
});

export const rateLimits = sqliteTable('rate_limits', {
  // SQLite stores NULL in a TEXT primary key that has no NOT NULL.
  bucket_key: text().$type<string | null>().primaryKey(),
  count: integer().notNull().default(0),
  reset_at: text().notNull(),
});

export const recentlyViewed = sqliteTable(
  'recently_viewed',
  {
    user_id: integer().notNull(),
    target_type: text().$type<RecentlyViewedRow['target_type']>().notNull(),
    target_id: integer().notNull(),
    viewed_at: text().notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.user_id, t.target_type, t.target_id] })]
);

export const savedFilters = sqliteTable('saved_filters', {
  id: integer().primaryKey({ autoIncrement: true }),
  user_id: integer().notNull(),
  project_id: integer(),
  name: text().notNull(),
  query_json: text().notNull().default('{}'),
  created_at: text().notNull().default(now),
});

export const sessions = sqliteTable('sessions', {
  id: integer().primaryKey({ autoIncrement: true }),
  token_hash: text().notNull(),
  user_id: integer().notNull(),
  expires_at: text().notNull(),
  created_at: text().notNull().default(now),
  auth_method: text().$type<SessionRow['auth_method']>().notNull().default('password'),
});

export const spaceSettings = sqliteTable('space_settings', {
  id: integer().primaryKey(),
  space_name: text().notNull().default('Tasklog Space'),
  theme: text().notNull(),
  allow_signup: integer().notNull().default(1),
  github_default_token: text().default(''),
  updated_at: text().notNull().default(now),
  import_epoch: integer().notNull().default(0),
});

export const stars = sqliteTable('stars', {
  id: integer().primaryKey({ autoIncrement: true }),
  target_type: text().notNull(),
  target_id: integer().notNull(),
  user_id: integer().notNull(),
  created_at: text().notNull().default(now),
});

export const teams = sqliteTable('teams', {
  id: integer().primaryKey({ autoIncrement: true }),
  name: text().notNull(),
  description: text().default(''),
  created_at: text().notNull().default(now),
});

export const teamMembers = sqliteTable(
  'team_members',
  {
    team_id: integer().notNull(),
    user_id: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.team_id, t.user_id] })]
);

export const userNotificationPrefs = sqliteTable('user_notification_prefs', {
  user_id: integer().primaryKey(),
  mode: text().$type<NotificationMode>().notNull().default('all'),
  updated_at: text().notNull().default(now),
});

export const projects = sqliteTable('projects', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_key: text().notNull(),
  name: text().notNull(),
  description: text().default(''),
  icon_color: text().notNull(),
  chart_enabled: integer().notNull().default(1),
  subtasking_enabled: integer().notNull().default(1),
  wiki_enabled: integer().notNull().default(1),
  files_enabled: integer().notNull().default(1),
  git_enabled: integer().notNull().default(1),
  issue_seq: integer().notNull().default(0),
  archived: integer().notNull().default(0),
  created_by: integer(),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
  theme: text().notNull(),
  importing: integer().notNull().default(0),
});

export const activities = sqliteTable('activities', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer(),
  type: integer().notNull(),
  issue_id: integer(),
  wiki_id: integer(),
  comment_id: integer(),
  content_json: text().default('{}'),
  created_by: integer(),
  created_at: text().notNull().default(now),
});

export const pendingStorageDeletes = sqliteTable('pending_storage_deletes', {
  r2_key: text().primaryKey(),
});

export const attachments = sqliteTable('attachments', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  issue_id: integer(),
  wiki_id: integer(),
  folder_path: text().default('/'),
  is_shared_file: integer().notNull().default(0),
  is_folder: integer().notNull().default(0),
  filename: text().notNull(),
  content_type: text().default('application/octet-stream'),
  size_bytes: integer().notNull().default(0),
  r2_key: text().default(''),
  uploaded_by: integer(),
  created_at: text().notNull().default(now),
});

export const customFields = sqliteTable('custom_fields', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  name: text().notNull(),
  field_type: text().$type<CustomFieldRow['field_type']>().notNull().default('text'),
  options_json: text().default('[]'),
  required: integer().notNull().default(0),
  display_order: integer().notNull().default(0),
});

export const documents = sqliteTable('documents', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  parent_id: integer(),
  title: text().notNull(),
  content: text().default(''),
  icon: text().default('file'),
  created_by: integer(),
  updated_by: integer(),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
});

export const fileShareLinks = sqliteTable('file_share_links', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  token_hash: text().notNull(),
  password_hash: text(),
  created_by: integer(),
  created_at: text().notNull().default(now),
});

export const fileShareLinkItems = sqliteTable(
  'file_share_link_items',
  {
    link_id: integer().notNull(),
    attachment_id: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.link_id, t.attachment_id] })]
);

export const githubRepos = sqliteTable('github_repos', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  owner: text().notNull(),
  repo: text().notNull(),
  display_name: text().default(''),
  access_token: text().default(''),
  webhook_secret: text().default(''),
  default_branch: text().default('main'),
  auto_close_issues: integer().notNull().default(1),
  created_at: text().notNull().default(now),
  space_credentials: integer().notNull().default(0),
});

export const githubEvents = sqliteTable('github_events', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  repo_id: integer(),
  event_type: text().notNull(),
  ref_number: integer(),
  title: text().notNull(),
  body: text().default(''),
  author: text().default(''),
  url: text().default(''),
  sha: text().default(''),
  state: text().default(''),
  linked_issue_keys_json: text().default('[]'),
  created_at: text().notNull().default(now),
});

export const githubEventIssues = sqliteTable(
  'github_event_issues',
  {
    project_id: integer().notNull(),
    issue_key: text().notNull(),
    event_id: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.project_id, t.issue_key, t.event_id] })]
);

export const issueTemplates = sqliteTable('issue_templates', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  issue_type_id: integer(),
  name: text().notNull(),
  summary_template: text().default(''),
  description_template: text().default(''),
  default_priority_id: integer().default(3),
  default_assignee_id: integer(),
  created_at: text().notNull().default(now),
});

export const issueTypes = sqliteTable('issue_types', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  name: text().notNull(),
  color: text().notNull(),
  display_order: integer().notNull().default(0),
});

export const milestones = sqliteTable('milestones', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  name: text().notNull(),
  description: text().default(''),
  start_date: text().default(''),
  release_due_date: text().default(''),
  archived: integer().notNull().default(0),
  display_order: integer().notNull().default(0),
});

export const projectMembers = sqliteTable(
  'project_members',
  {
    project_id: integer().notNull(),
    user_id: integer().notNull(),
    role: text().$type<UserRole>().notNull().default('member'),
    pinned: integer().notNull().default(0),
    created_at: text().notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.project_id, t.user_id] })]
);

export const projectWebhooks = sqliteTable('project_webhooks', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  name: text().notNull(),
  url: text().notNull(),
  secret: text().default(''),
  payload_format: text().$type<WebhookPayloadFormat>().notNull().default('json'),
  events_json: text()
    .notNull()
    .default('["issue.created","issue.updated","issue.commented","issue.deleted","wiki.created","wiki.updated","file.uploaded"]'),
  active: integer().notNull().default(1),
  last_status: integer(),
  last_error: text().default(''),
  last_triggered_at: text().default(''),
  created_by: integer(),
  created_at: text().notNull().default(now),
});

export const webhookDeliveries = sqliteTable('webhook_deliveries', {
  id: integer().primaryKey({ autoIncrement: true }),
  webhook_id: integer().notNull(),
  event: text().notNull(),
  status_code: integer().default(0),
  ok: integer().notNull().default(0),
  response_excerpt: text().default(''),
  duration_ms: integer().default(0),
  created_at: text().notNull().default(now),
  delivery_id: text(),
});

export const recurringIssues = sqliteTable('recurring_issues', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  name: text().notNull(),
  summary_template: text().notNull(),
  description_template: text().notNull().default(''),
  issue_type_id: integer(),
  priority_id: integer().notNull().default(3),
  assignee_id: integer(),
  category_id: integer(),
  milestone_id: integer(),
  frequency: text().notNull(),
  interval_value: integer().notNull().default(1),
  day_of_week: integer(),
  day_of_month: integer(),
  run_hour: integer().notNull().default(9),
  timezone: text().notNull().default('Asia/Tokyo'),
  due_offset_days: integer(),
  active: integer().notNull().default(1),
  next_run_at: text().notNull(),
  last_run_at: text(),
  last_issue_key: text(),
  created_by: integer(),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
  updated_by: integer(),
});

export const searchIndexMeta = sqliteTable('search_index_meta', {
  id: integer().primaryKey({ autoIncrement: true }),
  entity_type: text().notNull(),
  entity_id: integer().notNull(),
  project_id: integer().notNull(),
  entity_key: text().notNull().default(''),
  title: text().notNull(),
  snippet_source: text().notNull().default(''),
  is_internal: integer().notNull().default(0),
  updated_at: text().notNull(),
});

export const wikis = sqliteTable('wikis', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  name: text().notNull(),
  content: text().default(''),
  tags_json: text().default('[]'),
  version: integer().notNull().default(1),
  created_by: integer(),
  updated_by: integer(),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
  is_internal: integer().notNull().default(0),
});

export const wikiRevisions = sqliteTable('wiki_revisions', {
  id: integer().primaryKey({ autoIncrement: true }),
  wiki_id: integer().notNull(),
  version: integer().notNull(),
  name: text().notNull(),
  content: text().default(''),
  updated_by: integer(),
  created_at: text().notNull().default(now),
});

export const issues = sqliteTable('issues', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer().notNull(),
  key_id: integer().notNull(),
  issue_key: text().notNull(),
  parent_issue_id: integer(),
  issue_type_id: integer(),
  summary: text().notNull(),
  description: text().default(''),
  status_id: integer(),
  priority_id: integer().notNull().default(3),
  resolution_id: integer(),
  assignee_id: integer(),
  category_id: integer(),
  milestone_id: integer(),
  start_date: text().default(''),
  due_date: text().default(''),
  estimated_hours: real(),
  actual_hours: real(),
  custom_fields_json: text().default('{}'),
  created_by: integer(),
  updated_by: integer(),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
  start_time: text().notNull().default(''),
  due_time: text().notNull().default(''),
});

export const issueAssignees = sqliteTable(
  'issue_assignees',
  {
    issue_id: integer().notNull(),
    user_id: integer().notNull(),
    role: text().notNull(),
    created_at: text().notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.issue_id, t.user_id, t.role] })]
);

export const issueBallHolders = sqliteTable('issue_ball_holders', {
  issue_id: integer().primaryKey(),
  user_id: integer(),
  updated_at: text().notNull().default(now),
});

export const issueCategories = sqliteTable(
  'issue_categories',
  {
    issue_id: integer().notNull(),
    category_id: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.issue_id, t.category_id] })]
);

export const issueComments = sqliteTable('issue_comments', {
  id: integer().primaryKey({ autoIncrement: true }),
  issue_id: integer().notNull(),
  content: text().notNull().default(''),
  change_log_json: text().default('[]'),
  created_by: integer(),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
  is_internal: integer().notNull().default(0),
  guest_author_name: text().notNull().default(''),
});

export const commentReactions = sqliteTable(
  'comment_reactions',
  {
    comment_id: integer().notNull(),
    user_id: integer().notNull(),
    emoji: text().notNull(),
    recipient_id: integer(),
    responded_at: text(),
  },
  (t) => [primaryKey({ columns: [t.comment_id, t.user_id] })]
);

export const commentInboxReplies = sqliteTable('comment_inbox_replies', {
  notification_id: integer().primaryKey(),
  reply_id: integer().notNull(),
});

export const commentReplyRequests = sqliteTable(
  'comment_reply_requests',
  {
    notification_id: integer().notNull(),
    request_id: text().notNull(),
    fingerprint: text().notNull(),
    reply_id: integer().notNull(),
    read_version: integer(),
  },
  (t) => [primaryKey({ columns: [t.notification_id, t.request_id] })]
);

export const pendingReplyWebhooks = sqliteTable(
  'pending_reply_webhooks',
  {
    reply_id: integer().notNull(),
    webhook_id: integer().notNull(),
    lease_until: integer().notNull().default(0),
    delivery_id: text(),
    attempts: integer().notNull().default(0),
    request_body: text(),
    posted_content: text(),
  },
  (t) => [primaryKey({ columns: [t.reply_id, t.webhook_id] })]
);

export const issueNotificationMutes = sqliteTable(
  'issue_notification_mutes',
  {
    issue_id: integer().notNull(),
    user_id: integer().notNull(),
    created_at: text().notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.issue_id, t.user_id] })]
);

export const issueRelations = sqliteTable('issue_relations', {
  id: integer().primaryKey({ autoIncrement: true }),
  issue_id: integer().notNull(),
  related_issue_id: integer().notNull(),
  relation_type: text().notNull().default('relates'),
  created_at: text().notNull().default(now),
});

export const issueShareLinks = sqliteTable('issue_share_links', {
  id: integer().primaryKey({ autoIncrement: true }),
  issue_id: integer().notNull(),
  token_hash: text().notNull(),
  enabled: integer().notNull().default(1),
  allow_comments: integer().notNull().default(1),
  allow_approval: integer().notNull().default(1),
  approval_status: text().$type<ShareApprovalStatus>().notNull().default('pending'),
  approved_by_name: text().notNull().default(''),
  approved_at: text(),
  approval_note: text().notNull().default(''),
  created_by: integer(),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
});

export const issueWatchers = sqliteTable(
  'issue_watchers',
  {
    issue_id: integer().notNull(),
    user_id: integer().notNull(),
    created_at: text().notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.issue_id, t.user_id] })]
);

const epoch = sql`(unixepoch())`;

export const updateOperators = sqliteTable('update_operators', {
  user_id: integer().primaryKey(),
});

export const updateMaintenance = sqliteTable('update_maintenance', {
  id: integer().primaryKey(),
  owner: text().notNull(),
  started_at: integer().notNull().default(epoch),
});

export const updateInstall = sqliteTable('update_install', {
  id: integer().primaryKey(),
  runner_id: text().notNull(),
  last_seen: integer(),
  worker_version: text().notNull(),
  build_id: text().notNull(),
  candidate_id: text(),
  target_version: text(),
  target_build: text(),
  integrity: text(),
  checked_at: integer(),
  reason: text(),
  registered_by: integer(),
});

export const updateNotices = sqliteTable(
  'update_notices',
  {
    user_id: integer().notNull(),
    target_version: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.user_id, t.target_version] })]
);

export const updateJobs = sqliteTable('update_jobs', {
  id: text().primaryKey(),
  candidate_id: text().notNull().unique(),
  actor: integer().notNull(),
  session_id: integer().notNull(),
  source_worker: text().notNull(),
  source_build: text().notNull(),
  target_version: text().notNull(),
  target_build: text().notNull(),
  integrity: text().notNull(),
  status: text().$type<UpdateJob['status']>().notNull(),
  target_worker: text(),
  run_id: text(),
  reason: text(),
  created_at: integer().notNull().default(epoch),
  updated_at: integer().notNull().default(epoch),
});

export const mcpGrants = sqliteTable('mcp_grants', {
  id: integer().primaryKey({ autoIncrement: true }),
  user_id: integer().notNull(),
  client_id: text().notNull(),
  client_name: text().notNull(),
  redirect_uri: text().notNull(),
  resource: text().notNull(),
  project_ids: text().notNull(),
  scope: text().notNull(),
  auth_method: text().notNull(),
  code_hash: text(),
  challenge: text(),
  access_hash: text(),
  refresh_hash: text(),
  access_until: integer().notNull(),
  expires_at: integer().notNull(),
});

export const mcpSubscriptions = sqliteTable('mcp_subscriptions', {
  id: text().primaryKey(),
  grant_id: integer().notNull(),
  project_id: integer().notNull(),
  name: text().notNull(),
  destination_hash: text().notNull(),
  sealed: text().notNull(),
  verified_at: integer().notNull(),
  expires_at: integer().notNull(),
});

export const mcpDeliveries = sqliteTable(
  'mcp_deliveries',
  {
    subscription_id: text().notNull(),
    event_id: text().notNull(),
    body: text().notNull(),
    attempts: integer().notNull().default(0),
    due_at: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.subscription_id, t.event_id] })]
);

export const diagramSpaces = sqliteTable(
  'diagram_spaces',
  {
    id: text().primaryKey(),
    kind: text({ enum: ['personal', 'team', 'project'] }).notNull(),
    name: text().notNull(),
    owner_id: integer().references(() => users.id),
    project_id: integer()
      .unique()
      .references(() => projects.id, { onDelete: 'cascade' }),
  },
  (t) => [
    uniqueIndex('ds_personal')
      .on(t.owner_id)
      .where(sql`${t.kind}='personal'`),
    check('space_kind', sql`${t.kind} IN ('personal','team','project')`),
    check(
      'space_owner',
      sql`(${t.kind}='project' AND ${t.project_id} IS NOT NULL AND ${t.owner_id} IS NULL) OR (${t.kind} IN ('personal','team') AND ${t.owner_id} IS NOT NULL AND ${t.project_id} IS NULL)`
    ),
  ]
);

export const diagramMembers = sqliteTable(
  'diagram_members',
  {
    space_id: text()
      .notNull()
      .references(() => diagramSpaces.id, { onDelete: 'cascade' }),
    user_id: integer()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text({ enum: ['viewer', 'commenter', 'editor'] }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.space_id, t.user_id] }),
    index('dm_user').on(t.user_id, t.space_id),
    check('member_role', sql`${t.role} IN ('viewer','commenter','editor')`),
  ]
);

export const diagrams = sqliteTable(
  'diagrams',
  {
    id: text().primaryKey(),
    space_id: text()
      .notNull()
      .references(() => diagramSpaces.id, { onDelete: 'cascade' }),
    title: text().notNull(),
    format: text({ enum: ['scene', 'drawio', 'mermaid'] }).notNull(),
    write_mode: text({ enum: ['single', 'room'] })
      .notNull()
      .default('single'),
    epoch: integer().notNull().default(1),
    head: integer().notNull().default(0),
    created_by: integer().references(() => users.id, { onDelete: 'set null' }),
    updated_at: text().notNull().default(now),
    archived_at: text(),
    voting_enabled: integer().notNull().default(0),
  },
  (t) => [
    index('dg_list').on(t.space_id, t.archived_at, sql`${t.updated_at} DESC`, sql`${t.id} DESC`),
    check('diagram_title', sql`length(${t.title}) BETWEEN 1 AND 200`),
    check('diagram_format', sql`${t.format} IN ('scene','drawio','mermaid')`),
    check('diagram_mode', sql`${t.write_mode} IN ('single','room')`),
    check('diagram_epoch', sql`${t.epoch}>=1`),
    check('diagram_head', sql`${t.head}>=0`),
    check('diagram_voting', sql`${t.voting_enabled} IN (0,1)`),
  ]
);

export const diagramWatchers = sqliteTable(
  'diagram_watchers',
  {
    user_id: integer()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    diagram_id: text()
      .notNull()
      .references(() => diagrams.id, { onDelete: 'cascade' }),
    seen_rev: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.user_id, t.diagram_id] }),
    index('dw_diagram').on(t.diagram_id),
    check('seen_revision', sql`${t.seen_rev}>=0`),
  ]
);

export const diagramRevisions = sqliteTable(
  'diagram_revisions',
  {
    diagram_id: text()
      .notNull()
      .references(() => diagrams.id, { onDelete: 'cascade' }),
    rev: integer().notNull(),
    request_id: text().notNull(),
    request_hash: text().notNull(),
    source_key: text().notNull(),
    manifest_key: text().notNull(),
    sha256: text().notNull(),
    purpose: text({ enum: ['auto', 'manual', 'review', 'restore', 'import'] }).notNull(),
    preview_pending: integer().notNull().default(0),
    room_seq: integer(),
    created_by: integer().references(() => users.id, { onDelete: 'set null' }),
    created_at: text().notNull().default(now),
  },
  (t) => [
    primaryKey({ columns: [t.diagram_id, t.rev] }),
    unique().on(t.diagram_id, t.request_id),
    check('positive_revision', sql`${t.rev}>0`),
    check('pending_preview', sql`${t.preview_pending} IN (0,1)`),
    check('revision_purpose', sql`${t.purpose} IN ('auto','manual','review','restore','import')`),
  ]
);

export const diagramAnchors = sqliteTable(
  'diagram_anchors',
  {
    diagram_id: text()
      .notNull()
      .references(() => diagrams.id, { onDelete: 'cascade' }),
    id: text().notNull(),
    target_json: text().notNull(),
    created_rev: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.diagram_id, t.id] }),
    foreignKey({ columns: [t.diagram_id, t.created_rev], foreignColumns: [diagramRevisions.diagram_id, diagramRevisions.rev] }),
    check('valid_target', sql`json_valid(${t.target_json})`),
  ]
);

export const diagramMentions = sqliteTable(
  'diagram_mentions',
  {
    source_type: text({ enum: ['issue', 'comment', 'wiki', 'document'] }).notNull(),
    source_id: integer().notNull(),
    occurrence: integer().notNull(),
    body_hash: text().notNull(),
    diagram_id: text()
      .notNull()
      .references(() => diagrams.id, { onDelete: 'cascade' }),
    anchor_id: text(),
    pinned_rev: integer(),
    embedded: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.source_type, t.source_id, t.occurrence] }),
    foreignKey({ columns: [t.diagram_id, t.anchor_id], foreignColumns: [diagramAnchors.diagram_id, diagramAnchors.id] }),
    foreignKey({ columns: [t.diagram_id, t.pinned_rev], foreignColumns: [diagramRevisions.diagram_id, diagramRevisions.rev] }),
    check('mention_source', sql`${t.source_type} IN ('issue','comment','wiki','document')`),
    check('mention_embedded', sql`${t.embedded} IN (0,1)`),
    index('dmn_target').on(t.diagram_id, t.anchor_id, t.source_type, t.source_id),
  ]
);

export const diagramIssueLinks = sqliteTable(
  'diagram_issue_links',
  {
    id: text().primaryKey(),
    diagram_id: text().notNull(),
    anchor_id: text().notNull(),
    issue_id: integer()
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    role: text({ enum: ['work', 'bug', 'review', 'test'] }).notNull(),
    created_by: integer().references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    foreignKey({ columns: [t.diagram_id, t.anchor_id], foreignColumns: [diagramAnchors.diagram_id, diagramAnchors.id] }).onDelete(
      'cascade'
    ),
    unique().on(t.diagram_id, t.anchor_id, t.issue_id, t.role),
    check('link_role', sql`${t.role} IN ('work','bug','review','test')`),
    index('dil_issue').on(t.issue_id, t.diagram_id),
  ]
);

export const diagramThreads = sqliteTable(
  'diagram_threads',
  {
    id: text().primaryKey(),
    diagram_id: text().notNull(),
    anchor_id: text().notNull(),
    rev: integer().notNull(),
    resolved_at: text(),
  },
  (t) => [
    foreignKey({ columns: [t.diagram_id, t.anchor_id], foreignColumns: [diagramAnchors.diagram_id, diagramAnchors.id] }).onDelete(
      'cascade'
    ),
    foreignKey({ columns: [t.diagram_id, t.rev], foreignColumns: [diagramRevisions.diagram_id, diagramRevisions.rev] }),
    index('dt_target').on(t.diagram_id, t.anchor_id, t.resolved_at),
  ]
);

export const diagramMessages = sqliteTable(
  'diagram_messages',
  {
    id: text().primaryKey(),
    thread_id: text()
      .notNull()
      .references(() => diagramThreads.id, { onDelete: 'cascade' }),
    author_id: integer().references(() => users.id, { onDelete: 'set null' }),
    body: text().notNull(),
    created_at: text().notNull().default(now),
  },
  (t) => [check('message_length', sql`length(${t.body}) BETWEEN 1 AND 10000`), index('dmsg_list').on(t.thread_id, t.created_at, t.id)]
);

export const diagramRequests = sqliteTable(
  'diagram_requests',
  {
    actor_id: integer()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    op: text().notNull(),
    request_id: text().notNull(),
    request_hash: text().notNull(),
    result_json: text().notNull(),
    created_at: text().notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.actor_id, t.op, t.request_id] }), check('valid_result', sql`json_valid(${t.result_json})`)]
);

export const diagramBlobUploads = sqliteTable(
  'diagram_blob_uploads',
  {
    diagram_id: text()
      .notNull()
      .references(() => diagrams.id, { onDelete: 'cascade' }),
    actor_id: integer()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    blob_id: text().notNull(),
    created_at: text().notNull().default(now),
  },
  (t) => [
    primaryKey({ columns: [t.diagram_id, t.actor_id, t.blob_id] }),
    index('dbu_actor').on(t.actor_id),
    index('dbu_blob').on(t.diagram_id, t.blob_id),
  ]
);

export const diagramRevisionBlobs = sqliteTable(
  'diagram_revision_blobs',
  {
    diagram_id: text().notNull(),
    rev: integer().notNull(),
    blob_id: text().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.diagram_id, t.rev, t.blob_id] }),
    foreignKey({ columns: [t.diagram_id, t.rev], foreignColumns: [diagramRevisions.diagram_id, diagramRevisions.rev] }).onDelete('cascade'),
    index('drb_blob').on(t.diagram_id, t.blob_id),
  ]
);

export const diagramEffects = sqliteTable(
  'diagram_effects',
  {
    event_id: text().notNull(),
    issue_id: integer()
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    effect: text().notNull(),
    state: text().notNull(),
    attempts: integer().notNull().default(0),
    retry_after: text(),
    payload_json: text(),
  },
  (t) => [
    check('valid_effect_payload', sql`${t.payload_json} IS NULL OR json_valid(${t.payload_json})`),
    primaryKey({ columns: [t.event_id, t.effect] }),
    index('de_pending').on(t.state, t.retry_after),
    index('de_issue').on(t.issue_id),
  ]
);

export const diagramCopyJobs = sqliteTable(
  'diagram_copy_jobs',
  {
    actor_id: integer().notNull(),
    request_id: text().notNull(),
    request_hash: text().notNull(),
    target_id: text().notNull().unique(),
    copied: integer().notNull().default(0),
    collecting: integer().notNull().default(0),
    touched_at: text().notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.actor_id, t.request_id] }), index('dcj_age').on(t.touched_at)]
);

export const diagramCleanup = sqliteTable('diagram_cleanup', {
  prefix: text().primaryKey(),
  queued_at: text().notNull().default(now),
});

export const sharedMemories = sqliteTable('shared_memories', {
  id: integer().primaryKey({ autoIncrement: true }),
  scope_type: text().$type<MemoryScopeType>().notNull(),
  scope_key: text().notNull(),
  scope_generation: integer().notNull().default(1),
  project_id: integer(),
  owner_user_id: integer(),
  connector_grant_id: integer(),
  is_internal: integer().notNull().default(0),
  kind: text().$type<MemoryKind>().notNull().default('handoff'),
  authority: text().$type<MemoryAuthority>().notNull().default('user_confirmed'),
  status: text().$type<MemoryStatus>().notNull().default('proposed'),
  title: text().notNull(),
  body: text().notNull(),
  applies_to: text().notNull().default(''),
  source_issue_id: integer(),
  source_wiki_id: integer(),
  source_wiki_version: integer(),
  source_document_id: integer(),
  source_section: text().notNull().default(''),
  source_fingerprint: text().notNull().default(''),
  version: integer().notNull().default(1),
  effective_from: text(),
  expires_at: text(),
  superseded_by: integer(),
  approved_by: integer(),
  approved_at: text(),
  revoked_by: integer(),
  revoked_at: text(),
  index_key: text(),
  external_memory_id: text(),
  sync_state: text().$type<MemorySyncState>().notNull().default('local_only'),
  sync_error: text().notNull().default(''),
  synced_at: text(),
  created_by: integer(),
  updated_by: integer(),
  created_at: text().notNull().default(now),
  updated_at: text().notNull().default(now),
  origin: text().$type<MemoryOrigin>().notNull().default('manual'),
  content_hash: text().notNull().default(''),
  privacy_state: text().$type<MemoryPrivacy>().notNull().default('unchecked'),
  vector_id: text(),
  promoted_from: integer(),
  injection_approved_hash: text().notNull().default(''),
});

export const sharedMemoryRevisions = sqliteTable('shared_memory_revisions', {
  id: integer().primaryKey({ autoIncrement: true }),
  memory_id: integer().notNull(),
  version: integer().notNull(),
  status: text().$type<MemoryStatus>().notNull(),
  is_internal: integer().notNull().default(0),
  title: text().notNull(),
  body: text().notNull(),
  applies_to: text().notNull().default(''),
  source_section: text().notNull().default(''),
  source_wiki_version: integer(),
  effective_from: text(),
  expires_at: text(),
  updated_by: integer(),
  created_at: text().notNull().default(now),
});

export const sharedMemoryLinks = sqliteTable('shared_memory_links', {
  id: integer().primaryKey({ autoIncrement: true }),
  memory_id: integer().notNull(),
  target_type: text().$type<MemoryLinkTarget>().notNull(),
  target_id: integer().notNull(),
  relation: text().$type<MemoryLinkRelation>().notNull(),
  created_at: text().notNull().default(now),
});

export const brainEdges = sqliteTable('brain_edges', {
  id: integer().primaryKey({ autoIncrement: true }),
  memory_id: integer().notNull(),
  target_id: integer().notNull(),
  memory_version: integer().notNull(),
  target_version: integer().notNull(),
  relation: text().notNull(),
  state: text().notNull().default('proposed'),
  quote_a: text().notNull().default(''),
  quote_b: text().notNull().default(''),
  decided_by: integer(),
  created_at: text().notNull().default(now),
});

export const brainEntities = sqliteTable('brain_entities', {
  id: integer().primaryKey({ autoIncrement: true }),
  project_id: integer(),
  kind: text().notNull(),
  name: text().notNull(),
  norm: text().notNull(),
  status: text().notNull().default('active'),
  merged_into: integer(),
  created_at: text().notNull().default(now),
});

export const brainEntityAliases = sqliteTable('brain_entity_aliases', { norm: text().notNull(), entity_id: integer().notNull() }, (t) => [
  primaryKey({ columns: [t.norm, t.entity_id] }),
]);

export const brainEntityMentions = sqliteTable(
  'brain_entity_mentions',
  {
    entity_id: integer().notNull(),
    memory_id: integer().notNull(),
    memory_version: integer().notNull(),
    weight: real().notNull().default(1),
  },
  (t) => [primaryKey({ columns: [t.entity_id, t.memory_id] })]
);

export const brainBudget = sqliteTable('brain_budget', {
  day: text().primaryKey(),
  calls: integer().notNull().default(0),
  tokens: integer().notNull().default(0),
  search_calls: integer().notNull().default(0),
  search_tokens: integer().notNull().default(0),
  estimated_micro_usd: integer().notNull().default(0),
  search_total: integer().notNull().default(0),
  search_fallback: integer().notNull().default(0),
  search_empty: integer().notNull().default(0),
  search_error: integer().notNull().default(0),
});

export const brainLegStats = sqliteTable(
  'brain_leg_stats',
  { day: text().notNull(), leg: text().notNull(), found: integer().notNull().default(0), kept: integer().notNull().default(0) },
  (t) => [primaryKey({ columns: [t.day, t.leg] })]
);

export const brainMemoryState = sqliteTable('brain_memory_state', {
  memory_id: integer().primaryKey(),
  relations_version: integer().notNull().default(0),
  lease_until: text(),
});

export const brainPairReads = sqliteTable(
  'brain_pair_reads',
  {
    memory_id: integer().notNull(),
    target_id: integer().notNull(),
    memory_version: integer().notNull(),
    target_version: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.memory_id, t.target_id] })]
);

export const brainDigestMembers = sqliteTable(
  'brain_digest_members',
  { digest_id: integer().notNull(), memory_id: integer().notNull(), memory_version: integer().notNull() },
  (t) => [primaryKey({ columns: [t.digest_id, t.memory_id] })]
);

export const brainDigestDismissed = sqliteTable('brain_digest_dismissed', {
  fingerprint: text().primaryKey(),
  created_at: text().notNull().default(now),
});

export const brainConsolidationState = sqliteTable('brain_consolidation_state', {
  id: integer().primaryKey(),
  last_nightly_day: text(),
  topic_cursor: text().notNull().default(''),
  updated_at: text().notNull().default(now),
  last_dream_day: text(),
  dream_cursor: text().notNull().default(''),
});

export const brainTaskProposals = sqliteTable(
  'brain_task_proposals',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    project_id: integer().notNull(),
    scope_key: text().notNull(),
    is_internal: integer().notNull().default(0),
    title: text().notNull(),
    description: text().notNull(),
    rationale: text().notNull().default(''),
    fingerprint: text().notNull().unique(),
    state: text().notNull().default('proposed'),
    created_issue_id: integer(),
    decided_by: integer(),
    decided_at: text(),
    created_at: text().notNull().default(now),
  },
  (t) => [index('idx_brain_task_proposals_project_state').on(t.project_id, t.state, t.created_at)]
);

export const brainTaskProposalSources = sqliteTable(
  'brain_task_proposal_sources',
  {
    proposal_id: integer().notNull(),
    memory_id: integer().notNull(),
    memory_version: integer().notNull(),
    cited: integer().notNull().default(1),
  },
  (t) => [primaryKey({ columns: [t.proposal_id, t.memory_id] }), index('idx_brain_task_proposal_sources_memory').on(t.memory_id)]
);

export { diagramPublicCrops, projectShareLinks } from './diagrams/public-crop-schema.ts';
