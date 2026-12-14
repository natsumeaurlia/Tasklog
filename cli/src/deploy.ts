import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { UsageError } from '../../spec/client.ts';
import { VERSION } from '../../spec/version.ts';
import { flagOn, flagValue, parseArgs } from './args.ts';
import { existingDiagramRoom } from '../../spec/diagrams/room-binding.ts';
import { configPath } from './config.ts';
import type { Io, Ran } from './io.ts';
import { tables as TABLES } from './update-queries.ts';
import { UPDATE_HELP, UPDATER_TAG, requireAdmin, updateCommand, setupUpdates, updaterAvailable, withMaintenance } from './update.ts';

const HELP = [
  'この CLI に同梱した Tasklog を、自分の Cloudflare アカウントにデプロイします。同じコマンドで新しい版に更新できます。',
  '',
  '使い方:',
  '  tasklog deploy [--name <Worker 名>] [--yes] [--updates]',
  '',
  'オプション:',
  '  --name <Worker 名>   デプロイ先の Worker（省略時は tasklog）',
  '  --updates            本体の配備後にワンクリック更新を設定する',
  '                       専用トークンが未指定で配備用 API トークンに発行権限があれば自動作成する',
  '  -y, --yes            確認せずに実行する',
  '',
  'Node.js 22 以降が必要です。Cloudflare へのログインは wrangler のものを使います。',
  '先に npx wrangler login を実行するか、環境変数 CLOUDFLARE_API_TOKEN を設定してください。',
  '使えるアカウントが複数あるときは、どちらの方法でも環境変数 CLOUDFLARE_ACCOUNT_ID で指定してください。',
  '実行したフォルダーの .env は読みません。上の 2 つの値はシェルの環境変数で設定してください。',
  '',
  '- Worker がなければ、Worker と D1・R2 を新しく作ります。',
  '  初回は URL と管理者登録用の SETUP_TOKEN を並べて表示します。--yes や CI ではトークンの保存先を表示します。',
  '  環境変数 SETUP_TOKEN があればその値を初回だけ使用し、表示・保存しません。',
  '- Worker があれば、いま使っている D1 と R2 のまま、マイグレーションを適用してから更新します。',
  '  workers.dev・カスタムドメイン・ルートと cron の設定は変えません。',
  '- 最初のデプロイがマイグレーションの前で止まっていた場合は、同じ D1 と R2 でやり直し、workers.dev と cron も設定し直します。',
  '',
  '例:',
  '  npx tasklog-cli@latest deploy',
].join('\n');

/** The wrangler release this command was checked against. */
const WRANGLER = 'wrangler@4.142.0';
const NO_SUCH_WORKER = '[code: 10007]';
/** Bindings a deploy leaves as they are: secrets stay with the Worker, and `keep_vars` keeps the variables. */
const KEPT_TYPES = ['secret_text', 'plain_text', 'json'];
/**
 * The type Cloudflare reports for each kind of binding the build has. A kind the build gains must be added here: until
 * then its type is not known, and an update stops at a Worker that has a binding of that name.
 */
const BINDING_TYPES: Record<string, string | undefined> = {
  ai: 'ai',
  assets: 'assets',
  d1_databases: 'd1',
  r2_buckets: 'r2_bucket',
  version_metadata: 'version_metadata',
};
/** Marks the version a first deploy uploads. An empty database alone does not tell a Tasklog install from another app. */
const TAG = 'tasklog-cli';
/** Tables every release has made. No other app is likely to have all three. */
const SCHEMA = ['issues', 'space_settings', 'wiki_revisions'];
/** Where wrangler and Void record the migrations they applied. Without it, either would run every migration again. */
const RECORD = 'd1_migrations';
const MIGRATE = ['d1', 'migrations', 'apply', 'DB', '--remote'];
/** wrangler names the bucket it creates `<name>-storage`, and R2 takes 63 characters. */
const LONGEST_NEW_NAME = 55;
const BY_CLONE =
  'Tasklog リポジトリの作業コピーの void.config.ts にこの Worker 名・使っている D1・R2・残したいバインディングを設定し、README の「Cloudflare Workers へのデプロイ」を見て bun run deploy で更新してください';

class Stop extends Error {}

/**
 * `resume` finishes a first deploy that stopped after its upload. Only the first deploy gives the Worker its address
 * and its schedule, so it runs again: an update would leave them unset.
 */
type Plan = 'install' | 'resume' | 'update';
type Shipped = Record<string, unknown> & { main: string };

interface Binding {
  name: string;
  type: string;
  database_id?: unknown;
  bucket_name?: unknown;
  jurisdiction?: string | null;
  text?: string;
}

interface Live {
  versionId: string;
  tag: unknown;
  bindings: Binding[];
}

interface Resources {
  roomWorker?: string;
  databaseId: string;
  bucketName: string;
  jurisdiction: string | undefined;
}

interface Seen {
  versionId?: string;
  resources: Resources | null;
  plan: Plan;
}

interface Job {
  io: Io;
  name: string;
  server: string;
  shipped: Shipped;
  dir: string;
  config: string;
  report: string;
  supportsUpdates?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
/** A jurisdiction that is not text cannot be passed on, and the name of a bucket alone points at another bucket. */
const isBinding = (value: unknown): value is Binding =>
  isText(dig(value, 'name')) && isText(dig(value, 'type')) && typeof (dig(value, 'jurisdiction') ?? '') === 'string';
const isShipped = (value: unknown): value is Shipped => isRecord(value) && isText(value.main);

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function dig(value: unknown, ...keys: (string | number)[]): unknown {
  let found = value;
  for (const key of keys) {
    if (typeof found !== 'object' || found === null) return undefined;
    found = (found as Record<string | number, unknown>)[key];
  }
  return found;
}

/**
 * Left alone, wrangler takes its account from a config near the working directory, and its target from CLOUDFLARE_ENV
 * and WRANGLER_CI_OVERRIDE_NAME, set in the shell or in a `.env` there. Each would send a command to another Worker
 * than the one that was looked up, so every command gets its own config, its own folder and both variables.
 */
function wrangler(
  { io, name, dir, config, report }: Job,
  captured: boolean,
  args: readonly string[],
  secrets?: Record<string, string>
): Ran {
  const secretArgs = secrets ? ['--secrets-file', '/dev/stdin'] : [];
  return io.run(
    'npx',
    ['--yes', WRANGLER, ...args, ...secretArgs, '--config', config, '--cwd', dir],
    captured,
    {
      CLOUDFLARE_ENV: '',
      WRANGLER_CI_OVERRIDE_NAME: name,
      WRANGLER_OUTPUT_FILE_PATH: report,
    },
    secrets && JSON.stringify(secrets)
  );
}

const query = (job: Job, ...args: string[]): Ran => wrangler(job, true, args);

function jsonOf(ran: Ran): unknown {
  if (ran.status !== 0) throw new Stop(`${ran.stdout}${ran.stderr}`.trim() || 'wrangler が失敗しました');
  const json = parse(ran.stdout);
  if (json === undefined) throw new Stop(`wrangler の出力を読み取れませんでした: ${ran.stdout.slice(0, 200)}`);
  return json;
}

function step(
  job: Job,
  args: readonly string[],
  failed = '上の wrangler のエラーを確認して、もう一度実行してください',
  secrets?: Record<string, string>
): void {
  if (wrangler(job, false, args, secrets).status !== 0) throw new Stop(`デプロイを中止しました。${failed}`);
}

/** wrangler appends one JSON object per line. */
function reported({ report }: Job, type: string): unknown {
  const lines = existsSync(report) ? readFileSync(report, 'utf8').split('\n') : [];
  return lines.map(parse).findLast((entry) => dig(entry, 'type') === type);
}

function fetchLive(job: Job, strict = false): Live | null {
  const { name } = job;
  const status = query(job, 'deployments', 'status', '--name', name, '--json');
  if (status.status !== 0 && `${status.stdout}${status.stderr}`.includes(NO_SUCH_WORKER)) return null;

  const versions = dig(jsonOf(status), 'versions');
  // Versions that share the traffic can use different databases, so there would be no single one to keep.
  const versionId = Array.isArray(versions) && versions.length === 1 ? dig(versions, 0, 'version_id') : undefined;
  if (!isText(versionId) || (strict && dig(versions, 0, 'percentage') !== 100)) {
    throw new Stop(`Worker「${name}」の稼働中の版を 1 つに決められません。複数の版にトラフィックを分けているなら、1 つに戻してください`);
  }

  const version = jsonOf(query(job, 'versions', 'view', versionId, '--name', name, '--json'));
  const bindings = dig(version, 'resources', 'bindings');
  // Skipping a binding that cannot be read would hide a setting the update removes.
  if (!Array.isArray(bindings) || !bindings.every(isBinding)) throw new Stop(`Worker「${name}」の設定を読み取れませんでした`);
  return { versionId, tag: dig(version, 'annotations', 'workers/tag'), bindings };
}

/** JSON drops the undefined keys: without ids, wrangler creates the database and the bucket. */
function configFor({ name, server, shipped }: Job, resources: Resources | null): Record<string, unknown> {
  return {
    ...shipped,
    ...(resources?.roomWorker
      ? {
          durable_objects: { bindings: [{ name: 'DIAGRAM_ROOMS', class_name: 'DiagramRoom', script_name: resources.roomWorker }] },
        }
      : {}),
    name,
    // A build made beside Void's lock file names the account of whoever built it.
    account_id: undefined,
    main: path.join(server, 'ssr', shipped.main),
    assets: { ...(isRecord(shipped.assets) ? shipped.assets : {}), directory: path.join(server, 'client') },
    d1_databases: [{ binding: 'DB', migrations_dir: path.join(server, 'migrations'), database_id: resources?.databaseId }],
    r2_buckets: [{ binding: 'STORAGE', bucket_name: resources?.bucketName, jurisdiction: resources?.jurisdiction }],
    // Void's private __VOID_* bindings are filtered out of route handlers.
    version_metadata: { binding: 'TASKLOG_VERSION_METADATA' },
    keep_vars: true,
  };
}

/** Reads the kinds that name their binding under `binding`, as every kind in the build does. `send_email` uses `name`. */
function boundBy({ vars, ...kinds }: Record<string, unknown>): Map<string, string | undefined> {
  const bindings = Object.entries(kinds).flatMap(([kind, entries]) =>
    [entries]
      .flat()
      .map((entry) => dig(entry, 'binding'))
      .filter(isText)
      .map((name) => [name, BINDING_TYPES[kind]] as const)
  );
  const variables = Object.entries(isRecord(vars) ? vars : {}).map(
    ([name, value]) => [name, typeof value === 'string' ? 'plain_text' : 'json'] as const
  );
  return new Map([...bindings, ...variables]);
}

function resourcesOf({ name }: Job, { bindings }: Live): Resources {
  const database = bindings.find((binding) => binding.name === 'DB' && binding.type === 'd1');
  const storage = bindings.find((binding) => binding.name === 'STORAGE' && binding.type === 'r2_bucket');
  if (!isText(database?.database_id) || !isText(storage?.bucket_name)) {
    throw new Stop(
      `Worker「${name}」は Tasklog のものではないようです（D1 の DB と R2 の STORAGE がそろっていません）。--name で別の名前を指定してください`
    );
  }
  return {
    databaseId: database.database_id,
    bucketName: storage.bucket_name,
    jurisdiction: storage.jurisdiction || undefined,
    roomWorker: existingDiagramRoom(bindings, name)?.script_name,
  };
}

/** A name the deploy binds stays only as the same kind of thing: a secret of that name would be replaced. */
function refuseLostBindings(job: Job, { bindings }: Live, resources: Resources): void {
  const ours = boundBy(configFor(job, resources));
  if (resources.roomWorker) ours.set('DIAGRAM_ROOMS', 'durable_object_namespace');
  const stays = ({ name, type }: Binding) => (ours.has(name) ? ours.get(name) === type : KEPT_TYPES.includes(type));
  const voids = ({ name, type }: Binding) => name === '__VOID_VERSION_METADATA' && type === 'version_metadata';
  const lost = bindings.filter((binding) => !stays(binding) && !voids(binding)).map((binding) => binding.name);
  if (lost.length > 0) {
    throw new Stop(`Worker「${job.name}」を更新するとバインディング ${lost.join('、')} が外れるため中止しました。${BY_CLONE}`);
  }
}

function fetchPlan(job: Job, tag: unknown, { databaseId, bucketName, jurisdiction }: Resources): Plan {
  const { name } = job;
  const answer = dig(jsonOf(query(job, 'd1', 'execute', 'DB', '--remote', '--json', '--command', TABLES)), 0);
  const rows = dig(answer, 'success') === true ? dig(answer, 'results') : undefined;
  const names = Array.isArray(rows) ? rows.map((row) => dig(row, 'name')) : null;
  if (!names?.every(isText)) throw new Stop('データベースの状態を読み取れませんでした');
  // SQLite tells no two table names apart by their case.
  const tables = names.map((table) => table.toLowerCase());
  job.supportsUpdates = tables.includes('update_maintenance');
  if (SCHEMA.every((table) => tables.includes(table))) {
    if (tables.includes(RECORD)) return 'update';
    throw new Stop(
      `Worker「${name}」の D1 には Tasklog の表がありますが、${RECORD} がなく、進めると適用済みのマイグレーションをやり直して失敗するため中止しました。適用済みを ${RECORD} に記録して再実行するか、void.config.ts の migrations_table で別の表を使っている場合は、その作業コピーから bun run deploy で更新してください`
    );
  }
  // D1 and SQLite keep tables of their own, and migrating starts by making the record.
  if (!tables.every((table) => /^(_cf_|sqlite_|d1_migrations$)/.test(table))) {
    throw new Stop(
      `Worker「${name}」の D1 は Tasklog の表がそろっていません。別のアプリなら --name で別の名前を指定し、Tasklog なら、${BY_CLONE}`
    );
  }
  if (tag !== TAG) {
    throw new Stop(
      `Worker「${name}」は D1 が空で、このコマンドで作ったか確認できないため中止しました。初回デプロイが途中で止まったものなら、R2 が空で R2 と D1 をほかの Worker が使っていないことを確かめてから、Worker「${name}」、R2「${bucketName}」${jurisdiction ? `（jurisdiction: ${jurisdiction}）` : ''}、D1（ID: ${databaseId}）を削除して再実行してください。別のアプリなら --name で別の名前を指定してください`
    );
  }
  // Migrating comes after `wrangler deploy`, so a database with the record has its address and its schedule already.
  return tables.includes(RECORD) ? 'update' : 'resume';
}

function survey(job: Job, strict = false): Seen {
  const writeConfig = (resources: Resources | null) => writeFileSync(job.config, JSON.stringify(configFor(job, resources)));
  // Looking the Worker up needs a config too. Its database and bucket are known only afterwards.
  writeConfig(null);
  const live = fetchLive(job, strict);
  if (!live) {
    if (job.name.length > LONGEST_NEW_NAME) {
      throw new Stop(
        `Worker「${job.name}」の名前が長すぎます（新しく作るときは ${LONGEST_NEW_NAME} 文字まで）。--name で ${LONGEST_NEW_NAME} 文字以内の名前を指定してください`
      );
    }
    return { resources: null, plan: 'install' };
  }
  const resources = resourcesOf(job, live);
  refuseLostBindings(job, live, resources);
  if (strict) {
    const vars = job.shipped.vars;
    if (
      !isRecord(vars) ||
      Object.entries(vars).some(([name, value]) => typeof value !== 'string' || live.bindings.find((b) => b.name === name)?.text !== value)
    ) {
      throw new Stop('配布版と稼働中の環境変数が異なります');
    }
  }
  writeConfig(resources);
  return { versionId: live.versionId, resources, plan: fetchPlan(job, live.tag, resources) };
}

async function confirmed({ io, name }: Job, plan: Plan): Promise<boolean> {
  const what = {
    install: `Worker「${name}」と D1・R2 を新しく作り、Tasklog ${VERSION} をデプロイします`,
    resume: `Worker「${name}」は初回デプロイ途中です。Tasklog ${VERSION} のデプロイと workers.dev・cron の設定をやり直します`,
    update: `Worker「${name}」を Tasklog ${VERSION} に更新します`,
  }[plan];
  return /^y(es)?$/i.test((await io.ask(`${what}。実行しますか？ [y/N] `)).trim());
}

function prepareSetup(job: Job, interactive: boolean) {
  const { io, name } = job;
  const supplied = io.env.SETUP_TOKEN;
  const token = supplied || randomBytes(32).toString('base64url');
  const secrets = { SETUP_TOKEN: token };
  if (supplied) return { secrets };
  if (interactive && !io.env.CI) return { secrets, message: 'token : ' + token };
  const folder = path.join(path.dirname(configPath(io.env)), 'setup');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const saved = path.join(folder, name + '-' + crypto.randomUUID() + '.txt');
  writeFileSync(saved, token + '\n', { mode: 0o600, flag: 'wx' });
  return { secrets, message: 'token file : ' + saved };
}

function install(job: Job, plan: Plan, interactive: boolean): string {
  const { name } = job;
  // wrangler creates the database and the bucket before it uploads the Worker, and a rerun cannot create them twice.
  const leftovers = `上の wrangler のエラーを直してもう一度実行してください。再実行で D1「${name}-db」や R2「${name}-storage」が既にあると出た場合、今回の失敗で残った空のものなら削除して再実行し、以前から使っているものなら消さずに --name で別の名前を指定してください`;
  const setup = plan === 'install' ? prepareSetup(job, interactive) : undefined;
  try {
    step(job, ['deploy', '--tag', TAG], setup ? leftovers : undefined, setup?.secrets);
    // wrangler prints the address hundreds of lines above, before the migrations.
    const targets = [dig(reported(job, 'deploy'), 'targets')].flat();
    const url = targets.find((target): target is string => isText(target) && target.startsWith('https://'));
    const register = `すぐに${url ? ` ${url} ` : '上の URL '}を開いて、管理者を登録してください`;
    // A rerun that finds the tables is an update, which says nothing of the administrator.
    const unfinished = `Worker の公開は済みましたが、マイグレーションが終わっていません。上の wrangler のエラーを確認してもう一度実行してください。最初に登録した人が管理者になります。完了したら${register}`;
    step(job, MIGRATE, unfinished);
    const address = url ? 'url : ' + url : '上の URL を開いてください。';
    return [`Tasklog ${VERSION} をデプロイしました。初回の管理者を登録してください。`, '', address, setup?.message]
      .filter((line) => line !== undefined)
      .join('\n');
  } catch (err) {
    // An interrupted deploy may have already made the Worker public.
    if (setup?.message) job.io.out(setup.message);
    throw err;
  }
}

function executeSql(job: Job, statement: string) {
  const answer = dig(jsonOf(query(job, 'd1', 'execute', 'DB', '--remote', '--json', '--command', statement)), 0);
  const rows = dig(answer, 'results');
  if (dig(answer, 'success') !== true || !Array.isArray(rows) || !rows.every(isRecord)) throw new Stop('D1 の登録内容を確認できません');
  return rows;
}

function update(job: Job, versionId?: string): string {
  // An older installation needs the lock table first. Never rely on that earlier survey to skip the lock.
  if (!job.supportsUpdates) step(job, MIGRATE);
  return withMaintenance(
    (sql) => executeSql(job, sql),
    () => {
      if (fetchLive(job, true)?.versionId !== versionId) throw new Stop('配備先が変わりました。もう一度実行してください');
      if (job.supportsUpdates) step(job, MIGRATE);
      // Uploading a version preserves workers.dev, custom domains, routes and cron.
      const uploaded = uploadVersion(job);
      if (fetchLive(job, true)?.versionId !== versionId) throw new Stop('配備先が変わったため切り替えを中止しました');
      switchVersion(job, uploaded);
      return `Tasklog ${VERSION} に更新しました。`;
    }
  );
}

function uploadVersion(job: Job) {
  step(job, ['versions', 'upload']);
  const versionId = dig(reported(job, 'version-upload'), 'version_id');
  if (!isText(versionId)) throw new Stop('アップロードした版を読み取れませんでした。もう一度実行してください');
  return versionId;
}

function switchVersion(job: Job, versionId: string) {
  step(job, ['versions', 'deploy', `${versionId}@100%`, '--yes']);
}

function readShipped(server: string): Shipped {
  const file = path.join(server, 'ssr', 'wrangler.json');
  if (!existsSync(file)) {
    throw new UsageError(
      'デプロイするビルドが同梱されていません。npm の tasklog-cli から実行してください（npx tasklog-cli@latest deploy）'
    );
  }
  const shipped = parse(readFileSync(file, 'utf8'));
  if (!isShipped(shipped)) throw new UsageError(`${file} を読み取れません`);
  return shipped;
}

async function connectUpdater(job: Job, interactive: boolean) {
  try {
    await configureUpdater(job, interactive);
  } catch (err) {
    if (err instanceof Stop || err instanceof UsageError) throw err;
    throw new Stop('更新設定を完了できませんでした。公開 URL、アカウント、更新専用トークンの権限と接続を確認してください');
  }
}

async function configureUpdater(job: Job, interactive: boolean) {
  const { resources, versionId, plan } = survey(job, true);
  if (plan !== 'update' || !resources || !versionId) throw new Stop('更新対象の稼働中の Tasklog が見つかりません');
  const targets = [dig(reported(job, 'deploy'), 'targets')].flat();
  const url = targets.find((v): v is string => isText(v) && v.startsWith('https://'));
  await setupUpdates({
    ...job,
    ...resources,
    versionId,
    interactive,
    url,
    sql: (statement) => executeSql(job, statement),
    prepare(name, config) {
      const updater = { ...job, name, config, report: path.join(job.dir, 'updater-report.ndjson') };
      const live = fetchLive(updater, true);
      if (
        live &&
        (live.tag !== UPDATER_TAG ||
          !live.bindings.some((b) => b.name === 'DB' && b.type === 'd1' && b.database_id === resources.databaseId))
      ) {
        throw new Stop('同名の別の Worker があるため更新設定を中止しました');
      }
      if (!isDeepStrictEqual(survey(job, true), { resources, versionId, plan })) throw new Stop('設定中に配備先が変わりました');
      return (token) => {
        if (wrangler(updater, true, ['deploy', '--tag', UPDATER_TAG], { UPDATE_TOKEN: token }).status !== 0)
          throw new Stop('更新専用 Worker の設定を完了できませんでした。配備状況と Cron Trigger を確認してください');
      };
    },
  });
}

export async function deploy(argv: readonly string[], io: Io, setupOnly = false): Promise<number> {
  const parsed = parseArgs(argv, [
    { name: 'name' },
    { name: 'updates', boolean: true },
    { name: 'yes', short: 'y', boolean: true },
    { name: 'help', short: 'h', boolean: true },
  ]);
  if (flagOn(parsed, 'help')) {
    io.out(setupOnly ? UPDATE_HELP : HELP);
    return 0;
  }
  if (parsed.positionals.length > 0) throw new UsageError(`引数が多すぎます: ${parsed.positionals.join(' ')}`);
  const name = flagValue(parsed, 'name') ?? 'tasklog';
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
    throw new UsageError('--name は英小文字・数字・ハイフンで 63 文字以内、先頭と末尾は英小文字か数字にしてください');
  }
  const yes = flagOn(parsed, 'yes');
  if (!yes && !io.interactive) throw new UsageError('デプロイするには --yes を付けてください');
  // wrangler reads the paths in its config from the folder of that config, not from here.
  const server = path.resolve(io.env.TASKLOG_SERVER_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), 'server'));
  const shipped = readShipped(server);
  const requested = setupOnly || flagOn(parsed, 'updates');
  if (requested && !updaterAvailable(server)) throw new UsageError('署名付き更新に対応した公式 npm 配布版が必要です');

  // wrangler moves into this folder, so a relative TMPDIR would send it looking for its config somewhere else.
  const dir = mkdtempSync(path.resolve(tmpdir(), 'tasklog-deploy-'));
  try {
    const job: Job = { io, name, server, shipped, dir, config: path.join(dir, 'wrangler.json'), report: path.join(dir, 'report.ndjson') };
    if (setupOnly) {
      if (!yes && !/^y(es)?$/i.test((await io.ask(`「${name}」に更新専用 Worker を設定しますか？ [y/N] `)).trim())) return 1;
      await connectUpdater(job, !yes);
      return 0;
    }
    const seen = survey(job);
    if (yes && requested) {
      if (seen.plan !== 'update')
        throw new UsageError(
          `初回は npx tasklog-cli@${VERSION} deploy --yes --name ${name} で配備し、管理者を登録してから ${updateCommand(name)} --yes を実行してください。`
        );
      requireAdmin((statement) => executeSql(job, statement), io.env.TASKLOG_UPDATE_OPERATOR);
    }
    if (!yes) {
      if (!(await confirmed(job, seen.plan))) {
        io.err('中止しました');
        return 1;
      }
      // The question can wait for minutes. A Worker that changed meanwhile is not the one that was agreed to.
      if (!isDeepStrictEqual(survey(job), seen)) {
        throw new Stop('確認中に Worker の状態が変わったため中止しました。もう一度実行してください');
      }
    }
    io.out(seen.plan === 'update' ? update(job, seen.versionId) : install(job, seen.plan, !yes));
    const offer = !yes && updaterAvailable(server);
    if (
      requested ||
      (offer && /^y(es)?$/i.test((await io.ask('更新専用 Worker を追加し、管理者のワンクリック更新を有効にしますか？ [y/N] ')).trim()))
    ) {
      io.out('本体の配備は完了しました。更新設定だけをやり直す場合は ' + updateCommand(name) + ' を使ってください。');
      await connectUpdater(job, !yes);
    }
    return 0;
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    io.err(`エラー: ${err.message}`);
    return 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
