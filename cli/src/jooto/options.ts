import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { UsageError } from '../../../spec/client.ts';
import { DEFAULT_TIMEZONE, isTimeZone } from '../../../importers/jooto/model.ts';
import { flagOn, flagValue } from '../args.ts';
import type { FlagSpec, Parsed } from '../args.ts';
import { requireConnection, resolveSettings } from '../config.ts';
import type { Connection, Io } from '../io.ts';
import { readUserMap } from './users.ts';
import { isSqlitePath, unpackedFilesRead } from './zip.ts';

export const HELP = [
  'Jooto のエクスポートまたは公開 API から、ポータブル JSON の保存または Tasklog への取り込みを行います。',
  '',
  '使い方: tasklog import jooto <入力...> [オプション]',
  '        tasklog import jooto --api (--list-projects | -p <名前> | --all-projects) [オプション]',
  '',
  '入力:',
  '  旧エクスポート CSV を 1 つ、または新エクスポート CSV（タスクの CSV と、あればコメントの CSV）。',
  '  組織情報の ZIP、展開したフォルダ、または export.sqlite（実験的対応。実際の DB は未検証）。',
  '  SQLite の読み取りには Node.js 22.13 以降が必要です。未対応のテーブル構成では取り込みを中止します。',
  '  --api は環境変数 JOOTO_API_KEY で Jooto 公開 API v1 を読み取ります（一覧・事前確認・保存も通信します）。',
  '  API の移行先キーは既定で JT_<プロジェクト ID> です。CSV の担当者を割り当てるには --user-map を指定してください。',
  '',
  '  -p, --project <名前>          組織情報または API から取り込むプロジェクト（繰り返し可）',
  '      --all-projects            組織情報または API の全プロジェクト（--include-archived でアーカイブ済みも含む）',
  '      --list-projects           プロジェクトの一覧だけ表示する（Tasklog への通信なし）',
  '      --inspect                 ZIP・フォルダ・SQLite の構成を表示する（ファイル名と README を含む。通信なし）',
  '      --target-key <キー>       移行先キーを変える（単一プロジェクト時のみ）',
  '      --target-name <名前>      移行先名を変える（単一プロジェクト時のみ）',
  '      --project-key "<名前>=<キー>"  複数プロジェクト時の移行先キー（繰り返し可）',
  '      --[no-]comments           コメントを含める（既定: 含める）',
  '      --[no-]attachments        組織情報または API の添付ファイルを送る（既定: 送る）',
  '      --include-viewers         閲覧者もゲストとして含める',
  '      --allow-partial           移せない添付があっても直接の取り込みを続ける',
  '      --timezone <IANA 名>      時刻つきの日付を読む時刻帯（既定: Asia/Tokyo）',
  '      --closed-list "<名前>/<リスト>"  完了扱いにするリスト（繰り返し可）',
  '      --open-list "<名前>/<リスト>"    未完了扱いにするリスト（繰り返し可）',
  '      --user-map <JSON ファイル>  ユーザーの対応表。キーは Jooto のメールアドレスか name:<表示名>、',
  '                                値は Tasklog のメールアドレス、ユーザー ID、または null',
  '  -o, --out <ファイル>          JSON を保存する（- で標準出力。--push で Tasklog にも送信）',
  '      --dry-run                 取り込まずに件数と警告を確認する（接続設定があればユーザーとキーも照会）',
  '      --resend                  プロジェクトや添付が未作成で処理中でもないと確認した場合に再送する',
  '      --json / -h, --help       JSON 出力 / ヘルプ表示',
  '',
  '同じ端末で同じ入力と移行先を指定すると、取り込み済みのプロジェクトは飛ばし、添付は続きから送ります。',
  '添付ファイルは 1 つ 25MB まで、1 プロジェクトの JSON は 48MB までです。',
  '',
  '例:',
  '  tasklog import jooto tasks.csv --target-key SITE --dry-run',
  '  tasklog import jooto tasks.csv -o site.json',
  '  tasklog import jooto tasks.csv comments.csv --target-key SITE',
  '  tasklog import jooto jooto_export.zip --inspect',
  '  tasklog import jooto export.sqlite -p "サイト改修" --dry-run',
  '  tasklog import jooto --api --list-projects',
  '  tasklog import jooto --api -p "サイト改修" --target-key SITE --dry-run',
].join('\n');

const BOOL_FLAGS = new Set([
  'api',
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
export const FLAGS: readonly FlagSpec[] = [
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

/** The largest JSON body one project is sent in (the server takes 50MB), and the largest file the upload API takes. */
const LIMITS = { body: 48 * 1024 * 1024, attachment: 25 * 1024 * 1024 };

export type Options = ReturnType<typeof readOptions>;

const all = (parsed: Parsed, name: string): string[] => (parsed.flags.get(name) ?? []).map(String);

export const isDirectory = (file: string): boolean => statSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false;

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
 * Stops before anything is written when `-o` cannot be written, or is a file the run reads, by any path that leads to
 * it: an input file, the user map, or the `export.sqlite` with the WAL and journal beside it, README or an attachment
 * file of an unpacked export. A file there now is matched by what it is, so a hard link to it is too; the WAL and
 * journal, which SQLite may make while the run reads, are matched by their place even when they are not there yet.
 * That place is compared without regard to case, as a file system that ignores case makes `EXPORT.SQLITE-WAL` the WAL.
 */
export async function checkOut(out: string, parsed: Parsed): Promise<void> {
  checkWritable(out);
  const userMap = flagValue(parsed, 'user-map');
  const target = statSync(out, { throwIfNoEntry: false });
  const place = target ? realpathSync(out) : placeOf(out);
  for (const input of userMap === undefined ? parsed.positionals : [...parsed.positionals, userMap]) {
    const folder = isDirectory(input);
    for (const file of folder || isSqlitePath(input) ? await unpackedFilesRead(input, folder) : [input]) {
      const read = statSync(file, { throwIfNoEntry: false });
      const same =
        read && target
          ? (read.dev === target.dev && read.ino === target.ino) || realpathSync(file) === place
          : placeOf(file).toLowerCase() === place.toLowerCase();
      if (same) throw new UsageError(`出力先が入力のファイルと同じです: ${out}（${file}）。別のファイル名を指定してください`);
    }
  }
}

/** A key of digits only is read by Tasklog as a project id in a URL, so the project could not be found again by its key. */
const DIGITS_ONLY = /^\d+$/;

/** The `--project-key` pairs, as the key for each project name. */
function readProjectKeys(pairs: readonly string[]): Map<string, string> {
  const keys = new Map<string, string>();
  for (const pair of pairs) {
    const at = pair.lastIndexOf('=');
    const key = pair.slice(at + 1).trim();
    for (const [bad, message] of [
      [at <= 0 || at === pair.length - 1, `--project-key は "<プロジェクト名>=<キー>" の形で指定してください: ${pair}`],
      [!/^[A-Za-z0-9_]{2,20}$/.test(key), `プロジェクトキーは英数字と _ の 2〜20 文字にしてください: ${key}`],
      [DIGITS_ONLY.test(key), `プロジェクトキーを数字だけにはできません（英字か _ を含めてください）: ${key}`],
    ] as const)
      if (bad) throw new UsageError(message);
    keys.set(pair.slice(0, at).trim(), key);
  }
  return keys;
}

/** Stops at the first value that cannot be used or option that cannot go with another, in this order. */
function checkValues(parsed: Parsed, o: Omit<Options, 'userMap' | 'limits'>): void {
  const [dryRun, push] = ['dry-run', 'push'].map((name) => flagOn(parsed, name));
  const badList = [...all(parsed, 'closed-list'), ...all(parsed, 'open-list')].find((list) => !list.includes('/'));
  for (const [bad, message] of [
    [badList !== undefined, `--closed-list と --open-list は "<プロジェクト名>/<リスト名>" の形で指定してください: ${badList}`],
    [o.api && o.inputs.length > 0, '--api とファイルは同時に指定できません'],
    [!o.api && o.inputs.length === 0, '取り込む CSV、ZIP、SQLite、展開したフォルダ、または --api を指定してください'],
    [dryRun && (o.out !== undefined || push), '--dry-run は --out / --push と同時に指定できません'],
    [
      parsed.flags.has('push') && !push && o.out === undefined && !dryRun,
      '--no-push（または --push=false）を指定する場合は --out または --dry-run を指定してください',
    ],
    [o.out === '-' && (push || o.json), '--out -（標準出力）と --push / --json は同時に指定できません'],
    [o.includeArchived && !o.allProjects, '--include-archived は --all-projects と一緒に指定してください'],
    [o.allProjects && o.projects.length > 0, '-p と --all-projects は同時に指定できません'],
    [
      o.targetKey !== undefined && !/^[A-Z0-9_]{2,20}$/.test(o.targetKey),
      '--target-key は 2〜20 文字の英大文字・数字・アンダースコア（例: PROJ_NEW）で指定してください',
    ],
    [
      o.targetKey !== undefined && DIGITS_ONLY.test(o.targetKey),
      '--target-key を数字だけにはできません（英字か _ を含めてください。例: PROJ_2026）',
    ],
    [o.targetName === '', '--target-name に空の名前は指定できません'],
    [
      (o.allProjects || o.projects.length > 1) && (o.targetKey !== undefined || o.targetName !== undefined),
      '--target-key / --target-name は単一プロジェクト時のみ指定できます（複数のときは --project-key）',
    ],
    [o.targetKey !== undefined && o.mapping.projectKeys.size > 0, '--target-key と --project-key は同時に指定できません'],
    [!isTimeZone(o.timeZone), `--timezone の時刻帯が分かりません: ${o.timeZone}（例: Asia/Tokyo、UTC）`],
  ] as const)
    if (bad) throw new UsageError(message);
}

export function readOptions(parsed: Parsed, limits = LIMITS) {
  const on = (name: string) => flagOn(parsed, name);
  const out = flagValue(parsed, 'out');
  const values = {
    inputs: parsed.positionals,
    api: on('api'),
    projects: [...new Set(all(parsed, 'project').map((name) => name.trim()))].filter(Boolean),
    allProjects: on('all-projects'),
    includeArchived: on('include-archived'),
    targetKey: flagValue(parsed, 'target-key')?.trim().toUpperCase(),
    targetName: flagValue(parsed, 'target-name')?.trim(),
    timeZone: flagValue(parsed, 'timezone') ?? DEFAULT_TIMEZONE,
    mapping: {
      closedLists: all(parsed, 'closed-list'),
      openLists: all(parsed, 'open-list'),
      projectKeys: readProjectKeys(all(parsed, 'project-key')),
      includeViewers: on('include-viewers'),
      withoutComments: parsed.flags.has('comments') && !on('comments'),
    },
    attachments: !parsed.flags.has('attachments') || on('attachments'),
    allowPartial: on('allow-partial'),
    out,
    mode: on('dry-run') ? 'dry-run' : out === undefined ? 'push' : on('push') ? 'file+push' : 'file',
    json: on('json'),
    /** Send again a project whose last send got no answer and whose project cannot be found. */
    resend: on('resend'),
  } as const;
  checkValues(parsed, values);
  return { ...values, userMap: readUserMap(flagValue(parsed, 'user-map')), limits };
}

/** The server a run talks to: needed to send, used for a dry run when one is set up, none for a file. */
export function connectionFor(options: Options, env: Io['env']): Connection | undefined {
  if (options.mode === 'file') return undefined;
  if (options.mode === 'dry-run') {
    const { url, apiKey } = resolveSettings(env);
    return url && apiKey ? { url, apiKey } : undefined;
  }
  return requireConnection(env);
}
