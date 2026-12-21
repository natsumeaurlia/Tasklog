import { ApiError, UsageError } from '../../spec/client.ts';
import { VERSION } from '../../spec/version.ts';
import { api } from './api.ts';
import { auth } from './auth.ts';
import { brainContext } from './brain.ts';
import { findCommand, runCommand } from './commands.ts';
import { deploy } from './deploy.ts';
import { download, upload } from './files.ts';
import { NOUNS, commandsOf, mainHelp, nounHelp } from './help.ts';
import { ConnectionError } from './http.ts';
import { importCommand } from './import.ts';
import type { Io } from './io.ts';
import { mcp } from './mcp.ts';

const isHelp = (word: string | undefined): boolean => word === '--help' || word === '-h' || word === 'help';

async function run(argv: readonly string[], io: Io): Promise<number> {
  const first = argv.at(0);
  const second = argv.at(1);
  if (first === undefined || isHelp(first)) {
    io.out(mainHelp());
    return 0;
  }
  if (first === '--version' || first === '-v' || first === 'version') {
    io.out(VERSION);
    return 0;
  }
  if (first === 'auth') return auth(argv.slice(1), io);
  if (first === 'api') return api(argv.slice(1), io);
  if (first === 'mcp') return mcp(argv.slice(1), io);
  if (first === 'update') return deploy(argv.slice(1), io, true);
  if (first === 'deploy') return deploy(argv.slice(1), io);
  if (first === 'import') return importCommand(argv.slice(1), io);
  if (first === 'file' && second === 'upload') return upload(argv.slice(2), io);
  if (first === 'file' && second === 'download') return download(argv.slice(2), io);
  if (first === 'brain' && second === 'context') return brainContext(argv.slice(2), io);

  const command = findCommand(argv);
  if (command) return runCommand(command.op, command.rest, io);
  if (commandsOf(first).length === 0) throw new UsageError(`不明なコマンドです: ${first}。tasklog --help でコマンドの一覧を表示できます`);
  // `issue checklist` leads commands of three words, so it has its own help and its own unknown subcommands.
  const noun = second !== undefined && commandsOf(`${first} ${second}`).length > 0 ? `${first} ${second}` : first;
  const word = argv.at(noun === first ? 1 : 2);
  if (word !== undefined && !isHelp(word)) {
    const known = commandsOf(noun)
      .map(({ cli }) => cli.slice(noun.length + 1))
      .join(' / ');
    throw new UsageError(`不明なサブコマンドです: ${noun} ${word}。${NOUNS[noun] ?? noun}のサブコマンド: ${known}`);
  }
  io.out(nounHelp(noun));
  return 0;
}

/** Runs the CLI and returns its exit code: 0 on success, 1 when the server refused or failed, 2 for a mistake in the command line. */
export async function main(argv: readonly string[], io: Io): Promise<number> {
  try {
    return await run(argv, io);
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`エラー: ${err.message}`);
      return 2;
    }
    if (err instanceof ApiError) {
      io.err(`エラー: ${err.message}（${err.status} ${err.code}）`);
      return 1;
    }
    if (err instanceof ConnectionError) {
      io.err(`エラー: ${err.message}`);
      return 1;
    }
    throw err;
  }
}
