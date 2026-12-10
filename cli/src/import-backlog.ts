import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as v from 'valibot';
import { ApiError, UsageError, callOperation, send } from '../../spec/client.ts';
import { OPERATIONS } from '../../spec/operations.ts';
import { VERSION } from '../../spec/version.ts';
import { flagOn, flagValue, parseArgs } from './args.ts';
import type { FlagSpec } from './args.ts';
import { requireConnection } from './config.ts';
import { ConnectionError } from './http.ts';
import type { Io } from './io.ts';
import { renderTable } from './output.ts';

const HELP = [
  'Backlog API v2（読み取り専用）からデータを取得し、ポータブル JSON の保存または Tasklog への取り込みを行います。',
  '',
  '使い方: tasklog import backlog [オプション]',
  '  -d, --domain <ドメイン>     Backlog ドメイン（省略時は BACKLOG_DOMAIN）',
  '      --api-key <キー>        API キー（- で標準入力、省略時は BACKLOG_API_KEY または対話入力）',
  '  -p, --project <キー>        移行対象プロジェクトキー（複数・カンマ可、省略時は BACKLOG_PROJECT_KEY）',
  '      --all-projects          参加中の全プロジェクトを対象にする（--include-archived で終了案件も含む）',
  '      --list-projects         参加中のプロジェクト一覧のみ表示する',
  '      --target-key <キー>     移行先キーを変更する（単一プロジェクト時のみ）',
  '      --target-name <名前>    移行先名を変更する（単一プロジェクト時のみ）',
  '      --[no-]comments         コメントと変更履歴を含める（既定: 含める）',
  '      --include-reporters     登録限定（roleType 3 / 5）をプロジェクトゲストとして含める',
  '      --include-viewers       閲覧限定（roleType 4 / 6）をプロジェクトゲストとして含める',
  '      --invite-role <権限>    roleType 2 の新規招待権限（guest / member、既定: guest。管理者は常に member）',
  '      --allow-partial         一部データ欠損時も直接取り込みを続行する',
  '  -o, --out <ファイル>        JSON を保存し送信しない（- で標準出力。--push で保存＋送信）',
  '      --dry-run               件数と警告だけ確認し、保存も送信も行わない',
  '      --json / -h, --help     JSON 出力 / ヘルプ表示',
  '',
  '注意: 端末から GET のみ通信し API キーは Tasklog へ送信しません。添付・共有ファイル本体、関連課題リンクは含みません。',
  'Backlog 記法は変換せず取り込みます。Backlog は株式会社ヌーラボの登録商標で、Tasklog とは無関係です。',
].join('\n');

const BOOL_FLAGS = new Set([
  'all-projects',
  'include-archived',
  'list-projects',
  'comments',
  'include-reporters',
  'include-viewers',
  'allow-partial',
  'push',
  'dry-run',
  'json',
  'help',
]);
const SHORT_FLAGS: Record<string, string | undefined> = { domain: 'd', project: 'p', out: 'o', help: 'h' };
const FLAGS: readonly FlagSpec[] = ['domain', 'api-key', 'project', 'target-key', 'target-name', 'invite-role', 'out', ...BOOL_FLAGS].map(
  (name) => ({
    name,
    ...(SHORT_FLAGS[name] ? { short: SHORT_FLAGS[name] } : undefined),
    ...(BOOL_FLAGS.has(name) ? { boolean: true } : undefined),
  })
);

const CHANGE_LOG_FIELDS: Record<string, readonly [string, string] | undefined> = {
  status: ['status_id', '状態'],
  assigner: ['assignee_id', '担当者'],
  issueType: ['issue_type_id', '種別'],
  priority: ['priority_id', '優先度'],
  resolution: ['resolution_id', '完了理由'],
  summary: ['summary', '件名'],
  description: ['description', '詳細'],
  component: ['category_id', 'カテゴリー'],
  milestone: ['milestone_id', 'マイルストーン'],
  version: ['version', '発生バージョン'],
  startDate: ['start_date', '開始日'],
  limitDate: ['due_date', '期限日'],
  estimatedHours: ['estimated_hours', '予定時間'],
  actualHours: ['actual_hours', '実績時間'],
  parentIssue: ['parent_issue_id', '親課題'],
  attachment: ['attachment', '添付ファイル'],
  notification: ['notification', 'お知らせ'],
  commit: ['commit', 'コミット'],
};
const PRIORITY_NAMES = new Map([
  ['2', '高'],
  ['3', '中'],
  ['4', '低'],
]);
const RESOLUTION_NAMES = new Map([
  ['0', '対応済み'],
  ['1', '対応しない'],
  ['2', '無効'],
  ['3', '重複'],
  ['4', '再現しない'],
]);
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export type BacklogFetch = (input: string, init?: RequestInit) => Promise<Response>;
/** Runtime hooks so unit tests can substitute network calls, timers, and clock readings. */
export interface BacklogImportDeps {
  fetch: BacklogFetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}
const defaultDeps: BacklogImportDeps = {
  fetch: (i, init) => globalThis.fetch(i, init),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};
type BacklogGet = (apiPath: string) => Promise<unknown>;
type ProjectBundle = NonNullable<Awaited<ReturnType<typeof exportProject>>>;

const isRecord = (val: unknown): val is Record<string, unknown> => typeof val === 'object' && val !== null && !Array.isArray(val);
const asArray = (val: unknown): unknown[] => (Array.isArray(val) ? val : []);
const asNumber = (val: unknown): number | null => (typeof val === 'number' && Number.isFinite(val) ? val : null);
const asString = (val: unknown): string =>
  typeof val === 'string' ? val : typeof val === 'number' || typeof val === 'boolean' ? String(val) : '';
const named = (val: unknown): string => (isRecord(val) ? asString(val.name).trim() : asString(val).trim());
const displayName = (u: Record<string, unknown>, fb = ''): string => asString(u.name).trim() || asString(u.userId).trim() || fb;
const bTime = (val: unknown): string =>
  typeof val === 'string' ? (/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/.exec(val)?.slice(1, 3).join(' ') ?? '') : '';
const bDate = (val: unknown): string => (typeof val === 'string' ? (/^\d{4}-\d{2}-\d{2}/.exec(val)?.[0] ?? '') : '');
const safeHex = (val: unknown, fb: string): string =>
  typeof val === 'string' && /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(val) ? val : fb;
const requireArr = (val: unknown, p: string): unknown[] => {
  if (!Array.isArray(val)) throw new ApiError(502, 'BACKLOG_API_ERROR', `Backlog API (${p}): 配列形式の応答が返りませんでした`);
  return val;
};

/** Masks raw and URL-encoded API keys before printing or throwing text. */
export function redactSecret(text: string, apiKey: string): string {
  let masked = text.replace(/([?&]apiKey=)[^&\s)'"]+/gi, '$1***');
  if (apiKey) {
    masked = masked.split(apiKey).join('***');
    const enc = encodeURIComponent(apiKey);
    if (enc !== apiKey) masked = masked.split(enc).join('***');
  }
  return masked;
}

const isLoopback = (h: string): boolean => h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
const isHttpsOrLocal = (url: URL): boolean => url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname));
const isStdHost = (h: string): boolean =>
  ['backlog.com', 'backlog.jp', 'backlogtool.com'].some((d) => h === d || h.endsWith(`.${d}`)) || isLoopback(h);

/** Validates and normalizes a Backlog space domain or origin URL. */
export function normalizeBacklogOrigin(raw: string): { origin: string; host: string; hostname: string } {
  const trimmed = raw.trim();
  if (!trimmed) throw new UsageError('Backlog のドメインを --domain（例: example.backlog.com）または BACKLOG_DOMAIN で指定してください');
  let url: URL;
  try {
    url = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    throw new UsageError(`Backlog のドメイン形式が正しくありません: ${trimmed}`);
  }
  if (!isHttpsOrLocal(url)) throw new UsageError('Backlog のドメインには https://（または localhost）を指定してください');
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== ''))
    throw new UsageError('ドメインにはパスやクエリを含めず、example.backlog.com のように指定してください');
  return { origin: url.origin, host: url.host, hostname: url.hostname };
}

function createBacklogClient(origin: string, apiKey: string, io: Io, deps: BacklogImportDeps): BacklogGet {
  let nextSearchAt = 0;
  const isSearch = (p: string) => p.startsWith('/issues?') || p.startsWith('/issues/count?') || p.startsWith('/wikis?');
  const rateWaitMs = (h: Headers): number => {
    const ra = Number(h.get('Retry-After'));
    if (Number.isFinite(ra) && ra > 0) return Math.min(Math.max(ra * 1000, 1_000), 120_000);
    const rs = Number(h.get('X-RateLimit-Reset'));
    if (Number.isFinite(rs) && rs > 0) return Math.min(Math.max(rs * 1000 - deps.now() + 1000, 1_000), 120_000);
    return 60_000;
  };
  return async (apiPath: string): Promise<unknown> => {
    const url = `${origin}/api/v2${apiPath}`;
    const search = isSearch(apiPath);
    for (let retries = 0, rateWaits = 0; ;) {
      if (search) {
        const wait = nextSearchAt - deps.now();
        if (wait > 0) await deps.sleep(wait);
        nextSearchAt = deps.now() + 1_000;
      }
      let res: Response;
      let text: string;
      try {
        res = await deps.fetch(url, {
          method: 'GET',
          redirect: 'manual',
          headers: { Accept: 'application/json', 'Backlog-API-Key': apiKey, 'User-Agent': `tasklog-cli/${VERSION}` },
          signal: AbortSignal.timeout(30_000),
        });
        if (res.status >= 300 && res.status < 400)
          throw new ConnectionError(origin, new Error(`Backlog API からのリダイレクトは許可されません (${res.status})`));
        text = await res.text();
      } catch (err) {
        if (err instanceof ConnectionError) throw err;
        if (retries >= 7) {
          const msg =
            err instanceof Error && err.cause instanceof Error && err.cause.message !== err.message
              ? `${err.message}: ${err.cause.message}`
              : err instanceof Error
                ? err.message
                : String(err);
          throw new ConnectionError(origin, new Error(redactSecret(msg, apiKey)));
        }
        await deps.sleep(Math.min(1_000 * 2 ** retries++, 30_000));
        continue;
      }
      if (res.status === 429 && rateWaits++ < 6) {
        const waitMs = rateWaitMs(res.headers);
        io.err(`Backlog API のレート制限に達したため ${Math.ceil(waitMs / 1000)} 秒待機します...`);
        await deps.sleep(waitMs);
        continue;
      }
      if ([502, 503, 504].includes(res.status) && retries < 7) {
        await deps.sleep(Math.min(1_000 * 2 ** retries++, 30_000));
        continue;
      }
      if (!res.ok) {
        let msg = '';
        try {
          const parsed = JSON.parse(text) as unknown;
          const first = isRecord(parsed) ? asArray(parsed.errors).at(0) : undefined;
          if (isRecord(first)) msg = asString(first.message).trim();
        } catch {
          msg = '';
        }
        throw new ApiError(
          res.status,
          'BACKLOG_API_ERROR',
          `Backlog API (${apiPath}): ${redactSecret((msg || text).replace(/\s+/g, ' ').trim(), apiKey).slice(0, 200) || `HTTP ${res.status}`}`
        );
      }
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new ApiError(res.status, 'BACKLOG_API_ERROR', `Backlog API (${apiPath}): JSON 以外の応答が返りました`);
      }
    }
  };
}

function buildCustomFieldMapper(rawDefs: unknown[], projectKey: string, notes: string[]) {
  type FieldType = 'text' | 'textarea' | 'number' | 'date' | 'select';
  const definitions: { name: string; field_type: FieldType; options: string[]; required: number }[] = [];
  const byId = new Map<string, (typeof definitions)[number]>();
  const byName = new Map<string, (typeof definitions)[number]>();
  for (const item of rawDefs.filter(isRecord)) {
    const [id, name, t] = [asNumber(item.id), asString(item.name).trim(), asNumber(item.typeId) ?? 1];
    if (id === null || !name) continue;
    if (byName.has(name)) {
      notes.push(`${projectKey}: 重複するカスタム属性「${name}」の別定義（ID ${id}）は除外しました`);
      continue;
    }
    const fieldType: FieldType =
      t === 2 ? 'textarea' : t === 3 ? 'number' : t === 4 ? 'date' : (t === 5 || t === 8) && !item.allowInput ? 'select' : 'text';
    // Tasklog applies required custom fields to every issue type, so type-scoped fields stay optional.
    const def = {
      name,
      field_type: fieldType,
      options: fieldType === 'select' ? [...new Set(asArray(item.items).map(named).filter(Boolean))] : [],
      required: Boolean(item.required) && asArray(item.applicableIssueTypes).length === 0 ? 1 : 0,
    };
    definitions.push(def);
    byId.set(String(id), def);
    byName.set(name, def);
  }
  return { definitions, byId, byName };
}

function extractCustomFields(rawFields: unknown[], mapper: ReturnType<typeof buildCustomFieldMapper>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const raw of rawFields.filter(isRecord)) {
    const id = asNumber(raw.id);
    const def = id !== null ? mapper.byId.get(String(id)) : mapper.byName.get(asString(raw.name).trim());
    if (!def) continue;
    if (def.field_type === 'number') {
      const n = asNumber(raw.value) ?? (typeof raw.value === 'string' && raw.value.trim() ? Number(raw.value) : Number.NaN);
      if (Number.isFinite(n)) out[def.name] = n;
    } else if (def.field_type === 'date') {
      const d = bDate(raw.value);
      if (d) out[def.name] = d;
    } else if (def.field_type === 'select') {
      const selected = named(raw.value);
      if (selected) {
        if (!def.options.includes(selected)) def.options.push(selected);
        out[def.name] = selected;
      }
    } else {
      const other = asString(raw.otherValue).trim();
      if (!Array.isArray(raw.value) && typeof raw.value === 'string' && !other) {
        if (raw.value.length > 0) out[def.name] = raw.value;
      } else {
        const parts = (Array.isArray(raw.value) ? raw.value.map(named) : [named(raw.value)]).filter(Boolean);
        if (other && !parts.includes(other)) parts.push(other);
        if (parts.length > 0) out[def.name] = parts.join(', ');
      }
    }
  }
  return out;
}

function mapNamedItems<T>(
  raw: unknown[],
  build: (row: Record<string, unknown>, name: string, id: number | null, index: number) => T,
  sort = false
) {
  const rows = raw.filter(isRecord);
  if (sort) rows.sort((a, b) => (asNumber(a.displayOrder) ?? 0) - (asNumber(b.displayOrder) ?? 0));
  const items: T[] = [];
  const nameById = new Map<string, string>();
  for (const row of rows) {
    const name = asString(row.name).trim();
    if (!name) continue;
    const id = asNumber(row.id);
    if (id !== null) nameById.set(String(id), name);
    items.push(build(row, name, id, items.length));
  }
  return { items, nameById };
}

function buildMembers(
  rawMembers: unknown[],
  rawAdmins: unknown[],
  actualKey: string,
  inviteRole: 'guest' | 'member',
  includeReporters: boolean,
  includeViewers: boolean,
  notes: string[]
) {
  const adminRefs = new Set(rawAdmins.filter(isRecord).flatMap((a) => (asNumber(a.id) !== null ? [String(a.id)] : [])));
  const users = new Map<
    string,
    { ref: string; name: string; email: string; role: 'member' | 'guest'; project_role: 'admin' | 'member' | 'guest' }
  >();
  const userNameById = new Map<string, string>();
  const seen = new Set<string>();
  const stats = { includedReporter: 0, includedViewer: 0, excludedReporter: 0, excludedViewer: 0, unknown: 0 };
  const role2Refs = new Set<string>();
  const recordName = (u: unknown): void => {
    const uid = isRecord(u) ? asNumber(u.id) : null;
    if (uid !== null && isRecord(u) && !userNameById.has(String(uid))) userNameById.set(String(uid), displayName(u, String(uid)));
  };
  for (const [fromAdmin, list] of [
    [false, rawMembers],
    [true, rawAdmins],
  ] as const) {
    for (const u of list.filter(isRecord)) {
      const uid = asNumber(u.id);
      if (uid === null) continue;
      const ref = String(uid);
      recordName(u);
      if (seen.has(ref)) continue;
      seen.add(ref);
      const [name, email, rt] = [
        displayName(u, ref),
        asString(u.mailAddress).trim().toLowerCase(),
        asNumber(u.roleType) ?? (fromAdmin ? 1 : null),
      ];
      if (rt === 1 || adminRefs.has(ref))
        users.set(ref, { ref, name, email, role: 'member', project_role: adminRefs.has(ref) ? 'admin' : 'member' });
      else if (rt === 2) {
        if (email) role2Refs.add(ref);
        users.set(ref, { ref, name, email, role: inviteRole, project_role: 'member' });
      } else if (((rt === 3 || rt === 5) && includeReporters) || ((rt === 4 || rt === 6) && includeViewers)) {
        if (email) stats[rt === 3 || rt === 5 ? 'includedReporter' : 'includedViewer']++;
        users.set(ref, { ref, name, email, role: 'guest', project_role: 'guest' });
      } else if (email) {
        stats[rt === 3 || rt === 5 ? 'excludedReporter' : rt === 4 || rt === 6 ? 'excludedViewer' : 'unknown']++;
      }
    }
  }
  const roleNotes: [number, string][] = [
    [
      stats.includedReporter,
      `${actualKey}: 登録限定（roleType 3 / 5）${stats.includedReporter} 名をプロジェクトゲストとして登録します（Tasklog では課題の編集・削除も可能です）`,
    ],
    [
      stats.includedViewer,
      `${actualKey}: 閲覧限定（roleType 4 / 6）${stats.includedViewer} 名をプロジェクトゲストとして登録します（Tasklog には閲覧専用権限がなく課題の編集・削除も可能です）`,
    ],
    [
      stats.excludedReporter,
      `${actualKey}: 登録限定（roleType 3 / 5）${stats.excludedReporter} 名を除外しました（Tasklog では課題削除も可能なため既定除外。--include-reporters で追加可）`,
    ],
    [
      stats.excludedViewer,
      `${actualKey}: 閲覧限定（roleType 4 / 6）${stats.excludedViewer} 名を除外しました（Tasklog には閲覧専用権限がないため既定除外。--include-viewers で追加可）`,
    ],
    [stats.unknown, `${actualKey}: 権限種別不明のユーザー ${stats.unknown} 名をメンバーから除外しました`],
  ];
  for (const [n, text] of roleNotes) if (n > 0) notes.push(text);
  const memberRef = (u: unknown) => {
    const uid = isRecord(u) ? asNumber(u.id) : null;
    return uid !== null && users.has(String(uid)) ? String(uid) : null;
  };
  const nonMemberLabel = (u: unknown) => {
    if (!isRecord(u)) return null;
    const uid = asNumber(u.id);
    const member = uid !== null ? users.get(String(uid)) : undefined;
    return member && member.email ? null : displayName(u, uid !== null ? String(uid) : '') || null;
  };
  return { users, userNameById, recordName, memberRef, nonMemberLabel, role2Refs };
}

async function exportProject(
  bGet: BacklogGet,
  origin: string,
  sourceKey: string,
  opts: {
    includeComments: boolean;
    includeReporters: boolean;
    includeViewers: boolean;
    inviteRole: 'guest' | 'member';
    targetKey?: string;
    targetName?: string;
  },
  io: Io,
  seenProjIds: Set<number>,
  warnings: string[],
  notes: string[],
  role2Trackers: { key: string; refs: ReadonlySet<string> }[]
) {
  const encKey = encodeURIComponent(sourceKey);
  io.err(`${sourceKey}: プロジェクト設定を取得中...`);
  const getArr = async (p: string) => requireArr(await bGet(p), p);
  const getOptArr = async (p: string, msg: string): Promise<unknown[]> => {
    try {
      return await getArr(p);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        warnings.push(`${msg}（${err.message}）`);
        return [];
      }
      throw err;
    }
  };
  const rawProj = await bGet(`/projects/${encKey}`);
  const projId = isRecord(rawProj) ? asNumber(rawProj.id) : null;
  if (!isRecord(rawProj) || projId === null)
    throw new ApiError(502, 'BACKLOG_API_ERROR', `Backlog API (/projects/${encKey}): プロジェクト情報を取得できませんでした`);
  const actualKey = asString(rawProj.projectKey).trim() || sourceKey;
  if (seenProjIds.has(projId)) {
    notes.push(`${sourceKey}: プロジェクト ${actualKey} (ID: ${projId}) は指定重複のためスキップしました`);
    return null;
  }
  seenProjIds.add(projId);

  const reqLists: unknown[][] = [];
  for (const suffix of ['issueTypes', 'statuses', 'categories', 'versions', 'users'])
    reqLists.push(await getArr(`/projects/${encKey}/${suffix}`));
  const [rawTypes, rawStatuses, rawCategories, rawVersions, rawMembers] = reqLists;
  const rawAdmins = await getOptArr(`/projects/${encKey}/administrators`, `${actualKey}: 管理者一覧を取得できないため member 扱いにします`);
  const rawCustomFields = await getOptArr(
    `/projects/${encKey}/customFields`,
    `${actualKey}: カスタム属性定義を取得できないため移行しません`
  );
  const rawWikiList =
    rawProj.useWiki === false
      ? []
      : await getOptArr(`/wikis?projectIdOrKey=${encKey}`, `${actualKey}: Wiki 一覧を取得できないため移行しません`);

  let expectedTotal: number | null = null;
  try {
    const countRes = await bGet(`/issues/count?projectId[]=${projId}`);
    expectedTotal = isRecord(countRes) ? asNumber(countRes.count) : null;
  } catch (err) {
    if (!(err instanceof ApiError && (err.status === 403 || err.status === 404))) throw err;
  }

  const members = buildMembers(rawMembers, rawAdmins, actualKey, opts.inviteRole, opts.includeReporters, opts.includeViewers, notes);
  role2Trackers.push({ key: actualKey, refs: members.role2Refs });
  const { items: issueTypes, nameById: typeNameById } = mapNamedItems(
    rawTypes,
    (t, name, _id, i) => ({ name, color: safeHex(t.color, '#7EA800'), display_order: i + 1 }),
    true
  );
  const { items: statuses, nameById: statusNameById } = mapNamedItems(
    rawStatuses,
    (s, name, id, i) => ({
      name,
      color: safeHex(s.color, '#4488C5'),
      display_order: i + 1,
      is_closed: id === 4 || name === '完了' || name === 'Closed' ? 1 : 0,
    }),
    true
  );
  const { items: categories, nameById: categoryNameById } = mapNamedItems(rawCategories, (_c, name) => ({ name }));
  let archivedMilestones = 0;
  const { items: milestones, nameById: milestoneNameById } = mapNamedItems(rawVersions, (ver, name) => {
    if (ver.archived === true) archivedMilestones++;
    return { name, description: asString(ver.description), start_date: bDate(ver.startDate), release_due_date: bDate(ver.releaseDueDate) };
  });

  if (archivedMilestones > 0) notes.push(`${actualKey}: アーカイブ済みマイルストーン ${archivedMilestones} 件も有効として取り込みます`);
  if (rawProj.useResolvedForChart === true)
    notes.push(`${actualKey}: 「処理済みを完了として扱う」は完了状態（is_closed=1）のみ消化扱いとします`);
  if (asString(rawProj.textFormattingRule) === 'backlog')
    notes.push(`${actualKey}: Backlog 記法のプロジェクトです。変換せずそのまま取り込むため表示が崩れる場合があります`);

  const cfMapper = buildCustomFieldMapper(rawCustomFields, actualKey, notes);
  const allIssues: { id: number; row: Record<string, unknown> }[] = [];
  const seenIssues = new Set<number>();
  let hitGuard = false;
  for (let page = 0; page < 10_000; page++) {
    const rows = await getArr(`/issues?projectId[]=${projId}&count=100&offset=${page * 100}&sort=created&order=asc`);
    if (rows.length === 0) break;
    let added = 0;
    for (const row of rows.filter(isRecord)) {
      const id = asNumber(row.id);
      if (id !== null && !seenIssues.has(id)) {
        seenIssues.add(id);
        allIssues.push({ id, row });
        added++;
      }
    }
    if (allIssues.length % 500 === 0 || rows.length < 100) io.err(`${actualKey}: 課題を取得中 (${allIssues.length}件)...`);
    if (rows.length < 100) break;
    if (added === 0 || page === 9_999) {
      hitGuard = true;
      break;
    }
  }
  if (hitGuard || (expectedTotal !== null && expectedTotal > allIssues.length))
    warnings.push(`${actualKey}: 課題の一部（${allIssues.length} / ${expectedTotal ?? `${allIssues.length}+`}件）しか取得できませんでした`);

  const idToKey = new Map<string, string>();
  for (const { id, row } of allIssues) {
    const ikey = asString(row.issueKey).trim();
    if (ikey) idToKey.set(String(id), ikey);
    members.recordName(row.assignee);
    members.recordName(row.createdUser);
    for (const f of asArray(row.customFields).filter(isRecord)) {
      const def = asNumber(f.id) !== null ? cfMapper.byId.get(String(f.id)) : undefined;
      if (def?.field_type === 'select' && asString(f.otherValue).trim()) {
        def.field_type = 'text';
        def.options = [];
      }
    }
  }

  const lookups: Record<string, ReadonlyMap<string, string> | undefined> = {
    status: statusNameById,
    assigner: members.userNameById,
    issueType: typeNameById,
    priority: PRIORITY_NAMES,
    resolution: RESOLUTION_NAMES,
    component: categoryNameById,
    milestone: milestoneNameById,
    version: milestoneNameById,
    parentIssue: idToKey,
  };
  const resolveVal = (raw: string, field: string) =>
    !raw ? '未設定' : field === 'startDate' || field === 'limitDate' ? bDate(raw) || raw : (lookups[field]?.get(raw) ?? raw);

  if (opts.includeComments && allIssues.length > 0) io.err(`${actualKey}: コメントを取得中 (全 ${allIssues.length} 課題)...`);
  const counts = { unresolvedParents: 0, attachments: 0, shared: 0, multiCat: 0, multiMs: 0, unlinkedUsers: 0 };
  const issues = [];

  for (let idx = 0; idx < allIssues.length; idx++) {
    const { id: issueId, row: issue } = allIssues[idx];
    const issueKey = asString(issue.issueKey).trim() || `${actualKey}-${asNumber(issue.keyId) ?? idx + 1}`;
    const comments: {
      content: string;
      change_log: { field: string; label: string; old: string; new: string }[];
      author: string;
      author_ref: string | null;
      created_at: string;
    }[] = [];

    if (opts.includeComments) {
      if ((idx + 1) % 25 === 0) io.err(`${actualKey}: コメント取得中 (${idx + 1}/${allIssues.length})...`);
      try {
        for (let lastId = 0; ;) {
          const page = await getArr(`/issues/${issueId}/comments?count=100&order=asc&minId=${lastId}`);
          const fresh = page.filter(isRecord).filter((c) => (asNumber(c.id) ?? 0) > lastId);
          for (const c of fresh) {
            const authorUser = isRecord(c.createdUser) ? c.createdUser : null;
            members.recordName(authorUser);
            const authorName = authorUser ? displayName(authorUser, String(asNumber(authorUser.id) ?? '')) : '';
            const authorRef = members.memberRef(authorUser);
            const changeLog = asArray(c.changeLog)
              .filter(isRecord)
              .map((entry) => {
                const rawField = asString(entry.field).trim();
                const attrId = isRecord(entry.attributeInfo) ? asNumber(entry.attributeInfo.id) : null;
                const mapped = attrId === null ? CHANGE_LOG_FIELDS[rawField] : undefined;
                const valField = attrId === null ? rawField : '';
                const [rawOld, rawNew] = [asString(entry.originalValue).trim(), asString(entry.newValue).trim()];
                const info =
                  (isRecord(entry.attachmentInfo) ? asString(entry.attachmentInfo.name).trim() : '') ||
                  (isRecord(entry.notificationInfo) ? asString(entry.notificationInfo.type).trim() : '');
                return {
                  field: mapped?.[0] ?? 'custom_fields_json',
                  label: mapped?.[1] ?? (attrId !== null ? `${rawField || 'カスタム属性'} (ID:${attrId})` : rawField || '変更'),
                  old: resolveVal(rawOld, valField),
                  new: !rawOld && !rawNew && info ? info : resolveVal(rawNew, valField),
                };
              });
            const hasLinkableEmail = authorRef !== null && Boolean(members.users.get(authorRef)?.email);
            const rawContent = asString(c.content);
            const content =
              !hasLinkableEmail && authorName
                ? rawContent
                  ? `[投稿者: ${authorName}]\n${rawContent}`
                  : `[変更者: ${authorName}]`
                : rawContent;
            if (content.length > 0 || changeLog.length > 0)
              comments.push({
                content,
                change_log: changeLog,
                author: hasLinkableEmail ? authorName : '',
                author_ref: authorRef,
                created_at: bTime(c.created),
              });
          }
          const tail = fresh.at(-1);
          const tailId = tail ? asNumber(tail.id) : null;
          if (fresh.length === 0 || tailId === null || tailId <= lastId) {
            if (page.length >= 100)
              warnings.push(`${issueKey}: コメント一覧の取得が途中で停止したため一部のコメントが欠落している可能性があります`);
            break;
          }
          if (page.length < 100) break;
          lastId = tailId;
        }
      } catch (err) {
        if (err instanceof ApiError && (err.status === 403 || err.status === 404))
          warnings.push(`${issueKey}: コメントを取得できませんでした（${err.message}）`);
        else throw err;
      }
    }

    const parentId = asNumber(issue.parentIssueId);
    const parentIssueKey = parentId !== null ? (idToKey.get(String(parentId)) ?? null) : null;
    if (parentId !== null && parentIssueKey === null) counts.unresolvedParents++;
    if (asArray(issue.attachments).length > 0) counts.attachments++;
    if (asArray(issue.sharedFiles).length > 0) counts.shared++;
    const [cats, mss] = [asArray(issue.category), asArray(issue.milestone)];
    if (cats.length > 1) counts.multiCat++;
    if (mss.length > 1) counts.multiMs++;
    const assigneeLabel = members.nonMemberLabel(issue.assignee);
    const creatorLabel = members.nonMemberLabel(issue.createdUser);
    const extTags = [assigneeLabel ? `元担当者: ${assigneeLabel}` : '', creatorLabel ? `元登録者: ${creatorLabel}` : ''].filter(Boolean);
    if (extTags.length > 0) counts.unlinkedUsers++;
    const rawDesc = asString(issue.description);
    const resId = isRecord(issue.resolution) ? asNumber(issue.resolution.id) : null;

    issues.push({
      key_id: asNumber(issue.keyId) ?? idx + 1,
      issue_key: issueKey,
      parent_issue_key: parentIssueKey,
      summary: asString(issue.summary) || '(件名なし)',
      description: extTags.length > 0 ? (rawDesc ? `[${extTags.join(' / ')}]\n\n${rawDesc}` : `[${extTags.join(' / ')}]`) : rawDesc,
      issue_type_name: named(issue.issueType) || null,
      status_name: named(issue.status) || null,
      priority_id: (isRecord(issue.priority) ? asNumber(issue.priority.id) : null) ?? 3,
      category_name: named(cats.at(0)) || null,
      milestone_name: named(mss.at(0)) || null,
      resolution_id: resId !== null && [0, 1, 2, 3, 4].includes(resId) ? resId : null,
      start_date: bDate(issue.startDate),
      due_date: bDate(issue.dueDate),
      estimated_hours: asNumber(issue.estimatedHours),
      actual_hours: asNumber(issue.actualHours),
      custom_fields: extractCustomFields(asArray(issue.customFields), cfMapper),
      assignee_ref: members.memberRef(issue.assignee),
      created_by_ref: members.memberRef(issue.createdUser),
      created_at: bTime(issue.created),
      comments,
    });
  }

  if (counts.unresolvedParents > 0)
    warnings.push(`${actualKey}: ${counts.unresolvedParents} 件の課題は親課題が範囲外のため紐付けを外しました`);
  const issueNotes: [number, string][] = [
    [
      counts.unlinkedUsers,
      `${actualKey}: ${counts.unlinkedUsers} 件の課題は現メンバー以外が担当者・登録者のため元の氏名を課題詳細の先頭に記録しました`,
    ],
    [counts.attachments, `${actualKey}: ${counts.attachments} 件の課題に添付ファイルがあります（ファイル本体は JSON に含まれません）`],
    [counts.shared, `${actualKey}: ${counts.shared} 件の課題に共有ファイルがあります（ファイル本体は JSON に含まれません）`],
    [counts.multiCat, `${actualKey}: ${counts.multiCat} 件の課題は複数カテゴリーの先頭 1 つだけを移行します`],
    [counts.multiMs, `${actualKey}: ${counts.multiMs} 件の課題は複数マイルストーンの先頭 1 つだけを移行します`],
  ];
  for (const [n, text] of issueNotes) if (n > 0) notes.push(text);

  const wikiItems = rawWikiList.filter(isRecord);
  if (wikiItems.length > 0) io.err(`${actualKey}: Wiki を取得中 (${wikiItems.length}ページ)...`);
  const wikis: { name: string; content: string; tags: string[]; created_at: string; updated_at: string }[] = [];
  let wikiFiles = 0;
  for (const w of wikiItems) {
    const wid = asNumber(w.id);
    if (wid === null) throw new ApiError(502, 'BACKLOG_API_ERROR', 'Backlog API (/wikis): Wiki ID が不正です');
    try {
      const detail = await bGet(`/wikis/${wid}`);
      const name = isRecord(detail) ? asString(detail.name).trim() : '';
      if (!isRecord(detail) || !name || typeof detail.content !== 'string')
        throw new ApiError(502, 'BACKLOG_API_ERROR', `Backlog API (/wikis/${wid}): Wiki 詳細の形式が不正です`);
      if (asArray(detail.attachments).length > 0 || asArray(detail.sharedFiles).length > 0) wikiFiles++;
      wikis.push({
        name,
        content: asString(detail.content),
        tags: asArray(detail.tags).map(named).filter(Boolean),
        created_at: bTime(detail.created),
        updated_at: bTime(detail.updated),
      });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404))
        warnings.push(`${actualKey}: Wiki「${asString(w.name).trim() || wid}」を取得できませんでした（${err.message}）`);
      else throw err;
    }
  }
  if (wikiFiles > 0) notes.push(`${actualKey}: ${wikiFiles} 件の Wiki に添付・共有ファイルがあります（本体は含まれません）`);

  const projectKey = opts.targetKey ?? actualKey;
  return {
    format: 'tasklog-export-v1' as const,
    exported_at: '',
    source: origin,
    project: {
      project_key: projectKey,
      name: opts.targetName ?? (asString(rawProj.name).trim() || projectKey),
      description: `Backlog (${origin}/${actualKey}) からインポート`,
      icon_color: '#4655C4',
      chart_enabled: rawProj.chartEnabled === false ? 0 : 1,
      subtasking_enabled: rawProj.subtaskingEnabled === false ? 0 : 1,
      wiki_enabled: rawProj.useWiki === false ? 0 : 1,
      files_enabled: rawProj.useFileSharing === false ? 0 : 1,
      git_enabled: rawProj.useGit === false ? 0 : 1,
    },
    customFields: cfMapper.definitions,
    relations: [],
    issueTypes,
    statuses,
    categories,
    milestones,
    users: [...members.users.values()],
    issues,
    wikis,
  };
}

function serializeBundles(bundles: readonly ProjectBundle[], exportedAt: string, origin: string, pretty: boolean): string {
  const payload =
    bundles.length === 1
      ? bundles[0]
      : { format: 'tasklog-space-export-v1' as const, exported_at: exportedAt, source: origin, projects: bundles };
  return JSON.stringify(payload, null, pretty ? 2 : undefined);
}

function writeAtomicFile(outPath: string, content: string): void {
  const resolved = path.resolve(outPath);
  const dir = path.dirname(resolved);
  mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(resolved)}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`);
  try {
    writeFileSync(tmpPath, `${content}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch (cleanupErr) {
      if (err instanceof Error && !err.cause) err.cause = cleanupErr;
    }
    throw err;
  }
}

function saveRecovery(bundles: readonly ProjectBundle[], exportedAt: string, origin: string, io: Io, nowMs: number): string | null {
  const dir = io.env.TMPDIR || os.tmpdir();
  const singlePath = path.join(dir, `tasklog-backlog-recovery-${nowMs}.json`);
  try {
    let totalBytes = 0;
    if (bundles.length > 1) {
      for (const b of bundles) {
        totalBytes += Buffer.byteLength(JSON.stringify(b), 'utf8');
        if (totalBytes > MAX_UPLOAD_BYTES) break;
      }
    }
    if (bundles.length > 1 && totalBytes > MAX_UPLOAD_BYTES) {
      const pattern = path.join(dir, `tasklog-backlog-recovery-${nowMs}-<KEY>.json`);
      bundles.forEach((b, idx) => {
        const safeKey = b.project.project_key.replace(/[^A-Za-z0-9_-]/g, '_') || String(idx);
        writeAtomicFile(path.join(dir, `tasklog-backlog-recovery-${nowMs}-${safeKey}.json`), JSON.stringify(b));
      });
      io.err(`エラー前に取得した未取り込みデータをプロジェクト別に一時保存しました: ${pattern}`);
      return dir;
    }
    writeAtomicFile(singlePath, serializeBundles(bundles, exportedAt, origin, false));
    io.err(`エラー前に取得した未取り込みデータを一時保存しました: ${singlePath}`);
    return singlePath;
  } catch (err) {
    io.err(`復旧用ファイルの一時保存に失敗しました: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

const ImportResultSchema = v.object({
  ok: v.literal(true),
  project: v.object({ id: v.number(), project_key: v.string(), name: v.optional(v.unknown()) }),
  counts: v.object({ issues: v.number(), comments: v.number(), wikis: v.number() }),
  users: v.optional(v.unknown()),
});

function parseImportResult(res: unknown) {
  const parsed = v.safeParse(ImportResultSchema, res);
  if (!parsed.success) {
    throw new ApiError(502, 'INVALID_RESPONSE', 'Tasklog サーバーから不正な応答が返りました（URL やログイン状態を確認してください）');
  }
  const { project, counts, users } = parsed.output;
  const u = isRecord(users) ? users : {};
  return {
    project: { id: project.id, project_key: project.project_key, name: asString(project.name) },
    counts,
    users: { linked: asNumber(u.linked) ?? 0, invited: asNumber(u.invited) ?? 0 },
  };
}

function prependTag(tag: string, body: string): string {
  return body ? `${tag}\n\n${body}` : tag;
}

function toImportBody(b: ProjectBundle, nonAdminImporterEmail?: string) {
  let issues = b.issues;
  if (nonAdminImporterEmail !== undefined) {
    const usersByRef = new Map(b.users.map((u) => [u.ref, u]));
    issues = b.issues.map((issue) => {
      const creator = issue.created_by_ref ? usersByRef.get(issue.created_by_ref) : undefined;
      const keepCreatorTag = creator && creator.email && creator.email !== nonAdminImporterEmail ? `[元登録者: ${creator.name}]` : '';
      return {
        ...issue,
        description: keepCreatorTag ? prependTag(keepCreatorTag, issue.description) : issue.description,
        comments: issue.comments.map((cm) => {
          const authorUser = cm.author_ref ? usersByRef.get(cm.author_ref) : undefined;
          const keepCommentAuthor = Boolean(cm.author) && authorUser?.email !== nonAdminImporterEmail;
          return {
            ...cm,
            content: keepCommentAuthor ? (cm.content ? `[投稿者: ${cm.author}]\n${cm.content}` : `[変更者: ${cm.author}]`) : cm.content,
          };
        }),
      };
    });
  }
  return {
    format: b.format,
    project: b.project,
    users: b.users,
    issueTypes: b.issueTypes,
    statuses: b.statuses,
    categories: b.categories,
    milestones: b.milestones,
    customFields: b.customFields,
    issues,
    wikis: b.wikis,
  };
}

/** Runs `tasklog import backlog`. Returns 0 on success, or throws UsageError/ApiError/ConnectionError. */
export async function importBacklog(argv: readonly string[], io: Io, deps: BacklogImportDeps = defaultDeps): Promise<number> {
  const parsed = parseArgs(argv, FLAGS, { strict: true });
  if (flagOn(parsed, 'help')) {
    io.out(HELP);
    return 0;
  }
  if (parsed.positionals.length > 0)
    throw new UsageError(
      `余分な位置引数があります（${parsed.positionals.length}個）。オプションの書式（--flag=value または --flag value）を確認してください`
    );

  const on = (n: string) => flagOn(parsed, n);
  const [listProjects, allProjects, includeArchived, includeReporters, includeViewers, allowPartial, dryRun, pushFlag, jsonMode] = [
    'list-projects',
    'all-projects',
    'include-archived',
    'include-reporters',
    'include-viewers',
    'allow-partial',
    'dry-run',
    'push',
    'json',
  ].map(on);
  const [outPath, rawTargetKey, rawTargetName] = [
    flagValue(parsed, 'out'),
    flagValue(parsed, 'target-key'),
    flagValue(parsed, 'target-name'),
  ];
  const inviteRole = (flagValue(parsed, 'invite-role') ?? 'guest').trim().toLowerCase();
  if (inviteRole !== 'guest' && inviteRole !== 'member') throw new UsageError('--invite-role には guest または member を指定してください');
  const projectKeys = [
    ...new Set(
      (parsed.flags.get('project') ?? [])
        .flatMap((val) => String(val).split(','))
        .map((s) => s.trim())
        .filter(Boolean)
    ),
  ];
  const targetKey = rawTargetKey !== undefined ? rawTargetKey.trim().toUpperCase() : undefined;

  const pushExplicitFalse = parsed.flags.has('push') && !pushFlag;
  const hasCliProjects = projectKeys.length > 0;
  const hasExportOpts =
    hasCliProjects ||
    allProjects ||
    includeArchived ||
    includeReporters ||
    includeViewers ||
    allowPartial ||
    parsed.flags.has('comments') ||
    parsed.flags.has('invite-role') ||
    outPath !== undefined ||
    parsed.flags.has('push') ||
    dryRun ||
    rawTargetKey !== undefined ||
    rawTargetName !== undefined;
  if (!listProjects && !allProjects && projectKeys.length === 0) {
    const envKeys = (io.env.BACKLOG_PROJECT_KEY ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (envKeys.length > 0) projectKeys.push(...new Set(envKeys));
  }
  for (const [bad, msg] of [
    [listProjects && hasExportOpts, '--list-projects には -d / --api-key / --json 以外の移行オプションを同時に指定できません'],
    [dryRun && (outPath !== undefined || pushFlag), '--dry-run は --out / --push と同時に指定できません'],
    [
      pushExplicitFalse && outPath === undefined && !dryRun,
      '--no-push（または --push=false）を指定する場合は --out または --dry-run を指定してください',
    ],
    [outPath === '-' && (pushFlag || jsonMode), '--out -（標準出力）と --push / --json は同時に指定できません'],
    [includeArchived && !allProjects, '--include-archived は --all-projects と一緒に指定してください'],
    [allProjects && hasCliProjects, '-p と --all-projects は同時に指定できません'],
    [
      !listProjects && !allProjects && projectKeys.length === 0,
      '移行する Backlog プロジェクトキーを -p（または --all-projects / --list-projects）で指定してください',
    ],
    [
      targetKey !== undefined && (!/^[A-Z0-9_]{2,20}$/.test(targetKey) || /^\d+$/.test(targetKey)),
      '--target-key は英字を含む 2〜20 文字の英大文字・数字・アンダースコア（例: PROJ_NEW）で指定してください',
    ],
    [
      (allProjects || projectKeys.length > 1) && (targetKey !== undefined || rawTargetName !== undefined),
      '--target-key / --target-name は単一プロジェクト時のみ指定できます',
    ],
  ] as const)
    if (bad) throw new UsageError(msg);

  const { origin, host, hostname } = normalizeBacklogOrigin(flagValue(parsed, 'domain') ?? io.env.BACKLOG_DOMAIN ?? '');
  if (outPath !== undefined && outPath !== '-') {
    const resolved = path.resolve(outPath);
    let isDir = outPath.endsWith('/') || (path.sep !== '/' && outPath.endsWith(path.sep));
    try {
      isDir ||= Boolean(statSync(resolved, { throwIfNoEntry: false })?.isDirectory());
      if (!isDir) mkdirSync(path.dirname(resolved), { recursive: true });
    } catch (err) {
      throw new UsageError(`出力先へ書き込めません: ${outPath}（${err instanceof Error ? err.message : String(err)}）`);
    }
    if (isDir) throw new UsageError(`出力先にディレクトリは指定できません: ${outPath}`);
  }

  const shouldPush = !listProjects && !dryRun && !pushExplicitFalse && (pushFlag || outPath === undefined);
  const connection = shouldPush ? requireConnection(io.env) : undefined;
  if (connection && !(URL.canParse(connection.url) && isHttpsOrLocal(new URL(connection.url))))
    throw new UsageError('Tasklog の接続先 URL には https://（または localhost）を指定してください');
  let importerRole = '';
  let importerEmail = '';
  let supportsProjectGuest = false;
  if (connection) {
    const me = await send(io.connect(connection, { sameOriginOnly: true }), { method: 'GET', path: '/api/auth/me', query: {} });
    if (!isRecord(me) || !isRecord(me.user))
      throw new ApiError(401, 'UNAUTHORIZED', 'Tasklog サーバーの認証確認に失敗しました（URL と API キーを確認してください）');
    importerRole = asString(me.user.role);
    importerEmail = asString(me.user.email).trim().toLowerCase();
    supportsProjectGuest = me.importProjectGuest === true;
    if (importerRole === 'guest') throw new UsageError('Tasklog のゲストアカウントではプロジェクトをインポートできません');
    if (importerRole !== 'admin' && !allowPartial) {
      throw new UsageError(
        'Tasklog のスペース管理者（admin）以外は新規ユーザーの招待や他ユーザーの課題登録者・コメント投稿者の維持ができません。--out で JSON を保存して管理者へ依頼するか、投稿者名を本文に保持して続行する場合は --allow-partial を指定してください'
      );
    }
  }

  const apiKeyFlag = flagValue(parsed, 'api-key');
  const envApiKey = (io.env.BACKLOG_API_KEY ?? '').trim();
  const apiKey = (
    apiKeyFlag === '-'
      ? await io.readInput()
      : apiKeyFlag !== undefined
        ? apiKeyFlag
        : envApiKey || ((io.canPrompt ?? io.interactive) ? await io.ask('Backlog API キー（入力は表示されません）: ', true) : '')
  ).trim();
  if (!apiKey) throw new UsageError('Backlog API キーを BACKLOG_API_KEY、--api-key、または対話入力で指定してください');
  if (!isStdHost(hostname)) io.err(`注意: 標準の Backlog ドメイン以外のホスト (${host}) へ接続します`);

  const bGet = createBacklogClient(origin, apiKey, io, deps);
  const fetchProjects = async () =>
    requireArr(await bGet('/projects'), '/projects')
      .filter(isRecord)
      .flatMap((p) => {
        const [id, projectKey] = [asNumber(p.id), asString(p.projectKey).trim()];
        return id !== null && projectKey
          ? [{ id, projectKey, name: asString(p.name).trim() || projectKey, archived: Boolean(p.archived) }]
          : [];
      });
  if (listProjects) {
    const projects = await fetchProjects();
    if (jsonMode) io.out(JSON.stringify({ projects }, null, 2));
    else if (projects.length === 0) io.err('参加中の Backlog プロジェクトがありません');
    else io.out(renderTable(projects, ['projectKey', 'name', 'archived']));
    return 0;
  }

  const sourceKeys = allProjects
    ? (await fetchProjects()).filter((p) => includeArchived || !p.archived).map((p) => p.projectKey)
    : projectKeys;
  if (sourceKeys.length === 0)
    throw new UsageError('対象のプロジェクトが見つかりませんでした（--include-archived で終了案件も対象にできます）');

  const warnings: string[] = [];
  if (connection && importerRole !== 'admin') {
    warnings.push(
      'Tasklog の権限が admin ではないため、新規ユーザーの招待は行われず、他ユーザーの課題登録者・コメント投稿者は実行者名義で登録されます'
    );
  }
  const notes: string[] = [];
  const exportedSourceKeys: string[] = [];
  const bundles: ProjectBundle[] = [];
  const role2Trackers: { key: string; refs: ReadonlySet<string> }[] = [];
  const seenProjIds = new Set<number>();
  for (const key of sourceKeys) {
    const bundle = await exportProject(
      bGet,
      origin,
      key,
      {
        includeComments: parsed.flags.has('comments') ? on('comments') : true,
        includeReporters,
        includeViewers,
        inviteRole,
        targetKey,
        targetName: rawTargetName,
      },
      io,
      seenProjIds,
      warnings,
      notes,
      role2Trackers
    );
    if (bundle) {
      exportedSourceKeys.push(key);
      bundles.push(bundle);
    }
  }
  // Reconcile global account roles across projects so order never demotes a user who is a member in another project.
  const memberRefs = new Set<string>();
  const memberEmails = new Set<string>();
  for (const b of bundles) {
    for (const u of b.users) {
      if (u.role === 'member') {
        memberRefs.add(u.ref);
        if (u.email) memberEmails.add(u.email);
      }
    }
  }
  for (const b of bundles) {
    for (const u of b.users) {
      if (memberRefs.has(u.ref) || (u.email && memberEmails.has(u.email))) u.role = 'member';
    }
  }
  for (let i = 0; i < bundles.length; i++) {
    const { key: actualKey, refs } = role2Trackers[i];
    let asInvite = 0;
    let promoted = 0;
    for (const u of bundles[i].users) {
      if (!refs.has(u.ref)) continue;
      if (u.role === inviteRole) asInvite++;
      else promoted++;
    }
    if (asInvite > 0)
      notes.push(
        `${actualKey}: roleType 2 の新規招待アカウント（${asInvite}名）は ${inviteRole} として作成します（--invite-role で変更可）`
      );
    if (promoted > 0)
      notes.push(`${actualKey}: 他プロジェクトで管理者の roleType 2 ユーザー（${promoted}名）は新規招待時に member として作成します`);
  }

  const hasProjectGuest = bundles.some((b) => b.users.some((u) => u.project_role === 'guest'));
  if (hasProjectGuest && outPath !== undefined)
    notes.push(
      'プロジェクトゲストを含む JSON です。未対応の古い Tasklog に取り込むと、すでにスペースメンバーの人は通常メンバーになり、内部向けコメントや Wiki が見えます'
    );
  const exportedAt = new Date(deps.now()).toISOString();
  for (const b of bundles) b.exported_at = exportedAt;
  for (const w of warnings) io.err(`警告: ${w}`);
  for (const n of notes) io.err(`補足: ${n}`);

  if (outPath === '-') {
    io.out(serializeBundles(bundles, exportedAt, origin, true));
    return 0;
  }

  if (outPath !== undefined) {
    const outJson = serializeBundles(bundles, exportedAt, origin, true);
    try {
      writeAtomicFile(outPath, outJson);
    } catch (err) {
      saveRecovery(bundles, exportedAt, origin, io, deps.now());
      throw new UsageError(`出力先へ書き込めません: ${outPath}（${err instanceof Error ? err.message : String(err)}）`);
    }
    if (Buffer.byteLength(outJson, 'utf8') > MAX_UPLOAD_BYTES)
      io.err('注意: 書き出した JSON が 50MB に近いか超えているため Web UI 取込で 413 エラーになる場合があります');
  }

  const summaries = bundles.map((b) => ({
    project_key: b.project.project_key,
    name: b.project.name,
    issues: b.issues.length,
    comments: b.issues.reduce((n, i) => n + i.comments.length, 0),
    wikis: b.wikis.length,
    users: b.users.length,
  }));
  if (connection && warnings.length > 0 && !allowPartial) {
    const recoveryPath = outPath === undefined ? saveRecovery(bundles, exportedAt, origin, io, deps.now()) : null;
    if (jsonMode)
      io.out(
        JSON.stringify(
          { ok: false, partial: true, out: outPath ?? recoveryPath, source: origin, exported: summaries, imported: null, warnings, notes },
          null,
          2
        )
      );
    throw new ApiError(
      403,
      'INCOMPLETE_EXPORT',
      `取得できなかったデータがあるため直接取り込みを中止しました（${warnings.length}件）。続行には --allow-partial を指定してください`
    );
  }

  let pushResult:
    { split: boolean; projects: ReturnType<typeof parseImportResult>[]; users: { linked: number | null; invited: number } } | undefined;
  if (connection) {
    if (!supportsProjectGuest && hasProjectGuest) {
      if (outPath === undefined) saveRecovery(bundles, exportedAt, origin, io, deps.now());
      throw new ApiError(
        400,
        'UNSUPPORTED_SERVER',
        '接続先の Tasklog サーバーがプロジェクトゲスト権限（project_role: guest）の保持に対応していません。サーバーを更新するか、--include-reporters / --include-viewers を外して実行してください'
      );
    }
    const pushEmail = importerRole !== 'admin' ? importerEmail : undefined;
    const bodies = bundles.map((b) => toImportBody(b, pushEmail));
    const oversized = bundles
      .filter((_, i) => Buffer.byteLength(JSON.stringify(bodies[i]), 'utf8') > MAX_UPLOAD_BYTES)
      .map((b) => b.project.project_key);
    if (oversized.length > 0) {
      if (outPath === undefined) saveRecovery(bundles, exportedAt, origin, io, deps.now());
      throw new UsageError(
        `次のプロジェクトのエクスポート JSON が上限（50MB）を超えるため直接送信できません: ${oversized.join(', ')}。--no-comments を指定してください`
      );
    }
    const importOp = OPERATIONS.find((op) => op.id === 'migration.jsonImport');
    if (!importOp) throw new UsageError('migration.jsonImport 操作が見つかりません');
    io.err('Tasklog へインポート中...');
    const transport = io.connect(connection, { sameOriginOnly: true });
    const succeeded: { sourceKey: string; item: ReturnType<typeof parseImportResult> }[] = [];
    for (let i = 0; i < bundles.length; i++) {
      io.err(`Tasklog へ送信中: ${bundles[i].project.project_key}...`);
      try {
        succeeded.push({
          sourceKey: exportedSourceKeys[i],
          item: parseImportResult(await callOperation(importOp, bodies[i], transport)),
        });
      } catch (err) {
        if (outPath === undefined) saveRecovery(bundles.slice(i), exportedAt, origin, io, deps.now());
        if (succeeded.length > 0)
          io.err(`取り込み完了済み: ${succeeded.map((s) => `${s.sourceKey}->${s.item.project.project_key}`).join(', ')}`);
        io.err(`送信中に失敗（成否不明・Tasklog 画面で確認してください）: ${exportedSourceKeys[i]}`);
        const remaining = exportedSourceKeys.slice(i + 1);
        if (remaining.length > 0) io.err(`未送信のプロジェクト（再実行時は -p ${remaining.join(',')} を指定）: ${remaining.join(', ')}`);
        throw err;
      }
    }
    pushResult = {
      split: bundles.length > 1,
      projects: succeeded.map((s) => s.item),
      users: {
        linked: bundles.length === 1 ? succeeded[0].item.users.linked : null,
        invited: succeeded.reduce((s, e) => s + e.item.users.invited, 0),
      },
    };
  }

  if (jsonMode) {
    io.out(
      JSON.stringify(
        {
          ok: true,
          partial: warnings.length > 0,
          mode: dryRun ? 'dry-run' : outPath !== undefined && pushResult ? 'file+push' : outPath !== undefined ? 'file' : 'push',
          out: outPath ?? null,
          source: origin,
          exported: summaries,
          imported: pushResult ?? null,
          warnings,
          notes,
        },
        null,
        2
      )
    );
    return 0;
  }
  if (dryRun) {
    io.out(`確認完了（書き込みなし / ${origin}）:`);
    for (const s of summaries)
      io.out(`  ${s.project_key} (${s.name}): 課題 ${s.issues}件 / コメント ${s.comments}件 / Wiki ${s.wikis}件 / ユーザー ${s.users}名`);
  }
  if (outPath !== undefined) {
    const sum = (k: 'issues' | 'comments' | 'wikis') => summaries.reduce((acc, s) => acc + s[k], 0);
    io.out(
      `保存しました: ${outPath}（${bundles.length}プロジェクト / 課題 ${sum('issues')}件 / コメント ${sum('comments')}件 / Wiki ${sum('wikis')}件）`
    );
  }
  for (const item of pushResult?.projects ?? []) {
    io.out(
      `取り込みました: ${item.project.project_key} (${item.project.name}) [課題 ${item.counts.issues}件 / コメント ${item.counts.comments}件 / Wiki ${item.counts.wikis}件 / 紐付け ${item.users.linked}名 / 招待 ${item.users.invited}名]`
    );
  }
  return 0;
}
