import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../../spec/client.ts';
import type { Transport } from '../../spec/client.ts';
import type { TasklogBundle, UserLinkChoices } from '../../importers/bundle.ts';
import { looksLikeZip } from '../../importers/jooto/detect.ts';
import { addCounts, emptyCounts, estimateRows, freePlanNote } from '../../importers/jooto/estimate.ts';
import type { ImportCounts } from '../../importers/jooto/estimate.ts';
import { DEFAULT_TIMEZONE, isTimeZone } from '../../importers/jooto/model.ts';
import type { JSourceKind } from '../../importers/jooto/model.ts';
import { MappingError, boardToImport, homeWiki, projectKeyFor } from '../../importers/jooto/to-bundle.ts';
import type { AttachmentToSend, ClosedReason, MappingOptions, ProjectImport } from '../../importers/jooto/to-bundle.ts';
import { flagOn, flagValue, parseArgs } from './args.ts';
import type { FlagSpec, Parsed } from './args.ts';
import { requireConnection, resolveSettings } from './config.ts';
import { writeAtomicChunks } from './import-backlog.ts';
import type { Connection, Io } from './io.ts';
import { inspectExport } from './jooto/inspect.ts';
import type { InspectReport } from './jooto/inspect.ts';
import { decideProject, sendProject, usersIn, whoImports, withImportId } from './jooto/push.ts';
import type { ImportResult, ProjectAction } from './jooto/push.ts';
import { ImportRecord } from './jooto/record.ts';
import { sendAttachments } from './jooto/upload.ts';
import type { AttachmentsSent } from './jooto/upload.ts';
import { openCsv } from './jooto/source.ts';
import type { JootoSource } from './jooto/source.ts';
import { ExportError, openExportSource, sqliteLoader } from './jooto/sqlite-source.ts';
import type { LoadSqlite } from './jooto/sqlite-source.ts';
import { decideUsers, decisionRows, linksFor, mappedIdsOutside, readUserMap, userMapKey, withMappedEmails } from './jooto/users.ts';
import type { Importer, UserDecision, UserMap } from './jooto/users.ts';
import { ZipError, folderFilesRead } from './jooto/zip.ts';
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
  '      --inspect                 ZIP: 構成を表示する（DB の値は出さない。ファイル名と README は出す。通信しない）',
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
  '      --resend                  前回の送信の結果が分からないプロジェクトを、確かめた上でもう一度送る',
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
  'resend',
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
  /** Smaller limits than the server's, so a test can reach them with small files. */
  limits?: { body: number; attachment: number };
}

const defaultDeps: JootoImportDeps = { loadSqlite: sqliteLoader(), now: () => Date.now() };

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
  /** Send again a project whose last send got no answer and whose project cannot be found. */
  resend: boolean;
  limits: { body: number; attachment: number };
}

const all = (parsed: Parsed, name: string): string[] => (parsed.flags.get(name) ?? []).map(String);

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

/** Where a path leads with its folder resolved, so a file not made yet is found by the place it would be made in. */
function placeOf(file: string): string {
  const resolved = path.resolve(file);
  const folder = path.dirname(resolved);
  return statSync(folder, { throwIfNoEntry: false }) ? path.join(realpathSync(folder), path.basename(resolved)) : resolved;
}

/**
 * Stops before anything is written when the output is a file the run reads, by any path that leads to it: an input
 * file, the user map, or the `export.sqlite` with the WAL and journal beside it, README or an attachment file of an
 * unpacked export. A file there now is matched by what it is, so a hard link to it is too; the WAL and journal, which
 * SQLite may make while the run reads, are matched by their place even when they are not there yet.
 */
async function checkNotInput(out: string, inputs: readonly string[]): Promise<void> {
  const target = statSync(out, { throwIfNoEntry: false });
  const place = target ? realpathSync(out) : placeOf(out);
  for (const input of inputs) {
    for (const file of isDirectory(input) ? await folderFilesRead(input) : [input]) {
      const read = statSync(file, { throwIfNoEntry: false });
      const same =
        read && target ? (read.dev === target.dev && read.ino === target.ino) || realpathSync(file) === place : placeOf(file) === place;
      if (same) throw new UsageError(`出力先が入力のファイルと同じです: ${out}（${file}）。別のファイル名を指定してください`);
    }
  }
}

/** A key of digits only is read by Tasklog as a project id in a URL, so the project could not be found again by its key. */
const DIGITS_ONLY = /^\d+$/;

function readOptions(parsed: Parsed, deps: JootoImportDeps): Options {
  const on = (name: string) => flagOn(parsed, name);
  const [allProjects, includeArchived, allowPartial, dryRun, push, json, resend] = [
    'all-projects',
    'include-archived',
    'allow-partial',
    'dry-run',
    'push',
    'json',
    'resend',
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
    if (DIGITS_ONLY.test(key)) throw new UsageError(`プロジェクトキーを数字だけにはできません（英字か _ を含めてください）: ${key}`);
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
    [
      targetKey !== undefined && DIGITS_ONLY.test(targetKey),
      '--target-key を数字だけにはできません（英字か _ を含めてください。例: PROJ_2026）',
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
    resend,
    limits: deps.limits ?? { body: MAX_BODY_BYTES, attachment: MAX_ATTACHMENT_BYTES },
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
  const shared = options.projects.filter((name) => titles.filter((title) => title === name).length > 1);
  if (shared.length > 0)
    throw new UsageError(
      `同じ名前のプロジェクトが複数あるため、-p では 1 つに決められません: ${shared.join('、')}。全部を取り込むなら --all-projects、1 つだけなら Jooto で名前を変えてからエクスポートし直してください`
    );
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
  /** What the server is told about the people, when there is a server. */
  links: UserLinkChoices | undefined;
  /** Made for this send of the project; the Home page sent ends with it (`withImportId`). */
  importId: string;
  /** The size of the JSON the import API is sent, or of the bundle written with `-o` alone. */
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
        : attachment.size !== null && attachment.size > options.limits.attachment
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

/** Non-empty file lists grouped in the display order of `SKIP_TEXT`. */
function skippedByReason(
  skipped: Prepared['skipped'],
  filter: (reason: SkipReason) => boolean = () => true
): { reason: SkipReason; files: string[] }[] {
  const out: { reason: SkipReason; files: string[] }[] = [];
  for (const reason of Object.keys(SKIP_TEXT) as SkipReason[]) {
    if (!filter(reason)) continue;
    const files = skipped.filter((skip) => skip.reason === reason).map((skip) => skip.attachment.filename);
    if (files.length > 0) out.push({ reason, files });
  }
  return out;
}

/** What the Home page lists as not moved: what the input lacks, the viewers left out, and each attachment not sent. */
function homeNotes(project: ProjectImport, source: JootoSource, skipped: Prepared['skipped']): string[] {
  const notes = [...source.notes];
  if (project.excluded_viewers.length > 0) notes.push(`閲覧者 ${project.excluded_viewers.length} 人は招待していない`);
  for (const { reason, files } of skippedByReason(skipped)) notes.push(`${SKIP_TEXT[reason]} ${files.length} 個: ${files.join('、')}`);
  return notes;
}

/** The people as the server will link them, known once the CLI has asked the server. */
interface People {
  importer: Importer;
  decisions: Map<string, UserDecision>;
  linked: Set<string>;
}

interface Run {
  io: Io;
  deps: JootoImportDeps;
  source: JootoSource;
  options: Options;
  boards: BoardSummary[];
  keys: string[];
  people?: People;
}

/** Exact UTF-8 byte length of the JSON body sent for one bundle, measured per issue so a large bundle is never stringified whole. */
function bundleByteLength(bundle: TasklogBundle, links: UserLinkChoices | undefined): number {
  const envelope = links ? { ...bundle, issues: [], user_links: links } : { ...bundle, issues: [] };
  let bytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
  if (bundle.issues.length > 0) {
    bytes += bundle.issues.length - 1;
    for (const issue of bundle.issues) bytes += Buffer.byteLength(JSON.stringify(issue), 'utf8');
  }
  return bytes;
}

/** Reads one project and turns it into what is sent. Multi-project pushes call it again per project so only one is held at a time. */
async function prepare(run: Run, index: number, measureBytes = true): Promise<Prepared> {
  const { source, options, people } = run;
  const board = await source.readBoard(run.boards[index].key);
  const project = boardToImport(source.meta, board, {
    ...options.mapping,
    now: new Date(run.deps.now()),
    ...(people ? { authors: { isAdmin: people.importer.isAdmin, linked: people.linked } } : {}),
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
  const links = people ? linksFor(project.bundle.users, people.decisions) : undefined;
  const importId = randomUUID();
  const sent = options.mode === 'file' ? project.bundle : withImportId(project.bundle, importId);
  return { project, key, ...sorted, links, importId, bytes: measureBytes ? bundleByteLength(sent, links) : 0 };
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

function projectLines(prepared: Prepared, label: string, options: Options): string[] {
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
    `  JSON の大きさ: ${formatBytes(prepared.bytes)}${prepared.bytes > options.limits.body ? '（上限 48MB を超えるため送れません）' : ''}`,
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
  for (const { reason, files } of skippedByReason(prepared.skipped))
    lines.push(`  ${SKIP_TEXT[reason]}: ${files.length} 個（${files.join('、')}）`);
  return lines;
}

/** Where the run stops before it writes anything: a body over 48MB, or an attachment that would be lost. */
function blockers(prepared: readonly Prepared[], options: Options): string[] {
  const problems: string[] = [];
  const oversized = prepared.filter((p) => p.bytes > options.limits.body).map((p) => p.project.name);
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

/** Issues grouped per yielded chunk when writing a single pretty-printed bundle. */
const ISSUE_SERIALIZE_BATCH = 64;

/** Yields a single bundle formatted identically to `JSON.stringify(bundle, null, 2)` without allocating one whole string. */
function* serializePrettyBundle(bundle: TasklogBundle): Iterable<string> {
  const entries = Object.entries(bundle).filter(([, value]) => value !== undefined);
  yield '{';
  for (let i = 0; i < entries.length; i++) {
    const [key, value] = entries[i];
    const comma = i + 1 < entries.length ? ',' : '';
    if (key === 'issues' && Array.isArray(value) && value.length > 0) {
      yield '  "issues": [';
      const batch: string[] = [];
      for (let j = 0; j < value.length; j++) {
        const suffix = j + 1 < value.length ? ',' : '';
        batch.push(`    ${JSON.stringify(value[j], null, 2).replaceAll('\n', '\n    ')}${suffix}`);
        if (batch.length >= ISSUE_SERIALIZE_BATCH) {
          yield batch.join('\n');
          batch.length = 0;
        }
      }
      if (batch.length > 0) yield batch.join('\n');
      yield `  ]${comma}`;
      continue;
    }
    yield `  ${JSON.stringify(key)}: ${JSON.stringify(value, null, 2).replaceAll('\n', '\n  ')}${comma}`;
  }
  yield '}';
}

/** The space export for several projects, one project per line, or the project's bundle on its own. */
function* serialize(bundles: readonly TasklogBundle[], kind: JSourceKind): Iterable<string> {
  if (bundles.length === 1) {
    yield* serializePrettyBundle(bundles[0]);
    return;
  }
  yield `{"format":"tasklog-space-export-v1","source":${JSON.stringify(`jooto:${kind}`)},"projects":[`;
  for (let i = 0; i < bundles.length; i++) yield `${JSON.stringify(bundles[i])}${i + 1 < bundles.length ? ',' : ''}`;
  yield ']}';
}

async function listProjects(source: JootoSource, io: Io, json: boolean): Promise<number> {
  const projects = source.boards.map((board) => ({ name: board.title, archived: board.archived }));
  if (json) io.out(JSON.stringify({ projects }, null, 2));
  else io.out(renderTable(projects, ['name', 'archived']));
  return 0;
}

/** What `--inspect` shows as it is, said at the end of its output and wherever it is asked for. */
export const VERBATIM_NOTE = [
  'データベースの値（タスクの内容・氏名・メールアドレスなど）は含めていません。',
  'ただし「入力」のファイル名、「最上位」のファイル名とフォルダ名、README の本文はそのまま表示しています。共有する前に、氏名やメールアドレスが含まれていないか確かめてください。',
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
  lines.push('', ...VERBATIM_NOTE);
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

/** The server a run talks to: needed to send, used for a dry run when one is set up, none for a file. */
function connectionFor(options: Options, env: Io['env']): Connection | undefined {
  if (options.mode === 'file') return undefined;
  if (options.mode === 'dry-run') {
    const { url, apiKey } = resolveSettings(env);
    return url && apiKey ? { url, apiKey } : undefined;
  }
  return requireConnection(env);
}

/** Every Jooto user of the input, named as the bundles name them. */
const sourceUsers = (source: JootoSource) =>
  source.meta.users.map((user) => ({ ref: user.key, name: user.display_name || user.name, email: user.email }));

const ACTION_TEXT = { new: '新しいプロジェクトとして作る', skip: '取り込み済み（飛ばす）', resume: '添付ファイルの続きから送る' } as const;

const actionText = (action: ProjectAction): string => (action.action === 'stop' ? `止まる: ${action.reason}` : ACTION_TEXT[action.action]);

function userLines(decisions: readonly UserDecision[], importer: Importer): string[] {
  const lines = [
    'ユーザーの結び付け:',
    ...renderTable(decisionRows(decisions), ['name', 'result', 'by'])
      .split('\n')
      .map((line) => `  ${line}`),
    '  結果は有効なユーザーで判定しています。招待中・停止中のアカウントに同じメールアドレスがあると、そのアカウントに結び付きます。',
  ];
  if (!importer.isAdmin)
    lines.push('  スペース管理者でないため、課題の登録者とコメントの投稿者はあなたになり、招待中のアカウントは作られません。');
  return lines;
}

function userSummary(decisions: readonly UserDecision[], importer: Importer): string[] {
  const count = (result: UserDecision['result']) => decisions.filter((d) => d.result === result).length;
  const unlinked = decisions.filter((d) => d.result === 'none').map((d) => d.name);
  const lines = [
    `ユーザーの結び付け: 既存のユーザー ${count('existing')} 人 / 招待 ${count('invite')} 人 / 結び付けなし ${count('none')} 人${count('unconfirmed') > 0 ? ` / 確かめられない ID ${count('unconfirmed')} 人` : ''}`,
  ];
  if (unlinked.length > 0) lines.push(`  結び付かない人: ${unlinked.join('、')}（--user-map で変えられます。確認は --dry-run）`);
  if (!importer.isAdmin)
    lines.push('  スペース管理者でないため、課題の登録者とコメントの投稿者はあなたになり、招待中のアカウントは作られません');
  return lines;
}

/** What one project of a push came to. */
interface ProjectOutcome {
  name: string;
  state: 'imported' | 'skipped' | 'resumed';
  project: { id: number; project_key: string };
  counts: ImportResult['counts'] | null;
  users: ImportResult['users'] | null;
  attachments: { sent: number; found: number };
  warnings: string[];
}

interface Push {
  run: Run;
  connection: Connection;
  transport: Transport;
  record: ImportRecord;
  prepared: Prepared[];
  keepBundles: boolean;
}

/** Sends one project, or only what is left of it, and keeps the record up to date at each step. */
async function pushProject(push: Push, index: number, action: Exclude<ProjectAction, { action: 'stop' }>): Promise<ProjectOutcome> {
  const { run, transport, record } = push;
  const { io } = run;
  const planned = push.prepared[index];
  const entry = ImportRecord.entryKey(planned.project.source_project_key, planned.key);
  const warnings: string[] = [];
  if (action.action === 'skip') {
    io.err(
      `${planned.project.name}: 取り込み済みのため飛ばしました（${action.project.project_key}。もう一度作るには --target-key で別のキーを指定してください）`
    );
    return {
      name: planned.project.name,
      state: 'skipped',
      project: action.project,
      counts: null,
      users: null,
      attachments: { sent: 0, found: 0 },
      warnings,
    };
  }

  const prepared = push.keepBundles ? planned : await prepare(run, index, false);
  let project = action.action === 'resume' ? action.project : undefined;
  let result: ImportResult | null = null;
  if (action.action === 'new') {
    const started = { status: 'sending' as const, import_id: prepared.importId, attachments: {} };
    record.set(entry, started);
    io.err(`Tasklog へ送信中: ${prepared.key}（${prepared.project.name}）...`);
    try {
      result = await sendProject(transport, withImportId(prepared.project.bundle, prepared.importId), prepared.links ?? {});
    } catch (err) {
      io.err(`送信の結果が分かりません: ${prepared.key}。同じコマンドをもう一度実行すると、Tasklog の状態を確かめてから続けます`);
      throw err;
    }
    project = { id: result.project.id, project_key: result.project.project_key };
    if (project.project_key !== prepared.key) {
      const warning = `プロジェクトキー ${prepared.key} は使われていたため、${project.project_key} として取り込みました`;
      io.err(`警告: ${warning}`);
      warnings.push(warning);
    }
    record.set(entry, { ...started, status: 'imported', project });
  } else if (action.confirmed) {
    io.err(`${action.project.project_key}: 前回の送信で作られていたプロジェクトを使います`);
    if (action.project.project_key !== prepared.key) {
      const warning = `プロジェクトキー ${prepared.key} は使われていたため、${action.project.project_key} として取り込みました`;
      io.err(`警告: ${warning}`);
      warnings.push(warning);
    }
    record.set(entry, { ...record.get(entry)!, status: 'imported', project: action.project });
  }
  // Free issue payloads before uploading attachments.
  prepared.project.bundle.issues = [];
  const target = project!;
  let sent: AttachmentsSent = { sent: 0, found: 0, tooLarge: [] };
  if (prepared.send.length > 0 && run.source.files) {
    try {
      sent = await sendAttachments(
        {
          io,
          connection: push.connection,
          transport,
          project: target,
          files: run.source.files,
          record,
          entry,
          maxBytes: run.options.limits.attachment,
        },
        prepared.send,
        (text) => io.err(`${target.project_key}: ${text}`)
      );
    } catch (err) {
      io.err(`${target.project_key}: 添付ファイルの送信が途中で止まりました。同じコマンドをもう一度実行すると、続きから送ります`);
      throw err;
    }
    if (sent.found > 0) io.err(`${target.project_key}: 前回送り終えていた添付ファイル ${sent.found} 件は送り直しませんでした`);
    for (const filename of sent.tooLarge) {
      const warning = `${filename} は読み込むと 25MB を超えていたため送りませんでした`;
      io.err(`警告: ${warning}`);
      warnings.push(warning);
    }
  }
  for (const { reason, files } of skippedByReason(prepared.skipped, isLost)) {
    const warning = `${target.project_key}: ${SKIP_TEXT[reason]} ${files.length} 個（${files.join('、')}）。Home の Wiki にも書きました`;
    io.err(`警告: ${warning}`);
    warnings.push(warning);
  }
  record.set(entry, { ...record.get(entry)!, status: 'done' });
  return {
    name: prepared.project.name,
    state: action.action === 'new' ? 'imported' : 'resumed',
    project: target,
    counts: result?.counts ?? null,
    users: result?.users ?? null,
    attachments: { sent: sent.sent, found: sent.found },
    warnings,
  };
}

function outcomeLine(outcome: ProjectOutcome): string | null {
  const { project, counts, users, attachments } = outcome;
  if (outcome.state === 'skipped') return null;
  const files = `添付 ${attachments.sent} 件${attachments.found > 0 ? `（送信済みだった ${attachments.found} 件を除く）` : ''}`;
  if (outcome.state === 'resumed') return `続きを送りました: ${project.project_key} (${outcome.name}) [${files}]`;
  return `取り込みました: ${project.project_key} (${outcome.name}) [課題 ${counts?.issues ?? 0}件 / コメント ${counts?.comments ?? 0}件 / 紐付け ${users?.linked ?? 0}名 / 招待 ${users?.invited ?? 0}名 / ${files}]`;
}

async function runImport(parsed: Parsed, io: Io, deps: JootoImportDeps): Promise<number> {
  if (flagOn(parsed, 'list-projects')) {
    const others = [...parsed.flags.keys()].filter((name) => !['list-projects', 'json', 'timezone'].includes(name));
    if (others.length > 0) throw new UsageError('--list-projects には --json 以外の移行オプションを同時に指定できません');
    if (parsed.positionals.length === 0) throw new UsageError('一覧を表示する ZIP か CSV を指定してください');
  }
  const options = flagOn(parsed, 'list-projects') ? undefined : readOptions(parsed, deps);
  if (options?.out !== undefined && options.out !== '-') {
    checkWritable(options.out);
    const userMap = flagValue(parsed, 'user-map');
    await checkNotInput(options.out, userMap === undefined ? parsed.positionals : [...parsed.positionals, userMap]);
  }
  const connection = options ? connectionFor(options, io.env) : undefined;
  const transport = connection ? io.connect(connection, { sameOriginOnly: true }) : undefined;
  const importer = transport ? await whoImports(transport) : undefined;

  const source = await openSource(parsed.positionals, options?.timeZone ?? DEFAULT_TIMEZONE, deps);
  let record: ImportRecord | undefined;
  try {
    if (!options) return await listProjects(source, io, flagOn(parsed, 'json'));
    const boards = selectBoards(source, options);
    const run: Run = { io, deps, source, options, boards, keys: askedKeys(boards, options) };
    const allSourceUsers = sourceUsers(source);
    let decisions: UserDecision[] = [];
    const mapWarnings: string[] = [];
    if (transport && importer) {
      const active = await usersIn(transport, 'active');
      const activeIds = new Set(active.map((user) => user.id));
      const outside = mappedIdsOutside(options.userMap, activeIds);
      // A user map id that is not active may be an invited, pending or suspended account, which only an administrator can list.
      let known: Set<number> | null = activeIds;
      if (outside.length > 0 && importer.isAdmin) {
        known = new Set(activeIds);
        for (const status of ['invited', 'pending', 'suspended'] as const)
          for (const user of await usersIn(transport, status)) known.add(user.id);
      } else if (outside.length > 0) known = null;
      for (const [key, id] of known ? mappedIdsOutside(options.userMap, known) : outside)
        mapWarnings.push(
          known
            ? `--user-map の「${key}」のユーザー ID ${id} は Tasklog にいないため、結び付けません（元の名前を本文に残します）`
            : `--user-map の「${key}」のユーザー ID ${id} は Tasklog の有効なユーザーにいません。スペース管理者でないため招待中などのアカウントか確かめられず、ID のまま送ります（元の名前は本文に残します）`
        );
      decisions = decideUsers(allSourceUsers, options.userMap, importer, active, known);
      run.people = {
        importer,
        decisions: new Map(decisions.map((decision) => [decision.ref, decision])),
        linked: new Set(
          decisions.filter((decision) => decision.result === 'existing' || decision.result === 'invite').map((decision) => decision.ref)
        ),
      };
    }

    // Hold bundles only for file output or a single-project push; multi-project pushes re-read one project at a time.
    const keepBundles = options.mode === 'file' || options.mode === 'file+push' || (options.mode === 'push' && boards.length === 1);
    const measureBytes = options.mode !== 'file' || options.json;
    const prepared: Prepared[] = [];
    for (const [index] of boards.entries()) {
      const one = await prepare(run, index, measureBytes);
      if (!keepBundles) one.project.bundle.issues = [];
      prepared.push(one);
    }

    const kind = source.meta.source.kind;
    const warnings = [
      ...source.meta.warnings,
      ...prepared.flatMap((p) => p.project.warnings.map((warning) => `${p.project.name}: ${warning}`)),
    ];
    const unused = Object.keys(options.userMap).filter((key) => !allSourceUsers.some((user) => userMapKey(user, options.userMap) === key));
    warnings.push(...unused.map((key) => `--user-map の「${key}」に当たる Jooto のユーザーがいません`), ...mapWarnings);
    const notes = [...source.notes];
    if (options.mode === 'file' && Object.values(options.userMap).some((value) => typeof value !== 'string'))
      notes.push('--user-map のユーザー ID と null は、-o で書き出した JSON には入りません（画面から取り込むときに選んでください）');
    if (options.mode === 'dry-run' && !transport)
      notes.push('接続設定が無いため、ユーザーの結び付けとプロジェクトキーの空きは確かめていません');
    const total = prepared.reduce((sum, p) => addCounts(sum, p.project.counts), emptyCounts());
    const rows = estimateRows(total);
    const freeNote = freePlanNote(rows);
    if (freeNote) notes.push(freeNote);

    if (options.mode === 'file' || options.mode === 'file+push') {
      const bundles = prepared.map((p) => p.project.bundle);
      if (options.out === '-') {
        for (const chunk of serialize(bundles, kind)) {
          if (io.writeLine) await io.writeLine(chunk);
          else io.out(chunk);
        }
        for (const warning of warnings) io.err(`警告: ${warning}`);
        return 0;
      }
      writeAtomicChunks(options.out!, serialize(bundles, kind));
      if (options.mode === 'file') {
        for (const p of prepared) p.project.bundle.issues = [];
      }
    }

    // GET requests only: what each project needs, from the record of earlier runs and from the server.
    const sends = options.mode === 'push' || options.mode === 'file+push';
    record =
      transport && connection
        ? ImportRecord.open(
            io.env,
            new URL(connection.url).origin,
            { kind: `jooto:${kind}`, fingerprint: source.meta.source.fingerprint },
            { lock: sends }
          )
        : undefined;
    const actions: (ProjectAction | null)[] = [];
    for (const p of prepared)
      actions.push(
        transport && importer && record
          ? await decideProject(transport, record, ImportRecord.entryKey(p.project.source_project_key, p.key), p.key, options.resend)
          : null
      );
    const pending = prepared.filter((_, i) => actions[i]?.action !== 'skip');
    const problems = [...blockers(pending, options), ...actions.flatMap((a) => (a?.action === 'stop' ? [a.reason] : []))];

    const shown = (p: Prepared) => {
      const refs = new Set(p.project.bundle.users.map((user) => user.ref));
      return decisions.filter((decision) => refs.has(decision.ref));
    };
    const allShownDecisions = () => [...new Map(prepared.flatMap(shown).map((d) => [d.ref, d])).values()];
    const report = (ok: boolean, imported: ProjectOutcome[] | null) => ({
      ok,
      partial: prepared.some((p) => p.skipped.some((skip) => isLost(skip.reason))),
      mode: options.mode,
      out: options.out ?? null,
      source: source.label,
      exported: prepared.map((p, i) => ({
        ...summaryOf(p),
        ...(actions[i] ? { action: actions[i] } : {}),
        ...(transport ? { users: shown(p).map(({ link: _link, ...decision }) => decision) } : {}),
      })),
      imported: imported ? { projects: imported } : null,
      warnings,
      notes: problems.length > 0 ? [...notes, ...problems] : notes,
    });

    let imported: ProjectOutcome[] | null = null;
    if ((options.mode === 'push' || options.mode === 'file+push') && transport && importer && record) {
      if (problems.length > 0) {
        if (options.json) io.out(JSON.stringify(report(false, null), null, 2));
        throw new UsageError(['何も送らずに止めました:', ...problems.map((problem) => `  - ${problem}`)].join('\n'));
      }
      for (const warning of warnings) io.err(`警告: ${warning}`);
      userSummary(allShownDecisions(), importer).forEach((line) => io.err(line));
      const push: Push = { run, connection: connection!, transport, record, prepared, keepBundles };
      imported = [];
      for (const [index, action] of actions.entries())
        imported.push(await pushProject(push, index, action as Exclude<ProjectAction, { action: 'stop' }>));
    }

    if (options.json) {
      io.out(JSON.stringify(report(true, imported), null, 2));
      return 0;
    }
    if (options.mode === 'dry-run') {
      io.out(`確認しました（書き込みなし / ${source.label}、時刻帯 ${options.timeZone}）`);
      prepared.forEach((p, i) => {
        projectLines(p, `[${i + 1}/${prepared.length}]`, options).forEach((line) => io.out(line));
        const action = actions[i];
        if (action) io.out(`  Tasklog: ${actionText(action)}`);
      });
      const lines = [
        ...(importer ? ['', ...userLines(allShownDecisions(), importer)] : []),
        ...(problems.length > 0 ? ['', '直接取り込むと、次の理由で何も送らずに止まります:', ...problems.map((p) => `  - ${p}`)] : []),
        '',
        `合計: ${describeCounts(total)}`,
        `書き込み行数の見積もり: 約 ${rows.toLocaleString('en-US')} 行`,
      ];
      lines.forEach((line) => io.out(line));
    }
    if (options.out !== undefined)
      io.out(`保存しました: ${options.out}（${prepared.length} プロジェクト / 課題 ${total.issues} 件 / コメント ${total.comments} 件）`);
    for (const outcome of imported ?? []) {
      const line = outcomeLine(outcome);
      if (line) io.out(line);
    }
    for (const note of notes) io.err(`補足: ${note}`);
    if (!imported) for (const warning of warnings) io.err(`警告: ${warning}`);
    return 0;
  } finally {
    record?.release();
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
