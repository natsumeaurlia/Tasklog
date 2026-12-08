import { closeSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { ApiError, UsageError } from '../../spec/client.ts';
import { issuePieces, issuesToSend, nextIssueRequest, oversizedIssues, oversizedText } from '../../importers/bundle.ts';
import type { BundleUser, ImportCreateResponse, ImportPlanResponse, UserLinkChoices } from '../../importers/bundle.ts';
import { addCounts, emptyCounts, estimateRows, freePlanNote } from '../../importers/jooto/estimate.ts';
import type { ImportCounts } from '../../importers/jooto/estimate.ts';
import { looksLikeZip } from '../../importers/jooto/detect.ts';
import { DEFAULT_TIMEZONE, isTimeZone } from '../../importers/jooto/model.ts';
import type { JBoard } from '../../importers/jooto/model.ts';
import { boardToImport } from '../../importers/jooto/to-bundle.ts';
import type { ClosedReason, MappingOptions, ProjectImport } from '../../importers/jooto/to-bundle.ts';
import { flagOn, flagValue, parseArgs } from './args.ts';
import type { FlagSpec, Parsed } from './args.ts';
import { requireConnection } from './config.ts';
import type { Io } from './io.ts';
import { ImportClient, RetryExhaustedError } from './jooto/client.ts';
import type { Sleep } from './jooto/client.ts';
import { inspectExport } from './jooto/inspect.ts';
import type { InspectReport } from './jooto/inspect.ts';
import { openCsv } from './jooto/source.ts';
import type { JootoSource } from './jooto/source.ts';
import { ExportError, openExportSource, sqliteLoader } from './jooto/sqlite-source.ts';
import type { LoadSqlite } from './jooto/sqlite-source.ts';
import { sendAttachments } from './jooto/upload.ts';
import { ZipError } from './jooto/zip.ts';
import { renderTable } from './output.ts';

const HELP = [
  'Jooto のデータを Tasklog に取り込みます。',
  '',
  '使い方:',
  '  tasklog import jooto inspect <ZIP>          エクスポートの構成を表示する（値は出さない。通信しない）',
  '  tasklog import jooto plan <入力> [オプション]  取り込む内容を表示する（書き込まない）',
  '  tasklog import jooto run  <入力> [オプション]  取り込む',
  '',
  '入力:',
  '  組織情報のエクスポート ZIP（または展開したフォルダ）を 1 つ。Node.js 22.13 以降が必要です。',
  '  旧エクスポート CSV を 1 つ、または新エクスポート CSV（タスクの CSV と、必要ならコメントの CSV）。',
  '  同じ入力で何度実行しても重複しません。途中で止まったら、同じコマンドで続きから進みます。',
  '',
  'オプション:',
  '      --timezone <IANA 名>              時刻つきの日付を読む時刻帯（既定: Asia/Tokyo）',
  '      --only <プロジェクト名>           ZIP: このプロジェクトだけを取り込む（繰り返し可）',
  '      --skip-archived-projects          ZIP: アーカイブ済みのプロジェクトを飛ばす',
  '      --skip-attachments                ZIP: 添付ファイルを送らない',
  '      --name <プロジェクト名>           CSV のプロジェクト名（既定: ファイル名から）',
  '      --project-key "<名前>=<キー>"     プロジェクトキーを指定する（繰り返し可）',
  '      --closed-list "<名前>/<リスト>"   完了扱いにするリスト（繰り返し可）',
  '      --open-list "<名前>/<リスト>"     未完了扱いにするリスト（繰り返し可）',
  '      --user-map <JSON ファイル>        ユーザーの対応表。キーは Jooto のメールアドレスか name:<表示名>、',
  '                                        値は Tasklog のメールアドレス、ユーザー ID、または null',
  '      --include-viewers                 閲覧者もゲストとして招待する',
  '      --as-new                          取り込み済みでも別のプロジェクトとして作る',
  '      --chunk-size <n>                  1 回に送る課題の件数（1〜50、既定 50）',
  '      --out <ファイル>                  plan: 読み取った内容を JSON で保存する（氏名とメールアドレスが入る）',
  '  -y, --yes                             run: 確認を省略する',
  '      --json                            JSON で出力する',
  '',
  '例:',
  '  tasklog import jooto inspect jooto-export.zip',
  '  tasklog import jooto plan jooto-export.zip --project-key "サイト改修=SITE"',
  '  tasklog import jooto plan 2026-12-08_120000_サイト改修.csv --project-key "サイト改修=SITE"',
  '  tasklog import jooto run 2026-12-08_120000_サイト改修.csv --project-key "サイト改修=SITE" --yes',
].join('\n');

const FLAGS: readonly FlagSpec[] = [
  { name: 'timezone' },
  { name: 'only' },
  { name: 'skip-archived-projects', boolean: true },
  { name: 'name' },
  { name: 'project-key' },
  { name: 'closed-list' },
  { name: 'open-list' },
  { name: 'user-map' },
  { name: 'include-viewers', boolean: true },
  { name: 'skip-attachments', boolean: true },
  { name: 'as-new', boolean: true },
  { name: 'chunk-size' },
  { name: 'out' },
  { name: 'yes', short: 'y', boolean: true },
  { name: 'json', boolean: true },
  { name: 'help', short: 'h', boolean: true },
];

/** What the command reaches besides the terminal and the server, so that a test can stand in for it. */
export interface ImportDeps {
  sleep: Sleep;
  loadSqlite: LoadSqlite;
}

const defaultDeps: ImportDeps = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  loadSqlite: sqliteLoader(),
};

const isHelp = (word: string | undefined): boolean => word === '--help' || word === '-h' || word === 'help';
const all = (parsed: Parsed, name: string): string[] => (parsed.flags.get(name) ?? []).map(String);

/** A user map file: Jooto email or `name:<display name>` to a Tasklog email, a user id or null. */
type UserMap = Record<string, string | number | null>;

function readUserMap(file: string | undefined): UserMap {
  if (file === undefined) return {};
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new UsageError(`--user-map のファイルを読み込めません: ${file}（${(err as Error).message}）`);
  }
  let map: unknown;
  try {
    map = JSON.parse(text);
  } catch {
    throw new UsageError(`--user-map の内容が JSON として正しくありません: ${file}`);
  }
  if (typeof map !== 'object' || map === null || Array.isArray(map))
    throw new UsageError('--user-map は JSON のオブジェクトにしてください');
  for (const [key, value] of Object.entries(map)) {
    const valid =
      value === null || (typeof value === 'number' && Number.isInteger(value)) || (typeof value === 'string' && value.includes('@'));
    if (!valid) throw new UsageError(`--user-map の「${key}」の値は、メールアドレス、ユーザー ID（数値）、null のどれかにしてください`);
  }
  return map as UserMap;
}

/** The bundle users with the map applied: a Tasklog email replaces theirs, an id or null becomes a link choice. */
function applyUserMap(users: readonly BundleUser[], map: UserMap): { users: BundleUser[]; links: UserLinkChoices; unused: string[] } {
  const links: UserLinkChoices = {};
  const used = new Set<string>();
  const mapped = users.map((user) => {
    const key = [user.email ? user.email.toLowerCase() : '', `name:${user.name}`].find((candidate) => candidate && candidate in map);
    if (key === undefined) return user;
    used.add(key);
    const value = map[key];
    if (typeof value === 'string') return { ...user, email: value.trim().toLowerCase() };
    links[user.ref] = value;
    return user;
  });
  return { users: mapped, links, unused: Object.keys(map).filter((key) => !used.has(key)) };
}

interface Options {
  timeZone: string;
  name: string | undefined;
  only: string[];
  skipArchivedProjects: boolean;
  mapping: Omit<MappingOptions, 'now' | 'authors'>;
  userMap: UserMap;
  skipAttachments: boolean;
  asNew: boolean;
  chunkSize: number;
  out: string | undefined;
  json: boolean;
}

function readOptions(parsed: Parsed): Options {
  const timeZone = flagValue(parsed, 'timezone') ?? DEFAULT_TIMEZONE;
  if (!isTimeZone(timeZone)) throw new UsageError(`--timezone の時刻帯が分かりません: ${timeZone}（例: Asia/Tokyo、UTC）`);
  const chunkText = flagValue(parsed, 'chunk-size') ?? '50';
  const chunkSize = Number(chunkText);
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 50)
    throw new UsageError(`--chunk-size は 1〜50 の整数にしてください: ${chunkText}`);
  const projectKeys = new Map<string, string>();
  for (const pair of all(parsed, 'project-key')) {
    const at = pair.lastIndexOf('=');
    if (at <= 0 || at === pair.length - 1)
      throw new UsageError(`--project-key は "<プロジェクト名>=<キー>" の形で指定してください: ${pair}`);
    const key = pair.slice(at + 1).trim();
    if (!/^[A-Za-z0-9_]{2,20}$/.test(key)) throw new UsageError(`プロジェクトキーは英数字と _ の 2〜20 文字にしてください: ${key}`);
    projectKeys.set(pair.slice(0, at).trim(), key);
  }
  return {
    timeZone,
    name: flagValue(parsed, 'name'),
    only: all(parsed, 'only'),
    skipArchivedProjects: flagOn(parsed, 'skip-archived-projects'),
    mapping: {
      closedLists: all(parsed, 'closed-list'),
      openLists: all(parsed, 'open-list'),
      projectKeys,
      includeViewers: flagOn(parsed, 'include-viewers'),
    },
    userMap: readUserMap(flagValue(parsed, 'user-map')),
    skipAttachments: flagOn(parsed, 'skip-attachments'),
    asNew: flagOn(parsed, 'as-new'),
    chunkSize,
    out: flagValue(parsed, 'out'),
    json: flagOn(parsed, 'json'),
  };
}

const isDirectory = (file: string): boolean => statSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** Whether a file starts like a ZIP archive, whatever its name. */
function startsLikeZip(file: string): boolean {
  const head = new Uint8Array(4);
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch (err) {
    throw new UsageError(`ファイルを読み込めません: ${file}（${(err as Error).message}）`);
  }
  try {
    readSync(fd, head, 0, head.length, 0);
  } finally {
    closeSync(fd);
  }
  return looksLikeZip(head);
}

const isExportInput = (inputs: readonly string[]): boolean =>
  inputs.length === 1 && (isDirectory(inputs[0]) || /\.zip$/i.test(inputs[0]) || startsLikeZip(inputs[0]));

function requireInputs(inputs: readonly string[]): void {
  const missing = inputs.find((file) => statSync(file, { throwIfNoEntry: false }) === undefined);
  if (missing !== undefined) throw new UsageError(`ファイルが見つかりません: ${missing}`);
}

function openSource(inputs: readonly string[], options: Options, deps: ImportDeps): Promise<JootoSource> {
  requireInputs(inputs);
  if (isExportInput(inputs)) return openExportSource(inputs[0], { timeZone: options.timeZone, loadSqlite: deps.loadSqlite });
  if (inputs.some(isDirectory))
    throw new UsageError('フォルダを指定できるのは、組織情報のエクスポートを展開したものを 1 つだけ指定するときです');
  return openCsv(inputs, { timeZone: options.timeZone, name: options.name });
}

/** One project of the plan, without its issues, so that a large export is not held whole. */
type Planned = Omit<ProjectImport, 'bundle' | 'attachments'> & { users: BundleUser[] };

function summarize(project: ProjectImport): Planned {
  const { bundle, attachments: _attachments, ...rest } = project;
  return { ...rest, users: bundle.users };
}

const STATE_LABELS = {
  new: '新規',
  asNew: '新規（取り込み済みとは別のプロジェクト）',
  resume: '再開（続きから進む）',
  incremental: '追い取り込み（新しいものだけ足す）',
  done: '取り込み済み（飛ばす。別に作るなら --as-new）',
  otherFile: '別のファイルの取り込みが途中（飛ばす。別に作るなら --as-new）',
  others: 'ほかの人が取り込み済み（飛ばす。別に作るなら --as-new）',
} as const;

function stateOf(planned: ImportPlanResponse['projects'][number] | undefined, asNew: boolean): string {
  if (planned?.existing_hidden) return asNew ? STATE_LABELS.asNew : STATE_LABELS.others;
  const existing = planned?.existing;
  if (!existing) return STATE_LABELS.new;
  if (asNew) return STATE_LABELS.asNew;
  if (existing.status === 'importing') return existing.resumable === false ? STATE_LABELS.otherFile : STATE_LABELS.resume;
  return existing.has_ids ? STATE_LABELS.incremental : STATE_LABELS.done;
}

const REASONS: Readonly<Record<ClosedReason, string>> = { option: '指定', auto_status: '自動ステータス', name: 'リスト名', default: '' };

const formatBytes = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;

function describeCounts(counts: ImportCounts): string {
  return `課題 ${counts.issues}、コメント ${counts.comments}、チェックリスト ${counts.checklists}（アイテム ${counts.items}）、添付 ${counts.attachments} 個（${formatBytes(counts.attachmentBytes)}）`;
}

function describeUser(user: ImportPlanResponse['users'][number]): string {
  if (user.result === 'invite') return '招待する';
  if (user.result === 'none') return '結び付かない';
  const how = { choice: '対応表', email: 'メール', name: '名前' } as const;
  return `既存ユーザーに結び付く（ID ${user.user_id ?? '?'}${user.matched_by ? `、${how[user.matched_by]}` : ''}）`;
}

interface PlanView {
  source: JootoSource;
  options: Options;
  projects: Planned[];
  users: BundleUser[];
  plan: ImportPlanResponse;
  warnings: string[];
}

function planLines({ source, options, projects, plan, warnings }: PlanView): string[] {
  const lines = [`Jooto から取り込む内容（${source.label}、時刻帯 ${options.timeZone}）`];
  const total = projects.reduce((sum, project) => addCounts(sum, project.counts), emptyCounts());
  projects.forEach((project, i) => {
    const server = plan.projects.find((entry) => entry.source_project_key === project.source_project_key);
    lines.push(
      '',
      `[${i + 1}/${projects.length}] ${project.name} → ${server?.project_key ?? project.project_key}（${stateOf(server, options.asNew)}）${project.archived ? '［アーカイブ済み］' : ''}`
    );
    lines.push('  リスト → 状態:');
    lines.push(
      ...renderTable(
        project.lists.map((list) => ({
          name: list.name,
          to: list.archived ? '状態「アーカイブ」（ボードに出さない）' : list.status_name,
          closed: list.archived ? '' : list.closed ? `完了扱い${REASONS[list.reason] ? `（${REASONS[list.reason]}）` : ''}` : '未完了',
          tasks: `${list.tasks} 件`,
        })),
        ['name', 'to', 'closed', 'tasks']
      )
        .split('\n')
        .slice(1)
        .map((line) => `    ${line}`)
    );
    lines.push(`  件数: ${describeCounts(project.counts)}`);
    const { closed_status_in_open_list: closedInOpen, open_status_in_closed_list: openInClosed } = project.mismatches;
    if (closedInOpen + openInClosed > 0)
      lines.push(
        `  ステータスとリストの食い違い: 完了・中止なのに未完了のリスト ${closedInOpen} 件、未完了なのに完了扱いのリスト ${openInClosed} 件`
      );
    if (project.excluded_viewers.length > 0)
      lines.push(
        `  招待しない閲覧者: ${project.excluded_viewers.length} 人（${project.excluded_viewers.join('、')}）。含めるなら --include-viewers`
      );
  });
  lines.push('', 'ユーザー:');
  lines.push(
    ...renderTable(
      plan.users.map((user) => ({ name: user.name, email: user.email || '（なし）', result: describeUser(user) })),
      ['name', 'email', 'result']
    )
      .split('\n')
      .map((line) => `  ${line}`)
  );
  if (!plan.importer.is_admin)
    lines.push('  スペース管理者でないため、登録者と投稿者はすべてあなたになり、招待中のアカウントは作られません');
  lines.push('', `この入力に無いもの: ${source.notes.join(' ')}`);
  if (warnings.length > 0) lines.push('', '警告:', ...warnings.map((warning) => `  - ${warning}`));
  const rows = estimateRows(total);
  lines.push('', `合計: ${describeCounts(total)}`, `書き込み行数の見積もり: 約 ${rows.toLocaleString('en-US')} 行`);
  const note = freePlanNote(rows);
  if (note) lines.push(note);
  return lines;
}

interface ProjectResult {
  name: string;
  project_key: string;
  state: ImportCreateResponse['state'] | 'skipped';
  inserted: { issues: number; comments: number; checklists: number; items: number; attachments: number };
  skipped: { issues: number; comments: number; attachments: number };
  warnings: string[];
}

class ImportRun {
  private readonly io: Io;
  private readonly view: PlanView;
  private readonly client: ImportClient;

  constructor(io: Io, view: PlanView, client: ImportClient) {
    this.io = io;
    this.view = view;
    this.client = client;
  }

  private progress(text: string): void {
    this.io.err(text);
  }

  async project(index: number, key: string, links: UserLinkChoices): Promise<ProjectResult> {
    const { source, options, projects, plan } = this.view;
    const label = `[${index + 1}/${projects.length}]`;
    const board = await source.readBoard(key);
    const linked = new Set(plan.users.filter((user) => user.result !== 'none').map((user) => user.ref));
    const project = boardToImport(source.meta, board, {
      ...options.mapping,
      now: new Date(),
      authors: { isAdmin: plan.importer.is_admin, linked },
    });
    const { users } = applyUserMap(project.bundle.users, options.userMap);
    const { issues } = project.bundle;
    const oversized = oversizedIssues(issues);
    if (oversized.length > 0) throw new ExportError(`${label} ${project.name}: ${oversizedText(oversized)}`);
    const created = await this.client.create({
      project: project.bundle.project,
      users,
      issueTypes: project.bundle.issueTypes,
      statuses: project.bundle.statuses,
      categories: project.bundle.categories,
      customFields: project.bundle.customFields,
      source: project.source,
      source_project_key: project.source_project_key,
      fingerprint: project.fingerprint,
      has_ids: project.has_ids,
      user_links: links,
      ...(options.asNew ? { as_new: true } : {}),
    });
    const result: ProjectResult = {
      name: project.name,
      project_key: 'exists' in created ? created.exists : created.project.project_key,
      state: 'exists' in created ? 'skipped' : created.state,
      inserted: { issues: 0, comments: 0, checklists: 0, items: 0, attachments: 0 },
      skipped: { issues: 0, comments: 0, attachments: 0 },
      warnings: [],
    };
    if ('exists' in created) {
      this.progress(`${label} ${project.name}: 取り込み済みのため飛ばしました（${result.project_key || 'ほかの人の取り込み'}）`);
      return result;
    }
    const importId = created.import_id;
    const prefix = `${label} ${result.project_key}`;

    const fresh = created.state === 'created';
    const importedIssues = fresh ? new Set<string>() : await this.client.refs(importId, 'issue');
    const importedComments = fresh ? new Set<string>() : await this.client.refs(importId, 'comment');
    const pieces = issuesToSend(issues, importedIssues, importedComments).flatMap((issue) => issuePieces(issue));
    let size = options.chunkSize;
    let sent = 0;
    while (sent < pieces.length) {
      const chunk = nextIssueRequest(pieces, sent, size);
      let answer;
      try {
        answer = await this.client.issues(importId, chunk);
      } catch (err) {
        const tooLarge = err instanceof ApiError && err.status === 413;
        if (!(err instanceof RetryExhaustedError || tooLarge) || chunk.length <= 1) throw err;
        size = Math.ceil(chunk.length / 2);
        this.progress(`${prefix} 課題の送信に失敗したため、1 回の件数を ${size} 件に減らして送り直します`);
        continue;
      }
      sent += chunk.length;
      for (const kind of ['issues', 'comments', 'checklists', 'items'] as const) result.inserted[kind] += answer.inserted[kind];
      result.skipped.issues += answer.skipped.issues;
      result.skipped.comments += answer.skipped.comments;
      result.warnings.push(...answer.warnings);
      this.progress(`${prefix} 課題 ${sent}/${pieces.length}`);
    }
    // What the import held already and was therefore not sent at all.
    const commentsOf = (list: readonly { comments: readonly unknown[] }[]) => list.reduce((sum, issue) => sum + issue.comments.length, 0);
    result.skipped.issues += issues.length - new Set(pieces.map((piece) => piece.source_key)).size;
    result.skipped.comments += commentsOf(issues) - commentsOf(pieces);

    if (source.files && !options.skipAttachments && project.attachments.length > 0) {
      const sent = await sendAttachments(this.client, importId, project.attachments, source.files, (text) =>
        this.progress(`${prefix} ${text}`)
      );
      result.inserted.attachments += sent.sent;
      result.skipped.attachments += sent.skipped;
      if (sent.orphaned.length > 0) result.warnings.push(`課題が見つからないため送らなかった添付ファイル: ${sent.orphaned.join('、')}`);
      if (sent.tooLarge.length > 0) result.warnings.push(`大きすぎて送れなかった添付ファイル（5GiB まで）: ${sent.tooLarge.join('、')}`);
    }

    const notes = [...source.notes];
    if (project.excluded_viewers.length > 0) notes.push(`閲覧者 ${project.excluded_viewers.length} 人は招待していない`);
    if (options.skipAttachments && project.attachments.length > 0)
      notes.push(`添付ファイル ${project.attachments.length} 個は送っていない（--skip-attachments）`);
    await this.client.finish(importId, notes);
    this.progress(`${prefix} 完了`);
    return result;
  }
}

function resultLines(results: readonly ProjectResult[]): string[] {
  const lines = ['取り込みの結果:'];
  for (const result of results) {
    if (result.state === 'skipped') {
      const where = result.project_key ? `既存のプロジェクト ${result.project_key}` : 'ほかの人の取り込み';
      lines.push(`  ${result.name}: 取り込み済みのため飛ばした（${where}。別に作るなら --as-new）`);
      continue;
    }
    const { inserted, skipped } = result;
    lines.push(
      `  ${result.name} → ${result.project_key}: 課題 ${inserted.issues}、コメント ${inserted.comments}、チェックリスト ${inserted.checklists}（アイテム ${inserted.items}）、添付 ${inserted.attachments} を追加` +
        (skipped.issues + skipped.comments + skipped.attachments > 0
          ? `。取り込み済みで飛ばしたもの: 課題 ${skipped.issues}、コメント ${skipped.comments}、添付 ${skipped.attachments}`
          : '')
    );
    lines.push(...result.warnings.map((warning) => `    - ${warning}`));
  }
  if (results.some((result) => result.state === 'incremental'))
    lines.push(
      '追い取り込みでは、取り込み済みの課題の中身は変えていません。Jooto で後から変えた件名・状態・担当者・チェックリストは反映されません。'
    );
  return lines;
}

async function planOrRun(mode: 'plan' | 'run', argv: readonly string[], io: Io, deps: ImportDeps): Promise<number> {
  const parsed = parseArgs(argv, FLAGS);
  if (flagOn(parsed, 'help')) {
    io.out(HELP);
    return 0;
  }
  if (parsed.positionals.length === 0)
    throw new UsageError(`取り込む ZIP か CSV を指定してください。使い方: tasklog import jooto ${mode} <入力>...`);
  const options = readOptions(parsed);
  const connection = requireConnection(io.env);
  const source = await openSource(parsed.positionals, options, deps);
  try {
    const titles = new Set(source.boards.map((board) => board.title));
    const missing = options.only.filter((title) => !titles.has(title));
    if (missing.length > 0)
      throw new UsageError(`--only のプロジェクトがありません: ${missing.join('、')}（ある名前: ${[...titles].join('、')}）`);
    const selected = source.boards.filter(
      (board) => (options.only.length === 0 || options.only.includes(board.title)) && !(options.skipArchivedProjects && board.archived)
    );

    const planned: Planned[] = [];
    const boards: JBoard[] = [];
    for (const summary of selected) {
      const board = await source.readBoard(summary.key);
      if (options.out !== undefined) boards.push(board);
      planned.push(summarize(boardToImport(source.meta, board, { ...options.mapping, now: new Date() })));
    }
    const byRef = new Map<string, BundleUser>();
    for (const user of planned.flatMap((project) => project.users)) if (!byRef.has(user.ref)) byRef.set(user.ref, user);
    const mapped = applyUserMap([...byRef.values()], options.userMap);
    const warnings = [
      ...source.meta.warnings,
      ...planned.flatMap((project) => project.warnings.map((warning) => `${project.name}: ${warning}`)),
      ...mapped.unused.map((key) => `--user-map の「${key}」に当たる Jooto のユーザーがいません`),
    ];

    const client = new ImportClient(io, connection, deps.sleep);
    const plan = await client.plan({
      source: source.meta.source.id,
      has_ids: source.meta.source.has_ids,
      users: mapped.users.map(({ ref, name, email, role }) => ({ ref, name, email, role })),
      user_links: mapped.links,
      projects: planned.map((project) => ({
        source_project_key: project.source_project_key,
        name: project.name,
        project_key: project.project_key,
        fingerprint: project.fingerprint,
      })),
    });
    const view: PlanView = { source, options, projects: planned, users: mapped.users, plan, warnings };

    if (options.out !== undefined) {
      writeFileSync(options.out, `${JSON.stringify({ ...source.meta, boards }, null, 2)}\n`, { mode: 0o600 });
      io.err(`読み取った内容を保存しました: ${options.out}（氏名とメールアドレスが入っています。共有するときは注意してください）`);
    }
    const report = (lines: string[]) => lines.forEach((line) => (mode === 'run' && options.json ? io.err(line) : io.out(line)));
    if (mode === 'plan') {
      if (options.json) io.out(JSON.stringify({ source: source.meta.source, projects: planned, plan, warnings }, null, 2));
      else report(planLines(view));
      return 0;
    }

    report(planLines(view));
    if (!flagOn(parsed, 'yes')) {
      if (!io.interactive) throw new UsageError('取り込みを始めるには --yes を付けてください（何も書き込んでいません）');
      const answer = await io.ask('この内容で取り込みますか？ [y/N] ');
      if (!/^y(es)?$/i.test(answer.trim())) {
        io.err('中止しました');
        return 1;
      }
    }

    const run = new ImportRun(io, view, client);
    const results: ProjectResult[] = [];
    for (const [index, project] of planned.entries()) results.push(await run.project(index, project.source_project_key, mapped.links));
    if (options.json) io.out(JSON.stringify({ projects: results }, null, 2));
    else resultLines(results).forEach((line) => io.out(line));
    return 0;
  } finally {
    await source.close();
  }
}

const INSPECT_FLAGS: readonly FlagSpec[] = [
  { name: 'json', boolean: true },
  { name: 'help', short: 'h', boolean: true },
];

function inspectLines(report: InspectReport): string[] {
  const lines = [
    `入力: ${report.input}（ファイル ${report.entries} 個、合計 ${formatBytes(report.total_bytes)}）`,
    `最上位: ${report.top_level.join('、')}`,
  ];
  if (report.readme !== null)
    lines.push(
      'README:',
      ...report.readme
        .trimEnd()
        .split(/\r?\n/)
        .map((line) => `  | ${line}`)
    );
  lines.push('', `テーブル（${report.tables.length} 個）:`);
  for (const table of report.tables) {
    const columns = table.columns.map((column) => (column.type ? `${column.name} ${column.type}` : column.name));
    lines.push(`  ${table.name}（${table.rows} 行）`, `    列: ${columns.join(', ')}`);
    for (const [column, shapes] of Object.entries(table.shapes)) lines.push(`    ${column} の値の形: ${shapes.join(' / ')}`);
  }
  lines.push('', `合うプロファイル: ${report.profile ?? 'なし（このままでは取り込めません）'}`);
  for (const [id, missing] of Object.entries(report.missing)) {
    lines.push(`  ${id} に足りないもの:`);
    if (missing.tables.length > 0) lines.push(`    テーブル: ${missing.tables.join(', ')}`);
    for (const [table, columns] of Object.entries(missing.columns)) lines.push(`    ${table} の列: ${columns.join(', ')}`);
  }
  lines.push('', 'この出力に、タスクの内容・氏名・メールアドレスなどの値は含まれていません。');
  return lines;
}

/** `inspect`: prints the outline of an export for a report, without its values and without the network. */
async function inspect(argv: readonly string[], io: Io, deps: ImportDeps): Promise<number> {
  const parsed = parseArgs(argv, INSPECT_FLAGS);
  if (flagOn(parsed, 'help')) {
    io.out(HELP);
    return 0;
  }
  if (parsed.positionals.length !== 1)
    throw new UsageError('点検する ZIP か展開したフォルダを 1 つ指定してください。使い方: tasklog import jooto inspect <ZIP>');
  requireInputs(parsed.positionals);
  const report = await inspectExport(parsed.positionals[0], deps.loadSqlite);
  if (flagOn(parsed, 'json')) io.out(JSON.stringify(report, null, 2));
  else inspectLines(report).forEach((line) => io.out(line));
  return 0;
}

/** `tasklog import jooto ...`: reads a Jooto export and imports it through the chunked import API. */
export async function importCommand(argv: readonly string[], io: Io, deps: ImportDeps = defaultDeps): Promise<number> {
  const tool = argv.at(0);
  const sub = argv.at(1);
  const rest = argv.slice(2);
  if (tool === undefined || isHelp(tool) || (tool === 'jooto' && (sub === undefined || isHelp(sub)))) {
    io.out(HELP);
    return 0;
  }
  if (tool !== 'jooto') throw new UsageError(`取り込めるのは jooto だけです: ${tool}。使い方: tasklog import jooto <inspect|plan|run> ...`);
  try {
    if (sub === 'inspect') return await inspect(rest, io, deps);
    if (sub === 'plan' || sub === 'run') return await planOrRun(sub, rest, io, deps);
  } catch (err) {
    if (err instanceof ExportError || err instanceof ZipError) {
      io.err(`エラー: ${err.message}`);
      return 1;
    }
    if (!(err instanceof RetryExhaustedError)) throw err;
    io.err(`エラー: ${err.message}`);
    io.err('同じコマンドをもう一度実行すると、取り込み済みのものを飛ばして続きから進みます');
    return 1;
  }
  throw new UsageError(`不明なサブコマンドです: import jooto ${sub}。サブコマンド: inspect / plan / run`);
}
