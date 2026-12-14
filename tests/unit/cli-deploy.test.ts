import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Io, Ran } from '../../cli/src/io.ts';
import { tables as catalog } from '../../cli/src/update-queries.ts';
import { main } from '../../cli/src/main.ts';
import { UsageError } from '../../spec/client.ts';
import { VERSION } from '../../spec/version.ts';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tasklog-deploy-test-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** A packaged build as the release makes it: Void's wrangler config names placeholders, not real resources. */
const server = path.join(scratch, 'server');
fs.mkdirSync(path.join(server, 'ssr'), { recursive: true });
fs.writeFileSync(
  path.join(server, 'ssr', 'wrangler.json'),
  JSON.stringify({
    name: 'tasklog',
    account_id: 'account-of-the-builder',
    main: 'index.js',
    compatibility_date: '2026-03-27',
    compatibility_flags: ['nodejs_compat'],
    rules: [{ type: 'ESModule', globs: ['**/*.js'] }],
    vars: { WORKERS_AI_MODEL: '@cf/example/model' },
    triggers: { crons: ['0 * * * *'] },
    assets: { binding: 'ASSETS', directory: '../client', not_found_handling: 'single-page-application' },
    d1_databases: [{ binding: 'DB', database_name: 'default', database_id: 'local' }],
    r2_buckets: [{ binding: 'STORAGE', bucket_name: 'default' }],
    ai: { binding: 'AI' },
    no_bundle: true,
  })
);

const OK: Ran = { status: 0, stdout: '', stderr: '' };
const FAILED: Ran = { status: 1, stdout: '', stderr: '' };
const NO_WORKER: Ran = {
  status: 1,
  stdout: '',
  stderr: '✘ [ERROR] A request to the Cloudflare API failed.\n\n  This Worker does not exist on your account. [code: 10007]',
};
const STATUS: Ran = { ...OK, stdout: JSON.stringify({ id: 'deployment-1', versions: [{ version_id: 'version-1', percentage: 100 }] }) };

const TASKLOG_BINDINGS = [
  { name: 'AI', type: 'ai' },
  { name: 'ASSETS', type: 'assets' },
  { name: 'DB', type: 'd1', database_id: 'db-in-use' },
  { name: 'STORAGE', type: 'r2_bucket', bucket_name: 'bucket-in-use' },
  { name: 'GITHUB_TOKEN', type: 'secret_text' },
  { name: 'APP_URL', type: 'plain_text', text: 'https://tasklog.example.com' },
  { name: 'LIMITS', type: 'json', json: { issues: 100 } },
  { name: 'WORKERS_AI_MODEL', type: 'plain_text', text: '@cf/example/older-model' },
  { name: '__VOID_VERSION_METADATA', type: 'version_metadata' },
];

const TAG = 'tasklog-cli';
const view = (bindings: unknown[], tag?: string): Ran => ({
  ...OK,
  stdout: JSON.stringify({
    id: 'version-1',
    annotations: { 'workers/triggered_by': 'upload', 'workers/tag': tag },
    resources: { bindings },
  }),
});

interface Call {
  command: string;
  /** The config wrangler was pointed at, read while the command still had it on disk. */
  config: Record<string, unknown>;
  dir: string;
  captured: boolean;
}

interface Deploy {
  code: number;
  out: string;
  err: string;
  calls: Call[];
  asked: string[];
  setup?: string;
}

const REPORTS: Record<string, unknown> = {
  'deploy --tag tasklog-cli': { type: 'deploy', targets: ['https://tasklog.example.workers.dev', 'schedule: 0 * * * *'] },
  'versions upload': { type: 'version-upload', version_id: 'version-2' },
};

interface Options {
  /** By command. A list answers one call after another. Unlisted commands succeed. */
  wrangler?: Record<string, Ran | Ran[]>;
  /** By command, in place of REPORTS. A list is written entry by entry. */
  reports?: Record<string, unknown>;
  interactive?: boolean;
  ci?: string;
  answer?: string;
  setup?: string;
  server?: string;
  /** Thrown in place of running wrangler, as when npx cannot be started. */
  broken?: Error;
}

async function deploy(argv: string[], options: Options = {}): Promise<Deploy> {
  let setup: string | undefined;
  const out: string[] = [];
  const err: string[] = [];
  const calls: Call[] = [];
  const asked: string[] = [];
  const refuse = () => {
    throw new Error('A deploy talks to no Tasklog server');
  };
  const io: Io = {
    env: { TASKLOG_SERVER_DIR: options.server ?? server, XDG_CONFIG_HOME: scratch, SETUP_TOKEN: options.setup, CI: options.ci },
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
    interactive: options.interactive ?? false,
    readInput: () => Promise.resolve(''),
    async *inputLines() {},
    ask(question) {
      asked.push(question);
      return Promise.resolve(options.answer ?? '');
    },
    connect: refuse,
    fetch: refuse,
    openBrowser: refuse,
    sleep: refuse,
    now: refuse,
    run(program, args, captured, env, input) {
      assert.equal(program, 'npx');
      assert.deepEqual(args.slice(0, 2), ['--yes', 'wrangler@4.142.0']);
      const rest = args.slice(2);
      const secret = rest.indexOf('--secrets-file');
      if (secret >= 0) {
        assert.equal(rest[secret + 1], '/dev/stdin');
        setup = JSON.parse(input!).SETUP_TOKEN;
        assert.ok(setup && !JSON.stringify([args, env]).includes(setup));
        rest.splice(secret, 2);
      }
      const at = rest.indexOf('--config');
      const dir = path.dirname(rest[at + 1] ?? '');
      // wrangler moves into the folder, so a path that starts from here would lead it somewhere else.
      assert.equal(path.isAbsolute(dir), true, `${dir} starts from the folder of the caller`);
      // An argument with a space in it is quoted, so SQL that was split into words reads as another command.
      const statement = rest[at - 1];
      const maintenance = statement.includes('update_maintenance') ? (statement.startsWith('DELETE') ? UNLOCK : LOCK) : undefined;
      const command =
        maintenance ??
        rest
          .slice(0, at)
          .map((arg) => (arg.includes(' ') ? JSON.stringify(arg) : arg))
          .join(' ');
      // Left to itself, wrangler takes its account and its target from the folder it runs in and from these variables.
      assert.deepEqual(rest.slice(at), ['--config', path.join(dir, 'wrangler.json'), '--cwd', dir], `${command} is not kept to its folder`);
      const config = JSON.parse(fs.readFileSync(rest[at + 1], 'utf8')) as Record<string, unknown>;
      assert.deepEqual(
        env,
        { CLOUDFLARE_ENV: '', WRANGLER_CI_OVERRIDE_NAME: config.name, WRANGLER_OUTPUT_FILE_PATH: path.join(dir, 'report.ndjson') },
        `${command} is not kept to its Worker`
      );
      calls.push({ command, config, dir, captured });
      if (options.broken) throw options.broken;
      const answers = [options.wrangler?.[command] ?? (maintenance ? LOCK_RESULT : OK)].flat();
      const ran = answers[Math.min(calls.filter((call) => call.command === command).length, answers.length) - 1];
      const report = (options.reports ?? REPORTS)[command];
      if (ran.status === 0 && report !== undefined) {
        const entries = [{ type: 'wrangler-session' }, ...[report].flat()];
        fs.appendFileSync(env.WRANGLER_OUTPUT_FILE_PATH, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
      }
      return ran;
    },
  };
  const code = await main(['deploy', ...argv], io);
  return { code, setup, out: out.join('\n'), err: err.join('\n'), calls, asked };
}

const statusOf = (name: string) => `deployments status --name ${name} --json`;
const viewOf = (name: string) => `versions view version-1 --name ${name} --json`;
const STATUS_COMMAND = statusOf('tasklog');
const VIEW_COMMAND = viewOf('tasklog');
const TABLES_COMMAND = `d1 execute DB --remote --json --command ${JSON.stringify(catalog)}`;
const LOCK = 'acquire maintenance lock';
const UNLOCK = 'release maintenance lock';
const LOCK_RESULT = { ...OK, stdout: JSON.stringify([{ success: true, results: [{ id: 1 }] }]) };
const tables = (...names: unknown[]): Ran => ({
  ...OK,
  stdout: JSON.stringify([{ results: names.map((name) => ({ name })), success: true }]),
});
const EMPTY = tables('_cf_KV');
const SCHEMA = ['issues', 'space_settings', 'wiki_revisions'];
const RECORD = 'd1_migrations';
const MIGRATED = tables('_cf_KV', RECORD, 'sqlite_sequence', 'projects', ...SCHEMA);
const DEPLOY = 'deploy --tag tasklog-cli';
const MIGRATE = 'd1 migrations apply DB --remote';
const UPLOAD = 'versions upload';
const SWITCH = 'versions deploy version-2@100% --yes';
const LEGACY_UPDATE = [MIGRATE, LOCK, STATUS_COMMAND, VIEW_COMMAND, UPLOAD, STATUS_COMMAND, VIEW_COMMAND, SWITCH, UNLOCK];
const existing = (bindings: unknown[] = TASKLOG_BINDINGS, name = 'tasklog') => ({
  [statusOf(name)]: STATUS,
  [viewOf(name)]: view(bindings),
  [TABLES_COMMAND]: MIGRATED,
});
const BY_CLONE =
  /void\.config\.ts にこの Worker 名・使っている D1・R2・残したいバインディングを設定し、README の「Cloudflare Workers へのデプロイ」を見て bun run deploy で更新してください$/;
const stopped = (found: Ran = EMPTY) => ({ ...existing(), [VIEW_COMMAND]: view(TASKLOG_BINDINGS, TAG), [TABLES_COMMAND]: found });

describe('tasklog deploy', () => {
  it('creates a new install: uploads first so wrangler makes the database, then migrates it', async () => {
    const run = await deploy(['--yes'], { wrangler: { [STATUS_COMMAND]: NO_WORKER } });

    assert.equal(run.code, 0);
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, DEPLOY, MIGRATE]
    );
    assert.deepEqual(
      run.calls.map((call) => call.captured),
      [true, false, false]
    );
    const config = run.calls[1].config;
    assert.deepEqual(run.calls[0].config, config);
    assert.equal(config.name, 'tasklog');
    assert.equal(config.main, path.join(server, 'ssr', 'index.js'));
    assert.deepEqual(config.assets, {
      binding: 'ASSETS',
      directory: path.join(server, 'client'),
      not_found_handling: 'single-page-application',
    });
    assert.deepEqual(config.d1_databases, [{ binding: 'DB', migrations_dir: path.join(server, 'migrations') }]);
    assert.deepEqual(config.r2_buckets, [{ binding: 'STORAGE' }]);
    assert.equal(config.keep_vars, true);
    assert.equal('account_id' in config, false);
    // The rest of what Void built the Worker with goes through as it is.
    const { name: _name, main: _main, assets: _assets, d1_databases: _d1, r2_buckets: _r2, keep_vars: _keep, ...rest } = config;
    assert.deepEqual(rest, {
      version_metadata: { binding: 'TASKLOG_VERSION_METADATA' },
      compatibility_date: '2026-03-27',
      compatibility_flags: ['nodejs_compat'],
      rules: [{ type: 'ESModule', globs: ['**/*.js'] }],
      vars: { WORKERS_AI_MODEL: '@cf/example/model' },
      triggers: { crons: ['0 * * * *'] },
      ai: { binding: 'AI' },
      no_bundle: true,
    });
    assert.equal(run.out.split('\n').at(-2), 'url : https://tasklog.example.workers.dev');
    assert.match(run.out.split('\n').at(-1)!, /^token file : .+\.txt$/);
  });

  it('sets the first admin secret on the very first upload and reveals it only at an interactive terminal', async () => {
    const wrangler = { [STATUS_COMMAND]: NO_WORKER };
    const tty = await deploy([], { wrangler, interactive: true, answer: 'yes' });
    assert.match(tty.setup!, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(tty.out.split('\n').slice(-2), ['url : https://tasklog.example.workers.dev', 'token : ' + tty.setup]);
    assert.equal((tty.out + tty.err).split(tty.setup!).length, 2);
    const ci = await deploy([], { wrangler, interactive: true, answer: 'yes', ci: 'true' });
    assert.ok(ci.setup && !(ci.out + ci.err).includes(ci.setup));
    assert.match(ci.out, /token file : .+\.txt$/);
    const batch = await deploy(['--yes'], { wrangler, interactive: true });
    assert.ok(batch.setup && batch.setup !== tty.setup);
    assert.ok(!(batch.out + batch.err).includes(batch.setup));
    const file = batch.out.split('\n').at(-1)!.slice('token file : '.length);
    const descriptor = fs.openSync(file, 'r');
    try {
      if (process.platform !== 'win32') assert.equal(fs.fstatSync(descriptor).mode & 0o777, 0o600);
      assert.equal(fs.readFileSync(descriptor, 'utf8').trim(), batch.setup);
    } finally {
      fs.closeSync(descriptor);
    }
    const supplied = await deploy([], { wrangler, interactive: true, answer: 'yes', setup: 'already-known' });
    assert.equal(supplied.setup, 'already-known');
    assert.doesNotMatch(supplied.out + supplied.err, /already-known|token :/);
    assert.equal(supplied.out.split('\n').at(-1), 'url : https://tasklog.example.workers.dev');
    for (const state of [existing(), stopped()])
      assert.equal((await deploy(['--yes'], { wrangler: state, setup: 'never-rotate' })).setup, undefined);
  });

  it('always checks the lock and live version, even if the initial survey predates update support', async () => {
    const busy = await deploy(['--yes'], { wrangler: { ...existing(), [LOCK]: tables() } });
    assert.equal(busy.code, 2);
    assert.deepEqual(
      busy.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND, TABLES_COMMAND, MIGRATE, LOCK]
    );
    const current = { ...existing(), [TABLES_COMMAND]: tables(RECORD, ...SCHEMA, 'update_maintenance') };
    const changed = await deploy(['--yes'], { wrangler: { ...current, [STATUS_COMMAND]: [STATUS, STATUS, NO_WORKER] } });
    assert.equal(changed.code, 1);
    assert.match(changed.err, /切り替えを中止/);
    assert.deepEqual(
      changed.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND, TABLES_COMMAND, LOCK, STATUS_COMMAND, VIEW_COMMAND, MIGRATE, UPLOAD, STATUS_COMMAND, UNLOCK]
    );
    const stale = await deploy(['--yes'], { wrangler: { ...existing(), [STATUS_COMMAND]: [STATUS, NO_WORKER] } });
    assert.equal(stale.code, 1);
    assert.deepEqual(
      stale.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND, TABLES_COMMAND, MIGRATE, LOCK, STATUS_COMMAND, UNLOCK]
    );
  });

  it('updates an install on the database and bucket it already uses, migrating before the upload', async () => {
    const run = await deploy(['--yes'], { wrangler: existing(), interactive: true });

    assert.equal(run.code, 0);
    assert.deepEqual(run.asked, []);
    // No `wrangler deploy` here: it would turn workers.dev back on for an install that turned it off.
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND, TABLES_COMMAND, ...LEGACY_UPDATE]
    );
    assert.deepEqual(
      run.calls.map((call) => call.captured),
      [true, true, true, false, true, true, true, false, true, true, false, true]
    );
    // The lookups run before the database and the bucket are known.
    for (const call of run.calls.slice(0, 2)) {
      assert.deepEqual(call.config.d1_databases, [{ binding: 'DB', migrations_dir: path.join(server, 'migrations') }]);
      assert.deepEqual(call.config.r2_buckets, [{ binding: 'STORAGE' }]);
    }
    for (const call of run.calls.slice(2)) {
      assert.deepEqual(call.config.d1_databases, [
        { binding: 'DB', migrations_dir: path.join(server, 'migrations'), database_id: 'db-in-use' },
      ]);
      assert.deepEqual(call.config.r2_buckets, [{ binding: 'STORAGE', bucket_name: 'bucket-in-use' }]);
    }
    for (const call of run.calls) {
      assert.equal(call.config.name, 'tasklog');
      assert.equal(call.config.keep_vars, true);
      assert.equal('account_id' in call.config, false);
    }
    assert.equal(run.out, `Tasklog ${VERSION} に更新しました。`);
  });

  it('keeps a bucket in the jurisdiction it was made in', async () => {
    const bindings = TASKLOG_BINDINGS.map((binding) => (binding.name === 'STORAGE' ? { ...binding, jurisdiction: 'eu' } : binding));
    const run = await deploy(['--yes'], { wrangler: existing(bindings) });

    assert.equal(run.code, 0);
    assert.deepEqual(run.calls.at(-1)!.config.r2_buckets, [{ binding: 'STORAGE', bucket_name: 'bucket-in-use', jurisdiction: 'eu' }]);

    // Cloudflare leaves the key out of a bucket without one. Empty in another way means the same.
    for (const jurisdiction of [null, '']) {
      const unset = TASKLOG_BINDINGS.map((binding) => (binding.name === 'STORAGE' ? { ...binding, jurisdiction } : binding));
      const plain = await deploy(['--yes'], { wrangler: existing(unset) });
      assert.equal(plain.code, 0);
      assert.deepEqual(plain.calls.at(-1)!.config.r2_buckets, [{ binding: 'STORAGE', bucket_name: 'bucket-in-use' }]);
    }
  });

  it('finishes a first deploy that stopped after its upload, on the database that upload made', async () => {
    for (const found of [EMPTY, tables('_CF_KV', 'sqlite_sequence')]) {
      const run = await deploy(['--yes'], { wrangler: stopped(found) });

      assert.equal(run.code, 0);
      // An update here would leave the Worker without its address and its schedule: only `wrangler deploy` sets them.
      assert.deepEqual(
        run.calls.map((call) => call.command),
        [STATUS_COMMAND, VIEW_COMMAND, TABLES_COMMAND, DEPLOY, MIGRATE]
      );
      // Without the id, wrangler would look for a database by the name of the Worker and migrate that one.
      for (const call of run.calls.slice(3)) {
        assert.deepEqual(call.config.d1_databases, [
          { binding: 'DB', migrations_dir: path.join(server, 'migrations'), database_id: 'db-in-use' },
        ]);
        assert.deepEqual(call.config.r2_buckets, [{ binding: 'STORAGE', bucket_name: 'bucket-in-use' }]);
      }
      assert.equal(run.out.split('\n').at(-1), 'url : https://tasklog.example.workers.dev');
      assert.doesNotMatch(run.out, /token :/);
    }
  });

  it('only migrates and updates once the first deploy got as far as migrating', async () => {
    // The first migration makes `d1_migrations` before anything else, so a failed one leaves that table alone.
    for (const found of [tables('_cf_KV', 'd1_migrations', 'sqlite_sequence'), tables('_CF_KV', 'D1_MIGRATIONS')]) {
      const run = await deploy(['--yes'], { wrangler: stopped(found) });

      assert.equal(run.code, 0);
      // `wrangler deploy` ran to its end then. Again, it would turn workers.dev back on for someone who turned it off.
      assert.deepEqual(
        run.calls.map((call) => call.command),
        [STATUS_COMMAND, VIEW_COMMAND, TABLES_COMMAND, ...LEGACY_UPDATE]
      );
      assert.equal(run.out, `Tasklog ${VERSION} に更新しました。`);
    }
  });

  it('refuses an empty database on a Worker it did not upload: that may be another app', async () => {
    for (const tag of [undefined, 'release-7']) {
      const run = await deploy(['--yes'], { wrangler: { ...stopped(), [VIEW_COMMAND]: view(TASKLOG_BINDINGS, tag) } });

      assert.equal(run.code, 1);
      // It cannot see whether the bucket holds files, or what else uses it: a clone can deploy onto a bucket in use.
      assert.equal(
        run.err,
        'エラー: Worker「tasklog」は D1 が空で、このコマンドで作ったか確認できないため中止しました。初回デプロイが途中で止まったものなら、R2 が空で R2 と D1 をほかの Worker が使っていないことを確かめてから、Worker「tasklog」、R2「bucket-in-use」、D1（ID: db-in-use）を削除して再実行してください。別のアプリなら --name で別の名前を指定してください'
      );
      assert.equal(run.calls.at(-1)!.command, TABLES_COMMAND);
    }

    // A bucket is deleted by its name and its jurisdiction. The name alone would be another bucket.
    const kept = TASKLOG_BINDINGS.map((binding) => (binding.name === 'STORAGE' ? { ...binding, jurisdiction: 'eu' } : binding));
    const run = await deploy(['--yes'], { wrangler: { ...stopped(), [VIEW_COMMAND]: view(kept) } });
    assert.match(run.err, /Worker「tasklog」、R2「bucket-in-use」（jurisdiction: eu）、D1（ID: db-in-use）を削除して再実行して/);
  });

  it('points at what wrangler printed when the report names no address', async () => {
    const reports = [{ [DEPLOY]: { type: 'deploy', targets: [7, 'schedule: 0 * * * *'] } }, { [DEPLOY]: { type: 'deploy' } }, {}];
    for (const report of reports) {
      const run = await deploy(['--yes'], { wrangler: { [STATUS_COMMAND]: NO_WORKER }, reports: report });

      assert.equal(run.code, 0);
      assert.match(run.out, /上の URL を開いて/);
    }
  });

  it('refuses a database that holds the tables of another app, even one it uploaded the Worker of', async () => {
    const others = [
      ['posts'],
      ['d1_migrations', 'posts'],
      ['d1_migrations_old'],
      ['app_cf_cache'],
      ['my_sqlite_log'],
      ['my_d1_migrations'],
      // One table of the name is not Tasklog's schema, and its migrations would add the rest to that app's data.
      ['issues'],
      // Each of the three is needed, whether or not wrangler migrated the database.
      ...SCHEMA.map((missing) => SCHEMA.filter((table) => table !== missing)),
      ...SCHEMA.map((missing) => [RECORD, ...SCHEMA.filter((table) => table !== missing)]),
    ];
    for (const found of others) {
      const run = await deploy(['--yes'], { wrangler: stopped(tables('_cf_KV', ...found)) });

      assert.equal(run.code, 1);
      assert.match(
        run.err,
        /Worker「tasklog」の D1 は Tasklog の表がそろっていません。別のアプリなら --name で別の名前を指定し、Tasklog なら、Tasklog リポジトリの/
      );
      assert.match(run.err, BY_CLONE);
      assert.equal(run.calls.at(-1)!.command, TABLES_COMMAND);
    }
  });

  it('migrates no Tasklog database that lacks the record of its migrations: all of them would run again', async () => {
    // `bun run deploy` reads the same record, so this is not a case to send there.
    for (const wrangler of [existing(), stopped()]) {
      const run = await deploy(['--yes'], { wrangler: { ...wrangler, [TABLES_COMMAND]: tables('_cf_KV', 'projects', ...SCHEMA) } });

      assert.equal(run.code, 1);
      assert.equal(
        run.err,
        'エラー: Worker「tasklog」の D1 には Tasklog の表がありますが、d1_migrations がなく、進めると適用済みのマイグレーションをやり直して失敗するため中止しました。適用済みを d1_migrations に記録して再実行するか、void.config.ts の migrations_table で別の表を使っている場合は、その作業コピーから bun run deploy で更新してください'
      );
      assert.equal(run.calls.at(-1)!.command, TABLES_COMMAND);
    }
  });

  it('updates a Tasklog database that also holds tables of its owner, however the names are cased', async () => {
    for (const found of [tables(RECORD, ...SCHEMA, 'reports'), tables('D1_MIGRATIONS', 'Issues', 'SPACE_SETTINGS', 'wiki_Revisions')]) {
      const run = await deploy(['--yes'], { wrangler: { ...existing(), [TABLES_COMMAND]: found } });

      assert.equal(run.code, 0);
      assert.equal(run.calls.at(-2)!.command, SWITCH);
    }
  });

  it('stops when it cannot read the tables of the database', async () => {
    const answers = [
      '[]',
      '[{"success":true,"results":{}}]',
      '[{"success":true,"results":[{"name":"issues"},{}]}]',
      '[{"success":true,"results":[{"name":""}]}]',
      // A query that failed lists no tables, which is not the same as a database without any.
      '[{"success":false,"results":[]}]',
      '[{"success":"false","results":[]}]',
      '[{"success":1,"results":[]}]',
      '[{"results":[]}]',
    ];
    for (const answer of answers) {
      const run = await deploy(['--yes'], { wrangler: { ...stopped(), [TABLES_COMMAND]: { ...OK, stdout: answer } } });

      assert.equal(run.code, 1);
      assert.match(run.err, /データベースの状態を読み取れませんでした/);
      assert.equal(run.calls.at(-1)!.command, TABLES_COMMAND);
    }
  });

  it('deploys to the Worker named with --name, new or not', async () => {
    const fresh = await deploy(['--name', 'team-tasklog', '--yes'], {
      wrangler: { [statusOf('team-tasklog')]: NO_WORKER },
    });
    assert.equal(fresh.code, 0);
    assert.deepEqual(
      fresh.calls.map((call) => call.config.name),
      ['team-tasklog', 'team-tasklog', 'team-tasklog']
    );

    const updated = await deploy(['--name', 'team-tasklog'], {
      wrangler: existing(TASKLOG_BINDINGS, 'team-tasklog'),
      interactive: true,
      answer: 'y',
    });
    assert.equal(updated.code, 0);
    assert.deepEqual(updated.asked, [`Worker「team-tasklog」を Tasklog ${VERSION} に更新します。実行しますか？ [y/N] `]);
    assert.equal(updated.calls.at(-2)!.command, SWITCH);
  });

  it('refuses a name Cloudflare would not take, before running wrangler', async () => {
    for (const name of ['Team-tasklog', 'team_tasklog', 'tasklog_', 'tasklog-', '-tasklog', 'a'.repeat(64), '']) {
      const run = await deploy([`--name=${name}`, '--yes']);

      assert.equal(run.code, 2);
      assert.match(run.err, /--name は英小文字・数字・ハイフンで 63 文字以内、先頭と末尾は英小文字か数字にしてください/);
      assert.equal(run.calls.length, 0);
    }
    for (const name of ['a', 'ab', 'a'.repeat(63)]) {
      assert.equal((await deploy(['--name', name, '--yes'], { wrangler: existing(TASKLOG_BINDINGS, name) })).code, 0);
    }
  });

  it('refuses a new name too long for the bucket wrangler would make, before it makes the database', async () => {
    const longest = 'a'.repeat(55);
    const fits = await deploy(['--name', longest, '--yes'], { wrangler: { [statusOf(longest)]: NO_WORKER } });
    assert.equal(fits.code, 0);

    const long = `${longest}a`;
    const run = await deploy(['--name', long, '--yes'], { wrangler: { [statusOf(long)]: NO_WORKER } });
    assert.equal(run.code, 1);
    assert.match(run.err, new RegExp(`Worker「${long}」の名前が長すぎます（新しく作るときは 55 文字まで）`));
    assert.equal(run.calls.length, 1);

    // A Worker that exists already has its bucket.
    const updated = await deploy(['--name', long, '--yes'], { wrangler: existing(TASKLOG_BINDINGS, long) });
    assert.equal(updated.code, 0);
  });

  it('takes no arguments but its options', async () => {
    const run = await deploy(['production', '--yes']);

    assert.equal(run.code, 2);
    assert.match(run.err, /引数が多すぎます: production/);
    assert.equal(run.calls.length, 0);
  });

  it('refuses a Worker with bindings the update would remove, and names them', async () => {
    const extra = [
      { name: 'EMAIL', type: 'send_email' },
      { name: 'SEARCH', type: 'ai_search' },
    ];
    const run = await deploy(['--name', 'team', '--yes'], { wrangler: existing([...TASKLOG_BINDINGS, ...extra], 'team') });

    assert.equal(run.code, 1);
    assert.match(
      run.err,
      /^エラー: Worker「team」を更新するとバインディング EMAIL、SEARCH が外れるため中止しました。Tasklog リポジトリの作業コピーの/
    );
    assert.match(run.err, BY_CLONE);
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [statusOf('team'), viewOf('team')]
    );
  });

  it('refuses a Worker that binds one of the names Tasklog uses to another kind of thing', async () => {
    const swapped = [
      { name: 'AI', type: 'kv_namespace' },
      { name: 'ASSETS', type: 'ai' },
      // Only the binding Void adds goes unmissed: its name on another kind, or its kind under another name, is someone's.
      { name: '__VOID_VERSION_METADATA', type: 'kv_namespace' },
      { name: 'VERSION', type: 'version_metadata' },
      // A secret or a variable is kept only under a name the deploy does not bind itself.
      { name: 'AI', type: 'secret_text' },
      { name: 'ASSETS', type: 'plain_text' },
      { name: 'AI', type: 'json' },
      { name: 'WORKERS_AI_MODEL', type: 'secret_text' },
      { name: 'WORKERS_AI_MODEL', type: 'json' },
    ];
    for (const binding of swapped) {
      const kept = TASKLOG_BINDINGS.filter(({ name }) => name !== binding.name);
      const run = await deploy(['--yes'], { wrangler: existing([...kept, binding]) });

      assert.equal(run.code, 1);
      assert.match(run.err, new RegExp(`バインディング ${binding.name} が外れるため`));
      assert.equal(run.calls.length, 2);
    }

    // The CLI also binds version metadata, so it must never overwrite another binding with that name.
    for (const type of ['secret_text', 'plain_text', 'json']) {
      const named = [...TASKLOG_BINDINGS.slice(0, -1), { name: '__VOID_VERSION_METADATA', type }];
      assert.equal((await deploy(['--yes'], { wrangler: existing(named) })).code, 0);
      const collision = [...TASKLOG_BINDINGS, { name: 'TASKLOG_VERSION_METADATA', type }];
      assert.equal((await deploy(['--yes'], { wrangler: existing(collision) })).code, 1);
    }
  });

  it('preserves an existing external DiagramRoom without migrating the app or guessing an unrecognized binding', async () => {
    const room = {
      name: 'DIAGRAM_ROOMS',
      type: 'durable_object_namespace',
      class_name: 'DiagramRoom',
      script_name: 'tasklog-private-rooms',
    };
    const updated = await deploy(['--yes'], { wrangler: existing([...TASKLOG_BINDINGS, room]) });
    assert.equal(updated.code, 0);
    const config = updated.calls.find((call) => call.command === UPLOAD)!.config;
    assert.deepEqual(config.durable_objects, {
      bindings: [{ name: room.name, class_name: room.class_name, script_name: room.script_name }],
    });
    assert.equal(config.migrations, undefined);
    for (const other of [
      { ...room, class_name: 'Other' },
      { ...room, script_name: '' },
      { ...room, script_name: 'tasklog' },
      { ...room, environment: 'staging' },
    ]) {
      const rejected = await deploy(['--yes'], { wrangler: existing([...TASKLOG_BINDINGS, other]) });
      assert.equal(rejected.code, 1);
      assert.ok(!rejected.calls.some((call) => call.command === UPLOAD));
    }
  });

  it('goes by what it sends, not by what the build names', async () => {
    const wider = path.join(scratch, 'wider');
    fs.cpSync(server, wider, { recursive: true });
    const config = path.join(wider, 'ssr', 'wrangler.json');
    const shipped = JSON.parse(fs.readFileSync(config, 'utf8')) as Record<string, unknown>;
    const extra = {
      vectorize: [{ binding: 'INDEX', index_name: 'default' }],
      // A variable that is not text reaches Cloudflare as `json`, like the one the Worker has.
      vars: { LIMITS: { issues: 50 }, binding: 'EMAIL' },
      d1_databases: [{ binding: 'DB' }, { binding: 'ANALYTICS', database_id: 'analytics' }],
    };
    fs.writeFileSync(config, JSON.stringify({ ...shipped, ...extra }));

    // A variable called `binding` binds nothing, so a secret named by its value stays.
    const secret = { name: 'EMAIL', type: 'secret_text' };
    const kept = await deploy(['--yes'], { server: wider, wrangler: existing([...TASKLOG_BINDINGS, secret]) });
    assert.equal(kept.code, 0);

    // It knows no type for this kind, so it cannot tell the binding of the build from a secret of the same name.
    for (const type of ['vectorize', 'secret_text']) {
      const index = { name: 'INDEX', type };
      const unknown = await deploy(['--yes'], { server: wider, wrangler: existing([...TASKLOG_BINDINGS, index]) });
      assert.equal(unknown.code, 1);
      assert.match(unknown.err, /バインディング INDEX が外れるため/);
    }

    // It sends one database, so a second one in the build would not reach the Worker.
    const second = { name: 'ANALYTICS', type: 'd1', database_id: 'analytics' };
    const lost = await deploy(['--yes'], { server: wider, wrangler: existing([...TASKLOG_BINDINGS, second]) });
    assert.equal(lost.code, 1);
    assert.match(lost.err, /バインディング ANALYTICS が外れるため/);
  });

  it('deploys a build that sets nothing but its entry point', async () => {
    const bare = path.join(scratch, 'bare');
    fs.mkdirSync(path.join(bare, 'ssr'), { recursive: true });
    const bindings = TASKLOG_BINDINGS.filter(({ type }) => ['d1', 'r2_bucket', 'secret_text'].includes(type));
    // Assets that are not settings add nothing: spread, a text would add its letters.
    for (const config of ['{ "main": "index.js" }', '{ "main": "index.js", "assets": "xy" }', '{ "main": "index.js", "assets": ["x"] }']) {
      fs.writeFileSync(path.join(bare, 'ssr', 'wrangler.json'), config);
      const run = await deploy(['--yes'], { server: bare, wrangler: existing(bindings) });

      assert.equal(run.code, 0);
      assert.deepEqual(run.calls.at(-1)!.config.assets, { directory: path.join(bare, 'client') });
    }
  });

  it('refuses a Worker of the same name that is not Tasklog: it needs both the D1 database and the R2 bucket', async () => {
    const database = { name: 'DB', type: 'd1', database_id: 'db-in-use' };
    const bucket = { name: 'STORAGE', type: 'r2_bucket', bucket_name: 'bucket-in-use' };
    const others = [
      [{ name: 'KV', type: 'kv_namespace' }],
      [database],
      [bucket],
      [{ ...database, type: 'hyperdrive' }, bucket],
      [database, { ...bucket, type: 'kv_namespace' }],
      // Without the id, wrangler would look for a database by the name of the Worker.
      [{ name: 'DB', type: 'd1' }, bucket],
      [{ ...database, database_id: '' }, bucket],
      [database, { name: 'STORAGE', type: 'r2_bucket' }],
      [database, { ...bucket, bucket_name: '' }],
      // Tasklog reads them by these two names.
      [{ ...database, name: 'DATABASE' }, bucket],
      [database, { ...bucket, name: 'FILES' }],
    ];
    for (const bindings of others) {
      const run = await deploy(['-y'], { wrangler: existing(bindings) });

      assert.equal(run.code, 1);
      assert.match(run.err, /Worker「tasklog」は Tasklog のものではないようです/);
      assert.equal(run.calls.length, 2);
    }
  });

  it('stops at a binding it cannot read, since the update could be about to remove it', async () => {
    const unreadable = [
      null,
      { type: 'send_email' },
      { name: 'EMAIL' },
      { name: 7, type: 'secret_text' },
      { name: 'TOKEN', type: 7 },
      // A bucket is found by its name and its jurisdiction. Leaving this out would point at another bucket.
      { name: 'ARCHIVE', type: 'r2_bucket', bucket_name: 'archive', jurisdiction: { value: 'eu' } },
      { name: 'ARCHIVE', type: 'r2_bucket', bucket_name: 'archive', jurisdiction: false },
    ];
    for (const binding of unreadable) {
      const run = await deploy(['--yes'], { wrangler: existing([...TASKLOG_BINDINGS, binding]) });

      assert.equal(run.code, 1);
      assert.match(run.err, /Worker「tasklog」の設定を読み取れませんでした/);
      assert.equal(run.calls.length, 2);
    }

    const none = await deploy(['--yes'], { wrangler: { ...existing(), [VIEW_COMMAND]: { ...OK, stdout: '{}' } } });
    assert.equal(none.err, 'エラー: Worker「tasklog」の設定を読み取れませんでした');
  });

  it('refuses a Worker that splits its traffic between versions, which may not share a database', async () => {
    // All but the first name no version it could look up.
    const one = { version_id: 'version-1' };
    const answers = [[one, { version_id: 'version-0' }], [], [{}], [{ version_id: 7 }], undefined, { length: 1, 0: one }];
    for (const versions of answers) {
      const status = { ...OK, stdout: JSON.stringify({ id: 'deployment-1', versions }) };
      const run = await deploy(['--yes'], { wrangler: { ...existing(), [STATUS_COMMAND]: status } });

      assert.equal(run.code, 1);
      assert.match(run.err, /稼働中の版を 1 つに決められません/);
      assert.equal(run.calls.length, 1);
    }
  });

  it('stops when it cannot tell whether the Worker exists, showing what wrangler said', async () => {
    const run = await deploy(['--yes'], {
      wrangler: { [STATUS_COMMAND]: { status: 1, stdout: '', stderr: 'You are not authenticated. Please run `wrangler login`.' } },
    });

    assert.equal(run.code, 1);
    assert.match(run.err, /You are not authenticated/);
    assert.equal(run.calls.length, 1);

    const garbled = await deploy(['--yes'], { wrangler: { [STATUS_COMMAND]: { ...OK, stdout: 'not json' } } });
    assert.equal(garbled.code, 1);
    assert.equal(garbled.err, 'エラー: wrangler の出力を読み取れませんでした: not json');
  });

  it('takes the Worker as missing when wrangler fails saying so, wherever it prints that', async () => {
    const run = await deploy(['--yes'], { wrangler: { [STATUS_COMMAND]: { status: 1, stdout: NO_WORKER.stderr, stderr: '' } } });

    assert.equal(run.code, 0);
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, DEPLOY, MIGRATE]
    );

    // The message of a deploy can hold any text.
    const status = { ...OK, stdout: JSON.stringify({ ...JSON.parse(STATUS.stdout), annotations: { 'workers/message': '[code: 10007]' } }) };
    const update = await deploy(['--yes'], { wrangler: { ...existing(), [STATUS_COMMAND]: status } });
    assert.equal(update.code, 0);
    assert.equal(update.calls[1].command, VIEW_COMMAND);
  });

  it('stops at whichever wrangler command fails, and reports no success', async () => {
    const fresh = { [STATUS_COMMAND]: NO_WORKER };
    const cases: [Record<string, Ran | Ran[]>, string, RegExp][] = [
      // A Worker whose settings could not be read is not a Worker that does not exist.
      [existing(), VIEW_COMMAND, /wrangler said why/],
      // A database that could not be read is not an empty one, even on a Worker this command uploaded.
      [stopped(), TABLES_COMMAND, /wrangler said why/],
      [fresh, DEPLOY, /デプロイを中止しました/],
      [fresh, MIGRATE, /デプロイを中止しました/],
      [stopped(), DEPLOY, /デプロイを中止しました/],
      [stopped(), MIGRATE, /デプロイを中止しました/],
      // A failed migration is never followed by the upload.
      [existing(), MIGRATE, /デプロイを中止しました/],
      [existing(), UPLOAD, /デプロイを中止しました/],
      [existing(), SWITCH, /デプロイを中止しました/],
    ];
    // With --json, wrangler prints the reason for a failure to its output, not among its errors.
    const reasons: Ran[] = [
      { ...FAILED, stderr: 'wrangler said why' },
      { ...FAILED, stdout: '{ "error": { "text": "wrangler said why" } }' },
    ];
    for (const [wrangler, failing, said] of cases) {
      for (const reason of reasons) {
        const run = await deploy(['--yes'], { wrangler: { ...wrangler, [failing]: reason } });

        assert.equal(run.code, 1, failing);
        if (run.setup) assert.ok(!run.out.includes(run.setup));
        else assert.equal(run.out, '', failing);
        assert.equal(run.calls.at([UPLOAD, SWITCH].includes(failing) ? -2 : -1)!.command, failing);
        assert.match(run.err, said, failing);
      }
    }

    const silent = await deploy(['--yes'], { wrangler: { ...existing(), [VIEW_COMMAND]: { ...FAILED, stdout: ' \n' } } });
    assert.equal(silent.err, 'エラー: wrangler が失敗しました');
  });

  it('passes on an error that is not its own, as when npx cannot be started', async () => {
    const run = await deploy(['--yes'], { broken: new UsageError('npx を実行できません') });

    assert.equal(run.code, 2);
    assert.match(run.err, /npx を実行できません/);
    assert.equal(fs.existsSync(run.calls[0].dir), false);
  });

  it('says what to do after a failed first deploy, by how far it got', async () => {
    // Before the upload, wrangler may have made the database. A rerun cannot make it twice, and one of that name may be in use.
    const fresh = await deploy(['--name', 'team', '--yes'], { wrangler: { [statusOf('team')]: NO_WORKER, [DEPLOY]: FAILED } });
    assert.equal(
      fresh.err,
      'エラー: デプロイを中止しました。上の wrangler のエラーを直してもう一度実行してください。再実行で D1「team-db」や R2「team-storage」が既にあると出た場合、今回の失敗で残った空のものなら削除して再実行し、以前から使っているものなら消さずに --name で別の名前を指定してください'
    );

    // A Worker that exists uses its database: nothing there is left over.
    const again = await deploy(['--yes'], { wrangler: { ...stopped(), [DEPLOY]: FAILED } });
    assert.equal(again.err, 'エラー: デプロイを中止しました。上の wrangler のエラーを確認して、もう一度実行してください');

    // After the upload the Worker is public. The rerun may be an update, which does not mention the administrator.
    const interrupted = await deploy([], {
      interactive: true,
      answer: 'yes',
      wrangler: { [STATUS_COMMAND]: NO_WORKER, [MIGRATE]: FAILED },
    });
    assert.equal(interrupted.code, 1);
    assert.equal(interrupted.out, 'token : ' + interrupted.setup);
    assert.ok(interrupted.setup && !interrupted.err.includes(interrupted.setup));
    const unfinished =
      'エラー: デプロイを中止しました。Worker の公開は済みましたが、マイグレーションが終わっていません。上の wrangler のエラーを確認してもう一度実行してください。最初に登録した人が管理者になります。完了したらすぐに https://tasklog.example.workers.dev を開いて、管理者を登録してください';
    for (const wrangler of [{ [STATUS_COMMAND]: NO_WORKER }, stopped()]) {
      const run = await deploy(['--yes'], { wrangler: { ...wrangler, [MIGRATE]: FAILED } });
      assert.equal(run.err, unfinished);
    }
  });

  it('sends traffic to the version wrangler reported last', async () => {
    const uploads = [
      { type: 'version-upload', version_id: 'version-1' },
      { type: 'version-upload', version_id: 'version-2' },
    ];
    const run = await deploy(['--yes'], { wrangler: existing(), reports: { [UPLOAD]: uploads } });

    assert.equal(run.code, 0);
    assert.equal(run.calls.at(-2)!.command, SWITCH);
  });

  it('sends no traffic to a version it cannot identify', async () => {
    const reports = [{}, { [UPLOAD]: { type: 'version-upload', version_id: '' } }, { [UPLOAD]: { type: 'version-upload', version_id: 7 } }];
    for (const report of reports) {
      const run = await deploy(['--yes'], { wrangler: existing(), reports: report });

      assert.equal(run.code, 1);
      assert.equal(run.calls.at(-2)!.command, UPLOAD);
      assert.match(run.err, /アップロードした版を読み取れませんでした/);
    }
  });

  it('asks before deploying at a terminal, and deploys nothing on any answer but yes', async () => {
    const declined = await deploy([], { wrangler: existing(), interactive: true, answer: 'n' });
    assert.equal(declined.code, 1);
    assert.equal(declined.err, '中止しました');
    assert.equal(declined.calls.length, 3);
    assert.deepEqual(declined.asked, [`Worker「tasklog」を Tasklog ${VERSION} に更新します。実行しますか？ [y/N] `]);

    for (const answer of ['yep', 'nay', 'no way, yes']) {
      const nearly = await deploy([], { wrangler: existing(), interactive: true, answer });
      assert.equal(nearly.calls.length, 3, answer);
    }

    for (const answer of ['y', ' YES ']) {
      const agreed = await deploy([], { wrangler: existing(), interactive: true, answer });
      assert.equal(agreed.code, 0);
      // It looks again once the person agrees, since the question can wait for minutes.
      assert.deepEqual(
        agreed.calls.map((call) => call.command),
        [STATUS_COMMAND, VIEW_COMMAND, TABLES_COMMAND, STATUS_COMMAND, VIEW_COMMAND, TABLES_COMMAND, ...LEGACY_UPDATE]
      );
      // Looking again starts without the ids. The steps that follow must have them back.
      for (const call of agreed.calls.slice(-3)) {
        assert.deepEqual(call.config.d1_databases, [
          { binding: 'DB', migrations_dir: path.join(server, 'migrations'), database_id: 'db-in-use' },
        ]);
        assert.deepEqual(call.config.r2_buckets, [{ binding: 'STORAGE', bucket_name: 'bucket-in-use' }]);
      }
    }
  });

  it('deploys nothing when the Worker changed while the question waited', async () => {
    const moved = TASKLOG_BINDINGS.map((binding) => (binding.name === 'DB' ? { ...binding, database_id: 'db-of-another' } : binding));
    const rebucketed = TASKLOG_BINDINGS.map((binding) => (binding.name === 'STORAGE' ? { ...binding, bucket_name: 'other' } : binding));
    const relocated = TASKLOG_BINDINGS.map((binding) => (binding.name === 'STORAGE' ? { ...binding, jurisdiction: 'eu' } : binding));
    const changes: Record<string, Ran | Ran[]>[] = [
      { ...existing(), [VIEW_COMMAND]: [view(TASKLOG_BINDINGS), view(moved)] },
      { ...existing(), [VIEW_COMMAND]: [view(TASKLOG_BINDINGS), view(rebucketed)] },
      { ...existing(), [VIEW_COMMAND]: [view(TASKLOG_BINDINGS), view(relocated)] },
      { ...existing(), [STATUS_COMMAND]: [STATUS, NO_WORKER] },
      { ...existing(), [STATUS_COMMAND]: [NO_WORKER, STATUS] },
      { ...stopped(), [TABLES_COMMAND]: [EMPTY, MIGRATED] },
      // Someone else's deploy landed meanwhile, on the same database and bucket.
      {
        ...existing(),
        [STATUS_COMMAND]: [STATUS, { ...OK, stdout: JSON.stringify({ versions: [{ version_id: 'version-9', percentage: 100 }] }) }],
        'versions view version-9 --name tasklog --json': view(TASKLOG_BINDINGS),
      },
    ];
    for (const wrangler of changes) {
      const run = await deploy([], { wrangler, interactive: true, answer: 'y' });

      assert.equal(run.code, 1);
      assert.match(run.err, /確認中に Worker の状態が変わったため中止しました。もう一度実行してください/);
      assert.equal(run.asked.length, 1);
      assert.deepEqual(
        run.calls.filter((call) => !call.captured),
        []
      );
    }
  });

  it('says which of the three deploys it is about to run', async () => {
    const fresh = await deploy([], { wrangler: { [STATUS_COMMAND]: NO_WORKER }, interactive: true });
    assert.deepEqual(fresh.asked, [`Worker「tasklog」と D1・R2 を新しく作り、Tasklog ${VERSION} をデプロイします。実行しますか？ [y/N] `]);

    const again = await deploy([], { wrangler: stopped(), interactive: true });
    assert.deepEqual(again.asked, [
      `Worker「tasklog」は初回デプロイ途中です。Tasklog ${VERSION} のデプロイと workers.dev・cron の設定をやり直します。実行しますか？ [y/N] `,
    ]);
  });

  it('needs --yes away from a terminal', async () => {
    const run = await deploy([], { wrangler: existing() });

    assert.equal(run.code, 2);
    assert.match(run.err, /--yes を付けてください/);
    assert.equal(run.calls.length, 0);
  });

  it('leaves no config behind, whether it deploys, stops or is turned down', async () => {
    const runs = [
      await deploy(['--yes'], { wrangler: existing() }),
      await deploy(['--yes'], { wrangler: { ...existing(), [MIGRATE]: FAILED } }),
      await deploy([], { wrangler: existing(), interactive: true, answer: 'n' }),
    ];

    for (const run of runs) {
      assert.match(run.calls[0].dir, /tasklog-deploy-/);
      assert.equal(fs.existsSync(run.calls[0].dir), false);
    }
  });

  it('prints its help without running wrangler', async () => {
    for (const flag of ['--help', '-h']) {
      const run = await deploy([flag]);

      assert.equal(run.code, 0);
      assert.match(run.out, /tasklog deploy \[--name <Worker 名>\] \[--yes\]/);
      assert.equal(run.calls.length, 0);
    }
  });

  it('gives wrangler whole paths, since wrangler reads them from the folder of its config', async () => {
    const run = await deploy(['--yes'], { server: path.relative(process.cwd(), server), wrangler: existing() });

    assert.equal(run.code, 0);
    assert.equal(run.calls[0].config.main, path.join(server, 'ssr', 'index.js'));

    // The fake wrangler above refuses a folder that starts from here, as TMPDIR may.
    const { TMPDIR } = process.env;
    process.env.TMPDIR = path.relative(process.cwd(), scratch);
    try {
      assert.equal((await deploy(['--yes'], { wrangler: existing() })).code, 0);
    } finally {
      // Assigning undefined would leave the text "undefined" there.
      if (TMPDIR === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = TMPDIR;
    }
  });

  it('refuses a packaged build whose config it cannot read', async () => {
    const broken = path.join(scratch, 'broken');
    fs.mkdirSync(path.join(broken, 'ssr'), { recursive: true });
    // Cut short, or without the entry point the Worker starts from.
    for (const config of ['{ "name": "tasklog"', '{}', '{ "main": "" }', 'null']) {
      fs.writeFileSync(path.join(broken, 'ssr', 'wrangler.json'), config);
      const run = await deploy(['--yes'], { server: broken });

      assert.equal(run.code, 2);
      assert.match(run.err, /wrangler\.json を読み取れません/);
      assert.equal(run.calls.length, 0);
    }
  });

  it('says where to get the build when the CLI was not installed from npm', async () => {
    const out: string[] = [];
    const io = { env: {}, err: (text: string) => void out.push(text), out: () => {}, interactive: false } as unknown as Io;

    assert.equal(await main(['deploy', '--yes'], io), 2);
    assert.match(out.join('\n'), /npx tasklog-cli@latest deploy/);
  });
});
