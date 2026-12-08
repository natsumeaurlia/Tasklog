import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

export function configPath(env: Env): string {
  if (env.TASKLOG_CONFIG) return env.TASKLOG_CONFIG;
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'tasklog', 'config.json');
}

/** The name a profile gets when none is given: the host of its URL, with the port when it is not the default one. */
export function profileNameFor(url: string): string {
  try {
    return new URL(url).host.toLowerCase() || 'default';
  } catch {
    return 'default';
  }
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
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 2, profiles: {} };
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UsageError(`設定ファイルを読み込めません（JSON として正しくありません）: ${file}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { version: 2, profiles: {} };
  const value = parsed as Profile & { version?: unknown; current?: unknown; profiles?: unknown };
  if (value.version === undefined) {
    if (!value.url && !value.apiKey && !value.project) return { version: 2, profiles: {} };
    const name = value.url ? profileNameFor(value.url) : 'default';
    return { version: 2, current: name, profiles: { [name]: { url: value.url, apiKey: value.apiKey, project: value.project } } };
  }
  if (value.version !== 2 || typeof value.profiles !== 'object' || value.profiles === null) {
    throw new UsageError(`この tasklog では読み込めない形式の設定ファイルです: ${file}`);
  }
  return {
    version: 2,
    current: typeof value.current === 'string' ? value.current : undefined,
    profiles: value.profiles as Record<string, Profile>,
  };
}

/** The file holds API keys, so only its owner may read it. A config with no profile left removes the file. */
export function saveConfig(env: Env, config: Config): void {
  if (Object.keys(config.profiles).length === 0) {
    removeConfig(env);
    return;
  }
  const file = configPath(env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const ordered: Config = { version: 2, current: config.current, profiles: config.profiles };
  writeFileSync(file, `${JSON.stringify(ordered, null, 2)}\n`, { mode: 0o600 });
  // The mode given to writeFileSync only applies to a file it creates.
  chmodSync(file, 0o600);
}

export function removeConfig(env: Env): void {
  rmSync(configPath(env), { force: true });
}

/** The name of the profile commands use: the one TASKLOG_PROFILE names, else the current one. */
export function activeProfileName(env: Env, config: Config): string | undefined {
  const named = env.TASKLOG_PROFILE;
  if (!named) return config.current;
  if (!hasProfile(config, named)) throw new UsageError(`TASKLOG_PROFILE の profile「${named}」はありません。${profileNames(config)}`);
  return named;
}

/** The settings in effect: an environment variable wins over the value saved in the active profile. */
export function resolveSettings(env: Env): Profile {
  const config = loadConfig(env);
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
