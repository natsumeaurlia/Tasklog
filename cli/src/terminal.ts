import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { UsageError } from '../../spec/client.ts';
import { fetchFrom, httpTransport } from './http.ts';
import type { Io, Ran } from './io.ts';

/** Reads an answer without echoing it, for an API key typed or pasted at the terminal. */
function askHidden(question: string): Promise<string> {
  const { stdin } = process;
  process.stderr.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let answer = '';
    const finish = (settle: () => void) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
      settle();
    };
    function onData(chunk: string) {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return finish(() => resolve(answer));
        if (char === '\u0003') return finish(() => reject(new UsageError('中止しました')));
        answer = char === '\u007f' || char === '\b' ? answer.slice(0, -1) : answer + char;
      }
    }
    stdin.on('data', onData);
  });
}

async function ask(text: string, hidden = false): Promise<string> {
  const question = printable(text);
  if (hidden) return askHidden(question);
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await new Promise((resolve) => prompt.question(question, resolve));
  } finally {
    prompt.close();
  }
}

/** The command that hands a URL to the desktop's browser, or null where there is no desktop to show it on. */
function browserCommand(url: string): [string, string[]] | null {
  if (process.platform === 'darwin') return ['open', [url]];
  if (process.platform === 'win32') return ['rundll32', ['url.dll,FileProtocolHandler', url]];
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return null;
  return ['xdg-open', [url]];
}

/** Starts the browser on a web page without a shell, and without waiting for the browser to close. */
function openBrowser(url: string): Promise<boolean> {
  let protocol: string;
  try {
    ({ protocol } = new URL(url));
  } catch {
    return Promise.resolve(false);
  }
  const command = protocol === 'http:' || protocol === 'https:' ? browserCommand(url) : null;
  if (!command) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn(command[0], command[1], { detached: true, stdio: 'ignore' });
    child.once('error', () => resolve(false));
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}

/**
 * Text from the server as a terminal should show it, so a title or a file name cannot move the cursor, clear lines or
 * write the clipboard. Output to a file or a pipe is data and is written as sent.
 */
export function printable(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[^\P{Cc}\t\n]/gu, '\ufffd');
}

function run(program: string, args: readonly string[], capture: boolean, env?: Readonly<Record<string, string>>, input?: string): Ran {
  // Windows starts npx through a shell, which would split an argument at its spaces.
  if (process.platform === 'win32')
    throw new UsageError('このコマンドは macOS と Linux で使えます（Windows では WSL から実行してください）');
  const output = capture ? 'pipe' : 'inherit';
  const options = { encoding: 'utf8' as const, env: { ...process.env, ...env } };
  // Node's stdio pipe can be a socket on Linux. Wrangler reopens /dev/stdin by path, so give it a POSIX pipe.
  // The program and every argument are positional parameters, never shell source.
  const ran =
    input === undefined
      ? spawnSync(program, args, { ...options, stdio: ['ignore', output, output] })
      : spawnSync('/bin/sh', ['-c', '/bin/cat | "$@"', 'tasklog', program, ...args], {
          ...options,
          input,
          stdio: ['pipe', output, output],
        });
  if (ran.error) throw new UsageError(`${program} を実行できません: ${ran.error.message}`);
  return { status: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
}

/** The real terminal, file system and network. */
export function terminalIo(): Io {
  // A reader that stops early, such as `head`, closes the pipe: that ends the output, not the command, in error.
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') throw err;
    process.exit(0);
  });
  return {
    env: process.env,
    out: (text) => void process.stdout.write(`${process.stdout.isTTY ? printable(text) : text}\n`),
    writeLine: (text) =>
      new Promise<void>((resolve, reject) => {
        process.stdout.write(`${process.stdout.isTTY ? printable(text) : text}\n`, (error) => (error ? reject(error) : resolve()));
      }),
    err: (text) => void process.stderr.write(`${process.stderr.isTTY ? printable(text) : text}\n`),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    canPrompt: Boolean(process.stdin.isTTY && (process.stdout.isTTY || process.stderr.isTTY)),
    async readInput() {
      let text = '';
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) text += chunk as string;
      return text;
    },
    inputLines: () => createInterface({ input: process.stdin, crlfDelay: Infinity }),
    ask,
    connect: httpTransport,
    fetch: fetchFrom,
    run,
    openBrowser,
    sleep: (ms) => delay(ms),
    now: () => performance.now(),
  };
}
