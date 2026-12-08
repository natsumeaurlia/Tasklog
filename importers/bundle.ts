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

/** `POST /api/migration/imports/plan`: what an import would do. Writes nothing. */
export interface ImportPlanRequest {
  source: string;
  has_ids: boolean;
  users: Pick<BundleUser, 'ref' | 'name' | 'email' | 'role'>[];
  user_links: UserLinkChoices;
  /** `fingerprint`: the file's, so the plan says whether starting it would go on with the import under way. */
  projects: { source_project_key: string; name: string; project_key: string; fingerprint?: string }[];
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
    /** The import of the project that was started before, if any. */
    /** `resumable`, when the request sent a fingerprint: whether starting that file goes on rather than being refused. */
    existing?: { import_id: number; project_key: string; status: ImportStatus; has_ids: boolean; resumable?: boolean } | null;
    /** Someone else imported the project, in an import this user may not open: going on needs `as_new`. */
    existing_hidden?: true;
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
  /** Left out when the import is someone else's that the user may not open. */
  import_id?: number;
  project_key?: string;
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
  issues: IssuePiece[];
}

export interface ImportIssuesResponse {
  inserted: { issues: number; comments: number; checklists: number; items: number };
  skipped: { issues: number; comments: number };
  warnings: string[];
  /** Issues whose number was taken in Tasklog already, with the number they got instead. */
  renumbered?: { source_key: string; key_id: number; issue_key: string }[];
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

/** `{ skipped: true }` when the file was imported before or its issue was deleted since. */
export type ImportAttachmentResponse =
  { skipped: true } | { attachment: { id: number; filename: string; content_type: string; size_bytes: number }; comment_linked: boolean };

/** `POST .../attachments/multipart`: the body is the attachment's query fields with `size` added. */
export type ImportMultipartStartResponse =
  | { skipped: true }
  | {
      /** The id of the upload in the path of the part and complete requests. */
      upload_id: number;
      part_size: number;
      /** The part numbers (from 1) the server holds already, when the upload is resumed. */
      uploaded_parts: number[];
    };

/** `POST /api/migration/imports/{import}/finish`. */
export interface ImportFinishRequest {
  /** What the import left out, for the project's Home page. */
  notes?: string[];
}

/** Largest file sent in one request; a larger one goes in parts of this size. */
export const SINGLE_UPLOAD_LIMIT = 32 * 1024 * 1024;

/** Limits of one `POST .../issues` request. The body counts as UTF-8 bytes of its JSON; 900KB read as 900,000. */
export const ISSUE_REQUEST_LIMITS = { issues: 50, comments: 200, bytes: 900_000 } as const;

const encoder = new TextEncoder();
const jsonBytes = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;
/** The bytes a piece may take: the request limit less the `{"issues":[]}` around it. */
const pieceBudget = (limits: typeof ISSUE_REQUEST_LIMITS) => limits.bytes - jsonBytes({ issues: [] });

/** An issue whole, or the next comments of one sent before, with just the keys that find it imported. */
export type IssuePiece = BundleIssue | Pick<BundleIssue, 'key_id' | 'source_key' | 'comments'>;

/**
 * An issue as one or more pieces that each fit in a request: an issue with too many comments, or too large with them,
 * is sent again with the next comments. The server adds the comments of an issue it already has.
 */
export function issuePieces(issue: BundleIssue, limits = ISSUE_REQUEST_LIMITS): IssuePiece[] {
  const budget = pieceBudget(limits);
  if (issue.comments.length <= limits.comments && jsonBytes(issue) <= budget) return [issue];
  const pieces: IssuePiece[] = [];
  let base: IssuePiece = { ...issue, comments: [] };
  let comments: BundleComment[] = [];
  let bytes = jsonBytes(base);
  for (const comment of issue.comments) {
    const size = jsonBytes(comment) + 1;
    if (comments.length > 0 && (comments.length >= limits.comments || bytes + size > budget)) {
      pieces.push({ ...base, comments });
      base = { key_id: issue.key_id, source_key: issue.source_key, comments: [] };
      comments = [];
      bytes = jsonBytes(base);
    }
    comments.push(comment);
    bytes += size;
  }
  pieces.push({ ...base, comments });
  return pieces;
}

/** The issues no request can carry, as a piece of them is over the byte limit by itself: a huge description or comment. */
export function oversizedIssues(issues: readonly BundleIssue[], limits = ISSUE_REQUEST_LIMITS): BundleIssue[] {
  const budget = pieceBudget(limits);
  return issues.filter((issue) => issuePieces(issue, limits).some((piece) => jsonBytes(piece) > budget));
}

/** What the CLI and the web page say of `oversizedIssues` before they write anything. */
export const oversizedText = (issues: readonly BundleIssue[]) =>
  `1 回に送れる大きさ（${ISSUE_REQUEST_LIMITS.bytes.toLocaleString('en-US')} バイト）を超える説明かコメントがあるため取り込めません: ${issues.map((i) => `#${i.key_id}`).join('、')}`;

/**
 * The next request's worth of pieces from `start`: at most `size` pieces, 200 comments and 900KB, and never two pieces
 * of one issue (the second relies on the first being in). The first piece is always taken.
 */
export function nextIssueRequest(pieces: readonly IssuePiece[], start: number, size: number, limits = ISSUE_REQUEST_LIMITS): IssuePiece[] {
  const taken: IssuePiece[] = [];
  const keys = new Set<string | undefined>();
  let comments = 0;
  let bytes = jsonBytes({ issues: [] });
  for (const piece of pieces.slice(start, start + size)) {
    const pieceBytes = jsonBytes(piece) + 1;
    const fits = comments + piece.comments.length <= limits.comments && bytes + pieceBytes <= limits.bytes && !keys.has(piece.source_key);
    if (taken.length > 0 && !fits) break;
    taken.push(piece);
    keys.add(piece.source_key);
    comments += piece.comments.length;
    bytes += pieceBytes;
  }
  return taken;
}

/**
 * What is left to send of an import already under way: issues not imported yet in full, and of the imported ones only
 * those with comments not imported yet, carrying just those comments.
 */
export function issuesToSend(
  issues: readonly BundleIssue[],
  importedIssues: ReadonlySet<string>,
  importedComments: ReadonlySet<string>
): BundleIssue[] {
  return issues.flatMap((issue) => {
    if (issue.source_key === undefined || !importedIssues.has(issue.source_key)) return [issue];
    const comments = issue.comments.filter((comment) => comment.source_key === undefined || !importedComments.has(comment.source_key));
    return comments.length > 0 ? [{ ...issue, comments }] : [];
  });
}
