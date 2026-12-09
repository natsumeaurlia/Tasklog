import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Io, Ran } from '../../cli/src/io.ts';
import { main } from '../../cli/src/main.ts';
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

/** What a Worker deployed by Void binds, with a secret and two variables set on it afterwards. */
const TASKLOG_BINDINGS = [
  { name: 'AI', type: 'ai' },
  { name: 'ASSETS', type: 'assets' },
  { name: 'DB', type: 'd1', database_id: 'db-in-use' },
  { name: 'STORAGE', type: 'r2_bucket', bucket_name: 'bucket-in-use' },
  { name: 'GITHUB_TOKEN', type: 'secret_text' },
  { name: 'APP_URL', type: 'plain_text', text: 'https://tasklog.example.com' },
  { name: 'LIMITS', type: 'json', json: { issues: 100 } },
  { name: '__VOID_VERSION_METADATA', type: 'version_metadata' },
];

const view = (bindings: unknown[]): Ran => ({ ...OK, stdout: JSON.stringify({ id: 'version-1', resources: { bindings } }) });

interface Call {
  /** The wrangler arguments, without the config path. */
  command: string;
  /** The config wrangler was pointed at, read while the command still had it on disk. */
  config: Record<string, unknown>;
  /** Whether the output was kept from the person, as it is for a lookup. */
  captured: boolean;
}

interface Deploy {
  code: number;
  out: string;
  err: string;
  calls: Call[];
  asked: string[];
}

/** What wrangler writes to its report file after each command that changes the Worker. */
const REPORTS: Record<string, unknown> = {
  deploy: { type: 'deploy', targets: ['https://tasklog.example.workers.dev', 'schedule: 0 * * * *'] },
  'versions upload': { type: 'version-upload', version_id: 'version-2' },
};

interface Options {
  /** What wrangler answers, by the command it was given. Unlisted commands succeed. */
  wrangler?: Record<string, Ran>;
  /** What wrangler writes to its report file, by command, in place of REPORTS. A list is written entry by entry. */
  reports?: Record<string, unknown>;
  interactive?: boolean;
  answer?: string;
  /** The packaged build to deploy, in place of the one above. */
  server?: string;
}

async function deploy(argv: string[], options: Options = {}): Promise<Deploy> {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Call[] = [];
  const asked: string[] = [];
  const refuse = () => {
    throw new Error('A deploy talks to no Tasklog server');
  };
  const io: Io = {
    env: { TASKLOG_SERVER_DIR: options.server ?? server },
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
    run(program, args, captured, env) {
      assert.equal(program, 'npx');
      assert.deepEqual(args.slice(0, 2), ['--yes', 'wrangler@4.142.0']);
      const rest = args.slice(2);
      const at = rest.indexOf('--config');
      // Without its own config, wrangler takes the account from any config near the working directory.
      assert.ok(at >= 0, `${rest.join(' ')} runs without --config`);
      const command = rest.slice(0, at).join(' ');
      calls.push({ command, config: JSON.parse(fs.readFileSync(rest[at + 1], 'utf8')) as Record<string, unknown>, captured });
      const ran = options.wrangler?.[command] ?? OK;
      const report = (options.reports ?? REPORTS)[command];
      if (ran.status === 0 && report !== undefined) {
        assert.ok(env?.WRANGLER_OUTPUT_FILE_PATH, `${command} runs without a report file`);
        const entries = [{ type: 'wrangler-session' }, ...[report].flat()];
        fs.appendFileSync(env.WRANGLER_OUTPUT_FILE_PATH, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
      }
      return ran;
    },
  };
  const code = await main(['deploy', ...argv], io);
  return { code, out: out.join('\n'), err: err.join('\n'), calls, asked };
}

const STATUS_COMMAND = 'deployments status --name tasklog --json';
const VIEW_COMMAND = 'versions view version-1 --name tasklog --json';
/** The question that tells an install whose first deploy finished from one that stopped after its upload. */
const MIGRATED_COMMAND =
  "d1 execute DB --remote --json --command SELECT COUNT(*) AS found FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'";
const migrated = (count: number): Ran => ({ ...OK, stdout: JSON.stringify([{ results: [{ found: count }], success: true }]) });
const MIGRATE = 'd1 migrations apply DB --remote';
const UPLOAD = 'versions upload';
const SWITCH = 'versions deploy version-2@100% --yes';
const existing = (bindings: unknown[] = TASKLOG_BINDINGS) => ({
  [STATUS_COMMAND]: STATUS,
  [VIEW_COMMAND]: view(bindings),
  [MIGRATED_COMMAND]: migrated(1),
});

describe('tasklog deploy', () => {
  it('creates a new install: uploads first so wrangler makes the database, then migrates it', async () => {
    const run = await deploy(['--yes'], { wrangler: { [STATUS_COMMAND]: NO_WORKER } });

    assert.equal(run.code, 0);
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, 'deploy', MIGRATE]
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
    assert.deepEqual(config.triggers, { crons: ['0 * * * *'] });
    assert.equal(config.keep_vars, true);
    assert.equal('account_id' in config, false);
    assert.equal(
      run.out,
      `Tasklog ${VERSION} をデプロイしました。最初に登録した人が管理者になります。すぐに https://tasklog.example.workers.dev を開いて、管理者を登録してください。`
    );
  });

  it('updates an install on the database and bucket it already uses, migrating before the upload', async () => {
    const run = await deploy(['--yes'], { wrangler: existing() });

    assert.equal(run.code, 0);
    // No `wrangler deploy` here: it would turn workers.dev back on for an install that turned it off.
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND, MIGRATED_COMMAND, MIGRATE, UPLOAD, SWITCH]
    );
    assert.deepEqual(
      run.calls.map((call) => call.captured),
      [true, true, true, false, false, false]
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
  });

  it('finishes a first deploy that stopped after its upload, on the database that upload made', async () => {
    const run = await deploy(['--yes'], { wrangler: { ...existing(), [MIGRATED_COMMAND]: migrated(0) } });

    assert.equal(run.code, 0);
    // An update here would leave the Worker without its address and its schedule: only `wrangler deploy` sets them.
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND, MIGRATED_COMMAND, 'deploy', MIGRATE]
    );
    assert.deepEqual(run.calls[3].config.d1_databases, [
      { binding: 'DB', migrations_dir: path.join(server, 'migrations'), database_id: 'db-in-use' },
    ]);
    assert.deepEqual(run.calls[3].config.r2_buckets, [{ binding: 'STORAGE', bucket_name: 'bucket-in-use' }]);
    assert.match(run.out, /をデプロイしました。.*https:\/\/tasklog\.example\.workers\.dev/);
  });

  it('points at what wrangler printed when the report names no address', async () => {
    const run = await deploy(['--yes'], {
      wrangler: { [STATUS_COMMAND]: NO_WORKER },
      reports: { deploy: { type: 'deploy', targets: ['schedule: 0 * * * *'] } },
    });

    assert.equal(run.code, 0);
    assert.match(run.out, /すぐに上の URL を開いて/);
  });

  it('stops when it cannot tell whether the database was migrated', async () => {
    const run = await deploy(['--yes'], { wrangler: { ...existing(), [MIGRATED_COMMAND]: { ...OK, stdout: '[]' } } });

    assert.equal(run.code, 1);
    assert.match(run.err, /データベースの状態を読み取れませんでした/);
    assert.equal(run.calls.at(-1)!.command, MIGRATED_COMMAND);
  });

  it('deploys to the Worker named with --name', async () => {
    const run = await deploy(['--name', 'team-tasklog', '--yes'], {
      wrangler: { 'deployments status --name team-tasklog --json': NO_WORKER },
    });

    assert.equal(run.code, 0);
    assert.deepEqual(
      run.calls.map((call) => call.config.name),
      ['team-tasklog', 'team-tasklog', 'team-tasklog']
    );
  });

  it('refuses a name Cloudflare would not take, before running wrangler', async () => {
    const run = await deploy(['--name', 'Team_Tasklog', '--yes']);

    assert.equal(run.code, 2);
    assert.match(run.err, /--name は英小文字・数字・ハイフンで指定してください/);
    assert.equal(run.calls.length, 0);
  });

  it('takes no arguments but its options', async () => {
    const run = await deploy(['production', '--yes']);

    assert.equal(run.code, 2);
    assert.match(run.err, /引数が多すぎます: production/);
    assert.equal(run.calls.length, 0);
  });

  it('refuses a Worker with a binding the update would remove, and names it', async () => {
    const run = await deploy(['--yes'], { wrangler: existing([...TASKLOG_BINDINGS, { name: 'EMAIL', type: 'send_email' }]) });

    assert.equal(run.code, 1);
    assert.match(run.err, /外れる設定があります: EMAIL。リポジトリを clone して bun run deploy/);
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND]
    );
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
    ];
    for (const bindings of others) {
      const run = await deploy(['-y'], { wrangler: existing(bindings) });

      assert.equal(run.code, 1);
      assert.match(run.err, /Worker「tasklog」は Tasklog のものではないようです/);
      assert.equal(run.calls.length, 2);
    }
  });

  it('stops at a binding it cannot read, since the update could be about to remove it', async () => {
    const run = await deploy(['--yes'], { wrangler: existing([...TASKLOG_BINDINGS, { type: 'send_email' }]) });

    assert.equal(run.code, 1);
    assert.match(run.err, /Worker「tasklog」の設定を読み取れませんでした/);
    assert.equal(run.calls.length, 2);
  });

  it('refuses a Worker that splits its traffic between versions, which may not share a database', async () => {
    const split = { id: 'deployment-1', versions: [{ version_id: 'version-1' }, { version_id: 'version-0' }] };
    const run = await deploy(['--yes'], { wrangler: { ...existing(), [STATUS_COMMAND]: { ...OK, stdout: JSON.stringify(split) } } });

    assert.equal(run.code, 1);
    assert.match(run.err, /稼働中の版を 1 つに決められません/);
    assert.equal(run.calls.length, 1);
  });

  it('stops when it cannot tell whether the Worker exists, showing what wrangler said', async () => {
    const run = await deploy(['--yes'], {
      wrangler: { [STATUS_COMMAND]: { status: 1, stdout: '', stderr: 'You are not authenticated. Please run `wrangler login`.' } },
    });

    assert.equal(run.code, 1);
    assert.match(run.err, /You are not authenticated/);
    assert.equal(run.calls.length, 1);
  });

  it('stops at the step wrangler fails, so a failed migration is never followed by the upload', async () => {
    const run = await deploy(['--yes'], { wrangler: { ...existing(), [MIGRATE]: FAILED } });

    assert.equal(run.code, 1);
    assert.deepEqual(
      run.calls.map((call) => call.command),
      [STATUS_COMMAND, VIEW_COMMAND, MIGRATED_COMMAND, MIGRATE]
    );
    assert.match(run.err, /デプロイを中止しました/);
  });

  it('sends traffic to the version wrangler reported last', async () => {
    const uploads = [
      { type: 'version-upload', version_id: 'version-1' },
      { type: 'version-upload', version_id: 'version-2' },
    ];
    const run = await deploy(['--yes'], { wrangler: existing(), reports: { [UPLOAD]: uploads } });

    assert.equal(run.code, 0);
    assert.equal(run.calls.at(-1)!.command, SWITCH);
  });

  it('sends no traffic to a version it cannot identify', async () => {
    const run = await deploy(['--yes'], { wrangler: existing(), reports: {} });

    assert.equal(run.code, 1);
    assert.equal(run.calls.at(-1)!.command, UPLOAD);
    assert.match(run.err, /アップロードした版を読み取れませんでした/);
  });

  it('asks before deploying at a terminal, and deploys nothing on any answer but yes', async () => {
    const declined = await deploy([], { wrangler: existing(), interactive: true, answer: 'n' });
    assert.equal(declined.code, 1);
    assert.equal(declined.err, '中止しました');
    assert.equal(declined.calls.length, 3);
    assert.deepEqual(declined.asked, [`Worker「tasklog」を Tasklog ${VERSION} に更新します。実行しますか？ [y/N] `]);

    const nearly = await deploy([], { wrangler: existing(), interactive: true, answer: 'yep' });
    assert.equal(nearly.calls.length, 3);

    for (const answer of ['y', ' YES ']) {
      const agreed = await deploy([], { wrangler: existing(), interactive: true, answer });
      assert.equal(agreed.code, 0);
      assert.equal(agreed.calls.length, 6);
    }
  });

  it('says which of the three deploys it is about to run', async () => {
    const fresh = await deploy([], { wrangler: { [STATUS_COMMAND]: NO_WORKER }, interactive: true });
    assert.deepEqual(fresh.asked, [`Worker「tasklog」と D1・R2 を新しく作り、Tasklog ${VERSION} をデプロイします。実行しますか？ [y/N] `]);

    const stopped = await deploy([], { wrangler: { ...existing(), [MIGRATED_COMMAND]: migrated(0) }, interactive: true });
    assert.deepEqual(stopped.asked, [
      `Worker「tasklog」は最初のデプロイが終わっていません。Tasklog ${VERSION} のデプロイをやり直します。実行しますか？ [y/N] `,
    ]);
  });

  it('needs --yes away from a terminal', async () => {
    const run = await deploy([], { wrangler: existing() });

    assert.equal(run.code, 2);
    assert.match(run.err, /--yes を付けてください/);
    assert.equal(run.calls.length, 0);
  });

  it('leaves no config behind, whether it deploys, stops or is turned down', async () => {
    const left = () =>
      fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith('tasklog-deploy-') && !entry.startsWith('tasklog-deploy-test-'));
    const before = left();
    await deploy(['--yes'], { wrangler: existing() });
    await deploy(['--yes'], { wrangler: { ...existing(), [MIGRATE]: FAILED } });
    await deploy([], { wrangler: existing(), interactive: true, answer: 'n' });

    assert.deepEqual(left(), before);
  });

  it('prints its help without running wrangler', async () => {
    const run = await deploy(['--help']);

    assert.equal(run.code, 0);
    assert.match(run.out, /tasklog deploy \[--name <Worker 名>\] \[--yes\]/);
    assert.equal(run.calls.length, 0);
  });

  it('refuses a packaged build whose config it cannot read', async () => {
    const broken = path.join(scratch, 'broken');
    fs.mkdirSync(path.join(broken, 'ssr'), { recursive: true });
    fs.writeFileSync(path.join(broken, 'ssr', 'wrangler.json'), '{ "name": "tasklog"');
    const run = await deploy(['--yes'], { server: broken });

    assert.equal(run.code, 2);
    assert.match(run.err, /wrangler\.json を読み取れません/);
    assert.equal(run.calls.length, 0);
  });

  it('says where to get the build when the CLI was not installed from npm', async () => {
    const out: string[] = [];
    const io = { env: {}, err: (text: string) => void out.push(text), out: () => {}, interactive: false } as unknown as Io;

    assert.equal(await main(['deploy', '--yes'], io), 2);
    assert.match(out.join('\n'), /npx tasklog-cli@latest deploy/);
  });
});
