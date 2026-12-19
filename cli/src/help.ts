import { argumentsOf } from '../../spec/client.ts';
import type { Argument } from '../../spec/client.ts';
import { OPERATIONS } from '../../spec/operations.ts';
import type { Field, Operation } from '../../spec/types.ts';
import { displayWidth } from './output.ts';

/** What each command noun manages, in the order the overview lists them. */
export const NOUNS: Readonly<Record<string, string>> = {
  diagram: '図',
  issue: '課題',
  project: 'プロジェクト',
  wiki: 'Wiki',
  document: 'ドキュメント',
  file: '共有ファイル',
  repo: 'プロジェクトに連携した GitHub リポジトリ',
  notification: 'お知らせ',
  member: 'プロジェクトのメンバー',
  category: 'カテゴリー',
  milestone: 'マイルストーン',
  release: 'リリース',
  status: '状態',
  'issue-type': '種別',
  webhook: 'Webhook',
  user: 'ユーザー',
  team: 'チーム',
  space: 'スペース',
  memory: '共有メモリ',
  brain: 'Tasklog Brain（出典つきの知識と Skills）',
};

/** Commands the CLI implements itself, next to the ones derived from the catalogue. */
export const BUILT_IN: readonly { cli: string; summary: string; usage: string }[] = [
  {
    cli: 'file upload',
    summary: 'ファイルをアップロードする',
    usage: 'tasklog file upload [-p <project>] <ファイル>... [--folder <フォルダ>] [--issue <課題キー>]',
  },
  { cli: 'file download', summary: 'ファイルをダウンロードする', usage: 'tasklog file download <ファイルID> [-o <保存先>]' },
  {
    cli: 'brain context',
    summary: '作業に関係する共有メモリと使える Skill を、AI に渡す参考資料として表示する',
    usage: 'tasklog brain context [-p <project>] <探す内容> [--limit <件数>] [--json]',
  },
];

export const flagName = (name: string): string => name.replaceAll('_', '-');

/** Path parameters other than the project, then the fields taken by position. */
export function positionalArguments(op: Operation): Argument[] {
  return argumentsOf(op).filter((argument) => (argument.in === 'path' ? argument.name !== 'project' : argument.field.positional === true));
}

export const takesProject = (op: Operation): boolean =>
  argumentsOf(op).some((argument) => argument.in === 'path' && argument.name === 'project');

function columns(rows: readonly (readonly [string, string])[]): string[] {
  const width = Math.max(0, ...rows.map(([left]) => displayWidth(left)));
  return rows.map(([left, right]) => `  ${left}${' '.repeat(width - displayWidth(left))}  ${right}`.trimEnd());
}

function placeholder(field: Field): string {
  if (field.enum) return '<値>';
  if (field.lookup) return field.type === 'integer' ? '<名前|ID>' : '<名前|ID,...>';
  if (field.type === 'string[]' || field.type === 'integer[]') return '<a,b,...>';
  if (field.type === 'object' || field.type === 'object[]') return '<JSON>';
  return field.type === 'string' ? '<文字列>' : '<数値>';
}

function usageOf(op: Operation): string {
  const parts = [`tasklog ${op.cli!}`];
  if (takesProject(op)) parts.push('[-p <project>]');
  for (const { name, field, in: where } of positionalArguments(op))
    parts.push(where === 'path' || field.required ? `<${name}>` : `[${name}]`);
  if (argumentsOf(op).some((argument) => !positionalArguments(op).includes(argument) && argument.name !== 'project'))
    parts.push('[オプション]');
  return parts.join(' ');
}

const COMMON_OPTIONS: readonly (readonly [string, string])[] = [
  ['    --json', 'JSON で出力する'],
  ['    --fields <a,b,...>', '出力する項目を選ぶ（* ですべて）。入れ子の項目は a.b と書く'],
  ['-y, --yes', '削除などの確認を省略する'],
  ['-h, --help', 'ヘルプを表示する'],
];

export function commandHelp(op: Operation): string {
  const positional = positionalArguments(op);
  const options = argumentsOf(op).filter((argument) => !positional.includes(argument));
  const lines = [op.description ? `${op.summary}。${op.description}` : op.summary, '', '使い方:', `  ${usageOf(op)}`];
  if (positional.length > 0) {
    lines.push(
      '',
      '引数:',
      ...columns(positional.map(({ name, field }) => [name, field.lookup ? `${field.description}（名前または ID）` : field.description]))
    );
  }
  const rows = options.map(({ name, field }): [string, string] => {
    const short = field.short ? `-${field.short}, ` : '    ';
    const flag = field.type === 'boolean' ? `--[no-]${flagName(name)}` : `--${flagName(name)} ${placeholder(field)}`;
    const notes = [
      field.enum ? field.enum.join(' / ') : '',
      name === 'project' ? '省略時は TASKLOG_PROJECT' : field.required ? '必須' : '',
    ].filter(Boolean);
    return [`${short}${flag}`, `${field.description}${notes.map((note) => `（${note}）`).join('')}`];
  });
  lines.push('', 'オプション:', ...columns([...rows, ...COMMON_OPTIONS]));
  if (options.some(({ field }) => field.type === 'string' && !field.lookup))
    lines.push('', '文字列の値に - を指定すると、標準入力から読み込みます。');
  lines.push('', `API: ${op.method} ${op.path}`);
  return lines.join('\n');
}

/** The commands under a noun, such as `issue list` under `issue`. */
export function commandsOf(noun: string): { cli: string; summary: string }[] {
  return [
    ...OPERATIONS.filter((op) => op.cli?.startsWith(`${noun} `)).map((op) => ({ cli: op.cli!, summary: op.summary })),
    ...BUILT_IN,
  ].filter((command) => command.cli.startsWith(`${noun} `));
}

export function nounHelp(noun: string): string {
  return [
    `${NOUNS[noun] ?? noun}を操作します。`,
    '',
    '使い方:',
    `  tasklog ${noun} <サブコマンド> [引数] [オプション]`,
    '',
    'サブコマンド:',
    ...columns(commandsOf(noun).map(({ cli, summary }) => [cli.slice(noun.length + 1), summary])),
    '',
    `各サブコマンドの引数とオプションは tasklog ${noun} <サブコマンド> --help で確認できます。`,
  ].join('\n');
}

export function mainHelp(): string {
  const single = OPERATIONS.filter((op) => op.cli && !op.cli.includes(' ')).map((op): [string, string] => [op.cli!, op.summary]);
  const nouns = Object.entries(NOUNS).map(([noun, label]): [string, string] => [
    noun,
    `${label}（${commandsOf(noun)
      .map(({ cli }) => cli.slice(noun.length + 1))
      .join(' / ')}）`,
  ]);
  return [
    'Tasklog をコマンドラインから操作します。',
    '',
    '使い方:',
    '  tasklog <コマンド> [サブコマンド] [引数] [オプション]',
    '',
    'コマンド:',
    ...columns([...nouns, ...single]),
    '',
    'そのほかのコマンド:',
    ...columns([
      ['auth', '接続先と API キーを設定する（login / status / logout）'],
      ['api', '任意の API を呼び出す'],
      ['mcp', 'AI エージェント向けの MCP サーバーを標準入出力で起動する'],
      ['update', '既存の Tasklog にワンクリック更新を設定する'],
      ['deploy', '同梱した Tasklog を自分の Cloudflare アカウントにデプロイ・更新する'],
      ['import', '外部サービスのデータを変換して取り込む（backlog、jooto）'],
    ]),
    '',
    '共通のオプション:',
    ...columns([
      ['-p, --project <キー>', 'プロジェクトを指定する（省略時は TASKLOG_PROJECT）'],
      ...COMMON_OPTIONS,
      ['    --version', 'バージョンを表示する'],
    ]),
    '',
    '環境変数:',
    ...columns([
      ['TASKLOG_URL', 'Tasklog の URL（例: https://tasklog.example.com）'],
      ['TASKLOG_API_KEY', 'API キー（画面右上のメニュー「個人設定・APIキー」で確認できる）'],
      ['TASKLOG_PROJECT', '-p を省略したときに使うプロジェクトキー'],
    ]),
    '',
    '例:',
    '  tasklog auth login --url https://tasklog.example.com',
    '  tasklog issue list -p TASK --status 未対応,処理中 --assignee me',
    '  tasklog issue create -p TASK --summary "ログインできない" --priority 高 --assignee me',
    '  tasklog issue comment TASK-12 --body "対応しました" --status 完了',
    '  tasklog issue view TASK-12 --json',
  ].join('\n');
}
