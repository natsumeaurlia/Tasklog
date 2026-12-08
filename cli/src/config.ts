import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { UsageError } from '../../spec/client.ts';
import type { Connection, Io } from './io.ts';

/** What `tasklog auth login` saves. */
export interface Config {
  url?: string;
  apiKey?: string;
  /** The project used when a command names none. */
  project?: string;
}

type Env = Io['env'];

export function configPath(env: Env): string {
  if (env.TASKLOG_CONFIG) return env.TASKLOG_CONFIG;
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'tasklog', 'config.json');
}

export function loadConfig(env: Env): Config {
  const file = configPath(env);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  try {
    return JSON.parse(text) as Config;
  } catch {
    throw new UsageError(`設定ファイルを読み込めません（JSON として正しくありません）: ${file}`);
  }
}

/** The file holds an API key, so only its owner may read it. */
export function saveConfig(env: Env, config: Config): void {
  const file = configPath(env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  // The mode given to writeFileSync only applies to a file it creates.
  chmodSync(file, 0o600);
}

export function removeConfig(env: Env): void {
  rmSync(configPath(env), { force: true });
}

/** The settings in effect: an environment variable wins over the saved value. */
export function resolveSettings(env: Env): Config {
  const saved = loadConfig(env);
  return {
    url: (env.TASKLOG_URL || saved.url)?.replace(/\/+$/, ''),
    apiKey: env.TASKLOG_API_KEY || saved.apiKey,
    project: env.TASKLOG_PROJECT || saved.project,
  };
}

export function requireConnection(env: Env): Connection {
  const { url, apiKey } = resolveSettings(env);
  if (!url || !apiKey) {
    throw new UsageError(
      '接続先が設定されていません。tasklog auth login を実行するか、環境変数 TASKLOG_URL と TASKLOG_API_KEY を設定してください'
    );
  }
  return { url, apiKey };
}
