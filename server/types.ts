import type { CloudBindings } from 'void';
import type { issues } from './schema.ts';

declare global {
  interface VoidGeneratedEnvBindings {
    WORKERS_AI_MODEL?: string;
    TASKLOG_VERSION_METADATA?: WorkerVersionMetadata;
    AI_SEARCH?: AiSearchBinding;
    AGENT_MEMORY?: AgentMemoryBinding;
    VECTORIZE?: VectorizeBinding;
    /** The Cloudflare Email binding `void deploy` adds once `email.from` is set. Read only to name the transport. */
    SEND_EMAIL?: SendEmail;
  }
}

declare module 'void' {
  interface CloudContextVariables {
    currentUser: AuthUser | null;
    mfaSetupRequired: boolean | undefined;
  }
}

export type Env = CloudBindings;

export interface AiSearchBinding {
  // The AI Search response shape differs between API versions, so callers probe it at runtime.
  search(input: Record<string, unknown>): Promise<unknown>;
}

/** Cloudflare Agent Memory (Workers API, 2026-06): one profile per memory scope. Only the session ids of a recall are used. */
export interface AgentMemoryProfile {
  recall(query: string, options?: Record<string, unknown>): Promise<unknown>;
  remember(memory: { content: string; sessionId?: string | null }): Promise<unknown>;
  deleteSession(sessionId: string): Promise<void>;
}

export interface AgentMemoryBinding {
  getProfile(profileName: string): Promise<AgentMemoryProfile> | AgentMemoryProfile;
}

/** A Cloudflare Vectorize index of 768 dimensions. One namespace per memory scope. */
export interface VectorizeBinding {
  upsert(vectors: { id: string; values: number[]; namespace?: string; metadata?: Record<string, string | number> }[]): Promise<unknown>;
  query(vector: number[], options: { topK: number; namespace?: string; returnMetadata?: 'none' | 'indexed' | 'all' }): Promise<unknown>;
  deleteByIds(ids: string[]): Promise<unknown>;
}

/** JSON request bodies are untyped external input; handlers validate each field they read. */
export type RequestBody = Record<string, any>;

export type UserRole = 'admin' | 'member' | 'guest';

/**
 * Only `active` accounts sign in. A self-registered account is `pending` until an admin approves it;
 * an account an import added is `invited` until its owner sets a password through an invite link.
 */
export type UserStatus = 'active' | 'pending' | 'invited' | 'suspended';

// Row types mirror db/migrations/*.sql. Columns without NOT NULL are nullable.

export interface SpaceSettingsRow {
  id: number;
  space_name: string;
  theme: string;
  allow_signup: number;
  github_default_token: string | null;
  import_epoch: number;
  updated_at: string;
}

export interface UserRow {
  id: number;
  user_id: string;
  email: string;
  name: string;
  password_hash: string;
  role: UserRole;
  status: UserStatus;
  import_staging: number;
  invite_token_hash: string | null;
  invite_expires_at: string | null;
  avatar_color: string;
  avatar_url: string | null;
  email_notifications: number;
  created_at: string;
  updated_at: string;
  /** Base32 TOTP secret; set while two-step verification is pending or on. */
  mfa_secret: string | null;
  /** Set once the first code confirmed the secret: two-step verification is on. */
  mfa_enabled_at: string | null;
  /** JSON array of SHA-256 hashes of the unused recovery codes. */
  mfa_recovery_json: string | null;
  /** The last accepted TOTP time step; a code for it or an earlier step is refused. */
  mfa_last_counter: number | null;
}

/** The user columns loaded for every authenticated request. */
export type AuthUser = Pick<UserRow, 'id' | 'user_id' | 'email' | 'name' | 'role' | 'avatar_color' | 'avatar_url' | 'created_at'> & {
  connector?: { grantId: number; name: string };
  link?: { id: number; project_id: number; project_key: string };
};

/** A personal API key. Times are UTC 'YYYY-MM-DD HH:MM:SS'; a null `expires_at` never expires. */
export interface ApiKeyRow {
  id: number;
  user_id: number;
  api_key: string;
  memo: string;
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

/** A sign-in the tasklog CLI started, waiting for a signed-in browser to approve or deny it. Only hashes of its codes are kept. */
export interface CliAuthRequestRow {
  id: number;
  device_code_hash: string;
  user_code_hash: string;
  client_name: string;
  client_version: string;
  requester_ip: string;
  requester_location: string;
  status: 'pending' | 'approved' | 'denied' | 'consumed';
  approved_by: number | null;
  key_expires_at: string | null;
  expires_at: string;
  created_at: string;
}

export interface SessionRow {
  id: number;
  token_hash: string;
  user_id: number;
  expires_at: string;
  created_at: string;
  /** SSO sessions are exempt from the organization's two-step requirement. */
  auth_method: 'password' | 'sso';
}

export interface ProjectRow {
  id: number;
  project_key: string;
  name: string;
  description: string | null;
  icon_color: string;
  chart_enabled: number;
  subtasking_enabled: number;
  wiki_enabled: number;
  files_enabled: number;
  git_enabled: number;
  issue_seq: number;
  archived: number;
  importing: number;
  theme: string;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectMemberRow {
  project_id: number;
  user_id: number;
  role: UserRole;
  pinned: number;
  created_at: string;
}

export interface IssueTypeRow {
  id: number;
  project_id: number;
  name: string;
  color: string;
  display_order: number;
}

export interface StatusRow {
  id: number;
  project_id: number;
  name: string;
  color: string;
  display_order: number;
  is_closed: number;
  hidden_on_board: number;
}

export interface CategoryRow {
  id: number;
  project_id: number;
  name: string;
  /** `#RRGGBB`, or empty for no colour. */
  color: string;
  display_order: number;
}

export interface IssueChecklistRow {
  id: number;
  issue_id: number;
  title: string;
  position: number;
  created_at: string;
}

export interface IssueChecklistItemRow {
  id: number;
  checklist_id: number;
  content: string;
  checked: number;
  assignee_id: number | null;
  start_date: string;
  due_date: string;
  start_time: string;
  due_time: string;
  position: number;
  created_at: string;
  updated_at: string;
}

export interface MilestoneRow {
  id: number;
  project_id: number;
  name: string;
  description: string | null;
  start_date: string | null;
  release_due_date: string | null;
  archived: number;
  display_order: number;
}

export interface CustomFieldRow {
  id: number;
  project_id: number;
  name: string;
  field_type: 'text' | 'textarea' | 'number' | 'date' | 'select';
  options_json: string | null;
  required: number;
  display_order: number;
}

export type IssueRow = typeof issues.$inferSelect;

export interface IssueCommentRow {
  id: number;
  issue_id: number;
  content: string;
  change_log_json: string | null;
  is_internal: number;
  guest_author_name: string;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export type ShareApprovalStatus = 'pending' | 'approved' | 'changes_requested';

export interface IssueShareLinkRow {
  id: number;
  issue_id: number;
  token_hash: string;
  enabled: number;
  allow_comments: number;
  allow_approval: number;
  approval_status: ShareApprovalStatus;
  approved_by_name: string;
  approved_at: string | null;
  approval_note: string;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectShareLinkRow {
  id: number;
  project_id: number;
  token_hash: string;
  password_hash: string | null;
  created_by: number | null;
  created_at: string;
}

export interface FileShareLinkRow {
  id: number;
  project_id: number;
  token_hash: string;
  /** `hashPassword` of the link's password, or null for anyone with the link. */
  password_hash: string | null;
  created_by: number | null;
  created_at: string;
}

export interface IssueWatcherRow {
  issue_id: number;
  user_id: number;
  created_at: string;
}

export type IssueAssigneeRole = 'assignee' | 'reviewer';

export interface IssueAssigneeRow {
  issue_id: number;
  user_id: number;
  role: IssueAssigneeRole;
  created_at: string;
}

export interface IssueBallHolderRow {
  issue_id: number;
  user_id: number | null;
  updated_at: string;
}

export interface StarRow {
  id: number;
  target_type: 'issue' | 'comment' | 'wiki' | 'activity';
  target_id: number;
  user_id: number;
  created_at: string;
}

export interface WikiRow {
  id: number;
  project_id: number;
  name: string;
  content: string | null;
  tags_json: string | null;
  version: number;
  is_internal: number;
  created_by: number | null;
  updated_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface WikiRevisionRow {
  id: number;
  wiki_id: number;
  version: number;
  name: string;
  content: string | null;
  updated_by: number | null;
  created_at: string;
}

export interface AttachmentRow {
  id: number;
  project_id: number;
  issue_id: number | null;
  wiki_id: number | null;
  folder_path: string | null;
  is_shared_file: number;
  is_folder: number;
  filename: string;
  content_type: string | null;
  size_bytes: number;
  r2_key: string | null;
  uploaded_by: number | null;
  created_at: string;
}

export interface GithubRepoRow {
  id: number;
  project_id: number;
  owner: string;
  repo: string;
  display_name: string | null;
  access_token: string | null;
  webhook_secret: string | null;
  default_branch: string | null;
  auto_close_issues: number;
  /** 1 when a space administrator made the link, so it may use the space-wide token and the deployment-wide webhook secret. */
  space_credentials: number;
  created_at: string;
}

export interface GithubEventRow {
  id: number;
  project_id: number;
  repo_id: number | null;
  event_type: string;
  ref_number: number | null;
  title: string;
  body: string | null;
  author: string | null;
  url: string | null;
  sha: string | null;
  state: string | null;
  linked_issue_keys_json: string | null;
  created_at: string;
}

export interface ActivityRow {
  id: number;
  project_id: number | null;
  type: number;
  issue_id: number | null;
  wiki_id: number | null;
  comment_id: number | null;
  content_json: string | null;
  created_by: number | null;
  created_at: string;
}

export interface NotificationRow {
  id: number;
  user_id: number;
  project_id: number | null;
  issue_id: number | null;
  comment_id: number | null;
  activity_id: number | null;
  reason: string;
  is_read: number;
  sender_id: number | null;
  created_at: string;
}

export type NotificationMode = 'all' | 'mentions_only';

export interface UserNotificationPrefRow {
  user_id: number;
  mode: NotificationMode;
  updated_at: string;
}

export interface IssueNotificationMuteRow {
  issue_id: number;
  user_id: number;
  created_at: string;
}

export interface NotificationSnoozeRow {
  notification_id: number;
  user_id: number;
  snoozed_until: string;
  created_at: string;
}

export interface RecentlyViewedRow {
  user_id: number;
  target_type: 'issue' | 'wiki' | 'project';
  target_id: number;
  viewed_at: string;
}

/** The AI backend: Workers AI through the `AI` binding, or an OpenAI-compatible Chat Completions endpoint. */
export type AiProvider = 'cloudflare' | 'openai';

export interface OrgSettingsRow {
  id: number;
  ip_restriction_enabled: number;
  allowed_ips_json: string | null;
  session_timeout_days: number;
  password_min_length: number;
  require_mfa: number;
  sso_enabled: number;
  sso_provider_name: string | null;
  /** OpenID Connect issuer identifier, which the ID token's `iss` claim must equal. */
  sso_issuer: string | null;
  /** OpenID Connect authorization endpoint. */
  sso_login_url: string | null;
  sso_enforce: number;
  scim_enabled: number;
  scim_token_hash: string | null;
  scim_token_prefix: string | null;
  email_restrict_content: number;
  email_hide_issue_body: number;
  email_hide_comment_body: number;
  email_allowed_domains_json: string | null;
  ai_enabled: number;
  ai_provider: AiProvider;
  ai_api_url: string | null;
  ai_api_key: string | null;
  ai_model: string | null;
  workers_ai_model: string;
  email_provider: string;
  resend_api_key: string | null;
  resend_from: string;
  sso_client_id: string | null;
  sso_client_secret: string | null;
  sso_token_url: string | null;
  sso_userinfo_url: string | null;
  memory_ai_search_enabled: number;
  memory_r2_sync_enabled: number;
  memory_match_threshold: number;
  brain_enabled: number;
  brain_ai_enabled: number;
  brain_vector_enabled: number;
  brain_agent_memory_enabled: number;
  brain_consent_by: number | null;
  brain_consent_at: string | null;
  brain_consent_generation: number;
  brain_daily_calls: number;
  brain_daily_tokens: number;
  brain_paused: number;
  brain_paused_until: string | null;
  brain_pause_reason: string;
  brain_private_terms: string;
  updated_at: string;
}

export type MemoryScopeType = 'personal' | 'org' | 'project' | 'bot';
export type MemoryKind = 'handoff' | 'decision' | 'rule' | 'exception' | 'observation' | 'denial';
export type MemoryAuthority = 'user_confirmed' | 'candidate' | 'system_observed';
export type MemoryStatus = 'proposed' | 'approved' | 'superseded' | 'revoked';
export type MemorySyncState = 'local_only' | 'pending' | 'synced' | 'stale' | 'failed';
/** manual: written by a person; source: quoted from an original; ai: drafted by AI from originals; connector: proposed by an AI connection. */
export type MemoryOrigin = 'manual' | 'source' | 'ai' | 'connector';
export type MemoryPrivacy = 'unchecked' | 'clean' | 'redacted' | 'held';
export type MemoryLinkTarget = 'issue' | 'wiki' | 'document' | 'memory';
export type MemoryLinkRelation = 'derived_from' | 'implements' | 'observes' | 'evidenced_by' | 'supersedes' | 'contradicts';

/** A shared memory. Times are UTC 'YYYY-MM-DD HH:MM:SS'; `index_key` is set only while the approved text is in cloud storage. */
export interface SharedMemoryRow {
  id: number;
  scope_type: MemoryScopeType;
  scope_key: string;
  scope_generation: number;
  project_id: number | null;
  owner_user_id: number | null;
  connector_grant_id: number | null;
  is_internal: number;
  kind: MemoryKind;
  authority: MemoryAuthority;
  status: MemoryStatus;
  title: string;
  body: string;
  applies_to: string;
  source_issue_id: number | null;
  source_wiki_id: number | null;
  source_wiki_version: number | null;
  source_document_id: number | null;
  source_section: string;
  source_fingerprint: string;
  version: number;
  effective_from: string | null;
  expires_at: string | null;
  superseded_by: number | null;
  approved_by: number | null;
  approved_at: string | null;
  revoked_by: number | null;
  revoked_at: string | null;
  index_key: string | null;
  external_memory_id: string | null;
  sync_state: MemorySyncState;
  sync_error: string;
  synced_at: string | null;
  created_by: number | null;
  updated_by: number | null;
  created_at: string;
  updated_at: string;
  origin: MemoryOrigin;
  content_hash: string;
  privacy_state: MemoryPrivacy;
  vector_id: string | null;
  promoted_from: number | null;
  injection_approved_hash: string;
}

export interface SharedMemoryRevisionRow {
  id: number;
  memory_id: number;
  version: number;
  status: MemoryStatus;
  /** Whether the memory was internal when this version was saved; a reader who cannot see internal memories never gets it. */
  is_internal: number;
  title: string;
  body: string;
  applies_to: string;
  source_section: string;
  source_wiki_version: number | null;
  effective_from: string | null;
  expires_at: string | null;
  updated_by: number | null;
  created_at: string;
}

export interface SharedMemoryLinkRow {
  id: number;
  memory_id: number;
  target_type: MemoryLinkTarget;
  target_id: number;
  relation: MemoryLinkRelation;
  created_at: string;
}

export interface AuditLogRow {
  id: number;
  actor_id: number | null;
  actor_name: string | null;
  actor_email: string | null;
  action: string;
  category: string;
  target: string | null;
  details_json: string | null;
  ip_address: string | null;
  user_agent: string;
  location: string;
  created_at: string;
}

export interface IssueRelationRow {
  id: number;
  issue_id: number;
  related_issue_id: number;
  relation_type: string;
  created_at: string;
}

export interface TeamRow {
  id: number;
  name: string;
  description: string | null;
  created_at: string;
}

export interface TeamMemberRow {
  team_id: number;
  user_id: number;
}

export interface DocumentRow {
  id: number;
  project_id: number;
  parent_id: number | null;
  title: string;
  content: string | null;
  icon: string | null;
  created_by: number | null;
  updated_by: number | null;
  created_at: string;
  updated_at: string;
}

export type WebhookPayloadFormat = 'json' | 'slack' | 'discord';

export interface ProjectWebhookRow {
  id: number;
  project_id: number;
  name: string;
  url: string;
  secret: string | null;
  payload_format: WebhookPayloadFormat;
  events_json: string;
  active: number;
  last_status: number | null;
  last_error: string | null;
  last_triggered_at: string | null;
  created_by: number | null;
  created_at: string;
}

export interface WebhookDeliveryRow {
  id: number;
  webhook_id: number;
  event: string;
  status_code: number | null;
  ok: number;
  response_excerpt: string | null;
  duration_ms: number | null;
  created_at: string;
}

export interface IssueTemplateRow {
  id: number;
  project_id: number;
  issue_type_id: number | null;
  name: string;
  summary_template: string | null;
  description_template: string | null;
  default_priority_id: number | null;
  default_assignee_id: number | null;
  created_at: string;
}

export type RecurringFrequency = 'daily' | 'weekly' | 'monthly';

export interface RecurringIssueRow {
  id: number;
  project_id: number;
  name: string;
  summary_template: string;
  description_template: string;
  issue_type_id: number | null;
  priority_id: number;
  assignee_id: number | null;
  category_id: number | null;
  milestone_id: number | null;
  frequency: RecurringFrequency;
  interval_value: number;
  day_of_week: number | null;
  day_of_month: number | null;
  run_hour: number;
  timezone: string;
  due_offset_days: number | null;
  active: number;
  next_run_at: string;
  last_run_at: string | null;
  last_issue_key: string | null;
  created_by: number | null;
  /** Null until someone edits the rule. */
  updated_by: number | null;
  created_at: string;
  updated_at: string;
}
