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

async function ask(question: string, hidden = false): Promise<string> {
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

function run(program: string, args: readonly string[], capture: boolean, env?: Readonly<Record<string, string>>): Ran {
  // Windows starts npx through a shell, which would split an argument at its spaces.
  if (process.platform === 'win32')
    throw new UsageError('このコマンドは macOS と Linux で使えます（Windows では WSL から実行してください）');
  const output = capture ? 'pipe' : 'inherit';
  const ran = spawnSync(program, args, { stdio: ['ignore', output, output], encoding: 'utf8', env: { ...process.env, ...env } });
  if (ran.error) throw new UsageError(`${program} を実行できません: ${ran.error.message}`);
  return { status: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
}

/** Writes one line to a stream and waits for drain and flush before resolving. */
export function writeStreamLine(stream: NodeJS.WritableStream, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let done = false;
    let drained = false;
    let flushed = false;
    const cleanup = () => {
      stream.removeListener('error', onError);
      stream.removeListener('drain', onDrain);
      stream.removeListener('close', onClose);
    };
    const finish = (err?: Error | null) => {
      if (done) return;
      if (err) {
        done = true;
        cleanup();
        if ((err as NodeJS.ErrnoException).code === 'EPIPE') resolve();
        else reject(err);
        return;
      }
      if (drained && flushed) {
        done = true;
        cleanup();
        resolve();
      }
    };
    const onError = (err: Error) => finish(err);
    const onDrain = () => {
      drained = true;
      finish();
    };
    const onClose = () => {
      done = true;
      cleanup();
      resolve();
    };
    stream.on('error', onError);
    stream.on('close', onClose);
    const ok = stream.write(`${text}\n`, 'utf8', (err) => {
      flushed = true;
      finish(err);
    });
    if (ok) drained = true;
    else stream.once('drain', onDrain);
  });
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
    out: (text) => void process.stdout.write(`${text}\n`),
    writeLine: (text) => writeStreamLine(process.stdout, text),
    err: (text) => void process.stderr.write(`${text}\n`),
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
