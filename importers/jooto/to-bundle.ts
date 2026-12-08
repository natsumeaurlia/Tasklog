import type {
  BundleCategory,
  BundleChecklist,
  BundleComment,
  BundleCustomField,
  BundleIssue,
  BundleStatus,
  BundleUser,
  BundleWiki,
  TasklogBundle,
} from '../bundle.ts';
import { emptyCounts } from './estimate.ts';
import type { ImportCounts } from './estimate.ts';
import { statusName, utcSql } from './model.ts';
import type { JBoard, JDate, JList, JSourceKind, JStatus, JTask, JUser, JootoSnapshot } from './model.ts';

/** Choices the person importing makes, and what the server said about the people. */
export interface MappingOptions {
  /** The time of the import, given to what the source has no time for. */
  now: Date;
  /** Lists to treat as closed (or open), each as `<project name>/<list name>`. They win over the other rules. */
  closedLists?: readonly string[];
  openLists?: readonly string[];
  /** Project keys by project name. */
  projectKeys?: ReadonlyMap<string, string>;
  /** Invite organisation viewers as guests and add project viewers as members. */
  includeViewers?: boolean;
  /** Leave the comments out (`--no-comments`). */
  withoutComments?: boolean;
  /**
   * Which user refs link to a Tasklog user, and whether the importer is a space administrator. A comment keeps its
   * author only when both hold; otherwise its body starts with the author's Jooto name. Unknown: every comment gets the
   * name.
   */
  authors?: { isAdmin: boolean; linked: ReadonlySet<string> };
}

export type ClosedReason = 'option' | 'auto_status' | 'name' | 'default';

export interface ListDecision {
  /** The list's name in Jooto. */
  name: string;
  /** The status it becomes; differs from the name only when two lists share a name. Null for an archived list. */
  status_name: string | null;
  closed: boolean;
  reason: ClosedReason;
  archived: boolean;
  tasks: number;
}

/** An attachment to send once the project is created, with where to read it from. */
export interface AttachmentToSend {
  /** The attachment's key in the export, which the record of what was sent goes by. */
  source_key: string;
  /** The number of the issue it goes to. */
  key_id: number;
  filename: string;
  content_type: string;
  /** Bytes, or null when the export does not say. */
  size: number | null;
  /** Null when the export holds no file for it. */
  locator: string | null;
}

/** One Jooto project as a Tasklog import. */
export interface ProjectImport {
  fingerprint: string;
  source_project_key: string;
  name: string;
  /** The key asked for. The server adds `_2`, `_3` when it is taken. */
  project_key: string;
  archived: boolean;
  lists: ListDecision[];
  bundle: TasklogBundle;
  attachments: AttachmentToSend[];
  counts: ImportCounts;
  /** Tasks whose Jooto status and list disagree on being finished. Tasklog goes by the list. */
  mismatches: { closed_status_in_open_list: number; open_status_in_closed_list: number };
  /** Names of the viewers left out. */
  excluded_viewers: string[];
  warnings: string[];
}

export const ISSUE_TYPE = 'タスク';
export const ARCHIVE_STATUS = 'アーカイブ';
export const FIELD_STATUS = 'Jooto ステータス';
export const FIELD_ORIGINAL_LIST = '元のリスト';
export const ATTACHMENT_ONLY_COMMENT = '（添付ファイルのみのコメント）';
/** The largest issue number Tasklog takes from an import. */
export const MAX_KEY_ID = 999_999_999;
const SOURCE_LABELS: Readonly<Record<JSourceKind, string>> = {
  org_zip: 'Jooto（組織情報のエクスポート）',
  old_csv: 'Jooto（旧エクスポート CSV）',
  new_csv: 'Jooto（新エクスポート CSV）',
};
const ARCHIVE_COLOR = '#9E9E9E';
const STATUS_ORDER: readonly JStatus[] = ['to_do', 'in_progress', 'done', 'cancel', 'pending'];
const CLOSED_LIST_NAMES = new Set(['完了', '完了済み', '済', '終了', 'クローズ', 'done', 'closed', 'complete', 'completed']);
const PRIORITY_LABELS: Readonly<Partial<Record<string, number>>> = { '優先度:高': 2, '優先度:中': 3, '優先度:低': 4 };
const NORMAL_PRIORITY = 3;

/** The export cannot become a bundle Tasklog takes as it is. */
export class MappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MappingError';
  }
}

/** A project key as Tasklog stores it: upper-case letters, digits and `_`, at most 20 characters. */
const sanitizeProjectKey = (raw: string): string =>
  raw
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '')
    .slice(0, 20);

/** The key a project asks for: the one given, the name from its first letter on (as the import form asks), or `JOOTO`. */
export function projectKeyFor(name: string, given: string | undefined): string {
  const fromName = sanitizeProjectKey(name).replace(/^[^A-Z]+/, '');
  const key = given === undefined ? fromName : sanitizeProjectKey(given);
  return key.length >= 2 ? key : 'JOOTO';
}

/** Why a list is treated as closed or open. */
export function closedDecision(
  boardTitle: string,
  list: Pick<JList, 'name' | 'auto_status'>,
  options: Pick<MappingOptions, 'closedLists' | 'openLists'>
): { closed: boolean; reason: ClosedReason } {
  const id = `${boardTitle}/${list.name}`;
  if (options.closedLists?.includes(id)) return { closed: true, reason: 'option' };
  if (options.openLists?.includes(id)) return { closed: false, reason: 'option' };
  if (list.auto_status === 'done' || list.auto_status === 'cancel') return { closed: true, reason: 'auto_status' };
  if (CLOSED_LIST_NAMES.has(list.name.trim().toLowerCase())) return { closed: true, reason: 'name' };
  return { closed: false, reason: 'default' };
}

/** Names made unique by adding ` (2)`, ` (3)` to the later ones, since Tasklog finds statuses and categories by name. */
function uniqueNames(names: readonly string[], taken: ReadonlySet<string> = new Set()): string[] {
  const used = new Set(taken);
  return names.map((name) => {
    let unique = name;
    for (let n = 2; used.has(unique); n++) unique = `${name} (${n})`;
    used.add(unique);
    return unique;
  });
}

const isClosedStatus = (status: JStatus): boolean => status === 'done' || status === 'cancel';

const sqlDate = (date: JDate): string => date?.date ?? '';
const sqlTime = (date: JDate): string => date?.time ?? '';

/** The people of one project as bundle users, leaving out viewers unless they are asked for. */
function projectUsers(
  board: JBoard,
  byKey: ReadonlyMap<string, JUser>,
  includeViewers: boolean
): { users: BundleUser[]; refs: Set<string>; excluded: string[] } {
  const roles = new Map(board.members.map((member) => [member.user_key, member.role]));
  const referenced = new Set<string>(board.members.map((member) => member.user_key));
  for (const task of board.tasks) {
    for (const key of task.assignee_keys) referenced.add(key);
    for (const key of task.follower_keys) referenced.add(key);
    if (task.creator_key !== null) referenced.add(task.creator_key);
    for (const checklist of task.checklists) {
      for (const item of checklist.items) {
        for (const key of item.assignee_keys) referenced.add(key);
      }
    }
    for (const comment of task.comments) {
      if (comment.author_key !== null) referenced.add(comment.author_key);
    }
    for (const attachment of task.attachments) {
      if (attachment.owner_key !== null) referenced.add(attachment.owner_key);
    }
  }

  const out: BundleUser[] = [];
  const excluded: string[] = [];
  for (const key of referenced) {
    const user = byKey.get(key);
    if (!user) continue;
    const boardRole = roles.get(key);
    const viewer = user.org_role === 'viewer' || boardRole === 'viewer';
    if (viewer && !includeViewers) {
      excluded.push(user.display_name || user.name);
      continue;
    }
    out.push({
      ref: user.key,
      name: user.display_name || user.name,
      email: user.email,
      role: user.org_role === 'guest' || user.org_role === 'viewer' ? 'guest' : 'member',
      project_role: boardRole === 'owner' ? 'admin' : 'member',
    });
  }
  return { users: out, refs: new Set(out.map((user) => user.ref)), excluded };
}

/** Maps one Jooto project to the bundle that creates it in Tasklog, with the attachments to send after it. */
export function boardToImport(snapshot: Pick<JootoSnapshot, 'source' | 'users'>, board: JBoard, options: MappingOptions): ProjectImport {
  const warnings: string[] = [];
  const userByKey = new Map(snapshot.users.map((user) => [user.key, user]));
  const people = projectUsers(board, userByKey, options.includeViewers ?? false);
  const nameOf = (key: string): string | undefined => {
    const user = userByKey.get(key);
    return user ? user.display_name || user.name : undefined;
  };
  const ref = (key: string | null): string | null => (key !== null && people.refs.has(key) ? key : null);
  const refs = (keys: readonly string[]): string[] => keys.filter((key) => people.refs.has(key));

  const lists = [...board.lists].sort((a, b) => a.position - b.position);
  const openLists = lists.filter((list) => !list.archived);
  const statusNames = uniqueNames(openLists.map((list) => list.name));
  const statusOf = new Map(openLists.map((list, i) => [list.key, statusNames[i]]));
  const listByKey = new Map(lists.map((list) => [list.key, list]));
  const decisions = new Map(lists.map((list) => [list.key, closedDecision(board.title, list, options)]));
  const isArchived = (task: JTask): boolean => task.archived || (listByKey.get(task.list_key)?.archived ?? false);
  const archiveStatus = board.tasks.some(isArchived) ? uniqueNames([ARCHIVE_STATUS], new Set(statusNames))[0] : null;
  for (const task of board.tasks) {
    if (!listByKey.has(task.list_key)) warnings.push(`タスク「${task.title}」のリストが見つからないため、先頭の状態に入れます`);
  }

  const statuses: BundleStatus[] = openLists.map((list, i) => ({
    name: statusNames[i],
    ...(list.color && /^#[0-9a-fA-F]{6}$/.test(list.color) ? { color: list.color.toUpperCase() } : {}),
    is_closed: decisions.get(list.key)?.closed ? 1 : 0,
    hidden_on_board: 0,
  }));
  if (archiveStatus !== null) statuses.push({ name: archiveStatus, color: ARCHIVE_COLOR, is_closed: 1, hidden_on_board: 1 });

  const labels = [...board.labels].sort((a, b) => a.position - b.position);
  const categoryNames = uniqueNames(labels.map((label) => label.name));
  const categoryOf = new Map(labels.map((label, i) => [label.key, categoryNames[i]]));
  const labelName = new Map(labels.map((label) => [label.key, label.name]));
  const categories: BundleCategory[] = labels.map((label, i) => ({
    name: categoryNames[i],
    ...(label.color && /^#[0-9a-fA-F]{6}$/.test(label.color) ? { color: label.color.toUpperCase() } : {}),
    display_order: i + 1,
  }));

  const hasStatus = board.tasks.some((task) => task.status !== null);
  const customFields: BundleCustomField[] = [
    ...(hasStatus ? [{ name: FIELD_STATUS, field_type: 'select' as const, options: STATUS_ORDER.map(statusName) }] : []),
    ...(archiveStatus === null ? [] : [{ name: FIELD_ORIGINAL_LIST, field_type: 'text' as const, options: [] }]),
  ];

  const counts = emptyCounts();
  const mismatches = { closed_status_in_open_list: 0, open_status_in_closed_list: 0 };
  const listTasks = new Map<string, number>();
  let maxNumber = 0;
  for (const task of board.tasks) {
    if (task.number !== null && task.number > maxNumber) maxNumber = task.number;
  }
  let commentClock = options.now.getTime();
  const attachments: AttachmentToSend[] = [];

  /** A comment, by its author when they link and an administrator imports, else with their name on top of the text. */
  const commentOf = (comment: JTask['comments'][number], files: readonly string[]): BundleComment => {
    const authorRef = ref(comment.author_key);
    const name = comment.author_name || (comment.author_key === null ? '' : (nameOf(comment.author_key) ?? ''));
    const keepsAuthor = authorRef !== null && options.authors?.isAdmin === true && options.authors.linked.has(authorRef);
    // The files go to the issue, as the upload API knows no comments; the comment keeps their names.
    const fileLines = files.map((file) => `添付: ${file}`).join('\n');
    const text = comment.body || ATTACHMENT_ONLY_COMMENT;
    const body = fileLines ? `${text}\n\n${fileLines}` : text;
    commentClock += 1000;
    return {
      content: keepsAuthor || !name ? body : `**${name}**（Jooto での投稿者）\n\n${body}`,
      author_ref: keepsAuthor ? authorRef : null,
      author: keepsAuthor ? name : '',
      created_at: comment.created_at ?? utcSql(new Date(commentClock)),
    };
  };

  const issues: BundleIssue[] = board.tasks.map((task) => {
    const archived = isArchived(task);
    const list = listByKey.get(task.list_key);
    listTasks.set(task.list_key, (listTasks.get(task.list_key) ?? 0) + 1);
    if (!archived && task.status !== null) {
      const listClosed = decisions.get(task.list_key)?.closed ?? false;
      if (isClosedStatus(task.status) && !listClosed) mismatches.closed_status_in_open_list++;
      if (!isClosedStatus(task.status) && listClosed) mismatches.open_status_in_closed_list++;
    }

    const categories: string[] = [];
    let minRank = Infinity;
    for (const key of task.label_keys) {
      const name = categoryOf.get(key);
      if (name !== undefined) categories.push(name);
      const rank = PRIORITY_LABELS[labelName.get(key) ?? ''];
      if (rank !== undefined && rank < minRank) minRank = rank;
    }
    const assignees = refs(task.assignee_keys);
    const watchers = refs(task.follower_keys);
    const customValues: Record<string, string> = {};
    if (task.status !== null) customValues[FIELD_STATUS] = statusName(task.status);
    if (archived && list) customValues[FIELD_ORIGINAL_LIST] = list.name;

    const checklists: BundleChecklist[] = task.checklists.map((checklist) => ({
      title: checklist.title,
      items: checklist.items.map((item) => {
        const others = item.assignee_keys.slice(1).map((key) => nameOf(key) ?? key);
        return {
          content: `${item.content}${others.length > 0 ? `（ほかの担当: ${others.join('、')}）` : ''}`,
          checked: item.checked ? 1 : 0,
          assignee_ref: ref(item.assignee_keys.at(0) ?? null),
          start_date: sqlDate(item.start),
          due_date: sqlDate(item.deadline),
          start_time: sqlTime(item.start),
          due_time: sqlTime(item.deadline),
        };
      }),
    }));

    let keyId = task.number;
    if (keyId === null) {
      keyId = ++maxNumber;
      warnings.push(`タスク「${task.title}」にタスク番号が無いため、${keyId} 番として取り込みます`);
    }
    if (!Number.isInteger(keyId) || keyId < 1 || keyId > MAX_KEY_ID)
      throw new MappingError(
        `${board.title}: タスク「${task.title}」のタスク番号 ${keyId} は取り込めません（1〜${MAX_KEY_ID.toLocaleString('en-US')} の整数のみ）`
      );
    let filesOf: Map<string, string[]> | null = null;
    for (const attachment of task.attachments) {
      if (attachment.comment_key !== null) {
        filesOf ??= new Map();
        let list = filesOf.get(attachment.comment_key);
        if (!list) {
          list = [];
          filesOf.set(attachment.comment_key, list);
        }
        list.push(attachment.file_name);
      }
    }
    const comments = options.withoutComments ? [] : task.comments.map((comment) => commentOf(comment, filesOf?.get(comment.key) ?? []));
    for (const attachment of task.attachments) {
      attachments.push({
        source_key: attachment.key,
        key_id: keyId,
        filename: attachment.file_name,
        content_type: attachment.content_type ?? 'application/octet-stream',
        size: attachment.size,
        locator: attachment.locator,
      });
      counts.attachmentBytes += attachment.size ?? 0;
    }

    counts.issues++;
    counts.comments += comments.length;
    counts.checklists += checklists.length;
    counts.items += checklists.reduce((sum, checklist) => sum + checklist.items.length, 0);
    counts.labelLinks += categories.length;
    counts.assigneeLinks += assignees.length;
    counts.watchers += watchers.length;
    counts.attachments += task.attachments.length;

    return {
      key_id: keyId,
      summary: task.title,
      description: task.description,
      issue_type_name: ISSUE_TYPE,
      status_name: archived && archiveStatus !== null ? archiveStatus : (statusOf.get(task.list_key) ?? statusNames.at(0) ?? ''),
      priority_id: minRank === Infinity ? NORMAL_PRIORITY : minRank,
      category_name: categories[0] ?? null,
      category_names: categories,
      assignee_ref: assignees[0] ?? null,
      assignee_refs: assignees,
      watcher_refs: watchers,
      start_date: sqlDate(task.start),
      due_date: sqlDate(task.deadline),
      start_time: sqlTime(task.start),
      due_time: sqlTime(task.deadline),
      estimated_hours: task.effort,
      actual_hours: task.actual,
      custom_fields: customValues,
      created_by_ref: ref(task.creator_key),
      ...(task.created_at === null ? {} : { created_at: task.created_at }),
      ...(task.updated_at === null ? {} : { updated_at: task.updated_at }),
      checklists,
      comments,
    };
  });

  const projectKey = projectKeyFor(board.title, options.projectKeys?.get(board.title));
  return {
    fingerprint: snapshot.source.fingerprint,
    source_project_key: board.key,
    name: board.title,
    project_key: projectKey,
    archived: board.archived,
    lists: lists.map((list) => ({
      name: list.name,
      status_name: statusOf.get(list.key) ?? null,
      closed: decisions.get(list.key)?.closed ?? false,
      reason: decisions.get(list.key)?.reason ?? 'default',
      archived: list.archived,
      tasks: listTasks.get(list.key) ?? 0,
    })),
    bundle: {
      format: 'tasklog-export-v1',
      project: { project_key: projectKey, name: board.title, description: board.description, archived: board.archived ? 1 : 0 },
      users: people.users,
      issueTypes: [{ name: ISSUE_TYPE }],
      statuses,
      categories,
      customFields,
      issues,
    },
    attachments,
    counts,
    mismatches,
    excluded_viewers: people.excluded,
    warnings,
  };
}

/**
 * The project's Home page: where it came from, how much came, and what did not, so the people who open it know what to
 * look for in Jooto.
 */
export function homeWiki(
  project: Pick<ProjectImport, 'counts'> & { bundle: Pick<TasklogBundle, 'project'> },
  kind: JSourceKind,
  attachments: number,
  notes: readonly string[],
  today: string
): BundleWiki {
  const label = SOURCE_LABELS[kind];
  const lines = [
    `# ${project.bundle.project.name}`,
    '',
    `${label} から移行したプロジェクトです。`,
    '',
    `- 取り込んだ日: ${today}`,
    `- 取り込み元: ${label}`,
    `- 課題: ${project.counts.issues} 件`,
    `- コメント: ${project.counts.comments} 件`,
    `- 添付ファイル: ${attachments} 件（課題の添付として送るもの）`,
    ...(notes.length > 0 ? ['', '## 取り込まなかったもの', '', ...notes.map((note) => `- ${note}`)] : []),
  ];
  return { name: 'Home', content: lines.join('\n') };
}

/** Every project of a snapshot as an import. */
export function snapshotToImports(snapshot: JootoSnapshot, options: MappingOptions): ProjectImport[] {
  return snapshot.boards.map((board) => boardToImport(snapshot, board, options));
}
