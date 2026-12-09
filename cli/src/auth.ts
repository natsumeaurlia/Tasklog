import { hostname } from 'node:os';
import { ApiError, UsageError, send } from '../../spec/client.ts';
import type { Transport } from '../../spec/client.ts';
import { VERSION } from '../../spec/version.ts';
import { flagOn, flagValue, parseArgs } from './args.ts';
import { configPath, loadConfig, removeConfig, resolveSettings, saveConfig } from './config.ts';
import type { Io } from './io.ts';

const HELP = [
  '接続先の Tasklog と API キーを設定します。',
  '',
  '使い方:',
  '  tasklog auth login [--url <URL>] [--with-token] [--project <キー>]',
  '  tasklog auth status',
  '  tasklog auth logout',
  '',
  'login のオプション:',
  '  --url <URL>        Tasklog の URL（例: https://tasklog.example.com）',
  '  --with-token       API キーを標準入力から読み込む（例: tasklog auth login --url <URL> --with-token < key.txt）',
  '  --project <キー>   -p を省略したときに使うプロジェクト',
  '',
  '端末から --with-token なしで login すると、ブラウザで許可して API キーを発行します。',
  'API キーは画面右上のメニュー「個人設定・APIキー」で確認できます。',
  '環境変数 TASKLOG_URL / TASKLOG_API_KEY / TASKLOG_PROJECT を設定している場合は、そちらが優先されます。',
].join('\n');

const EXPIRED = '時間切れです。もう一度 tasklog auth login を実行してください';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

interface Me {
  user: { user_id: string; name: string; role: string } | null;
}

interface Started {
  device_code: string;
  user_code: string;
  verification_path: string;
  expires_in: number;
  interval: number;
}

interface Collected {
  status: 'pending' | 'approved' | 'denied' | 'expired';
  api_key?: string;
  expires_at?: string | null;
}

/** How a browser sign-in ended: with a key, refused with a message, or not offered by the server at all. */
type BrowserLogin = { apiKey: string; expiresAt: string | null } | { failed: string } | { unsupported: true };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const stringIn = (data: Record<string, unknown>, key: string) => (typeof data[key] === 'string' ? data[key] : undefined);
const positiveIn = (data: Record<string, unknown>, key: string) =>
  typeof data[key] === 'number' && Number.isFinite(data[key]) && data[key] > 0 ? data[key] : undefined;

function parseStarted(data: unknown): Started | null {
  if (!isRecord(data)) return null;
  const [device_code, user_code, verification_path] = ['device_code', 'user_code', 'verification_path'].map((key) => stringIn(data, key));
  const [expires_in, interval] = ['expires_in', 'interval'].map((key) => positiveIn(data, key));
  if (!device_code || !user_code || !verification_path || !expires_in || !interval) return null;
  return { device_code, user_code, verification_path, expires_in, interval };
}

function parseCollected(data: unknown): Collected | null {
  if (!isRecord(data)) return null;
  const { status } = data;
  if (status !== 'pending' && status !== 'approved' && status !== 'denied' && status !== 'expired') return null;
  return { status, api_key: stringIn(data, 'api_key'), expires_at: stringIn(data, 'expires_at') ?? null };
}

const maskKey = (key: string): string => `${key.slice(0, 7)}${'*'.repeat(8)}`;

/** Polls a sign-in until the browser decides or the request lapses at `deadline`. */
async function pollLogin(transport: Transport, io: Io, started: Started, deadline: number): Promise<BrowserLogin> {
  const intervalSec = Math.max(1, started.interval);
  let waitMs = intervalSec * 1000;
  for (;;) {
    if (deadline - io.now() <= waitMs) return { failed: EXPIRED };
    await io.sleep(waitMs);
    // A sleep can outlast what it asked for, as when the computer sleeps meanwhile.
    if (io.now() >= deadline) return { failed: EXPIRED };
    waitMs = intervalSec * 1000;
    let rawAnswer: unknown;
    try {
      rawAnswer = await send(transport, {
        method: 'POST',
        path: '/api/cli-auth/token',
        query: {},
        body: { device_code: started.device_code },
        // Node takes whole milliseconds only.
        signal: AbortSignal.timeout(Math.max(1, Math.ceil(deadline - io.now()))),
      });
    } catch (err) {
      // Whatever stopped the poll, the request it asked about is gone by now.
      if (io.now() >= deadline) return { failed: EXPIRED };
      if (err instanceof ApiError && err.status === 404) return { failed: EXPIRED };
      if (!(err instanceof ApiError && err.status === 429)) throw err;
      waitMs = Math.max(1, err.retryAfter ?? intervalSec) * 1000;
      continue;
    }
    const answer = parseCollected(rawAnswer);
    if (!answer) return { failed: 'サーバーから正しい認証応答を受け取れませんでした' };
    if (answer.status === 'approved' && answer.api_key) return { apiKey: answer.api_key, expiresAt: answer.expires_at ?? null };
    if (answer.status === 'denied') return { failed: 'ブラウザで拒否されました' };
    if (answer.status === 'expired') return { failed: EXPIRED };
  }
}

/** Starts a sign-in, shows where to approve it, and polls until the browser decides or the request lapses. */
async function browserLogin(url: string, io: Io): Promise<BrowserLogin> {
  const transport = io.connect({ url });
  let rawStarted: unknown;
  try {
    rawStarted = await send(transport, {
      method: 'POST',
      path: '/api/cli-auth/requests',
      query: {},
      body: { client_name: hostname(), client_version: VERSION },
    });
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return { unsupported: true };
    throw err;
  }
  const started = parseStarted(rawStarted);
  if (!started) return { failed: 'サーバーから正しいログイン開始応答を受け取れませんでした' };
  // The request lapses `expires_in` after the server answered: every wait and every poll ends by then.
  const deadline = io.now() + started.expires_in * 1000;

  let target: URL;
  try {
    target = new URL(started.verification_path, `${url}/`);
  } catch {
    return { failed: `サーバーが不正な確認先 URL を返したため、中止しました: ${started.verification_path}` };
  }
  if (target.origin !== new URL(url).origin || (target.pathname !== '/cli-auth' && !target.pathname.startsWith('/cli-auth/'))) {
    return { failed: `サーバーが別の場所での許可を求めたため、中止しました: ${target.href}` };
  }
  io.err('ブラウザで次の URL を開き、表示された確認コードが一致することを確かめて許可してください。');
  io.err(`  ${target.href}`);
  io.err(`確認コード: ${started.user_code}`);
  if (!io.env.SSH_CONNECTION && !io.env.SSH_TTY) await io.openBrowser(target.href);
  return pollLogin(transport, io, started, deadline);
}

async function login(argv: readonly string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, [{ name: 'url' }, { name: 'with-token', boolean: true }, { name: 'project', short: 'p' }]);
  const saved = loadConfig(io.env);

  let url = flagValue(parsed, 'url') ?? io.env.TASKLOG_URL ?? saved.url;
  if (!url && io.interactive) url = (await io.ask('Tasklog の URL: ')).trim();
  if (!url) throw new UsageError('--url で Tasklog の URL を指定してください');
  if (!/^https?:\/\//.test(url)) url = `https://${url}`;
  url = url.replace(/\/+$/, '');

  let apiKey: string;
  let expiresAt: string | null = null;
  if (flagOn(parsed, 'with-token')) apiKey = (await io.readInput()).trim();
  else if (io.interactive) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new UsageError(`Tasklog の URL が正しくありません: ${url}`);
    }
    if (parsedUrl.protocol === 'http:' && !LOOPBACK_HOSTS.has(parsedUrl.hostname)) {
      io.err('この接続は暗号化されません。API キーが盗聴されるおそれがあります');
    }
    const result = await browserLogin(url, io);
    if ('failed' in result) {
      io.err(`エラー: ${result.failed}`);
      return 1;
    }
    if ('unsupported' in result) {
      io.err('この Tasklog はブラウザでのログインに対応していません。API キーを入力してください');
      apiKey = (await io.ask('API キー（入力は表示されません）: ', true)).trim();
    } else {
      ({ apiKey, expiresAt } = result);
    }
  } else throw new UsageError('端末以外から実行するときは --with-token を付けて、API キーを標準入力から渡してください');
  if (!apiKey) throw new UsageError('API キーが空です');

  const me = (await send(io.connect({ url, apiKey }), { method: 'GET', path: '/api/auth/me', query: {} })) as Me;
  if (!me.user) throw new UsageError('API キーが正しくありません。画面右上のメニュー「個人設定・APIキー」で確認してください');

  // Approving in the browser can take minutes, and another command may have saved meanwhile: read the file again
  // and save over it. There is no lock; as in tasklog 2.2, the last one to save wins.
  saveConfig(io.env, { url, apiKey, project: flagValue(parsed, 'project') ?? loadConfig(io.env).project });
  io.out(`${url} に ${me.user.name}（${me.user.user_id}）としてログインしました`);
  io.out(`設定を保存しました: ${configPath(io.env)}`);
  if (expiresAt) io.out(`API キーの有効期限: ${expiresAt.slice(0, 10)}`);
  return 0;
}

async function status(io: Io): Promise<number> {
  const { url, apiKey, project } = resolveSettings(io.env);
  if (!url || !apiKey) {
    io.err('ログインしていません。tasklog auth login を実行してください');
    return 1;
  }
  const me = (await send(io.connect({ url, apiKey }), { method: 'GET', path: '/api/auth/me', query: {} })) as Me;
  io.out(`URL: ${url}`);
  io.out(`API キー: ${maskKey(apiKey)}（${io.env.TASKLOG_API_KEY ? '環境変数 TASKLOG_API_KEY' : configPath(io.env)}）`);
  if (project) io.out(`既定のプロジェクト: ${project}`);
  if (!me.user) {
    io.err('この API キーでは認証できません');
    return 1;
  }
  io.out(`ユーザー: ${me.user.name}（${me.user.user_id}、${me.user.role}）`);
  return 0;
}

export async function auth(argv: readonly string[], io: Io): Promise<number> {
  const action = argv.at(0);
  const rest = argv.slice(1);
  if (action === 'login' && !rest.includes('--help') && !rest.includes('-h')) return login(rest, io);
  if (action === 'status') return status(io);
  if (action === 'logout') {
    removeConfig(io.env);
    io.out('保存した接続先と API キーを削除しました');
    return 0;
  }
  if (action !== undefined && action !== 'login' && action !== '--help' && action !== '-h') {
    throw new UsageError(`不明なサブコマンドです: auth ${action}。login / status / logout のいずれかを指定してください`);
  }
  io.out(HELP);
  return 0;
}
