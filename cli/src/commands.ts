import { UsageError, argumentsOf, callOperation, selectFields, valueAt } from '../../spec/client.ts';
import { OPERATIONS } from '../../spec/operations.ts';
import { isRecord } from '../../spec/values.ts';
import type { Operation } from '../../spec/types.ts';
import { flagOn, parseArgs } from './args.ts';
import type { FlagSpec, Parsed } from './args.ts';
import { localPrivacyTerms } from './brain.ts';
import { requireConnection, resolveSettings } from './config.ts';
import { commandHelp, flagName, positionalArguments, takesProject } from './help.ts';
import type { Io } from './io.ts';
import { describe, renderTable } from './output.ts';
import { privacyTransport } from '../../spec/redact.ts';

/** Flags every command takes. No argument of the catalogue may use one of these names. */
export const COMMON_FLAGS: readonly FlagSpec[] = [
  { name: 'json', boolean: true },
  { name: 'fields' },
  { name: 'yes', short: 'y', boolean: true },
  { name: 'help', short: 'h', boolean: true },
];

/** The command the leading words name: three words such as `issue checklist add`, two such as `issue list`, or one such as `search`. */
export function findCommand(argv: readonly string[]): { op: Operation; rest: readonly string[] } | null {
  for (const length of [3, 2, 1]) {
    const name = argv.slice(0, length).join(' ');
    const op = argv.length >= length ? OPERATIONS.find((candidate) => candidate.cli === name) : undefined;
    if (op) return { op, rest: argv.slice(length) };
  }
  return null;
}

/** The fields named by `--fields`, or undefined when the flag is absent. */
function wantedFields(parsed: Parsed): string[] | undefined {
  const given = parsed.flags.get('fields');
  if (!given) return undefined;
  return given
    .join(',')
    .split(',')
    .map((field) => field.trim())
    .filter(Boolean);
}

/**
 * Turns flags and positionals into the named arguments of an operation. The project comes from `-p`,
 * from a leading positional when one more is given than the command needs, or from the default.
 */
function collectArguments(op: Operation, parsed: Parsed, defaultProject: string | undefined): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const { name, field } of argumentsOf(op)) {
    const given = parsed.flags.get(flagName(name));
    if (!given) continue;
    // A flag for a list may be repeated. Lookups of a text field are lists as well.
    const isList = field.type === 'string[]' || field.type === 'integer[]' || (field.type === 'string' && field.lookup !== undefined);
    args[name] = isList ? given.join(',') : given.at(-1);
  }

  const values = [...parsed.positionals];
  const positional = positionalArguments(op).filter(({ name }) => args[name] === undefined);
  if (takesProject(op) && args.project === undefined) {
    if (values.length > positional.length) args.project = values.shift();
    else if (defaultProject) args.project = defaultProject;
    else
      throw new UsageError(
        'プロジェクトを -p で指定してください（例: -p TASK）。環境変数 TASKLOG_PROJECT で既定のプロジェクトを設定できます'
      );
  }
  for (const { name } of positional) {
    if (values.length > 0) args[name] = values.shift();
  }
  if (values.length > 0) throw new UsageError(`引数が多すぎます: ${values.join(' ')}`);
  return args;
}

function printResult(op: Operation, data: unknown, parsed: Parsed, io: Io): void {
  const fields = wantedFields(parsed);
  const all = fields?.includes('*') ?? false;
  if (flagOn(parsed, 'json')) {
    io.out(JSON.stringify(fields && !all ? selectFields(op, data, fields) : data, null, 2));
    return;
  }
  if (typeof data === 'string') {
    io.out(data.trimEnd());
    return;
  }
  const rows: unknown = op.list ? valueAt(data, op.list.rows) : undefined;
  if (!op.list || !Array.isArray(rows)) {
    io.out(describe(fields && !all ? selectFields(op, data, fields) : data));
    return;
  }
  if (rows.length === 0) {
    io.err('該当するデータはありません');
    return;
  }
  const columns = all && isRecord(rows[0]) ? Object.keys(rows[0]) : (fields ?? op.list.columns);
  io.out(renderTable(rows, columns));
  const total = valueAt(data, 'total');
  if (typeof total === 'number' && total > rows.length) io.err(`全 ${total} 件のうち ${rows.length} 件を表示しています`);
}

/** Runs a command of the catalogue and returns the exit code. */
export async function runCommand(op: Operation, argv: readonly string[], io: Io): Promise<number> {
  const flags = argumentsOf(op).map(({ name, field }): FlagSpec => ({
    name: flagName(name),
    short: field.short,
    boolean: field.type === 'boolean',
  }));
  const parsed = parseArgs(argv, [...flags, ...COMMON_FLAGS]);
  if (flagOn(parsed, 'help')) {
    io.out(commandHelp(op));
    return 0;
  }

  const args = collectArguments(op, parsed, resolveSettings(io.env).project);
  for (const { name, field, in: where } of argumentsOf(op)) {
    if (args[name] === '-' && where !== 'path' && field.type === 'string' && !field.lookup)
      args[name] = (await io.readInput()).replace(/\r?\n$/, '');
  }

  const transport = privacyTransport(io.connect(requireConnection(io.env)), localPrivacyTerms(io.env));
  if (op.destructive && !flagOn(parsed, 'yes')) {
    if (!io.interactive) throw new UsageError(`「${op.summary}」は元に戻せません。実行するには --yes を付けてください`);
    const target = positionalArguments(op)
      .map(({ name }) => args[name])
      .concat(takesProject(op) ? [args.project] : [])
      .join(' ');
    const answer = await io.ask(`${op.summary}（${target}）。元に戻せません。実行しますか？ [y/N] `);
    if (!/^y(es)?$/i.test(answer.trim())) {
      io.err('中止しました');
      return 1;
    }
  }

  printResult(op, await callOperation(op, args, transport), parsed, io);
  return 0;
}
