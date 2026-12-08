/**
 * The portable project bundle (`tasklog-export-v1`) with the optional fields an import from another tool adds,
 * and the requests of the chunked import API (`/api/migration/imports`). A field marked optional may be absent:
 * the bundle then means what it meant before the field existed.
 */

export type Flag = 0 | 1;

/** A person the bundle names. Issues and comments point at them by `ref`, an id only the bundle uses. */
export interface BundleUser {
  ref: string;
  name: string;
  email: string;
  role: 'member' | 'guest';
  /** Their role in the project. */
  project_role?: 'admin' | 'member' | 'guest';
}

export interface BundleProject {
  project_key: string;
  name: string;
  description: string;
  archived?: Flag;
}

export interface BundleIssueType {
  name: string;
  color?: string;
}

export interface BundleStatus {
  name: string;
  color?: string;
  is_closed: Flag;
  hidden_on_board?: Flag;
}

export interface BundleCategory {
  name: string;
  /** `#RRGGBB`. Absent or empty: no colour. */
  color?: string;
  display_order?: number;
}

export interface BundleCustomField {
  name: string;
  field_type: 'text' | 'textarea' | 'number' | 'date' | 'select';
  options: string[];
}

export interface BundleChecklistItem {
  content: string;
  checked: Flag;
  assignee_ref: string | null;
  /** `YYYY-MM-DD`, or empty. */
  start_date: string;
  /** `YYYY-MM-DD`, or empty. */
  due_date: string;
}

export interface BundleChecklist {
  title: string;
  items: BundleChecklistItem[];
}

export interface BundleComment {
  content: string;
  author_ref: string | null;
  /** The author's name in the source, for a comment whose author links to nobody. */
  author: string | null;
  /** UTC, `YYYY-MM-DD HH:MM:SS`. */
  created_at: string;
  /** The comment's key in the source, so the same comment is not imported twice. */
  source_key?: string;
}

export interface BundleIssue {
  key_id: number;
  summary: string;
  description: string;
  issue_type_name: string;
  status_name: string;
  priority_id: number;
  category_name: string | null;
  /** Every category; the first is the main one. Wins over `category_name`. */
  category_names?: string[];
  assignee_ref: string | null;
  /** Every assignee; the first is the main one. Wins over `assignee_ref`. */
  assignee_refs?: string[];
  watcher_refs?: string[];
  start_date: string;
  due_date: string;
  estimated_hours: number | null;
  actual_hours: number | null;
  /** Values by custom field name. */
  custom_fields: Record<string, string>;
  created_by_ref: string | null;
  /** UTC, `YYYY-MM-DD HH:MM:SS`. Absent: the time of the import. */
  created_at?: string;
  updated_at?: string;
  /** The issue's key in the source, so the same issue is not imported twice. */
  source_key?: string;
  checklists?: BundleChecklist[];
  comments: BundleComment[];
}

/** One project's bundle without its issues: what starts an import. */
export interface BundleHeader {
  project: BundleProject;
  users: BundleUser[];
  issueTypes: BundleIssueType[];
  statuses: BundleStatus[];
  categories: BundleCategory[];
  customFields: BundleCustomField[];
}

export interface TasklogBundle extends BundleHeader {
  format: 'tasklog-export-v1';
  issues: BundleIssue[];
}

/**
 * The Tasklog user the importer picked for a bundle user, by ref: a user id, or null for nobody. A ref left out
 * links by email address.
 */
export type UserLinkChoices = Record<string, number | null>;

/** `POST /api/migration/imports/plan`: what an import would do. Writes nothing. */
export interface ImportPlanRequest {
  source: string;
  has_ids: boolean;
  users: BundleUser[];
  user_links: UserLinkChoices;
  projects: { source_project_key: string; name: string; project_key: string }[];
}

export type ImportStatus = 'importing' | 'done';

export interface ImportPlanResponse {
  users: {
    ref: string;
    name: string;
    email: string;
    result: 'linked' | 'invite' | 'none';
    user_id: number | null;
    matched_by: 'choice' | 'email' | 'name' | null;
  }[];
  projects: {
    source_project_key: string;
    /** The key the project gets: the one asked for, with `_2`, `_3` added when it is taken. */
    project_key: string;
    existing: { import_id: number; project_key: string; status: ImportStatus; has_ids: boolean } | null;
  }[];
  importer: { is_admin: boolean };
}

/** `POST /api/migration/imports`: creates the project, or picks up the import of it that is under way. */
export interface ImportCreateRequest extends BundleHeader {
  source: string;
  source_project_key: string;
  fingerprint: string;
  has_ids: boolean;
  user_links: UserLinkChoices;
  as_new?: boolean;
}

export interface ImportCreateResponse {
  import_id: number;
  state: 'created' | 'resumed' | 'incremental';
  project: { id: number; project_key: string; name: string };
  users: { linked: number; invited: number };
}

/** What a 409 `IMPORT_EXISTS` answer carries besides the error. */
export interface ImportExistsBody {
  error: { code: 'IMPORT_EXISTS'; message: string };
  project_key: string;
}

export type ImportRefKind = 'issue' | 'comment' | 'attachment';

/** `GET /api/migration/imports/{import}/refs?kind=&after=&limit=`: the source keys already imported, in key order. */
export interface ImportRefsResponse {
  refs: { source_key: string; target_id: number }[];
  /** The `after` of the next page, or null on the last one. */
  next: string | null;
}

/** `POST /api/migration/imports/{import}/issues`. */
export interface ImportIssuesRequest {
  issues: BundleIssue[];
}

export interface ImportIssuesResponse {
  inserted: { issues: number; comments: number; checklists: number; items: number };
  skipped: { issues: number; comments: number };
  warnings: string[];
}

/** The query of `PUT .../attachments`, and the body of `POST .../attachments/multipart` with `size` added. */
export interface ImportAttachmentMeta {
  source_key: string;
  /** The source key of the issue. */
  issue: string;
  /** The source key of the comment the file was attached to. */
  comment?: string;
  filename: string;
  content_type: string;
  uploaded_at?: string;
  owner_ref?: string;
}

export type ImportAttachmentResponse = { skipped: true } | { attachment: { id: number } };

export interface ImportMultipartStartResponse {
  /** The id of the upload in the path of the part and complete requests. */
  upload: number;
  part_size: number;
  /** The part numbers the server already holds. */
  parts: number[];
}

/** `POST /api/migration/imports/{import}/finish`. */
export interface ImportFinishRequest {
  /** What the import left out, for the project's Home page. */
  notes: string[];
}

/** Largest file sent in one request; a larger one goes in parts of this size. */
export const SINGLE_UPLOAD_LIMIT = 32 * 1024 * 1024;
