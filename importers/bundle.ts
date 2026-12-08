/**
 * The portable project bundle (`tasklog-export-v1`) with the optional fields an import from another tool adds.
 * A field marked optional may be absent: the bundle then means what it meant before the field existed.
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
  /** `HH:MM` on the start date, or empty. Absent in bundles from before times. */
  start_time?: string;
  /** `HH:MM` on the due date, or empty. Absent in bundles from before times. */
  due_time?: string;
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
  /** Every category. `category_name` leads it when set, so a list without it still keeps the main one. */
  category_names?: string[];
  assignee_ref: string | null;
  /** Every assignee. `assignee_ref` leads it when set, so a list without it still keeps the main one. */
  assignee_refs?: string[];
  watcher_refs?: string[];
  start_date: string;
  due_date: string;
  /** `HH:MM` on the start date, or empty. Absent in bundles from before times. */
  start_time?: string;
  /** `HH:MM` on the due date, or empty. Absent in bundles from before times. */
  due_time?: string;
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
