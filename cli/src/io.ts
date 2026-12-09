import type { Transport } from '../../spec/client.ts';

/** The server a command talks to, and the API key it talks with. Signing in talks to it without one. */
export interface Connection {
  url: string;
  apiKey?: string;
}

/** How a program ended, and what it printed when its output was captured. */
export interface Ran {
  status: number;
  stdout: string;
  stderr: string;
}

/** Everything a command reaches outside the process, so that a test can stand in for the terminal and the server. */
export interface Io {
  env: Readonly<Record<string, string | undefined>>;
  /** Writes one line to standard output. */
  out(text: string): void;
  /** Writes one line to standard output and waits for backpressure drain and flush. */
  writeLine?(text: string): Promise<void>;
  /** Writes one line to standard error. */
  err(text: string): void;
  /** A person is at the terminal, so questions can be asked. */
  interactive: boolean;
  /** Standard input is a TTY with an attached terminal on stdout or stderr. */
  canPrompt?: boolean;
  /** Everything on standard input. */
  readInput(): Promise<string>;
  /** Standard input, line by line. */
  inputLines(): AsyncIterable<string>;
  /** Asks a question on the terminal. A hidden answer is not echoed. */
  ask(question: string, hidden?: boolean): Promise<string>;
  connect(connection: Connection, options?: { sameOriginOnly?: boolean }): Transport;
  /** Fetches a response as it is, for the downloads the JSON transport cannot carry. */
  fetch(connection: Connection, path: string): Promise<Response>;
  /** Sends a request as it is, for the uploads the JSON transport cannot carry. */
  fetch(connection: Connection, path: string, init: RequestInit, options?: { sameOriginOnly?: boolean }): Promise<Response>;
  /**
   * Runs a program without a terminal to ask on, and waits for it. A captured run returns what it printed instead of
   * showing it. `env` adds variables to the ones the program inherits.
   */
  run(program: string, args: readonly string[], capture: boolean, env?: Readonly<Record<string, string>>): Ran;
  /** Opens a web page in the browser of this machine. Answers whether a browser was started. */
  openBrowser(url: string): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  /** Milliseconds on a clock that only moves forward, for deadlines. */
  now(): number;
}
