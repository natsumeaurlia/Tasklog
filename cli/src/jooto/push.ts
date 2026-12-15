import { ApiError, UsageError, send } from '../../../spec/client.ts';
import type { Transport } from '../../../spec/client.ts';
import type { TasklogBundle } from '../../../importers/bundle.ts';
import type { ImportRecord } from './record.ts';
import type { Importer, LinkFields, TasklogUser } from './users.ts';

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const recordIn = (data: unknown, key: string): Record<string, unknown> => (isRecord(data) && isRecord(data[key]) ? data[key] : {});
const numberIn = (data: Record<string, unknown>, key: string) => (typeof data[key] === 'number' ? data[key] : undefined);
const stringIn = (data: Record<string, unknown>, key: string) => (typeof data[key] === 'string' ? data[key] : undefined);
const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const get = (transport: Transport, path: string, query: Record<string, string> = {}) => send(transport, { method: 'GET', path, query });

/** The person importing. A guest is stopped here, as the import API would stop them, before anything is read. */
export async function whoImports(transport: Transport): Promise<Importer & { supportsProjectGuest: boolean }> {
  const me = await get(transport, '/api/auth/me');
  if (!isRecord(me) || !isRecord(me.user) || !isId(me.user.id))
    throw new ApiError(401, 'UNAUTHORIZED', 'Tasklog サーバーの認証確認に失敗しました（URL と API キーを確認してください）');
  if (me.user.role === 'guest') throw new UsageError('Tasklog のゲストアカウントではプロジェクトをインポートできません');
  return { id: me.user.id, isAdmin: me.user.role === 'admin', supportsProjectGuest: me.importProjectGuest === true };
}

/** The users in one status; only an administrator can list those that are not active. */
export async function usersIn(transport: Transport, status: 'active' | 'invited' | 'pending' | 'suspended'): Promise<TasklogUser[]> {
  const data = await get(transport, '/api/users', status === 'active' ? {} : { status });
  if (!isRecord(data) || !Array.isArray(data.users)) throw invalidResponse();
  return data.users.map((user: unknown) => {
    if (!isRecord(user) || !isId(user.id) || typeof user.email !== 'string' || typeof user.name !== 'string') throw invalidResponse();
    return { id: user.id, email: user.email, name: user.name };
  });
}

const invalidResponse = () => new ApiError(502, 'INVALID_RESPONSE', 'Tasklog サーバーから不正な応答が返りました');

interface FoundProject {
  id: number;
  project_key: string;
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
  if (!project || !isId(project.id) || project.project_key !== key) throw invalidResponse();
  return { id: project.id, project_key: key };
}

/** The last line of the Home page a direct import sends. */
export const importIdLine = (importId: string): string => `移行 ID: ${importId}`;

/** `bundle` as a direct import sends it: its Home page ends with the import ID. The JSON written with `-o` has none. */
export function withImportId(bundle: TasklogBundle, importId: string): TasklogBundle {
  return {
    ...bundle,
    wikis: (bundle.wikis ?? []).map((wiki) =>
      wiki.name === 'Home' ? { ...wiki, content: `${wiki.content}\n\n---\n\n${importIdLine(importId)}` } : wiki
    ),
  };
}

/** How many keys a send without an answer is looked for under. */
const KEYS_LOOKED_AT = 20;

/** The keys the server gives a project that asks for `key`, in its order: `key` as the server cleans it, then `_2`, `_3`... */
export function serverKeys(key: string, count = KEYS_LOOKED_AT): string[] {
  let base = key
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '')
    .slice(0, 20);
  if (base.length < 2) base = 'IMPORT';
  return [base, ...Array.from({ length: count - 1 }, (_, i) => `${base}_${i + 2}`)];
}

/** A project's Home page, or null when it has none or the Wiki is off. */
async function homePage(transport: Transport, key: string): Promise<{ content: string; whole: boolean } | null> {
  let data: unknown;
  try {
    data = await get(transport, `/api/projects/${encodeURIComponent(key)}/wikis/Home`);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 403)) return null;
    throw err;
  }
  if (!isRecord(data) || !isRecord(data.wiki) || typeof data.wiki.content !== 'string' || !Array.isArray(data.revisions))
    throw invalidResponse();
  // The import writes version 1 of each page in its last write, so the project is whole once it is there.
  return { content: data.wiki.content, whole: data.revisions.some((revision: unknown) => isRecord(revision) && revision.version === 1) };
}

const stop = (reason: string) => ({ action: 'stop', reason }) as const;

/**
 * What to do with a project whose send got no answer, or null to send it again. Its project is the one whose
 * Home page holds the send's import ID on a line of its own, under one of the keys the server may have given it. When
 * none does, nothing tells that the send made nothing: it may still be running, or have made a project under a key past
 * those, so it is sent again only with `resend`.
 */
async function afterCutOff(transport: Transport, importId: unknown, askedKey: string, resend: boolean): Promise<ProjectAction | null> {
  const ours: { project: FoundProject; whole: boolean }[] = [];
  const unreadable: string[] = [];
  const keys = serverKeys(askedKey);
  if (typeof importId === 'string') {
    for (const key of keys) {
      const project = await projectAt(transport, key);
      if (project === null) continue;
      const home = await homePage(transport, project.project_key);
      if (home === null) unreadable.push(project.project_key);
      else if (home.content.split(/\r?\n/).includes(importIdLine(importId))) ours.push({ project, whole: home.whole });
    }
  }
  if (ours.length > 1)
    return stop(
      `前回の送信の移行 ID を持つプロジェクトが複数あります（${ours.map(({ project }) => project.project_key).join('、')}）。Tasklog で要らないものを削除してから同じコマンドを実行してください`
    );
  if (ours.length === 1) {
    const [{ project, whole }] = ours;
    if (!whole)
      return stop(
        `前回の送信で作られたプロジェクト ${project.project_key} は取り込みが最後まで終わっていません（Wiki の Home に最初の版がありません）。Tasklog で ${project.project_key} を削除してから、--resend を付けて同じコマンドを実行してください`
      );
    return { action: 'resume', project, confirmed: true };
  }
  if (resend) return null;
  const why =
    typeof importId !== 'string'
      ? '記録に移行 ID がありません'
      : unreadable.length > 0
        ? `${unreadable.join('、')} は Wiki の Home を読めないため、前回の送信で作られたものか分かりません`
        : `${askedKey} から ${KEYS_LOOKED_AT} 個のキーのどのプロジェクトにも、前回の送信の移行 ID がありません`;
  return stop(
    `前回の送信の結果を確かめられません（${why}）。前回の送信がまだ処理中でないことを確かめ、Tasklog で ${askedKey} で始まるキーのプロジェクト（${KEYS_LOOKED_AT} 個より後のキーや、取り込む人に見えないものも含みます）を確かめ、前回の送信で作られたものがあれば削除してから、--resend を付けて同じコマンドを実行してください`
  );
}

/** What to do with one project of the run, decided by GET requests only. */
export type ProjectAction =
  | { action: 'new' }
  | { action: 'skip'; project: { id: number; project_key: string } }
  | { action: 'resume'; project: { id: number; project_key: string }; confirmed: boolean }
  | { action: 'stop'; reason: string };

/**
 * Decides from the record and the server whether a project is sent, skipped, or only has attachments left.
 * A project that cannot be seen might still exist. Recreating it requires explicit confirmation.
 */
export async function decideProject(
  transport: Transport,
  record: ImportRecord,
  entry: string,
  askedKey: string,
  resend: boolean,
  requestedFiles: readonly { source_key: string }[]
): Promise<ProjectAction> {
  const recorded = record.get(entry);
  if ((recorded?.status === 'done' || recorded?.status === 'imported') && recorded.project) {
    const found = await projectAt(transport, recorded.project.project_key);
    if (found?.id === recorded.project.id) {
      const project = { id: found.id, project_key: found.project_key };
      // A corrected export may supply files that were missing or too large on the first run.
      const pending = requestedFiles.some(({ source_key }) => !Object.hasOwn(recorded.attachments, source_key));
      return recorded.status === 'done' && !pending ? { action: 'skip', project } : { action: 'resume', project, confirmed: false };
    }
    if (!resend)
      return stop(
        `前回のプロジェクト ${recorded.project.project_key}（ID ${recorded.project.id}）を確認できません。接続先と権限を確認し、削除済みで再作成する場合だけ --resend を指定してください`
      );
  }
  if (recorded?.status === 'sending') {
    const action = await afterCutOff(transport, recorded.import_id, askedKey, resend);
    if (action !== null) return action;
  }
  if ((await projectAt(transport, askedKey)) !== null)
    return {
      action: 'stop',
      reason: `プロジェクトキー ${askedKey} は既に使われています。--target-key で別のキーを指定してください（複数のときは --project-key）`,
    };
  return { action: 'new' };
}

export interface ImportResult {
  project: { id: number; project_key: string; name: string };
  counts: { issues: number; comments: number; wikis: number };
  users: { linked: number; invited: number };
}

/** Sends one project to the JSON import, which makes it a new project in one request. */
export async function sendProject(transport: Transport, bundle: TasklogBundle, links: LinkFields | undefined): Promise<ImportResult> {
  const res = await send(transport, {
    method: 'POST',
    path: '/api/migration/json/import',
    query: {},
    body: { ...bundle, ...links },
  });
  const [project, counts, users] = ['project', 'counts', 'users'].map((key) => recordIn(res, key));
  const id = numberIn(project, 'id');
  const project_key = stringIn(project, 'project_key');
  const issues = numberIn(counts, 'issues');
  const comments = numberIn(counts, 'comments');
  if (!isRecord(res) || res.ok !== true || !isId(id) || !project_key || issues === undefined || comments === undefined)
    throw new ApiError(502, 'INVALID_RESPONSE', 'Tasklog サーバーから不正な応答が返りました（URL やログイン状態を確認してください）');
  const askedKey = bundle.project.project_key;
  const suffix = project_key.slice(askedKey.length);
  if (project_key !== askedKey && !(project_key.startsWith(askedKey) && /^_(?:[2-9]|[1-9]\d+)$/.test(suffix))) throw invalidResponse();
  const wikis = numberIn(counts, 'wikis');
  const expectedComments = bundle.issues.reduce((sum, issue) => sum + issue.comments.length, 0);
  if (issues !== bundle.issues.length || comments !== expectedComments || wikis !== (bundle.wikis?.length ?? 0))
    throw new ApiError(502, 'INVALID_RESPONSE', '送信した課題・コメント・Wiki と取り込み結果の件数が一致しません');
  return {
    project: { id, project_key, name: stringIn(project, 'name') ?? '' },
    counts: { issues, comments, wikis },
    users: { linked: Number(users.linked ?? 0), invited: Number(users.invited ?? 0) },
  };
}
