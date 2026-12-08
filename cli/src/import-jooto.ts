import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../../spec/client.ts';
import type { BundleUser, TasklogBundle } from '../../importers/bundle.ts';
import { looksLikeZip } from '../../importers/jooto/detect.ts';
import { addCounts, emptyCounts, estimateRows, freePlanNote } from '../../importers/jooto/estimate.ts';
import type { ImportCounts } from '../../importers/jooto/estimate.ts';
import { DEFAULT_TIMEZONE, isTimeZone } from '../../importers/jooto/model.ts';
import type { JSourceKind } from '../../importers/jooto/model.ts';
import { MappingError, boardToImport, homeWiki, projectKeyFor } from '../../importers/jooto/to-bundle.ts';
import type { AttachmentToSend, ClosedReason, MappingOptions, ProjectImport } from '../../importers/jooto/to-bundle.ts';
import { flagOn, flagValue, parseArgs } from './args.ts';
import type { FlagSpec, Parsed } from './args.ts';
import { writeAtomicChunks } from './import-backlog.ts';
import type { Io } from './io.ts';
import { inspectExport } from './jooto/inspect.ts';
import type { InspectReport } from './jooto/inspect.ts';
import { openCsv } from './jooto/source.ts';
import type { JootoSource } from './jooto/source.ts';
import { ExportError, openExportSource, sqliteLoader } from './jooto/sqlite-source.ts';
import type { LoadSqlite } from './jooto/sqlite-source.ts';
import { ZipError } from './jooto/zip.ts';
import { renderTable } from './output.ts';

const HELP = [
  'Jooto のエクスポートを読み、ポータブル JSON の保存または Tasklog への取り込みを行います。',
  '',
  '使い方: tasklog import jooto <入力...> [オプション]',
  '',
  '入力:',
  '  組織情報のエクスポート ZIP（または展開したフォルダ）を 1 つ。Node.js 22.13 以降が必要です。',
  '  旧エクスポート CSV を 1 つ、または新エクスポート CSV（タスクの CSV と、あればコメントの CSV）。',
  '',
  '  -p, --project <名前>          ZIP: 取り込むプロジェクト（繰り返し可）',
  '      --all-projects            ZIP: 全プロジェクト（--include-archived でアーカイブ済みも含む）',
  '      --list-projects           入力にあるプロジェクトの一覧だけ表示する（通信しない）',
  '      --inspect                 ZIP: 構成を表示する（値は出さない。通信しない）',
  '      --target-key <キー>       移行先キーを変える（単一プロジェクト時のみ）',
  '      --target-name <名前>      移行先名を変える（単一プロジェクト時のみ）',
  '      --project-key "<名前>=<キー>"  複数プロジェクト時の移行先キー（繰り返し可）',
  '      --[no-]comments           コメントを含める（既定: 含める）',
  '      --[no-]attachments        ZIP: 添付ファイルを送る（既定: 送る）',
  '      --include-viewers         閲覧者もゲストとして含める',
  '      --allow-partial           移せない添付があっても直接の取り込みを続ける',
  '      --timezone <IANA 名>      時刻つきの日付を読む時刻帯（既定: Asia/Tokyo）',
  '      --closed-list "<名前>/<リスト>"  完了扱いにするリスト（繰り返し可）',
  '      --open-list "<名前>/<リスト>"    未完了扱いにするリスト（繰り返し可）',
  '      --user-map <JSON ファイル>  ユーザーの対応表。キーは Jooto のメールアドレスか name:<表示名>、',
  '                                値は Tasklog のメールアドレス、ユーザー ID、または null',
  '  -o, --out <ファイル>          JSON を保存し送信しない（- で標準出力。--push で保存＋送信）',
  '      --dry-run                 件数・警告・ユーザーの結び付けを確認し、保存も送信もしない',
  '      --json / -h, --help       JSON 出力 / ヘルプ表示',
  '',
  '同じ端末で同じコマンドをもう一度実行すると、取り込み済みのプロジェクトは飛ばし、添付は続きから送ります。',
  '添付ファイルは 1 つ 25MB まで、1 プロジェクトの JSON は 48MB までです。',
  '',
  '例:',
  '  tasklog import jooto jooto_export.zip --list-projects',
  '  tasklog import jooto jooto_export.zip -p "サイト改修" --dry-run',
  '  tasklog import jooto jooto_export.zip -p "サイト改修" -o site-export.json',
  '  tasklog import jooto jooto_export.zip -p "サイト改修" --target-key SITE',
  '  tasklog import jooto 2026-12-08_120000_サイト改修.csv --target-key SITE',
].join('\n');

const BOOL_FLAGS = new Set([
  'all-projects',
  'include-archived',
  'list-projects',
  'inspect',
  'comments',
  'attachments',
  'include-viewers',
  'allow-partial',
  'push',
  'dry-run',
  'json',
  'help',
]);
const SHORT_FLAGS: Record<string, string | undefined> = { project: 'p', out: 'o', help: 'h' };
const FLAGS: readonly FlagSpec[] = [
  'project',
  'target-key',
  'target-name',
  'project-key',
  'timezone',
  'closed-list',
  'open-list',
  'user-map',
  'out',
  ...BOOL_FLAGS,
].map((name) => ({
  name,
  ...(SHORT_FLAGS[name] ? { short: SHORT_FLAGS[name] } : undefined),
  ...(BOOL_FLAGS.has(name) ? { boolean: true } : undefined),
}));

/** The largest JSON body one project is sent in; the server takes 50MB. */
export const MAX_BODY_BYTES = 48 * 1024 * 1024;
/** The largest file the upload API takes. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** What the command reaches besides the terminal and the server, so that a test can stand in for it. */
export interface JootoImportDeps {
  loadSqlite: LoadSqlite;
  now: () => number;
}

const defaultDeps: JootoImportDeps = { loadSqlite: sqliteLoader(), now: () => Date.now() };

/** A user map file: Jooto email or `name:<display name>` to a Tasklog email, a user id or null. */
type UserMap = Record<string, string | number | null>;

type Mode = 'dry-run' | 'file' | 'file+push' | 'push';

interface Options {
  inputs: string[];
  projects: string[];
  allProjects: boolean;
  includeArchived: boolean;
  targetKey: string | undefined;
  targetName: string | undefined;
  timeZone: string;
  mapping: Pick<MappingOptions, 'closedLists' | 'openLists' | 'projectKeys' | 'includeViewers' | 'withoutComments'>;
  attachments: boolean;
  allowPartial: boolean;
  userMap: UserMap;
  out: string | undefined;
  mode: Mode;
  json: boolean;
}

const all = (parsed: Parsed, name: string): string[] => (parsed.flags.get(name) ?? []).map(String);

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

/** The entry of the map for a Jooto user: by email first, then by `name:<display name>`. */
export function userMapKey(user: Pick<BundleUser, 'email' | 'name'>, map: UserMap): string | undefined {
  return [user.email ? user.email.toLowerCase() : '', `name:${user.name}`].find((candidate) => candidate && candidate in map);
}

/** The bundle users with the map's Tasklog email addresses put in; an id or null is a link the server is told. */
export function withMappedEmails(users: readonly BundleUser[], map: UserMap): BundleUser[] {
  return users.map((user) => {
    const value = map[userMapKey(user, map) ?? ''];
    return typeof value === 'string' ? { ...user, email: value.trim().toLowerCase() } : user;
  });
}

function checkWritable(out: string): void {
  const resolved = path.resolve(out);
  try {
    if (statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) throw new UsageError(`出力先にディレクトリは指定できません: ${out}`);
    mkdirSync(path.dirname(resolved), { recursive: true });
    const probe = path.join(path.dirname(resolved), `.${path.basename(resolved)}.probe-${process.pid}-${randomBytes(8).toString('hex')}`);
    closeSync(openSync(probe, 'wx', 0o600));
    unlinkSync(probe);
  } catch (err) {
    if (err instanceof UsageError) throw err;
    throw new UsageError(`出力先へ書き込めません: ${out}（${err instanceof Error ? err.message : String(err)}）`);
  }
}

function readOptions(parsed: Parsed): Options {
  const on = (name: string) => flagOn(parsed, name);
  const [allProjects, includeArchived, allowPartial, dryRun, push, json] = [
    'all-projects',
    'include-archived',
    'allow-partial',
    'dry-run',
    'push',
    'json',
  ].map(on);
  const out = flagValue(parsed, 'out');
  const projects = [...new Set(all(parsed, 'project').map((name) => name.trim()))].filter(Boolean);
  const targetKey = flagValue(parsed, 'target-key')?.trim().toUpperCase();
  const targetName = flagValue(parsed, 'target-name')?.trim();
  const noPush = parsed.flags.has('push') && !push;
  const projectKeys = new Map<string, string>();
  for (const pair of all(parsed, 'project-key')) {
    const at = pair.lastIndexOf('=');
    if (at <= 0 || at === pair.length - 1)
      throw new UsageError(`--project-key は "<プロジェクト名>=<キー>" の形で指定してください: ${pair}`);
    const key = pair.slice(at + 1).trim();
    if (!/^[A-Za-z0-9_]{2,20}$/.test(key)) throw new UsageError(`プロジェクトキーは英数字と _ の 2〜20 文字にしてください: ${key}`);
    projectKeys.set(pair.slice(0, at).trim(), key);
  }
  for (const list of [...all(parsed, 'closed-list'), ...all(parsed, 'open-list')])
    if (!list.includes('/'))
      throw new UsageError(`--closed-list と --open-list は "<プロジェクト名>/<リスト名>" の形で指定してください: ${list}`);
  const timeZone = flagValue(parsed, 'timezone') ?? DEFAULT_TIMEZONE;

  for (const [bad, message] of [
    [parsed.positionals.length === 0, '取り込む ZIP か CSV を指定してください。使い方: tasklog import jooto <入力...> [オプション]'],
    [dryRun && (out !== undefined || push), '--dry-run は --out / --push と同時に指定できません'],
    [noPush && out === undefined && !dryRun, '--no-push（または --push=false）を指定する場合は --out または --dry-run を指定してください'],
    [out === '-' && (push || json), '--out -（標準出力）と --push / --json は同時に指定できません'],
    [includeArchived && !allProjects, '--include-archived は --all-projects と一緒に指定してください'],
    [allProjects && projects.length > 0, '-p と --all-projects は同時に指定できません'],
    [
      targetKey !== undefined && !/^[A-Z0-9_]{2,20}$/.test(targetKey),
      '--target-key は 2〜20 文字の英大文字・数字・アンダースコア（例: PROJ_NEW）で指定してください',
    ],
    [targetName !== undefined && targetName === '', '--target-name に空の名前は指定できません'],
    [
      (allProjects || projects.length > 1) && (targetKey !== undefined || targetName !== undefined),
      '--target-key / --target-name は単一プロジェクト時のみ指定できます（複数のときは --project-key）',
    ],
    [targetKey !== undefined && projectKeys.size > 0, '--target-key と --project-key は同時に指定できません'],
    [!isTimeZone(timeZone), `--timezone の時刻帯が分かりません: ${timeZone}（例: Asia/Tokyo、UTC）`],
  ] as const)
    if (bad) throw new UsageError(message);

  return {
    inputs: parsed.positionals,
    projects,
    allProjects,
    includeArchived,
    targetKey,
    targetName,
    timeZone,
    mapping: {
      closedLists: all(parsed, 'closed-list'),
      openLists: all(parsed, 'open-list'),
      projectKeys,
      includeViewers: on('include-viewers'),
      withoutComments: parsed.flags.has('comments') && !on('comments'),
    },
    attachments: !parsed.flags.has('attachments') || on('attachments'),
    allowPartial,
    userMap: readUserMap(flagValue(parsed, 'user-map')),
    out,
    mode: dryRun ? 'dry-run' : out === undefined ? 'push' : push ? 'file+push' : 'file',
    json,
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

function requireInputs(inputs: readonly string[]): void {
  const missing = inputs.find((file) => statSync(file, { throwIfNoEntry: false }) === undefined);
  if (missing !== undefined) throw new UsageError(`ファイルが見つかりません: ${missing}`);
}

const isExportInput = (inputs: readonly string[]): boolean =>
  inputs.length === 1 && (isDirectory(inputs[0]) || /\.zip$/i.test(inputs[0]) || startsLikeZip(inputs[0]));

function openSource(inputs: readonly string[], timeZone: string, deps: JootoImportDeps): Promise<JootoSource> {
  requireInputs(inputs);
  if (isExportInput(inputs)) return openExportSource(inputs[0], { timeZone, loadSqlite: deps.loadSqlite });
  if (inputs.some(isDirectory))
    throw new UsageError('フォルダを指定できるのは、組織情報のエクスポートを展開したものを 1 つだけ指定するときです');
  return openCsv(inputs, { timeZone, name: undefined });
}

type BoardSummary = JootoSource['boards'][number];

/** The projects the options pick: those named, all of them, or the only one there is. */
function selectBoards(source: JootoSource, options: Options): BoardSummary[] {
  const zip = source.meta.source.kind === 'org_zip';
  if (!zip && (options.projects.length > 0 || options.allProjects))
    throw new UsageError('-p と --all-projects は組織情報のエクスポート ZIP にだけ指定できます（CSV は 1 プロジェクトです）');
  const titles = source.boards.map((board) => board.title);
  const missing = options.projects.filter((name) => !titles.includes(name));
  if (missing.length > 0)
    throw new UsageError(`-p のプロジェクトがありません: ${missing.join('、')}（一覧は --list-projects で確認できます）`);
  if (options.projects.length > 0) return source.boards.filter((board) => options.projects.includes(board.title));
  if (options.allProjects) {
    const picked = source.boards.filter((board) => options.includeArchived || !board.archived);
    if (picked.length === 0) throw new UsageError('対象のプロジェクトがありません（--include-archived でアーカイブ済みも対象にできます）');
    return picked;
  }
  if (source.boards.length === 1) return source.boards;
  throw new UsageError(
    `この入力にはプロジェクトが ${source.boards.length} 個あります。-p <名前> か --all-projects で選んでください（一覧は --list-projects）`
  );
}

/** The keys asked for, with `_2`, `_3` added where two projects of the run ask for the same one. */
function uniqueKeys(keys: readonly string[]): string[] {
  const used = new Set<string>();
  return keys.map((key) => {
    let unique = key;
    for (let n = 2; used.has(unique); n++) unique = `${key}_${n}`;
    used.add(unique);
    return unique;
  });
}

export type SkipReason = 'too_large' | 'missing' | 'not_asked' | 'not_in_file';

/** One project as it goes: the bundle to send, the attachments to send after it, and what it leaves behind. */
export interface Prepared {
  project: ProjectImport;
  /** The project key asked for, after the run's own duplicates were renamed. */
  key: string;
  send: AttachmentToSend[];
  skipped: { attachment: AttachmentToSend; reason: SkipReason }[];
  /** The JSON the import API is sent, and its size in bytes. */
  body: string;
  bytes: number;
}

const SKIP_TEXT: Readonly<Record<SkipReason, string>> = {
  too_large: '25MB を超えるため送らなかった添付',
  missing: 'エクスポートにファイルが無い添付',
  not_asked: '--no-attachments で送らなかった添付',
  not_in_file: '-o で書き出した JSON に入らない添付（移すには直接取り込む）',
};

/** Which attachments go and which do not. Only a file too large or not in the export is something lost. */
function sortAttachments(project: ProjectImport, source: JootoSource, options: Options): Pick<Prepared, 'send' | 'skipped'> {
  const send: AttachmentToSend[] = [];
  const skipped: Prepared['skipped'] = [];
  const pushing = options.mode === 'push' || options.mode === 'file+push' || options.mode === 'dry-run';
  for (const attachment of project.attachments) {
    const reason: SkipReason | null =
      attachment.locator === null || source.files === null
        ? 'missing'
        : attachment.size !== null && attachment.size > MAX_ATTACHMENT_BYTES
          ? 'too_large'
          : !options.attachments
            ? 'not_asked'
            : !pushing
              ? 'not_in_file'
              : null;
    if (reason === null) send.push(attachment);
    else skipped.push({ attachment, reason });
  }
  return { send, skipped };
}

const isLost = (reason: SkipReason): boolean => reason === 'too_large' || reason === 'missing';

/** What the Home page lists as not moved: what the input lacks, the viewers left out, and each attachment not sent. */
function homeNotes(project: ProjectImport, source: JootoSource, skipped: Prepared['skipped']): string[] {
  const notes = [...source.notes];
  if (project.excluded_viewers.length > 0) notes.push(`閲覧者 ${project.excluded_viewers.length} 人は招待していない`);
  for (const reason of Object.keys(SKIP_TEXT) as SkipReason[]) {
    const files = skipped.filter((skip) => skip.reason === reason).map((skip) => skip.attachment.filename);
    if (files.length > 0) notes.push(`${SKIP_TEXT[reason]} ${files.length} 個: ${files.join('、')}`);
  }
  return notes;
}

/** The body the JSON import takes for one project. */
const bodyOf = (bundle: TasklogBundle): string => JSON.stringify(bundle);

interface Run {
  io: Io;
  deps: JootoImportDeps;
  source: JootoSource;
  options: Options;
  boards: BoardSummary[];
  keys: string[];
  authors?: MappingOptions['authors'];
}

/** Reads one project and turns it into what is sent. Called again to send, so a large export is never held whole. */
async function prepare(run: Run, index: number): Promise<Prepared> {
  const { source, options } = run;
  const board = await source.readBoard(run.boards[index].key);
  const project = boardToImport(source.meta, board, {
    ...options.mapping,
    now: new Date(run.deps.now()),
    ...(run.authors ? { authors: run.authors } : {}),
  });
  const key = run.keys[index];
  project.project_key = key;
  project.bundle.project.project_key = key;
  if (options.targetName !== undefined) project.bundle.project.name = options.targetName;
  project.bundle.users = withMappedEmails(project.bundle.users, options.userMap);
  const sorted = sortAttachments(project, source, options);
  // `en-CA` writes a date as YYYY-MM-DD.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: options.timeZone }).format(new Date(run.deps.now()));
  project.bundle.wikis = [
    homeWiki(project, source.meta.source.kind, sorted.send.length, homeNotes(project, source, sorted.skipped), today),
  ];
  const body = bodyOf(project.bundle);
  return { project, key, ...sorted, body, bytes: Buffer.byteLength(body, 'utf8') };
}

/** The keys each chosen project asks for, decided before any is read in full. */
const askedKeys = (boards: readonly BoardSummary[], options: Options): string[] =>
  uniqueKeys(boards.map((board) => projectKeyFor(board.title, options.targetKey ?? options.mapping.projectKeys?.get(board.title))));

const formatBytes = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;

function describeCounts(counts: ImportCounts): string {
  return `課題 ${counts.issues}、コメント ${counts.comments}、チェックリスト ${counts.checklists}（アイテム ${counts.items}）、添付 ${counts.attachments} 個（${formatBytes(counts.attachmentBytes)}）`;
}

const REASONS: Readonly<Record<ClosedReason, string>> = { option: '指定', auto_status: '自動ステータス', name: 'リスト名', default: '' };

/** One project for the `--json` output and the summary lines. */
interface Summary {
  name: string;
  project_key: string;
  archived: boolean;
  issues: number;
  comments: number;
  checklists: number;
  items: number;
  bytes: number;
  rows: number;
  attachments: { send: number; skipped: { filename: string; issue: number; reason: SkipReason }[] };
  warnings: string[];
}

function summaryOf(prepared: Prepared): Summary {
  const { project } = prepared;
  return {
    name: project.name,
    project_key: prepared.key,
    archived: project.archived,
    issues: project.counts.issues,
    comments: project.counts.comments,
    checklists: project.counts.checklists,
    items: project.counts.items,
    bytes: prepared.bytes,
    rows: estimateRows(project.counts),
    attachments: {
      send: prepared.send.length,
      skipped: prepared.skipped.map(({ attachment, reason }) => ({ filename: attachment.filename, issue: attachment.key_id, reason })),
    },
    warnings: project.warnings,
  };
}

function projectLines(prepared: Prepared, label: string): string[] {
  const { project } = prepared;
  const lines = [
    '',
    `${label} ${project.name} → ${prepared.key}${project.archived ? '［アーカイブ済み］' : ''}`,
    '  リスト → 状態:',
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
      .map((line) => `    ${line}`),
    `  件数: ${describeCounts(project.counts)}`,
    `  JSON の大きさ: ${formatBytes(prepared.bytes)}${prepared.bytes > MAX_BODY_BYTES ? '（上限 48MB を超えるため送れません）' : ''}`,
  ];
  const { closed_status_in_open_list: closedInOpen, open_status_in_closed_list: openInClosed } = project.mismatches;
  if (closedInOpen + openInClosed > 0)
    lines.push(
      `  ステータスとリストの食い違い: 完了・中止なのに未完了のリスト ${closedInOpen} 件、未完了なのに完了扱いのリスト ${openInClosed} 件`
    );
  if (project.excluded_viewers.length > 0)
    lines.push(
      `  招待しない閲覧者: ${project.excluded_viewers.length} 人（${project.excluded_viewers.join('、')}）。含めるなら --include-viewers`
    );
  for (const reason of Object.keys(SKIP_TEXT) as SkipReason[]) {
    const files = prepared.skipped.filter((skip) => skip.reason === reason).map((skip) => skip.attachment.filename);
    if (files.length > 0) lines.push(`  ${SKIP_TEXT[reason]}: ${files.length} 個（${files.join('、')}）`);
  }
  return lines;
}

/** Where the run stops before it writes anything: a body over 48MB, or an attachment that would be lost. */
function blockers(prepared: readonly Prepared[], options: Options): string[] {
  const problems: string[] = [];
  const oversized = prepared.filter((p) => p.bytes > MAX_BODY_BYTES).map((p) => p.project.name);
  if (oversized.length > 0)
    problems.push(
      `次のプロジェクトの JSON が上限（48MB）を超えるため送れません: ${oversized.join('、')}。--no-comments を指定するか、-p で残りのプロジェクトだけを選んでください`
    );
  const lost = prepared.flatMap((p) => p.skipped.filter((skip) => isLost(skip.reason)).map(() => p.project.name));
  if (lost.length > 0 && !options.allowPartial)
    problems.push(
      `移せない添付ファイルが ${lost.length} 個あります（${[...new Set(lost)].join('、')}）。添付を除いて取り込むには --allow-partial を指定してください`
    );
  return problems;
}

/** The space export for several projects, one project per line, or the project's bundle on its own. */
function* serialize(bodies: readonly string[], kind: JSourceKind): Iterable<string> {
  if (bodies.length === 1) {
    yield JSON.stringify(JSON.parse(bodies[0]), null, 2);
    return;
  }
  yield `{"format":"tasklog-space-export-v1","source":${JSON.stringify(`jooto:${kind}`)},"projects":[`;
  for (let i = 0; i < bodies.length; i++) yield `${bodies[i]}${i + 1 < bodies.length ? ',' : ''}`;
  yield ']}';
}

async function listProjects(source: JootoSource, io: Io, json: boolean): Promise<number> {
  const projects = source.boards.map((board) => ({ name: board.title, archived: board.archived }));
  if (json) io.out(JSON.stringify({ projects }, null, 2));
  else io.out(renderTable(projects, ['name', 'archived']));
  return 0;
}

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

/** `--inspect`: the outline of an export for a report, without its values and without the network. */
async function inspect(parsed: Parsed, io: Io, deps: JootoImportDeps): Promise<number> {
  const others = [...parsed.flags.keys()].filter((name) => name !== 'inspect' && name !== 'json');
  if (others.length > 0) throw new UsageError('--inspect には --json 以外のオプションを同時に指定できません');
  if (parsed.positionals.length !== 1) throw new UsageError('点検する ZIP か展開したフォルダを 1 つ指定してください');
  requireInputs(parsed.positionals);
  const report = await inspectExport(parsed.positionals[0], deps.loadSqlite);
  if (flagOn(parsed, 'json')) io.out(JSON.stringify(report, null, 2));
  else inspectLines(report).forEach((line) => io.out(line));
  return 0;
}

async function runImport(parsed: Parsed, io: Io, deps: JootoImportDeps): Promise<number> {
  if (flagOn(parsed, 'list-projects')) {
    const others = [...parsed.flags.keys()].filter((name) => !['list-projects', 'json', 'timezone'].includes(name));
    if (others.length > 0) throw new UsageError('--list-projects には --json 以外の移行オプションを同時に指定できません');
    if (parsed.positionals.length === 0) throw new UsageError('一覧を表示する ZIP か CSV を指定してください');
  }
  const options = flagOn(parsed, 'list-projects') ? undefined : readOptions(parsed);
  if (options?.out !== undefined && options.out !== '-') checkWritable(options.out);
  if (options && (options.mode === 'push' || options.mode === 'file+push'))
    throw new UsageError('直接の取り込みはまだ使えません。-o で JSON に書き出してください');

  const source = await openSource(parsed.positionals, options?.timeZone ?? DEFAULT_TIMEZONE, deps);
  try {
    if (!options) return await listProjects(source, io, flagOn(parsed, 'json'));
    const boards = selectBoards(source, options);
    const run: Run = { io, deps, source, options, boards, keys: askedKeys(boards, options) };

    // Only the file needs every body at once; the others drop the issues and read the project again to send it.
    const prepared: Prepared[] = [];
    for (const [index] of boards.entries()) {
      const one = await prepare(run, index);
      if (options.mode !== 'file') {
        one.body = '';
        one.project.bundle.issues = [];
      }
      prepared.push(one);
    }

    const warnings = [
      ...source.meta.warnings,
      ...prepared.flatMap((p) => p.project.warnings.map((warning) => `${p.project.name}: ${warning}`)),
    ];
    const unused = Object.keys(options.userMap).filter(
      (key) => !prepared.some((p) => p.project.bundle.users.some((user) => userMapKey(user, options.userMap) === key))
    );
    warnings.push(...unused.map((key) => `--user-map の「${key}」に当たる Jooto のユーザーがいません`));
    const notes = [...source.notes];
    const linksInMap = Object.values(options.userMap).some((value) => typeof value !== 'string');
    if (options.mode === 'file' && linksInMap)
      notes.push('--user-map のユーザー ID と null は、-o で書き出した JSON には入りません（画面から取り込むときに選んでください）');
    const total = prepared.reduce((sum, p) => addCounts(sum, p.project.counts), emptyCounts());
    const rows = estimateRows(total);
    const freeNote = freePlanNote(rows);
    if (freeNote) notes.push(freeNote);
    const summaries = prepared.map(summaryOf);
    const partial = prepared.some((p) => p.skipped.some((skip) => isLost(skip.reason)));

    if (options.mode === 'file') {
      const bodies = prepared.map((p) => p.body);
      if (options.out === '-') {
        for (const chunk of serialize(bodies, source.meta.source.kind)) {
          if (io.writeLine) await io.writeLine(chunk);
          else io.out(chunk);
        }
        for (const warning of warnings) io.err(`警告: ${warning}`);
        return 0;
      }
      writeAtomicChunks(options.out!, serialize(bodies, source.meta.source.kind));
    }

    const report = {
      ok: true,
      partial,
      mode: options.mode,
      out: options.out ?? null,
      source: source.label,
      exported: summaries,
      imported: null,
      warnings,
      notes,
    };
    if (options.json) {
      io.out(JSON.stringify(report, null, 2));
      return 0;
    }
    if (options.mode === 'dry-run') {
      io.out(`確認しました（書き込みなし / ${source.label}、時刻帯 ${options.timeZone}）`);
      prepared.forEach((p, i) => projectLines(p, `[${i + 1}/${prepared.length}]`).forEach((line) => io.out(line)));
      const problems = blockers(prepared, options);
      const lines = [
        ...(problems.length > 0 ? ['', '直接取り込むと、次の理由で何も送らずに止まります:', ...problems.map((p) => `  - ${p}`)] : []),
        '',
        `合計: ${describeCounts(total)}`,
        `書き込み行数の見積もり: 約 ${rows.toLocaleString('en-US')} 行`,
      ];
      lines.forEach((line) => io.out(line));
    } else {
      io.out(`保存しました: ${options.out}（${prepared.length} プロジェクト / 課題 ${total.issues} 件 / コメント ${total.comments} 件）`);
    }
    for (const note of notes) io.err(`補足: ${note}`);
    for (const warning of warnings) io.err(`警告: ${warning}`);
    return 0;
  } finally {
    await source.close();
  }
}

/** Runs `tasklog import jooto`. Returns 0 on success, or throws UsageError/ApiError/ConnectionError. */
export async function importJooto(argv: readonly string[], io: Io, deps: JootoImportDeps = defaultDeps): Promise<number> {
  const parsed = parseArgs(argv, FLAGS, { strict: true });
  if (flagOn(parsed, 'help')) {
    io.out(HELP);
    return 0;
  }
  try {
    if (flagOn(parsed, 'inspect')) return await inspect(parsed, io, deps);
    return await runImport(parsed, io, deps);
  } catch (err) {
    if (err instanceof ExportError || err instanceof ZipError || err instanceof MappingError) {
      io.err(`エラー: ${err.message}`);
      return 1;
    }
    throw err;
  }
}
