import { readFileSync } from 'node:fs';
import { UsageError } from '../../spec/client.ts';
import type { ApiRequest } from '../../spec/client.ts';
import { isRecord } from '../../spec/values.ts';
import type { Method } from '../../spec/types.ts';
import { flagOn, flagValue, parseArgs } from './args.ts';
import { localPrivacyTerms } from './brain.ts';
import { requireConnection } from './config.ts';
import type { Io } from './io.ts';
import { privacyTransport } from '../../spec/redact.ts';

const HELP = [
  '任意の API を呼び出して、応答をそのまま出力します。API の一覧は <Tasklog の URL>/api/docs にあります。',
  '',
  '使い方:',
  '  tasklog api [-X <メソッド>] <パス> [-f <名前>=<値>]... [-F <名前>=<値>]... [--input <ファイル|->]',
  '',
  'オプション:',
  '  -X, --method <メソッド>   HTTP メソッド。省略時は GET、ボディがあれば POST',
  '  -f, --field <名前>=<値>   文字列のパラメーター。GET ではクエリ、それ以外では JSON ボディに入る',
  '  -F, --typed <名前>=<値>   値を JSON として解釈するパラメーター（数値、true / false、null、配列、オブジェクト）',
  '      --input <ファイル>    JSON オブジェクトをファイルから読み込む（- で標準入力）',
  '',
  '例:',
  '  tasklog api /api/projects/TASK/issues -f statusId=not_closed',
  '  tasklog api -X PATCH /api/issues/TASK-12 -F status_id=3 -f comment=対応しました',
].join('\n');

const METHODS: readonly Method[] = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'];

function splitPair(pair: string, flag: string): [string, string] {
  const equals = pair.indexOf('=');
  if (equals <= 0) throw new UsageError(`${flag} は <名前>=<値> の形で指定してください: ${pair}`);
  return [pair.slice(0, equals), pair.slice(equals + 1)];
}

function typedValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function parseInput(text: string): Record<string, unknown> {
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    throw new UsageError('--input の内容が JSON として正しくありません');
  }
  if (!isRecord(input)) throw new UsageError('--input には JSON オブジェクトを指定してください');
  return input;
}

export async function api(argv: readonly string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, [
    { name: 'method', short: 'X' },
    { name: 'field', short: 'f' },
    { name: 'typed', short: 'F' },
    { name: 'input' },
    { name: 'help', short: 'h', boolean: true },
  ]);
  const target = parsed.positionals.at(0);
  const extra = parsed.positionals.slice(1);
  if (flagOn(parsed, 'help') || target === undefined) {
    io.out(HELP);
    return target === undefined && !flagOn(parsed, 'help') ? 2 : 0;
  }
  if (extra.length > 0) throw new UsageError(`引数が多すぎます: ${extra.join(' ')}`);

  const fields: Record<string, unknown> = {};
  for (const pair of parsed.flags.get('field') ?? []) {
    const [name, value] = splitPair(String(pair), '-f');
    fields[name] = value;
  }
  for (const pair of parsed.flags.get('typed') ?? []) {
    const [name, value] = splitPair(String(pair), '-F');
    fields[name] = typedValue(value);
  }
  const input = flagValue(parsed, 'input');
  const hasBody = input !== undefined || Object.keys(fields).length > 0;
  const requested = (flagValue(parsed, 'method') ?? (input === undefined ? 'GET' : 'POST')).toUpperCase();
  const method = METHODS.find((candidate) => candidate === requested);
  if (!method) throw new UsageError(`使えないメソッドです: ${requested}。${METHODS.join(' / ')} のいずれかを指定してください`);

  const url = new URL(target.startsWith('/') ? target : `/api/${target}`, 'http://tasklog.invalid');
  if (url.host !== 'tasklog.invalid' || !url.pathname.startsWith('/api/'))
    throw new UsageError(`API のパスは /api/ で始めてください: ${target}`);
  const request: ApiRequest = { method, path: url.pathname, query: Object.fromEntries(url.searchParams) };
  if (method === 'GET') {
    for (const [name, value] of Object.entries(fields)) request.query[name] = typeof value === 'string' ? value : JSON.stringify(value);
  } else if (hasBody) {
    const base = input === undefined ? {} : parseInput(input === '-' ? await io.readInput() : readFileSync(input, 'utf8'));
    request.body = { ...base, ...fields };
  }

  const response = await privacyTransport(io.connect(requireConnection(io.env)), localPrivacyTerms(io.env))(request);
  const text = typeof response.data === 'string' ? response.data.trimEnd() : JSON.stringify(response.data, null, 2);
  if (response.status >= 400) {
    io.err(text || `HTTP ${response.status}`);
    return 1;
  }
  io.out(text);
  return 0;
}
