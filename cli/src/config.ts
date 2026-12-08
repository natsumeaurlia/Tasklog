import { randomBytes } from 'node:crypto';
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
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
 * The name a profile gets when none is given: the host of its URL, with the port when it is not the default one.
 * Undefined when that is not a name `--profile` would take: a host longer than a name may be, or an IPv6 address,
 * whose brackets a name cannot hold and without which `[::1]:1234` and `[::1:1234]` would share one name.
 */
export function profileNameFor(url: string): string | undefined {
  let host: string;
  try {
    host = new URL(url).host.toLowerCase();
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

/** What a command writes into the lock it holds, so that another one can tell whether it is still running. */
interface LockOwner {
  pid: number;
  host: string;
  token: string;
}

function lockOwnerOf(text: string): LockOwner | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const owner = value as Partial<LockOwner> | null;
  const valid =
    typeof owner === 'object' &&
    owner !== null &&
    Number.isInteger(owner.pid) &&
    (owner.pid as number) > 0 &&
    typeof owner.host === 'string' &&
    typeof owner.token === 'string';
  return valid ? (owner as LockOwner) : undefined;
}

/**
 * True only for a lock this CLI took on this computer for a process that has exited. Anything else, a file some
 * other program put there or a lock from another computer, may still be in use, so it is never taken over.
 */
function abandoned(owner: LockOwner | undefined): boolean {
  if (!owner || owner.host !== hostname() || owner.pid === process.pid) return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function readLock(lock: string): string | undefined {
  try {
    return readFileSync(lock, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Removes the lock of a command that died. Another waiter may have removed it already and taken the lock itself, so
 * the lock is first moved to a name of this command's own and checked: one that changed hands goes back in place.
 */
function removeAbandoned(lock: string, seen: string): void {
  const aside = `${lock}.${randomBytes(8).toString('hex')}`;
  try {
    renameSync(lock, aside);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  try {
    if (readFileSync(aside, 'utf8') !== seen) linkSync(aside, lock);
  } finally {
    rmSync(aside, { force: true });
  }
}

/**
 * Takes the lock next to the settings file, and answers how to release it. A command that holds it is waited for and
 * never displaced, however long it takes: after a while the waiting command stops and changes nothing.
 */
function lockConfig(file: string): () => void {
  const lock = `${file}.lock`;
  const mine = JSON.stringify({ pid: process.pid, host: hostname(), token: randomBytes(16).toString('hex') });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    let fd: number | undefined;
    try {
      fd = openSync(lock, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    if (fd !== undefined) {
      try {
        writeFileSync(fd, mine);
      } catch (err) {
        closeSync(fd);
        rmSync(lock, { force: true });
        throw err;
      }
      closeSync(fd);
      return () => {
        if (readLock(lock) === mine) rmSync(lock, { force: true });
      };
    }
    const seen = readLock(lock);
    if (seen === undefined) continue;
    const owner = lockOwnerOf(seen);
    if (abandoned(owner)) {
      removeAbandoned(lock, seen);
      continue;
    }
    if (Date.now() > deadline) {
      throw new UsageError(
        owner?.host === hostname()
          ? `別の tasklog（PID ${owner.pid}）が設定ファイルを保存中です。終わってからもう一度実行してください。設定は変えていません`
          : `${lock} があるため設定ファイルを保存できません。ほかに tasklog を実行していなければ、このファイルを削除してからもう一度実行してください。設定は変えていません`
      );
    }
    sleepSync(LOCK_RETRY_MS);
  }
}

/**
 * The file holds API keys, so only its owner may read it. It is written whole to a temporary file that then takes
 * its place, so that a command stopped halfway leaves the previous file. The profile in use is written at the top
 * level as well, where tasklog 2.2 and earlier read their one login.
 */
function writeConfig(file: string, config: Config): void {
  const current = config.current !== undefined && hasProfile(config, config.current) ? config.profiles[config.current] : {};
  const ordered = { version: 2, current: config.current, profiles: config.profiles, ...current };
  // A name of this save's own, made only where nothing is: the cleanup below can only ever remove this save's file.
  const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(ordered, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } catch (err) {
    rmSync(temporary, { force: true });
    throw err;
  }
}

/** Where the settings live: the file a symbolic link at the settings path points to, so that saving keeps the link. */
function settingsFile(env: Env): string {
  const file = configPath(env);
  try {
    return realpathSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return file;
    throw err;
  }
}

/**
 * Changes the settings file: under a lock, reads it as it is now, applies `change` and writes the result. A login
 * waits minutes for the browser, so a command must not save what it read when it started: that would undo what
 * other commands saved meanwhile. `change` may throw to leave the file as it is. A config with no profile left
 * removes the file.
 */
export function updateConfig<T>(env: Env, change: (config: Config) => T): T {
  mkdirSync(path.dirname(configPath(env)), { recursive: true, mode: 0o700 });
  const file = settingsFile(env);
  const unlock = lockConfig(file);
  try {
    const config = loadConfig(env);
    const before = JSON.stringify(config);
    const result = change(config);
    // Nothing changed, such as a logout with nothing to forget: a file written before profiles stays as it is.
    if (JSON.stringify(config) === before) return result;
    if (Object.keys(config.profiles).length === 0) rmSync(configPath(env), { force: true });
    else writeConfig(file, config);
    return result;
  } finally {
    unlock();
  }
}

/** Whether the settings file holds profiles; one written by tasklog 2.2 and earlier, or one that is not JSON, does not. */
export function holdsProfiles(env: Env): boolean {
  let text: string;
  try {
    text = readFileSync(configPath(env), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  return (
    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && (parsed as Record<string, unknown>).version !== undefined
  );
}

/** Removes the settings file whatever it holds, as `logout --all` asks, without reading it first. */
export function removeConfig(env: Env): void {
  try {
    lstatSync(configPath(env));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const unlock = lockConfig(settingsFile(env));
  try {
    rmSync(configPath(env), { force: true });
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
