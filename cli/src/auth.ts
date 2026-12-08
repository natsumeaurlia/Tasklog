import { hostname } from 'node:os';
import { ApiError, UsageError, send } from '../../spec/client.ts';
import type { Transport } from '../../spec/client.ts';
import { VERSION } from '../../spec/version.ts';
import { flagOn, flagValue, parseArgs } from './args.ts';
import {
  activeProfileName,
  checkProfileName,
  configPath,
  hasProfile,
  holdsProfiles,
  loadConfig,
  profileNameFor,
  profileNames,
  removeConfig,
  resolveSettings,
  updateConfig,
} from './config.ts';
import type { Config } from './config.ts';
import type { Io } from './io.ts';

const HELP = [
  '接続先の Tasklog と API キーを設定します。',
  '',
  '使い方:',
  '  tasklog auth login [<URL>] [--profile <名前>] [--project <キー>] [--no-browser] [--with-token]',
  '  tasklog auth status',
  '  tasklog auth switch <名前>',
  '  tasklog auth logout [--profile <名前>] [--all]',
  '',
  'login は、ブラウザで許可すると API キーを発行して保存します。ブラウザを開けない環境では、表示された URL を別の端末で開いて許可します。',
  '',
  'login のオプション:',
  '  <URL>, --url <URL>  Tasklog の URL（例: https://tasklog.example.com）',
  '  --profile <名前>    保存する接続先の名前（省略時は URL のホスト名）',
  '  --project <キー>    -p を省略したときに使うプロジェクト',
  '  --no-browser        ブラウザを自動で開かない',
  '  --with-token        API キーを標準入力から読み込む（例: tasklog auth login <URL> --with-token < key.txt）',
  '',
  'logout のオプション:',
  '  --profile <名前>    削除する接続先（省略時は使用中の接続先）',
  '  --all               保存したすべての接続先を削除する',
  '',
  'API キーは画面右上のメニュー「個人設定・APIキー」でも発行できます。',
  '環境変数 TASKLOG_URL / TASKLOG_API_KEY / TASKLOG_PROJECT を設定している場合は、そちらが優先されます。',
  '環境変数 TASKLOG_PROFILE で、tasklog auth switch で選んだものとは別の接続先を使えます。',
].join('\n');

const EXPIRED = '時間切れです。もう一度 tasklog auth login を実行してください';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

interface MeUser {
  user_id: string;
  name: string;
  role: string;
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

function parseMeUser(data: unknown): MeUser | null {
  if (!isRecord(data) || !isRecord(data.user)) return null;
  const { user_id: userId, name, role } = data.user;
  if (typeof userId !== 'string' || typeof name !== 'string' || typeof role !== 'string') return null;
  return { user_id: userId, name, role };
}

function parseStarted(data: unknown): Started | null {
  if (!isRecord(data)) return null;
  if (
    typeof data.device_code !== 'string' ||
    data.device_code === '' ||
    typeof data.user_code !== 'string' ||
    data.user_code === '' ||
    typeof data.verification_path !== 'string' ||
    data.verification_path === '' ||
    typeof data.expires_in !== 'number' ||
    !Number.isFinite(data.expires_in) ||
    data.expires_in <= 0 ||
    typeof data.interval !== 'number' ||
    !Number.isFinite(data.interval) ||
    data.interval <= 0
  ) {
    return null;
  }
  return {
    device_code: data.device_code,
    user_code: data.user_code,
    verification_path: data.verification_path,
    expires_in: data.expires_in,
    interval: data.interval,
  };
}

function parseCollected(data: unknown): Collected | null {
  if (!isRecord(data)) return null;
  const { status } = data;
  if (status !== 'pending' && status !== 'approved' && status !== 'denied' && status !== 'expired') return null;
  return {
    status,
    api_key: typeof data.api_key === 'string' ? data.api_key : undefined,
    expires_at: typeof data.expires_at === 'string' ? data.expires_at : null,
  };
}

const maskKey = (key: string): string => `${key.slice(0, 7)}${'*'.repeat(8)}`;

/** The URL as typed, with `https://` added when it names no scheme and without a trailing slash. */
function normalizeUrl(input: string): string {
  const url = (/^https?:\/\//.test(input) ? input : `https://${input}`).replace(/\/+$/, '');
  try {
    new URL(url);
  } catch {
    throw new UsageError(`Tasklog の URL が正しくありません: ${input}`);
  }
  return url;
}

/** Starts a sign-in, shows where to approve it, and polls until the browser decides or the request lapses. */
async function browserLogin(url: string, io: Io, open: boolean): Promise<BrowserLogin> {
  const transport: Transport = io.connect({ url });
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
  if (open && !io.env.SSH_CONNECTION && !io.env.SSH_TTY) await io.openBrowser(target.href);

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

async function login(argv: readonly string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, [
    { name: 'url' },
    { name: 'with-token', boolean: true },
    { name: 'project', short: 'p' },
    { name: 'profile' },
    { name: 'browser', boolean: true },
  ]);
  if (parsed.positionals.length > 1) throw new UsageError(`引数が多すぎます: ${parsed.positionals.slice(1).join(' ')}`);
  const requested = flagValue(parsed, 'profile');
  if (requested !== undefined) checkProfileName(requested);
  const config = loadConfig(io.env);
  const savedName = requested ?? activeProfileName(io.env, config);
  const saved = savedName !== undefined && hasProfile(config, savedName) ? config.profiles[savedName] : undefined;

  let typed = flagValue(parsed, 'url') ?? parsed.positionals.at(0) ?? (io.env.TASKLOG_URL || saved?.url);
  if (!typed && io.interactive) typed = (await io.ask('Tasklog の URL: ')).trim();
  if (!typed) throw new UsageError('Tasklog の URL を指定してください（例: tasklog auth login https://tasklog.example.com）');
  const url = normalizeUrl(typed);
  const { protocol, hostname: host } = new URL(url);
  if (protocol === 'http:' && !LOOPBACK_HOSTS.has(host)) io.err('この接続は暗号化されません。API キーが盗聴されるおそれがあります');
  const name = requested ?? profileNameFor(url);
  if (name === undefined) {
    throw new UsageError(`URL のホスト名を profile の名前にできません: ${host}。--profile で名前を付けてください（例: --profile work）`);
  }

  let apiKey: string;
  let expiresAt: string | null = null;
  if (flagOn(parsed, 'with-token')) apiKey = (await io.readInput()).trim();
  else if (!io.interactive) throw new UsageError('端末以外から実行するときは --with-token を付けて、API キーを標準入力から渡してください');
  else {
    const noBrowser = parsed.flags.has('browser') && !flagOn(parsed, 'browser');
    const result = await browserLogin(url, io, !noBrowser);
    if ('failed' in result) {
      io.err(`エラー: ${result.failed}`);
      return 1;
    }
    if ('unsupported' in result) {
      io.err('この Tasklog はブラウザでのログインに対応していません。API キーを入力してください');
      apiKey = (await io.ask('API キー（入力は表示されません）: ', true)).trim();
    } else {
      apiKey = result.apiKey;
      expiresAt = result.expiresAt;
    }
  }
  if (!apiKey) throw new UsageError('API キーが空です');

  const user = parseMeUser(await send(io.connect({ url, apiKey }), { method: 'GET', path: '/api/auth/me', query: {} }));
  if (!user) throw new UsageError('API キーが正しくありません。画面右上のメニュー「個人設定・APIキー」で確認してください');

  updateConfig(io.env, (latest) => {
    const project = flagValue(parsed, 'project') ?? (hasProfile(latest, name) ? latest.profiles[name].project : undefined);
    latest.profiles[name] = { url, apiKey, project };
    latest.current = name;
  });
  io.out(`${url} に ${user.name}（${user.user_id}）としてログインしました`);
  io.out(`設定を保存しました: ${configPath(io.env)}`);
  if (expiresAt) io.out(`API キーの有効期限: ${expiresAt.slice(0, 10)}`);
  return 0;
}

/** Every saved profile with its URL, the active one marked, when there is more than one to choose from. */
function printProfiles(io: Io, config: Config): void {
  const names = Object.keys(config.profiles).sort();
  if (names.length < 2) return;
  const active = activeProfileName(io.env, config);
  const width = Math.max(...names.map((name) => name.length));
  io.out('');
  io.out('接続先（profile）:');
  for (const name of names) io.out(`${name === active ? '*' : ' '} ${name.padEnd(width)}  ${config.profiles[name].url ?? ''}`);
}

async function status(io: Io): Promise<number> {
  const config = loadConfig(io.env);
  const { url, apiKey, project } = resolveSettings(io.env, config);
  if (!url || !apiKey) {
    io.err('ログインしていません。tasklog auth login を実行してください');
    return 1;
  }
  const user = parseMeUser(await send(io.connect({ url, apiKey }), { method: 'GET', path: '/api/auth/me', query: {} }));
  io.out(`URL: ${url}`);
  io.out(`API キー: ${maskKey(apiKey)}（${io.env.TASKLOG_API_KEY ? '環境変数 TASKLOG_API_KEY' : configPath(io.env)}）`);
  if (project) io.out(`既定のプロジェクト: ${project}`);
  if (!user) {
    io.err('この API キーでは認証できません');
    printProfiles(io, config);
    return 1;
  }
  io.out(`ユーザー: ${user.name}（${user.user_id}、${user.role}）`);
  printProfiles(io, config);
  return 0;
}

function switchProfile(argv: readonly string[], io: Io): number {
  const { positionals } = parseArgs(argv, []);
  if (positionals.length !== 1) throw new UsageError('切り替える接続先の名前を 1 つ指定してください（例: tasklog auth switch staging）');
  const [name] = positionals;
  const url = updateConfig(io.env, (config) => {
    if (!hasProfile(config, name)) throw new UsageError(`profile「${name}」はありません。${profileNames(config)}`);
    config.current = name;
    return config.profiles[name].url;
  });
  io.out(`接続先を ${name}（${url ?? ''}）に切り替えました`);
  return 0;
}

/** Forgets a saved login. The key stays valid on the server until it is deleted in the personal settings. */
function logout(argv: readonly string[], io: Io): number {
  const parsed = parseArgs(argv, [{ name: 'profile' }, { name: 'all', boolean: true }]);
  if (parsed.positionals.length > 0) {
    throw new UsageError(`引数が多すぎます: ${parsed.positionals.join(' ')}（接続先を指定する場合は --profile を使ってください）`);
  }
  if (flagOn(parsed, 'all')) {
    removeConfig(io.env);
    io.out('保存したすべての接続先と API キーを削除しました');
    return 0;
  }
  const requested = flagValue(parsed, 'profile');
  if (requested === undefined && !holdsProfiles(io.env)) {
    // tasklog 2.2 and earlier removed the file on logout without reading it, and a file without profiles still goes so.
    removeConfig(io.env);
    io.out('保存した接続先と API キーを削除しました');
    return 0;
  }
  const removed = updateConfig(io.env, (config) => {
    if (requested !== undefined && !hasProfile(config, requested)) {
      throw new UsageError(`profile「${requested}」はありません。${profileNames(config)}`);
    }
    const name = requested ?? activeProfileName(io.env, config);
    if (name === undefined || !hasProfile(config, name)) return undefined;
    delete config.profiles[name];
    if (config.current === undefined || !hasProfile(config, config.current)) config.current = Object.keys(config.profiles).sort().at(0);
    return name;
  });
  io.out(removed === undefined ? '保存した接続先はありません' : `接続先 ${removed} の API キーを削除しました`);
  return 0;
}

export async function auth(argv: readonly string[], io: Io): Promise<number> {
  const action = argv.at(0);
  const rest = argv.slice(1);
  const wantsHelp = rest.includes('--help') || rest.includes('-h');
  if (action === 'login' && !wantsHelp) return login(rest, io);
  if (action === 'status' && !wantsHelp) return status(io);
  if (action === 'switch' && !wantsHelp) return switchProfile(rest, io);
  if (action === 'logout' && !wantsHelp) return logout(rest, io);
  if (action !== undefined && !['login', 'status', 'switch', 'logout', '--help', '-h'].includes(action)) {
    throw new UsageError(`不明なサブコマンドです: auth ${action}。login / status / switch / logout のいずれかを指定してください`);
  }
  io.out(HELP);
  return 0;
}
