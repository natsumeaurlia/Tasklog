import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { UsageError } from '../../spec/client.ts';
import type { Connection, Io } from './io.ts';

/** One Tasklog to connect to, as `tasklog auth login` saves it. */
export interface Profile {
  url?: string;
  apiKey?: string;
  /** The project used when a command names none. */
  project?: string;
}

/** The settings file: a profile per Tasklog, and the name of the one commands use. */
export interface Config {
  version: 2;
  current?: string;
  profiles: Record<string, Profile>;
}

type Env = Io['env'];

const PROFILE_NAME = /^[A-Za-z0-9._:-]{1,64}$/;
/** How long a command waits for another one to finish saving. */
const LOCK_WAIT_MS = 5000;
/** A save takes milliseconds, so a lock this old was left by a command that stopped while saving. */
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 50;

const emptyProfiles = (): Record<string, Profile> => Object.create(null) as Record<string, Profile>;

const nonEmptyString = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

function parseProfile(raw: unknown): Profile | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  return { url: nonEmptyString(obj.url), apiKey: nonEmptyString(obj.apiKey), project: nonEmptyString(obj.project) };
}

export function configPath(env: Env): string {
  if (env.TASKLOG_CONFIG) return env.TASKLOG_CONFIG;
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'tasklog', 'config.json');
}

/**
 * The name a profile gets when none is given: the host of its URL, with the port when it is not the default one,
 * and an IPv6 address without its brackets. Undefined when that is not a name `--profile` would take, such as a
 * host longer than a name may be.
 */
export function profileNameFor(url: string): string | undefined {
  let host: string;
  try {
    host = new URL(url).host.toLowerCase().replace(/[[\]]/g, '');
  } catch {
    return undefined;
  }
  return PROFILE_NAME.test(host) ? host : undefined;
}

export function checkProfileName(name: string): string {
  if (!PROFILE_NAME.test(name)) {
    throw new UsageError(`profile の名前には英数字と . _ : - だけを使い、64 文字以内にしてください: ${name}`);
  }
  return name;
}

export const hasProfile = (config: Config, name: string): boolean => Object.hasOwn(config.profiles, name);

/** The saved profile names, for a message about a name that is not one of them. */
export function profileNames(config: Config): string {
  const names = Object.keys(config.profiles).sort();
  return names.length > 0 ? `保存されている profile: ${names.join(', ')}` : '保存されている profile はありません';
}

/**
 * Reads the settings file. A file with no `version` holds one login at the top level, as tasklog 2.2 and earlier
 * write it: it reads as a single profile, and stays as it is until a login, switch or logout saves the file.
 */
export function loadConfig(env: Env): Config {
  const file = configPath(env);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 2, profiles: emptyProfiles() };
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UsageError(`設定ファイルを読み込めません（JSON として正しくありません）: ${file}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { version: 2, profiles: emptyProfiles() };
  const value = parsed as Record<string, unknown>;
  if (value.version === undefined) {
    const profile = parseProfile(value);
    if (!profile || (!profile.url && !profile.apiKey && !profile.project)) return { version: 2, profiles: emptyProfiles() };
    const name = (profile.url && profileNameFor(profile.url)) || 'default';
    const profiles = emptyProfiles();
    profiles[name] = profile;
    return { version: 2, current: name, profiles };
  }
  if (value.version !== 2 || typeof value.profiles !== 'object' || value.profiles === null || Array.isArray(value.profiles)) {
    throw new UsageError(`この tasklog では読み込めない形式の設定ファイルです: ${file}`);
  }
  const profiles = emptyProfiles();
  for (const [name, entry] of Object.entries(value.profiles as Record<string, unknown>)) {
    const profile = parseProfile(entry);
    if (profile) profiles[name] = profile;
  }
  return {
    version: 2,
    current: typeof value.current === 'string' ? value.current : undefined,
    profiles,
  };
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Milliseconds since the lock was taken, or 0 when it is gone already. */
function lockAge(lock: string): number {
  try {
    return Date.now() - statSync(lock).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
}

/** Takes the lock next to the settings file, and answers how to release it. */
function lockConfig(file: string): () => void {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx', 0o600));
      return () => rmSync(lock, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    if (lockAge(lock) > LOCK_STALE_MS) rmSync(lock, { force: true });
    else if (Date.now() > deadline) {
      throw new UsageError(
        `別の tasklog が設定ファイルを保存中です。しばらくしてからやり直してください（終わらない場合は ${lock} を削除してください）`
      );
    } else sleepSync(LOCK_RETRY_MS);
  }
}

/**
 * The file holds API keys, so only its owner may read it. It is written whole to a temporary file that then takes
 * its place, so that a command stopped halfway leaves the previous file. A config with no profile left removes it.
 */
function writeConfig(file: string, config: Config): void {
  if (Object.keys(config.profiles).length === 0) {
    rmSync(file, { force: true });
    return;
  }
  const ordered: Config = { version: 2, current: config.current, profiles: config.profiles };
  // Only a command holding the lock writes here, so one name will do; `wx` refuses a file or link left in its place.
  const temporary = `${file}.tmp`;
  rmSync(temporary, { force: true });
  try {
    writeFileSync(temporary, `${JSON.stringify(ordered, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * Changes the settings file: under a lock, reads it as it is now, applies `change` and writes the result. A login
 * waits minutes for the browser, so a command must not save what it read when it started: that would undo what
 * other commands saved meanwhile. `change` may throw to leave the file as it is.
 */
export function updateConfig<T>(env: Env, change: (config: Config) => T): T {
  const file = configPath(env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const unlock = lockConfig(file);
  try {
    const config = loadConfig(env);
    const before = JSON.stringify(config);
    const result = change(config);
    // Nothing changed, such as a logout with nothing to forget: a file written before profiles stays as it is.
    if (JSON.stringify(config) !== before) writeConfig(file, config);
    return result;
  } finally {
    unlock();
  }
}

/** The name of the profile commands use: the one TASKLOG_PROFILE names, else the current one. */
export function activeProfileName(env: Env, config: Config): string | undefined {
  const named = env.TASKLOG_PROFILE;
  if (!named) return config.current;
  if (!hasProfile(config, named)) throw new UsageError(`TASKLOG_PROFILE の profile「${named}」はありません。${profileNames(config)}`);
  return named;
}

/** The settings in effect: an environment variable wins over the value saved in the active profile. */
export function resolveSettings(env: Env, config: Config = loadConfig(env)): Profile {
  const name = activeProfileName(env, config);
  const saved = name !== undefined && hasProfile(config, name) ? config.profiles[name] : {};
  return {
    url: (env.TASKLOG_URL || saved.url)?.replace(/\/+$/, ''),
    apiKey: env.TASKLOG_API_KEY || saved.apiKey,
    project: env.TASKLOG_PROJECT || saved.project,
  };
}

export function requireConnection(env: Env): Required<Connection> {
  const { url, apiKey } = resolveSettings(env);
  if (!url || !apiKey) {
    throw new UsageError(
      '接続先が設定されていません。tasklog auth login を実行するか、環境変数 TASKLOG_URL と TASKLOG_API_KEY を設定してください'
    );
  }
  return { url, apiKey };
}
