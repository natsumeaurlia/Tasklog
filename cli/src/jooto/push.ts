import { ApiError, UsageError, send } from '../../../spec/client.ts';
import type { Transport } from '../../../spec/client.ts';
import type { TasklogBundle, UserLinkChoices } from '../../../importers/bundle.ts';
import type { ImportRecord } from './record.ts';
import type { Importer, TasklogUser } from './users.ts';

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const get = (transport: Transport, path: string, query: Record<string, string> = {}) => send(transport, { method: 'GET', path, query });

/** The person importing. A guest is stopped here, as the import API would stop them, before anything is read. */
export async function whoImports(transport: Transport): Promise<Importer> {
  const me = await get(transport, '/api/auth/me');
  if (!isRecord(me) || !isRecord(me.user) || typeof me.user.id !== 'number')
    throw new ApiError(401, 'UNAUTHORIZED', 'Tasklog サーバーの認証確認に失敗しました（URL と API キーを確認してください）');
  if (me.user.role === 'guest') throw new UsageError('Tasklog のゲストアカウントではプロジェクトをインポートできません');
  return { id: me.user.id, isAdmin: me.user.role === 'admin' };
}

export async function activeUsers(transport: Transport): Promise<TasklogUser[]> {
  const data = await get(transport, '/api/users');
  const users = isRecord(data) && Array.isArray(data.users) ? data.users : [];
  return users.flatMap((user: unknown) =>
    isRecord(user) && typeof user.id === 'number'
      ? [{ id: user.id, email: typeof user.email === 'string' ? user.email : '', name: typeof user.name === 'string' ? user.name : '' }]
      : []
  );
}

interface FoundProject {
  id: number;
  project_key: string;
  created_by: number | null;
}

/** The project with this key the importer can see, or null. */
async function projectAt(transport: Transport, key: string): Promise<FoundProject | null> {
  let data: unknown;
  try {
    data = await get(transport, `/api/projects/${encodeURIComponent(key)}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
  const project = isRecord(data) && isRecord(data.project) ? data.project : null;
  if (!project || typeof project.id !== 'number') throw new ApiError(502, 'INVALID_RESPONSE', 'Tasklog サーバーから不正な応答が返りました');
  return {
    id: project.id,
    project_key: String(project.project_key),
    created_by: typeof project.created_by === 'number' ? project.created_by : null,
  };
}

const invalidResponse = () => new ApiError(502, 'INVALID_RESPONSE', 'Tasklog サーバーから不正な応答が返りました');

async function issueTotal(transport: Transport, key: string): Promise<number> {
  const data = await get(transport, `/api/projects/${encodeURIComponent(key)}/issues`, { limit: '1' });
  if (!isRecord(data) || typeof data.total !== 'number') throw invalidResponse();
  return data.total;
}

async function hasHomeWiki(transport: Transport, key: string): Promise<boolean> {
  const data = await get(transport, `/api/projects/${encodeURIComponent(key)}/wikis`);
  if (!isRecord(data) || !Array.isArray(data.wikis)) throw invalidResponse();
  return data.wikis.some((wiki: unknown) => isRecord(wiki) && wiki.name === 'Home');
}

/** A time the server wrote, `YYYY-MM-DD HH:MM:SS` in UTC, as milliseconds. */
const serverTime = (value: unknown): number => (typeof value === 'string' ? Date.parse(`${value.replace(' ', 'T')}Z`) : Number.NaN);

/** How far the local clock may be from the server's when a project's creation is compared with the time a send started. */
const CLOCK_SKEW_MS = 10 * 60 * 1000;

/**
 * The projects a send that started at `startedAt` may have made: those the importer can see that the importer made,
 * with the name sent, and the key asked for or that key with `_2`, `_3`..., made after the send started.
 */
async function projectsSentAs(
  transport: Transport,
  asked: { key: string; name: string },
  importer: Importer,
  startedAt: string
): Promise<FoundProject[]> {
  const data = await get(transport, '/api/projects');
  if (!isRecord(data) || !Array.isArray(data.projects)) throw invalidResponse();
  const keyPattern = new RegExp(`^${asked.key}(_\\d+)?$`, 'i');
  const since = Date.parse(startedAt) - CLOCK_SKEW_MS;
  return data.projects.flatMap((project: unknown) =>
    isRecord(project) &&
    typeof project.id === 'number' &&
    typeof project.project_key === 'string' &&
    keyPattern.test(project.project_key) &&
    project.name === asked.name &&
    project.created_by === importer.id &&
    serverTime(project.created_at) >= since
      ? [{ id: project.id, project_key: project.project_key, created_by: importer.id }]
      : []
  );
}

/** Why a project a cut-off send made cannot be taken as imported, or null when the server shows all of it. */
async function unfinished(transport: Transport, key: string, expectedIssues: number): Promise<string | null> {
  const total = await issueTotal(transport, key);
  if (total !== expectedIssues)
    return `前回の送信が途中で失敗したプロジェクト ${key} が残っています（課題 ${total} / ${expectedIssues} 件）。Tasklog で ${key} を削除してから同じコマンドを実行するか、--target-key で別のキーを指定してください`;
  // The import writes the Wiki after the issues, and the Home page lists what was not moved.
  if (!(await hasHomeWiki(transport, key)))
    return `前回の送信で作られたプロジェクト ${key} に Wiki の Home がありません（取り込みが最後まで終わっていません）。Tasklog で ${key} を削除してから同じコマンドを実行してください`;
  return null;
}

/** What to do with one project of the run, decided by GET requests only. */
export type ProjectAction =
  | { action: 'new' }
  | { action: 'skip'; project: { id: number; project_key: string } }
  | { action: 'resume'; project: { id: number; project_key: string }; confirmed: boolean }
  | { action: 'stop'; reason: string };

/**
 * Decides from the record and the server whether a project is sent, skipped, or only has attachments left (§6.2, §6.3).
 * Writes nothing: a record of a project that is gone is overwritten when the project is sent again.
 */
export async function decideProject(
  transport: Transport,
  record: ImportRecord,
  entry: string,
  asked: { key: string; name: string },
  importer: Importer
): Promise<ProjectAction> {
  const askedKey = asked.key;
  const recorded = record.get(entry);
  if ((recorded?.status === 'done' || recorded?.status === 'imported') && recorded.project) {
    const found = await projectAt(transport, recorded.project.project_key);
    if (found?.id === recorded.project.id) {
      const project = { id: found.id, project_key: found.project_key };
      return recorded.status === 'done' ? { action: 'skip', project } : { action: 'resume', project, confirmed: false };
    }
  }
  if (recorded?.status === 'sending') {
    let found = await projectAt(transport, askedKey);
    if (found === null) {
      // The key may belong to a project the importer cannot see, and the server then took the next free one.
      const candidates = await projectsSentAs(transport, asked, importer, recorded.started_at);
      if (candidates.length > 1)
        return {
          action: 'stop',
          reason: `前回の送信で作られたかもしれないプロジェクトが複数あります（${candidates.map((p) => p.project_key).join('、')}）。Tasklog で中身を確かめて、要らないものを削除してから同じコマンドを実行してください`,
        };
      if (candidates.length === 0) return { action: 'new' };
      found = candidates[0];
    } else if (found.created_by !== importer.id) {
      return {
        action: 'stop',
        reason: `プロジェクトキー ${askedKey} は別の人が作ったプロジェクトに使われています。--target-key で別のキーを指定してください`,
      };
    }
    const reason = await unfinished(transport, found.project_key, recorded.expected.issues);
    if (reason !== null) return { action: 'stop', reason };
    return { action: 'resume', project: { id: found.id, project_key: found.project_key }, confirmed: true };
  }
  if ((await projectAt(transport, askedKey)) !== null)
    return { action: 'stop', reason: `プロジェクトキー ${askedKey} は既に使われています。--target-key で別のキーを指定してください` };
  return { action: 'new' };
}

export interface ImportResult {
  project: { id: number; project_key: string; name: string };
  counts: { issues: number; comments: number; wikis: number };
  users: { linked: number; invited: number };
}

/** Sends one project to the JSON import, which makes it a new project in one request. */
export async function sendProject(transport: Transport, bundle: TasklogBundle, links: UserLinkChoices): Promise<ImportResult> {
  const res = await send(transport, {
    method: 'POST',
    path: '/api/migration/json/import',
    query: {},
    body: { ...bundle, user_links: links },
  });
  if (
    !isRecord(res) ||
    res.ok !== true ||
    !isRecord(res.project) ||
    typeof res.project.id !== 'number' ||
    typeof res.project.project_key !== 'string' ||
    !isRecord(res.counts) ||
    typeof res.counts.issues !== 'number' ||
    typeof res.counts.comments !== 'number'
  )
    throw new ApiError(502, 'INVALID_RESPONSE', 'Tasklog サーバーから不正な応答が返りました（URL やログイン状態を確認してください）');
  const users = isRecord(res.users) ? res.users : {};
  return {
    project: { id: res.project.id, project_key: res.project.project_key, name: String(res.project.name ?? '') },
    counts: { issues: res.counts.issues, comments: res.counts.comments, wikis: Number(res.counts.wikis ?? 0) },
    users: { linked: Number(users.linked ?? 0), invited: Number(users.invited ?? 0) },
  };
}
