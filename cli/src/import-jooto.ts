import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { UsageError } from '../../spec/client.ts';
import type { Transport } from '../../spec/client.ts';
import type { TasklogBundle } from '../../importers/bundle.ts';
import { looksLikeZip } from '../../importers/jooto/detect.ts';
import { addCounts, emptyCounts, estimateRows, freePlanNote } from '../../importers/jooto/estimate.ts';
import type { ImportCounts } from '../../importers/jooto/estimate.ts';
import { DEFAULT_TIMEZONE } from '../../importers/jooto/model.ts';
import type { JSourceKind } from '../../importers/jooto/model.ts';
import { MappingError, boardToImport, homeWiki, projectKeyFor } from '../../importers/jooto/to-bundle.ts';
import type { AttachmentToSend, ProjectImport } from '../../importers/jooto/to-bundle.ts';
import { flagOn, parseArgs } from './args.ts';
import type { Parsed } from './args.ts';
import { isHttpsOrLocal } from './http.ts';
import { writeAtomicChunks } from './import-output.ts';
import type { Connection, Io } from './io.ts';
import { jootoApi } from './jooto/api-client.ts';
import type { JootoFetch } from './jooto/api-client.ts';
import { openApiSource } from './jooto/api-source.ts';
import { inspectExport } from './jooto/inspect.ts';
import { FLAGS, HELP, checkOut, connectionFor, isDirectory, readOptions } from './jooto/options.ts';
import type { Options } from './jooto/options.ts';
import { decideProject, usersIn, whoImports, withImportId } from './jooto/push.ts';
import type { ProjectAction } from './jooto/push.ts';
import { pushProject } from './jooto/push-run.ts';
import type { Go, ProjectOutcome } from './jooto/push-run.ts';
import { ImportRecord } from './jooto/record.ts';
import { SKIP_TEXT, inspectLines, isLost, jsonReport, printResult, shownDecisions, skippedByReason, userSummary } from './jooto/report.ts';
import type { SkipReason } from './jooto/report.ts';
import { openCsv } from './jooto/source.ts';
import type { JootoSource } from './jooto/source.ts';
import { ExportError, openExportSource, sqliteLoader } from './jooto/sqlite-source.ts';
import type { LoadSqlite } from './jooto/sqlite-source.ts';
import { decideUsers, linksFor, mappedIdsOutside, userMapKey, withMappedEmails } from './jooto/users.ts';
import type { Importer, LinkFields, TasklogUser, UserDecision, UserMap } from './jooto/users.ts';
import { ZipError, isSqlitePath } from './jooto/zip.ts';
import { renderTable } from './output.ts';
import { NodeBuffer } from './node-buffer.ts';

/** What the command reaches besides the terminal and the server, so that a test can stand in for it. */
export interface JootoImportDeps {
  loadSqlite: LoadSqlite;
  jootoFetch?: JootoFetch;
  now: () => number;
  /** Smaller limits than the server's, so a test can reach them with small files. */
  limits?: { body: number; attachment: number };
}

const defaultDeps: JootoImportDeps = { loadSqlite: sqliteLoader(), now: () => Date.now() };

/** Whether a file starts like a ZIP archive, whatever its name. */
function startsLikeZip(file: string): boolean {
  const head = new Uint8Array(4);
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch (err) {
    throw new UsageError(`ファイルを読み込めません: ${file}（${err instanceof Error ? err.message : String(err)}）`);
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
  inputs.length === 1 && (isDirectory(inputs[0]) || isSqlitePath(inputs[0]) || /\.zip$/i.test(inputs[0]) || startsLikeZip(inputs[0]));

function openSource(inputs: readonly string[], timeZone: string, deps: JootoImportDeps): Promise<JootoSource> {
  if (isExportInput(inputs)) return openExportSource(inputs[0], { timeZone, loadSqlite: deps.loadSqlite });
  if (inputs.some(isDirectory))
    throw new UsageError('フォルダを指定できるのは、組織情報のエクスポートを展開したものを 1 つだけ指定するときです');
  return openCsv(inputs, { timeZone, name: undefined });
}

type BoardSummary = JootoSource['boards'][number];

/** The projects the options pick: those named, all of them, or the only one there is. */
function selectBoards(source: JootoSource, options: Options): BoardSummary[] {
  const single = source.meta.source.kind === 'old_csv' || source.meta.source.kind === 'new_csv';
  if (single && (options.projects.length > 0 || options.allProjects))
    throw new UsageError('-p と --all-projects は組織情報のエクスポートと --api で指定できます（CSV は 1 プロジェクトです）');
  const titles = source.boards.map((board) => board.title);
  const missing = options.projects.filter((name) => !titles.includes(name));
  if (missing.length > 0)
    throw new UsageError(`-p のプロジェクトがありません: ${missing.join('、')}（一覧は --list-projects で確認できます）`);
  const shared = options.projects.filter((name) => titles.filter((title) => title === name).length > 1);
  if (shared.length > 0)
    throw new UsageError(
      `同じ名前のプロジェクトが複数あるため、-p では 1 つに決められません: ${shared.join('、')}。全部を取り込むなら --all-projects、1 つだけなら Jooto で名前を変えてから再度取得してください`
    );
  if (options.projects.length > 0) return source.boards.filter((board) => options.projects.includes(board.title));
  if (options.allProjects) {
    const picked = source.boards.filter((board) => options.includeArchived || !board.archived);
    if (picked.length === 0) throw new UsageError('対象のプロジェクトがありません（--include-archived でアーカイブ済みも対象にできます）');
    return picked;
  }
  if (source.boards.length === 1 && !options.api) return source.boards;
  throw new UsageError(
    `この入力にはプロジェクトが ${source.boards.length} 個あります。-p <名前> か --all-projects で選んでください（一覧は --list-projects）`
  );
}

/**
 * The keys asked for, with `_2`, `_3` added where two projects of the run ask for the same one. The key is cut to make
 * room for the number, so the key asked for is the one the server makes, which keeps 20 characters at most.
 */
function uniqueKeys(keys: readonly string[]): string[] {
  const used = new Set<string>();
  return keys.map((key) => {
    let unique = key;
    for (let n = 2; used.has(unique); n++) unique = `${key.slice(0, 20 - `_${n}`.length)}_${n}`;
    used.add(unique);
    return unique;
  });
}

/** One project as it goes: the bundle to send, the attachments to send after it, and what it leaves behind. */
export interface Prepared {
  project: ProjectImport;
  /** The project key asked for, after the run's own duplicates were renamed. */
  key: string;
  send: AttachmentToSend[];
  skipped: { attachment: AttachmentToSend; reason: SkipReason }[];
  /** What the server is told about the people, when there is a server. */
  links: LinkFields | undefined;
  /** A fresh UUID for a direct import request. */
  importId: string;
  /** The size of the JSON the import API is sent, or of the bundle written with `-o` alone. */
  bytes: number;
}

/** Which attachments go and which do not. Only a file too large or not in the export is something lost. */
function sortAttachments(project: ProjectImport, source: JootoSource, options: Options): Pick<Prepared, 'send' | 'skipped'> {
  const send: AttachmentToSend[] = [];
  const skipped: Prepared['skipped'] = [];
  const pushing = options.mode === 'push' || options.mode === 'file+push' || options.mode === 'dry-run';
  for (const attachment of project.attachments) {
    const reason: SkipReason | null = !options.attachments
      ? 'not_asked'
      : attachment.locator === null || source.files === null
        ? 'missing'
        : attachment.size !== null && attachment.size > options.limits.attachment
          ? 'too_large'
          : !pushing
            ? 'not_in_file'
            : null;
    if (reason === null) send.push(attachment);
    else skipped.push({ attachment, reason });
  }
  return { send, skipped };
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

/** The server a run talks to, and the person importing. */
interface Server {
  connection: Connection;
  transport: Transport;
  importer: Awaited<ReturnType<typeof whoImports>>;
}

interface Run {
  io: Io;
  deps: JootoImportDeps;
  source: JootoSource;
  options: Options;
  boards: BoardSummary[];
  keys: string[];
  server?: Server;
  people?: People;
}

/** What a run knows before it writes or sends: each project, the people shown, and what it warns and notes. */
export interface Plan extends Run {
  prepared: Prepared[];
  decisions: UserDecision[];
  warnings: string[];
  notes: string[];
  total: ImportCounts;
  /** Whether every project keeps its issues; a push of several projects reads each again as it sends it. */
  keepBundles: boolean;
}

/** Exact UTF-8 byte length of the JSON body sent for one bundle, measured per issue so a large bundle is never stringified whole. */
function bundleByteLength(bundle: TasklogBundle, links: LinkFields | undefined): number {
  const envelope = { ...bundle, issues: [], ...links };
  let bytes = NodeBuffer.byteLength(JSON.stringify(envelope), 'utf8');
  if (bundle.issues.length > 0) {
    bytes += bundle.issues.length - 1;
    for (const issue of bundle.issues) bytes += NodeBuffer.byteLength(JSON.stringify(issue), 'utf8');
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
function askedKeys(boards: readonly BoardSummary[], options: Options): string[] {
  const keys = boards.map(({ key, title }) => {
    const given = options.targetKey ?? options.mapping.projectKeys.get(title);
    // API board keys are b<id>. The title and the order of boards can change between retries.
    return options.api && given === undefined ? `JT_${key.slice(1)}` : projectKeyFor(title, given);
  });
  if (!options.api) return uniqueKeys(keys);
  const titles = new Set(boards.map((board) => board.title));
  for (const title of options.mapping.projectKeys.keys()) {
    if (!titles.has(title))
      throw new UsageError(`--project-key の「${title}」が対象にありません。--list-projects で名前を確認してください`);
  }
  if (new Set(keys).size !== keys.length) throw new UsageError('移行先キーが重複しています。--project-key で異なるキーを指定してください');
  return keys;
}

/** Every Jooto user of the input, named as the bundles name them. */
const sourceUsers = (source: JootoSource) =>
  source.meta.users.map((user) => ({ ref: user.key, name: user.display_name || user.name, email: user.email }));

/** How the server will link each Jooto user, with a warning for each user map id it will not link. */
async function linkPeople(
  { transport, importer }: Server,
  userMap: UserMap,
  users: ReturnType<typeof sourceUsers>
): Promise<{ people: People; decisions: UserDecision[]; warnings: string[] }> {
  const active = await usersIn(transport, 'active');
  const activeIds = new Set(active.map((user) => user.id));
  const outside = mappedIdsOutside(userMap, activeIds);
  // Only administrators can check an email or ID against non-active accounts.
  const emails = new Set(active.map((user) => user.email.trim().toLowerCase()));
  const missingEmail = users.some((user) => {
    const key = userMapKey(user, userMap);
    const value = key === undefined ? user.email : userMap[key];
    return typeof value === 'string' && value.trim() !== '' && !emails.has(value.trim().toLowerCase());
  });
  const inactive: TasklogUser[] = [];
  if (importer.isAdmin && (outside.length > 0 || missingEmail))
    for (const status of ['invited', 'pending', 'suspended'] as const) inactive.push(...(await usersIn(transport, status)));
  const known = importer.isAdmin ? new Set([...activeIds, ...inactive.map((user) => user.id)]) : null;
  const warnings = (known ? mappedIdsOutside(userMap, known) : outside).map(([key, id]) =>
    known
      ? `--user-map の「${key}」のユーザー ID ${id} は Tasklog にいないため、結び付けません（元の名前を本文に残します）`
      : `--user-map の「${key}」のユーザー ID ${id} は Tasklog の有効なユーザーにいません。スペース管理者でないため招待中などのアカウントか確かめられず、ID のまま送ります（元の名前は本文に残します）`
  );
  const decisions = decideUsers(users, userMap, importer, active, known, inactive);
  const linked = new Set(decisions.filter((d) => d.result === 'existing' || d.result === 'invite').map((d) => d.ref));
  return { people: { importer, decisions: new Map(decisions.map((d) => [d.ref, d])), linked }, decisions, warnings };
}

const includesGuest = (p: Prepared) => p.project.bundle.users.some((user) => user.project_role === 'guest');

/** Reads every project chosen and turns it into what is written or sent, with what the run warns and notes. */
async function planImport(run: Run): Promise<Plan> {
  const { source, options, server } = run;
  const users = sourceUsers(source);
  const linked = server ? await linkPeople(server, options.userMap, users) : { people: undefined, decisions: [], warnings: [] };
  const planned: Run = { ...run, people: linked.people };
  const keepBundles = options.mode === 'file' || options.mode === 'file+push' || (options.mode === 'push' && run.boards.length === 1);
  const prepared: Prepared[] = [];
  for (const [index] of run.boards.entries()) {
    const one = await prepare(planned, index, options.mode !== 'file' || options.json);
    if (!keepBundles) one.project.bundle.issues = [];
    prepared.push(one);
  }
  const unused = Object.keys(options.userMap).filter((key) => !users.some((user) => userMapKey(user, options.userMap) === key));
  const warnings = [
    ...source.meta.warnings,
    ...prepared.flatMap((p) => p.project.warnings.map((warning) => `${p.project.name}: ${warning}`)),
    ...unused.map((key) => `--user-map の「${key}」に当たる Jooto のユーザーがいません`),
    ...linked.warnings,
  ];
  if (options.out !== undefined && prepared.some(includesGuest))
    warnings.push('プロジェクトゲストを含む JSON です。ゲスト権限の保持に対応した Tasklog に取り込んでください');
  const notes = [...source.notes];
  if (options.mode === 'file' && Object.values(options.userMap).some((value) => typeof value !== 'string'))
    notes.push('--user-map のユーザー ID と null は、-o で書き出した JSON には入りません（画面から取り込むときに選んでください）');
  if (options.mode === 'dry-run' && !server) notes.push('接続設定が無いため、ユーザーの結び付けとプロジェクトキーの空きは確かめていません');
  const total = prepared.reduce((sum, p) => addCounts(sum, p.project.counts), emptyCounts());
  const freeNote = freePlanNote(estimateRows(total));
  if (freeNote) notes.push(freeNote);
  return { ...planned, prepared, decisions: linked.decisions, warnings, notes, total, keepBundles };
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
  const entries: [string, unknown][] = Object.entries(bundle).filter(([, value]) => value !== undefined);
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

/** Writes the JSON with `-o`, and says whether it went to standard output, which ends the run. */
async function writeOut({ io, options, prepared, source, warnings }: Plan): Promise<boolean> {
  if (options.mode !== 'file' && options.mode !== 'file+push') return false;
  const chunks = serialize(
    prepared.map((p) => p.project.bundle),
    source.meta.source.kind
  );
  if (options.out === '-') {
    for (const chunk of chunks) {
      if (io.writeLine) await io.writeLine(chunk);
      else io.out(chunk);
    }
    for (const warning of warnings) io.err(`警告: ${warning}`);
    return true;
  }
  writeAtomicChunks(options.out!, chunks);
  if (options.mode === 'file') for (const p of prepared) p.project.bundle.issues = [];
  return false;
}

/** What each project needs, from the record of earlier runs and from the server by GET requests only, and why the run would stop. */
async function decide(plan: Plan, record: ImportRecord | undefined) {
  const { server, options } = plan;
  const actions: (ProjectAction | null)[] = [];
  for (const p of plan.prepared) {
    const entry = ImportRecord.entryKey(p.project.source_project_key, p.key);
    actions.push(server && record ? await decideProject(server.transport, record, entry, p.key, options.resend, p.send) : null);
  }
  const pending = plan.prepared.filter((_, i) => actions[i]?.action !== 'skip');
  const problems = [...blockers(pending, options), ...actions.flatMap((a) => (a?.action === 'stop' ? [a.reason] : []))];
  if (server && !server.importer.supportsProjectGuest && pending.some(includesGuest))
    problems.push('接続先の Tasklog がプロジェクトゲスト権限の保持に対応していません。サーバーを更新してください');
  return { actions, problems };
}

const isGo = (action: ProjectAction | null): action is Go => action !== null && action.action !== 'stop';

/** Sends each project in turn, or nothing when one cannot go. */
async function sendAll(
  plan: Plan,
  { connection, transport, importer }: Server,
  record: ImportRecord,
  { actions, problems }: Awaited<ReturnType<typeof decide>>
): Promise<ProjectOutcome[] | null> {
  const { io, options } = plan;
  if (problems.length > 0 || !actions.every(isGo)) return null;
  for (const warning of plan.warnings) io.err(`警告: ${warning}`);
  userSummary(shownDecisions(plan), importer).forEach((line) => io.err(line));
  const push = { io, connection, transport, record, files: plan.source.files, maxBytes: options.limits.attachment, resend: options.resend };
  const imported: ProjectOutcome[] = [];
  for (const [index, action] of actions.entries()) {
    const planned = plan.prepared[index];
    if (!plan.keepBundles && action.action !== 'skip') {
      const prepared = await prepare(plan, index, false);
      prepared.bytes = planned.bytes;
      plan.prepared[index] = prepared;
    }
    imported.push(await pushProject(push, plan.prepared[index], action));
  }
  return imported;
}

/** `--list-projects`: the input projects, without contacting Tasklog. */
async function listProjects(parsed: Parsed, io: Io, deps: JootoImportDeps): Promise<number> {
  const others = [...parsed.flags.keys()].filter((name) => !['list-projects', 'json', 'timezone', 'api'].includes(name));
  if (others.length > 0) throw new UsageError('--list-projects には --api、--json、--timezone だけを同時に指定できます');
  const api = flagOn(parsed, 'api');
  if (api && parsed.positionals.length > 0) throw new UsageError('--api とファイルは同時に指定できません');
  if (!api && parsed.positionals.length === 0) throw new UsageError('一覧を表示する CSV、ZIP、SQLite または --api を指定してください');
  requireInputs(parsed.positionals);
  const source = api
    ? await openApiSource(jootoApi(io, deps.jootoFetch, deps.now), { timeZone: DEFAULT_TIMEZONE, comments: false, attachments: false })
    : await openSource(parsed.positionals, DEFAULT_TIMEZONE, deps);
  let projects;
  try {
    projects = source.boards.map((board) => ({ name: board.title, archived: board.archived }));
  } finally {
    await source.close();
  }
  io.out(flagOn(parsed, 'json') ? JSON.stringify({ projects }, null, 2) : renderTable(projects, ['name', 'archived']));
  return 0;
}

/** `--inspect`: the outline of an export for a report, without its values and without the network. */
async function inspect(parsed: Parsed, io: Io, deps: JootoImportDeps): Promise<number> {
  const others = [...parsed.flags.keys()].filter((name) => name !== 'inspect' && name !== 'json');
  if (others.length > 0) throw new UsageError('--inspect には --json 以外のオプションを同時に指定できません');
  if (parsed.positionals.length !== 1) throw new UsageError('点検する ZIP、展開したフォルダ、SQLite のいずれか 1 つを指定してください');
  requireInputs(parsed.positionals);
  const report = await inspectExport(parsed.positionals[0], deps.loadSqlite);
  if (flagOn(parsed, 'json')) io.out(JSON.stringify(report, null, 2));
  else inspectLines(report).forEach((line) => io.out(line));
  return 0;
}

/** The server the run talks to with the person importing, or none. A guest is stopped here before anything is read. */
async function connect(options: Options, io: Io): Promise<Server | undefined> {
  const connection = connectionFor(options, io.env);
  if (!connection) return undefined;
  if (!URL.canParse(connection.url) || !isHttpsOrLocal(new URL(connection.url)))
    throw new UsageError('Tasklog の接続先 URL には https://（または localhost）を指定してください');
  const transport = io.connect(connection, { sameOriginOnly: true });
  return { connection, transport, importer: await whoImports(transport) };
}

async function runImport(parsed: Parsed, io: Io, deps: JootoImportDeps): Promise<number> {
  const options = readOptions(parsed, deps.limits);
  requireInputs(options.inputs);
  if (options.out !== undefined && options.out !== '-') await checkOut(options.out, parsed);
  const server = await connect(options, io);
  const source = options.api
    ? await openApiSource(jootoApi(io, deps.jootoFetch, deps.now), {
        timeZone: options.timeZone,
        comments: !options.mapping.withoutComments,
        attachments: options.attachments,
        trackProgress: server !== undefined,
      })
    : await openSource(options.inputs, options.timeZone, deps);
  const sends = options.mode === 'push' || options.mode === 'file+push';
  let record: ImportRecord | undefined;
  let plan: Plan;
  let decided: Awaited<ReturnType<typeof decide>>;
  let imported: ProjectOutcome[] | null;
  try {
    const boards = selectBoards(source, options);
    const keys = askedKeys(boards, options);
    await source.loadSelected?.(boards.map((board) => board.key));
    plan = await planImport({ io, deps, source, options, boards, keys, server });
    if (options.mode === 'file+push') await writeOut(plan);
    const { kind, fingerprint } = source.meta.source;
    record =
      server && ImportRecord.open(io.env, new URL(server.connection.url).origin, { kind: `jooto:${kind}`, fingerprint }, { lock: sends });
    decided = await decide(plan, record);
    imported = server && record && sends ? await sendAll(plan, server, record, decided) : null;
  } finally {
    try {
      record?.release();
    } finally {
      await source.close();
    }
  }
  // A downstream reader can close stdout at any time. Release the extracted database before writing.
  if (sends && imported === null) {
    const { actions, problems } = decided;
    if (options.json) io.out(JSON.stringify(jsonReport(plan, actions, problems, false, null), null, 2));
    throw new UsageError(['何も送らずに止めました:', ...problems.map((problem) => `  - ${problem}`)].join('\n'));
  }
  if (options.mode === 'file' && (await writeOut(plan))) return 0;
  printResult(plan, decided.actions, decided.problems, imported);
  return 0;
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
    if (flagOn(parsed, 'list-projects')) return await listProjects(parsed, io, deps);
    return await runImport(parsed, io, deps);
  } catch (err) {
    if (err instanceof ExportError || err instanceof ZipError || err instanceof MappingError) {
      io.err(`エラー: ${err.message}`);
      return 1;
    }
    throw err;
  }
}
