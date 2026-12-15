import { UsageError } from '../../spec/client.ts';
import { importBacklog } from './import-backlog.ts';
import type { BacklogImportDeps } from './import-backlog.ts';
import type { Io } from './io.ts';

const HELP = [
  '外部サービスのデータを変換し、ポータブル JSON の出力または Tasklog への取り込みを行います。',
  '',
  '使い方:',
  '  tasklog import <ソース> [オプション]',
  '',
  '対応しているソース:',
  '  backlog  Backlog API v2（読み取り専用）から課題・コメント・Wiki・カスタム属性を取り込む',
  '  jooto    Jooto のエクスポート CSV から課題・コメント・チェックリストを取り込む（ZIP は実験的対応）',
  '',
  '例:',
  '  tasklog import jooto tasks.csv --dry-run',
  '  tasklog import backlog --help',
  '  BACKLOG_API_KEY=... tasklog import backlog -d example.backlog.com -p PROJ -o proj-export.json',
  '  BACKLOG_API_KEY=... tasklog import backlog -d example.backlog.com -p PROJ',
].join('\n');

const isHelp = (word: string | undefined): boolean => word === '--help' || word === '-h' || word === 'help';

/** Dispatches `tasklog import <source>` subcommands. */
export async function importCommand(argv: readonly string[], io: Io, deps?: BacklogImportDeps): Promise<number> {
  const first = argv.at(0);
  if (first === undefined || isHelp(first)) {
    io.out(HELP);
    return 0;
  }
  if (first === 'backlog') return importBacklog(argv.slice(1), io, deps);
  if (first === 'jooto') {
    const { importJooto } = await import('./import-jooto.ts');
    return importJooto(argv.slice(1), io);
  }
  throw new UsageError(`不明なインポート元です: ${first}。対応しているインポート元: backlog、jooto`);
}
