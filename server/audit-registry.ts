import type { CloudContext } from 'void';
import { recordAuditLog } from './audit.ts';
import type { AuditCategory } from './audit.ts';
import { parseBody } from './http.ts';
import type { RequestBody } from './types.ts';

/** What an entry builds its target from. */
export interface AuditSource {
  /** Route parameters, decoded. */
  params: Partial<Record<string, string>>;
  /** The JSON request body when the entry sets `readsBody`; empty otherwise. */
  body: RequestBody;
  /** The JSON response body, untyped like every API payload; empty for any other response. */
  result: any;
}

export interface AuditEntry {
  category: AuditCategory;
  action: string | ((source: AuditSource) => string);
  /** A readable name for what changed, such as `TASK-12` or `TASK / メンバー #3`, never a URL. */
  target: (source: AuditSource) => string;
  /** The handler consumes the request body, so the middleware keeps a copy only for the entries that set this. */
  readsBody?: true;
}

function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

/** `label #id`, or the bare label when the id is unknown. */
function numbered(label: string, id: unknown): string {
  return text(id) ? `${label} #${text(id)}` : label;
}

/** `label name` when the name is known, otherwise `label #id`. */
function named(label: string, name: unknown, id: unknown): string {
  return text(name) ? `${label} ${text(name)}` : numbered(label, id);
}

function projectOf(s: AuditSource): string {
  return text(s.result?.project?.project_key) || (s.params.key ?? '').toUpperCase();
}

function inProject(s: AuditSource, item: string): string {
  return `${projectOf(s)} / ${item}`;
}

function issueOf(s: AuditSource): string {
  return text(s.result?.issue?.issue_key) || (s.params.key ?? '').toUpperCase();
}

function wikiOf(s: AuditSource): string {
  const ref = s.params.wiki ?? '';
  return named('Wiki', s.result?.wiki?.name ?? (/^\d+$/.test(ref) ? '' : ref), ref);
}

function importedProjects(s: AuditSource): string {
  const results: unknown[] = Array.isArray(s.result?.projects) ? s.result.projects : [s.result];
  return results.map((r: any) => text(r?.project?.project_key)).join(', ');
}

/** A project setting list (categories, statuses, ...) gains an item; `field` names the item in the response. */
function settingAdded(action: string, label: string, field: string): AuditEntry {
  return { category: 'project', action, target: (s) => inProject(s, named(label, s.result?.[field]?.name, s.result?.[field]?.id)) };
}

function settingUpdated(action: string, label: string, field: string): AuditEntry {
  return { category: 'project', action, target: (s) => inProject(s, named(label, s.result?.[field]?.name, s.params.id)) };
}

function settingRemoved(action: string, label: string): AuditEntry {
  return { category: 'project', action, target: (s) => inProject(s, numbered(label, s.params.id)) };
}

const proj = (action: AuditEntry['action'], target = projectOf, readsBody?: true): AuditEntry => ({
  category: 'project',
  action,
  target,
  ...(readsBody ? { readsBody } : {}),
});
const issueEntry = (action: AuditEntry['action'], target = issueOf): AuditEntry => ({ category: 'issue', action, target });

const PROJECT_SETTINGS: [string, string, string, string, string][] = [
  ['categories', 'カテゴリーを追加', 'カテゴリーを削除', 'カテゴリー', 'category'],
  ['custom-fields', 'カスタム属性を追加', 'カスタム属性を削除', 'カスタム属性', 'customField'],
  ['issue-types', '種別を追加', '種別を削除', '種別', 'issueType'],
  ['statuses', '状態を追加', '状態を削除', '状態', 'status'],
  ['milestones', 'マイルストーンを追加', 'マイルストーンを削除', 'マイルストーン', 'milestone'],
  ['templates', '課題テンプレートを追加', '課題テンプレートを削除', 'テンプレート', 'template'],
];

const projectUpdated = proj('プロジェクト設定を更新');
const projectDeleted = proj('プロジェクトを削除');

/**
 * The audit log entry of every state-changing API route that does not record its own, keyed by `METHOD pattern`
 * with the pattern Void derives from the route file: `routes/api/issues/[key]/index.ts` is `/api/issues/:key`,
 * `[...wiki]` is `:wiki{.+}` and `[...]` is `*`. `middleware/01.api.ts` records one row when such a route
 * answers 2xx. tests/unit/audit.test.ts fails for any POST, PUT, PATCH or DELETE handler that is neither
 * listed here nor exempt below.
 */
export const AUDIT_ROUTES: Readonly<Partial<Record<string, AuditEntry>>> = {
  'POST /api/diagrams': proj('図を作成', (s) => numbered('図', s.params.id ?? s.result?.diagram?.id)),
  'POST /api/diagrams/compose': proj('図を作成', (s) => numbered('図', s.result?.diagram?.id)),
  'POST /api/diagrams/:id/content': proj('図の版を保存', (s) => numbered('図', s.params.id)),
  'PATCH /api/diagrams/:id': proj('図の設定を更新', (s) => numbered('図', s.params.id ?? s.result?.diagram?.id)),
  'POST /api/diagrams/:id/anchors': proj('図にアンカーを追加', (s) => numbered('図', s.params.id ?? s.result?.diagram?.id)),
  'POST /api/diagrams/:id/blobs': proj('図のデータを保存', (s) => numbered('図', s.params.id ?? s.result?.diagram?.id)),
  'POST /api/diagrams/:id/copy': proj('図を複製', (s) => numbered('図', s.params.id ?? s.result?.diagram?.id)),
  'POST /api/diagrams/:id/preview': proj('図のプレビューを確定', (s) => numbered('図', s.params.id ?? s.result?.diagram?.id)),
  'POST /api/diagrams/:id/restore': proj('図の版を復元', (s) => numbered('図', s.params.id ?? s.result?.diagram?.id)),
  'PUT /api/diagrams/:id/revisions/:rev/votes/:anchor': proj(
    '図の投票を更新',
    (s) => `${numbered('図', s.params.id)} / ${numbered('版', s.params.rev)} / ${numbered('アンカー', s.params.anchor)}`
  ),
  'POST /api/diagrams/:id/revisions': proj('図の版を保存', (s) => numbered('図', s.params.id ?? s.result?.diagram?.id)),
  'PATCH /api/diagram-spaces/:id': proj('図スペースの所有者を更新', (s) => numbered('図スペース', s.params.id)),
  'POST /api/diagram-spaces': proj('共有スペースを作成', (s) => numbered('図スペース', s.result?.space?.id)),
  'PUT /api/diagram-spaces/:id/members/:userId': proj(
    '図のメンバー権限を更新',
    (s) => `${numbered('図スペース', s.params.id)} / ${numbered('メンバー', s.params.userId)}`
  ),
  'DELETE /api/diagram-spaces/:id/members/:userId': proj(
    '図のメンバー権限を削除',
    (s) => `${numbered('図スペース', s.params.id)} / ${numbered('メンバー', s.params.userId)}`
  ),
  'POST /api/diagrams/:id/public-crops': proj('図の固定範囲を共有する', (s) => numbered('図', s.params.id)),
  'DELETE /api/diagrams/:id/public-crops/:cropId': proj('図の公開範囲を取り消す', (s) => numbered('図', s.params.id)),
  'POST /api/diagrams/:id/issues': issueEntry('図から課題を追加'),
  'POST /api/diagrams/:id/links': proj('図に課題を関連付ける', (s) => numbered('図', s.params.id)),
  'PATCH /api/diagrams/:id/links/:link': proj('図と課題の関連位置を再指定する', (s) => numbered('図', s.params.id)),
  'DELETE /api/diagrams/:id/links/:link': proj('図の関連付けを解除する', (s) => numbered('図', s.params.id)),
  'POST /api/diagrams/:id/threads': proj('図に指摘を付ける', (s) => numbered('図', s.params.id)),
  'POST /api/diagrams/:id/threads/:thread/messages': proj('図の指摘に返信する', (s) => numbered('図', s.params.id)),
  'PATCH /api/diagrams/:id/threads/:thread': proj('図の指摘状態を更新する', (s) => numbered('図', s.params.id)),

  'POST /api/connector/grants': {
    category: 'auth',
    action: (s) => (s.result?.decision === 'allow' ? 'AI 連携を許可' : 'AI 連携を拒否'),
    target: (s) => text(s.result?.client),
  },
  'PATCH /api/connector/grants/:id': { category: 'auth', action: 'AI 連携の対象を変更', target: (s) => numbered('接続', s.params.id) },
  'DELETE /api/connector/grants/:id': { category: 'auth', action: 'AI 連携を解除', target: (s) => numbered('接続', s.params.id) },
  'POST /api/projects': proj('プロジェクトを作成'),
  'PATCH /api/projects/:key': projectUpdated,
  'DELETE /api/projects/:key': projectDeleted,
  // The catch-all forwards `/api/projects/:key/` (trailing slash) to the project handlers and answers 404 otherwise.
  'PATCH /api/projects/:key/*': projectUpdated,
  'DELETE /api/projects/:key/*': projectDeleted,
  'POST /api/projects/:key/members': proj(
    (s) => (s.body.team_id === undefined ? 'プロジェクトメンバーを追加' : 'チームのメンバーをプロジェクトに追加'),
    (s) =>
      inProject(s, s.body.team_id === undefined ? numbered('メンバー', s.body.user_id) : named('チーム', s.result?.team, s.body.team_id)),
    true
  ),
  'DELETE /api/projects/:key/members/:id': proj('プロジェクトメンバーを削除', (s) => inProject(s, numbered('メンバー', s.params.id))),
  ...Object.fromEntries(
    PROJECT_SETTINGS.flatMap(([slug, addAction, delAction, label, field]) => [
      [`POST /api/projects/:key/${slug}`, settingAdded(addAction, label, field)],
      [`DELETE /api/projects/:key/${slug}/:id`, settingRemoved(delAction, label)],
    ])
  ),

  'PATCH /api/projects/:key/statuses/:id': settingUpdated('状態を更新', '状態', 'status'),
  'PATCH /api/projects/:key/categories/:id': settingUpdated('カテゴリーを更新', 'カテゴリー', 'category'),
  'PUT /api/projects/:key/statuses/order': proj('状態を並べ替え'),
  'PUT /api/projects/:key/categories/order': proj('カテゴリーを並べ替え'),
  'POST /api/projects/:key/shares': proj('プロジェクト共有リンクを作成', (s) => inProject(s, numbered('共有リンク', s.result?.link?.id))),
  'DELETE /api/projects/:key/shares/:id': proj('プロジェクト共有リンクを削除', (s) => inProject(s, numbered('共有リンク', s.params.id))),

  'POST /api/projects/:key/issues': issueEntry('課題を追加'),
  'PATCH /api/issues/:key': issueEntry('課題を更新'),
  'PATCH /api/issues/:key/ball': issueEntry('ボール持ちを変更'),
  'DELETE /api/issues/:key': issueEntry('課題を削除'),
  'POST /api/issues/:key/comments': issueEntry('コメントを追加', (s) => `${issueOf(s)} / ${numbered('コメント', s.result?.commentId)}`),
  'PATCH /api/issues/:key/comments/:id': issueEntry('コメントを編集', (s) => `${issueOf(s)} / ${numbered('コメント', s.params.id)}`),
  'DELETE /api/issues/:key/comments/:id': issueEntry('コメントを削除', (s) => `${issueOf(s)} / ${numbered('コメント', s.params.id)}`),
  'POST /api/issues/:key/relations': issueEntry('関連課題を追加', (s) => `${issueOf(s)} / 関連 ${text(s.result?.related?.issue_key)}`),
  'DELETE /api/issues/:key/relations/:id': issueEntry('関連課題を削除', (s) => `${issueOf(s)} / ${numbered('関連', s.params.id)}`),
  'POST /api/issues/:key/checklists': issueEntry(
    'チェックリストを追加',
    (s) => `${issueOf(s)} / ${numbered('チェックリスト', s.result?.checklist?.id)}`
  ),
  'PATCH /api/issues/:key/checklists/:id': issueEntry(
    'チェックリストを編集',
    (s) => `${issueOf(s)} / ${numbered('チェックリスト', s.params.id)}`
  ),
  'DELETE /api/issues/:key/checklists/:id': issueEntry(
    'チェックリストを削除',
    (s) => `${issueOf(s)} / ${numbered('チェックリスト', s.params.id)}`
  ),
  'POST /api/issues/:key/checklists/:id/items': issueEntry(
    'チェックリストの項目を追加',
    (s) => `${issueOf(s)} / ${numbered('項目', s.result?.item?.id)}`
  ),
  'PATCH /api/issues/:key/checklist-items/:id': issueEntry(
    'チェックリストの項目を更新',
    (s) => `${issueOf(s)} / ${numbered('項目', s.params.id)}`
  ),
  'DELETE /api/issues/:key/checklist-items/:id': issueEntry(
    'チェックリストの項目を削除',
    (s) => `${issueOf(s)} / ${numbered('項目', s.params.id)}`
  ),
  'POST /api/issues/:key/share': issueEntry('外部共有リンクを設定'),
  'DELETE /api/issues/:key/share': issueEntry('外部共有リンクを削除'),
  'POST /api/projects/:key/issues/batch': issueEntry('課題を一括登録', (s) => inProject(s, `${text(s.result?.created)}件`)),
  'POST /api/projects/:key/issues/bulk': issueEntry(
    (s) => (s.result?.deleted === undefined ? '課題を一括更新' : '課題を一括削除'),
    (s) => inProject(s, `${text(s.result?.deleted ?? s.result?.updated)}件`)
  ),

  'POST /api/projects/:key/wikis': { category: 'wiki', action: 'Wikiページを作成', target: (s) => inProject(s, wikiOf(s)) },
  'PATCH /api/projects/:key/wikis/:wiki{.+}': { category: 'wiki', action: 'Wikiページを更新', target: (s) => inProject(s, wikiOf(s)) },
  'DELETE /api/projects/:key/wikis/:wiki{.+}': { category: 'wiki', action: 'Wikiページを削除', target: (s) => inProject(s, wikiOf(s)) },
  'POST /api/projects/:key/documents': {
    category: 'wiki',
    action: 'ドキュメントを作成',
    target: (s) => inProject(s, named('ドキュメント', s.result?.document?.title, s.result?.document?.id)),
  },
  'PATCH /api/projects/:key/documents/:id': {
    category: 'wiki',
    action: 'ドキュメントを更新',
    target: (s) => inProject(s, named('ドキュメント', s.result?.document?.title, s.params.id)),
  },
  'DELETE /api/projects/:key/documents/:id': {
    category: 'wiki',
    action: 'ドキュメントを削除',
    target: (s) => inProject(s, numbered('ドキュメント', s.params.id)),
  },

  'POST /api/projects/:key/files/folder': {
    category: 'file',
    action: 'フォルダーを作成',
    target: (s) => {
      const parent = text(s.result?.folder?.folder_path);
      return inProject(s, `フォルダー ${parent === '/' ? '' : parent}/${text(s.result?.folder?.filename)}`);
    },
  },
  'POST /api/projects/:key/files/upload': {
    category: 'file',
    action: 'ファイルをアップロード',
    target: (s) => inProject(s, named('ファイル', s.result?.attachment?.filename, s.result?.attachment?.id)),
  },
  'PATCH /api/attachments/:id': {
    category: 'file',
    action: 'ファイルを更新',
    target: (s) => named('ファイル', s.result?.attachment?.filename, s.params.id),
  },
  'DELETE /api/attachments/:id': { category: 'file', action: 'ファイルを削除', target: (s) => numbered('ファイル', s.params.id) },
  'POST /api/projects/:key/files/shares': {
    category: 'file',
    action: 'ファイル共有リンクを作成',
    target: (s) => inProject(s, `${numbered('共有リンク', s.result?.link?.id)} (${text(s.result?.link?.filenames?.join(', '))})`),
  },
  'DELETE /api/projects/:key/files/shares/:id': {
    category: 'file',
    action: 'ファイル共有リンクを削除',
    target: (s) => inProject(s, numbered('共有リンク', s.params.id)),
  },

  'POST /api/projects/:key/releases': proj('リリースを登録', (s) => inProject(s, text(s.result?.release?.tag))),
  'PATCH /api/projects/:key/releases/:id': proj('リリースのマイルストーンを変更', (s) => inProject(s, text(s.result?.release?.tag))),
  'DELETE /api/projects/:key/releases/:id': proj('リリースを削除', (s) => inProject(s, text(s.result?.release?.tag))),
  'POST /api/projects/:key/git/repos': {
    category: 'git',
    action: 'Gitリポジトリを連携',
    target: (s) => inProject(s, `${text(s.result?.repo?.owner)}/${text(s.result?.repo?.repo)}`),
  },
  'PATCH /api/projects/:key/git/repos/:id': {
    category: 'git',
    action: 'Gitリポジトリの設定を更新',
    target: (s) => {
      const owner = text(s.result?.repo?.owner);
      const repo = text(s.result?.repo?.repo);
      return inProject(s, owner && repo ? `${owner}/${repo}` : numbered('リポジトリ', s.params.id));
    },
  },
  'DELETE /api/projects/:key/git/repos/:id': {
    category: 'git',
    action: 'Gitリポジトリの連携を解除',
    target: (s) => inProject(s, numbered('リポジトリ', s.params.id)),
  },

  'POST /api/projects/:key/webhooks': {
    category: 'webhook',
    action: 'Webhookを追加',
    target: (s) => inProject(s, named('Webhook', s.result?.webhook?.name, s.result?.webhook?.id)),
  },
  'PATCH /api/projects/:key/webhooks/:id': {
    category: 'webhook',
    action: 'Webhookを更新',
    target: (s) => inProject(s, numbered('Webhook', s.params.id)),
  },
  'DELETE /api/projects/:key/webhooks/:id': {
    category: 'webhook',
    action: 'Webhookを削除',
    target: (s) => inProject(s, numbered('Webhook', s.params.id)),
  },

  'POST /api/projects/:key/recurring-issues': {
    category: 'project',
    action: '繰り返しタスクを追加',
    target: (s) => inProject(s, named('繰り返しタスク', s.result?.rule?.name, s.result?.rule?.id)),
  },
  'PATCH /api/projects/:key/recurring-issues/:id': {
    category: 'project',
    action: '繰り返しタスクを更新',
    target: (s) => inProject(s, named('繰り返しタスク', s.result?.rule?.name, s.params.id)),
  },
  'DELETE /api/projects/:key/recurring-issues/:id': {
    category: 'project',
    action: '繰り返しタスクを削除',
    target: (s) => inProject(s, numbered('繰り返しタスク', s.params.id)),
  },
  'POST /api/projects/:key/recurring-issues/:id/run': {
    category: 'issue',
    action: '繰り返しタスクを手動実行',
    target: (s) => text(s.result?.issue?.issue_key) || inProject(s, numbered('繰り返しタスク', s.params.id)),
  },

  'POST /api/projects/:key/import/csv': {
    category: 'import',
    action: 'CSVから課題をインポート',
    target: (s) => inProject(s, `${text(s.result?.imported)}件`),
  },
  'POST /api/migration/json/import': { category: 'import', action: 'JSONからプロジェクトをインポート', target: importedProjects },

  'POST /api/teams': { category: 'team', action: 'チームを作成', target: (s) => text(s.result?.team?.name) },
  'DELETE /api/teams/:id': { category: 'team', action: 'チームを削除', target: (s) => numbered('チーム', s.params.id) },
  'POST /api/teams/:id/members': {
    category: 'team',
    action: 'チームメンバーを追加',
    target: (s) => `${numbered('チーム', s.params.id)} / ${numbered('メンバー', s.body.user_id)}`,
    readsBody: true,
  },
  'DELETE /api/teams/:id/members/:userId': {
    category: 'team',
    action: 'チームメンバーを削除',
    target: (s) => `${numbered('チーム', s.params.id)} / ${numbered('メンバー', s.params.userId)}`,
  },

  'POST /api/users': { category: 'user', action: 'ユーザーを追加', target: (s) => text(s.result?.user?.email) },
  'POST /api/ai/diagram': { category: 'ai', action: 'AIで図案を生成', target: () => '作図ボード' },
  'POST /api/memories': {
    category: 'ai',
    action: (s) => (s.result?.memory?.status === 'approved' ? '共有メモリを承認して登録' : '共有メモリの候補を登録'),
    target: (s) => numbered('共有メモリ', s.result?.memory?.id),
  },
  'PATCH /api/memories/:id': {
    category: 'ai',
    action: (s) =>
      (({ approve: '共有メモリを承認', revoke: '共有メモリを失効', supersede: '共有メモリを置換' }) as Record<string, string>)[
        text(s.body.action)
      ] ?? '共有メモリを編集',
    target: (s) => numbered('共有メモリ', s.params.id),
    readsBody: true,
  },
  'DELETE /api/memories/:id': { category: 'ai', action: '共有メモリを削除', target: (s) => numbered('共有メモリ', s.params.id) },
  'POST /api/memories/:id/sync': { category: 'ai', action: '共有メモリを再同期', target: (s) => numbered('共有メモリ', s.params.id) },
  'POST /api/memories/:id/promote': {
    category: 'ai',
    action: '共有メモリをスペース全体の候補にする',
    target: (s) => `${numbered('共有メモリ', s.params.id)} から ${numbered('共有メモリ', s.result?.memory?.id)}`,
  },
  'PATCH /api/brain': {
    category: 'ai',
    action: (s) =>
      s.body.consent === true
        ? 'Tasklog Brain の外部送信に同意'
        : s.body.consent === false
          ? 'Tasklog Brain の外部送信の同意を取り消し'
          : 'Tasklog Brain の設定を変更',
    target: () => 'Tasklog Brain',
    readsBody: true,
  },
  'PATCH /api/brain/projects': {
    category: 'ai',
    action: 'Tasklog Brain の取り込み対象を変更',
    target: (s) => `プロジェクト ${text(s.body.project)}`,
    readsBody: true,
  },
  'POST /api/brain/backfill': {
    category: 'ai',
    action: 'Tasklog Brain に既存データを取り込み',
    target: (s) => `プロジェクト ${text(s.body.project)}`,
    readsBody: true,
  },
  'POST /api/brain/process': { category: 'ai', action: 'Tasklog Brain の処理を実行', target: () => 'Tasklog Brain' },
  'POST /api/brain/reflect': { category: 'ai', action: 'Skill の候補を作成', target: (s) => numbered('Skill', s.result?.skill?.id) },
  'POST /api/brain/skills': { category: 'ai', action: 'Skill を登録', target: (s) => numbered('Skill', s.result?.skill?.id) },
  'PATCH /api/brain/skills/:id': {
    category: 'ai',
    action: (s) =>
      (
        ({
          approve: 'Skill の版を承認',
          reject: 'Skill の版を却下',
          rollback: 'Skill を以前の版に戻す',
          retire: 'Skill を停止',
          activate: 'Skill を再開',
        }) as Record<string, string>
      )[text(s.body.action)] ?? 'Skill を変更',
    target: (s) => `${numbered('Skill', s.params.id)}${text(s.body.version) ? ` v${text(s.body.version)}` : ''}`,
    readsBody: true,
  },
  'POST /api/brain/proposals/:id': {
    category: 'ai',
    action: (s) => (s.body.action === 'accept' ? '夜間の次タスクの提案から課題を作成' : '夜間の次タスクの提案を却下'),
    target: (s) => (s.result?.issue?.issue_key ? text(s.result.issue.issue_key) : numbered('次タスクの提案', s.params.id)),
    readsBody: true,
  },
  'PATCH /api/brain/edges/:id': {
    category: 'ai',
    action: (s) => (s.body.action === 'accept' ? '記録の関係の提案を承認' : '記録の関係の提案を却下'),
    target: (s) => numbered('関係の提案', s.params.id),
    readsBody: true,
  },
  'POST /api/brain/skills/:id/versions': {
    category: 'ai',
    action: 'Skill の新しい版を提案',
    target: (s) => numbered('Skill', s.params.id),
  },
  'POST /api/ai/review': {
    category: 'ai',
    action: 'AI文章レビューを実行',
    target: (s) => (s.body.target === 'issue' ? '課題の詳細' : 'コメント'),
    readsBody: true,
  },
};

const RECORDS_ITS_OWN = 'the handler records its own audit log row';
const NOT_FOUND_ONLY = 'only ever answers 404';

/** State-changing routes the middleware does not log, each with the reason. */
export const AUDIT_EXEMPT_ROUTES: Readonly<Record<string, string>> = {
  'PUT /api/diagrams/:id/subscription': 'personal bookkeeping: subscribes the current user only',
  'PATCH /api/diagrams/:id/subscription': 'personal bookkeeping: marks revisions read for the current user only',
  'POST /api/diagrams/resolve': 'read-only batch: resolves previews without changing diagrams',
  'POST /api/issues/:key/comments/:id/reply': RECORDS_ITS_OWN,
  'POST /api/issues/:key/comments/:id/reaction': RECORDS_ITS_OWN,
  'PATCH /api/org': RECORDS_ITS_OWN,
  'PATCH /api/space': RECORDS_ITS_OWN,
  'POST /api/org/scim-token': RECORDS_ITS_OWN,
  'POST /api/org/updates/apply': RECORDS_ITS_OWN,
  'POST /api/org/updates/notice': 'personal bookkeeping: claims a release notice once',
  'POST /api/ai/chat': RECORDS_ITS_OWN,
  'POST /api/ai/summarize-issue': RECORDS_ITS_OWN,
  'POST /api/memories/:id/usage': 'aggregate analytics: counted per day without who reported it',
  'POST /api/brain/skills/:id/report': 'aggregate analytics: an outcome counted without who reported it',
  'POST /api/stars': 'personal bookkeeping: starring',
  'POST /api/projects/:key/pin': "personal bookkeeping: pins a project in the user's own list",
  'POST /api/issues/:key/watch': 'personal bookkeeping: watch toggle',
  'POST /api/issues/:key/mute': 'personal bookkeeping: mutes notifications for an issue',
  'DELETE /api/issues/:key/mute': 'personal bookkeeping: unmutes notifications for an issue',
  'PATCH /api/dashboard/work': 'personal bookkeeping: updates private work items',
  'POST /api/notifications/:id/state': 'personal bookkeeping: changes a notification and private pin',
  'POST /api/notifications/:id/read': 'personal bookkeeping: marks a notification read',
  'POST /api/notifications/:id/unread': 'personal bookkeeping: marks a notification unread',
  'POST /api/notifications/:id/snooze': 'personal bookkeeping: snoozes or unsnoozes a notification',
  'POST /api/notifications/read-filtered': 'personal bookkeeping: marks a filtered set of notifications read',
  'POST /api/notifications/read-all': 'personal bookkeeping: marks notifications read',
  'PATCH /api/notifications/preferences': 'personal bookkeeping: updates notification mode',
  'POST /api/filters': 'personal bookkeeping: a saved search only its owner sees',
  'DELETE /api/filters/:id': 'personal bookkeeping: a saved search only its owner sees',
  'POST /api/ai/prompts': 'personal bookkeeping: a saved prompt only its owner sees',
  'DELETE /api/ai/prompts/:id': 'personal bookkeeping: a saved prompt only its owner sees',
  'POST /api/projects/:key/webhooks/:id/test': 'connection test: sends a sample delivery',
  'POST /api/org/email-test': 'connection test: sends a test mail',
  'POST /api/connector/register': 'stateless public OAuth client registration',
  'POST /api/connector/token': 'exchanges a grant approved and audited in the browser',
  'POST /api/connector/mcp': 'individual operations and event subscriptions are audited by their handlers',
  'DELETE /api/connector/mcp': 'only answers 405 Method Not Allowed',
  'POST /api/mcp': 'in-process MCP router; each tool call is audited as the route it reaches (routes/api/mcp.ts)',
  'DELETE /api/mcp': 'only answers 405 Method Not Allowed',
  'POST /api/webhooks/github':
    "inbound GitHub delivery, signed with the webhook secret rather than made by a Tasklog user; the comments and status changes it makes are kept in each issue's GitHub events",
  'POST /api/share/:token/comments':
    'public client share portal comment authenticated by a share link token rather than a Tasklog user; recorded as a public comment and activity on the issue',
  'POST /api/share/:token/approve':
    'public client share portal review decision authenticated by a share link token rather than a Tasklog user; recorded on the share link and as a public comment on the issue',
  'POST /api/share/files/:token/unlock':
    'public file share password check authenticated by a share link token rather than a Tasklog user; attempts are rate limited',
  'POST /api/projects/:key/*': NOT_FOUND_ONLY,
  'PUT /api/projects/:key/*': NOT_FOUND_ONLY,
  'PUT /api/projects/:key/wikis': NOT_FOUND_ONLY,
  'PATCH /api/projects/:key/wikis': NOT_FOUND_ONLY,
  'DELETE /api/projects/:key/wikis': NOT_FOUND_ONLY,
  'POST /api/projects/:key/wikis/:wiki{.+}': NOT_FOUND_ONLY,
  'PUT /api/projects/:key/wikis/:wiki{.+}': NOT_FOUND_ONLY,
};

/** Route patterns exempt with every method, together with every pattern below them. */
export const AUDIT_EXEMPT_TREES: Readonly<Record<string, string>> = {
  '/api/auth': 'sign-in, sign-out, registration, invitation and SSO handlers record their own rows',
  '/api/users/me': "the signed-in user's own profile, password, MFA and API key handlers record their own rows",
  '/api/cli-auth': 'CLI sign-in: the approval and the key issue record their own rows',
  '/api/org/users': RECORDS_ITS_OWN,
  '/api/scim': RECORDS_ITS_OWN,
  '/api/health': 'health check',
  '/api/:path{.+}': 'answers 404 for every unknown API path',
};

/** Why `METHOD pattern` stays out of the audit log, or null when it is not exempt. */
export function auditExemption(method: string, pattern: string): string | null {
  const exact = AUDIT_EXEMPT_ROUTES[`${method} ${pattern}`] as string | undefined;
  if (exact !== undefined) return exact;
  for (const [tree, reason] of Object.entries(AUDIT_EXEMPT_TREES)) {
    if (pattern === tree || pattern.startsWith(`${tree}/`)) return reason;
  }
  return null;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
// The entries that read the body take small JSON; a larger body is an upload or an import, which no such entry handles.
const BODY_COPY_LIMIT = 64 * 1024;

/**
 * Before the handler runs: a copy of the JSON body, when the route about to answer has an entry that reads it.
 * Hono matches every route for the URL up front, and the first one registered for the method answers.
 */
export function captureAuditBody(c: CloudContext): Promise<RequestBody> | null {
  const request = c.req.raw;
  if (!MUTATING_METHODS.has(request.method)) return null;
  const route = c.req.matchedRoutes.find((r) => r.method === request.method);
  if (!route || !AUDIT_ROUTES[`${request.method} ${route.path}`]?.readsBody) return null;
  if (Number(request.headers.get('Content-Length')) > BODY_COPY_LIMIT) return null;
  return parseBody(request.clone()).catch((err: unknown) => {
    console.error('Failed to read the request body for the audit log:', err);
    return {};
  });
}

async function jsonResult(response: Response): Promise<unknown> {
  if (!(response.headers.get('Content-Type') ?? '').includes('application/json')) return {};
  try {
    return await response.clone().json();
  } catch (err) {
    console.error('Failed to read the response body for the audit log:', err);
    return {};
  }
}

/** After the handler: one audit log row when a route with an entry answered 2xx. */
export async function recordApiAudit(c: CloudContext, body: Promise<RequestBody> | null): Promise<void> {
  const request = c.req.raw;
  const { status } = c.res;
  if (!MUTATING_METHODS.has(request.method) || c.error || status < 200 || status > 299) return;
  const pattern = c.req.routePath;
  const entry = AUDIT_ROUTES[`${request.method} ${pattern}`];
  if (!entry) {
    if (auditExemption(request.method, pattern) === null) console.error(`Audit registry has no entry for ${request.method} ${pattern}`);
    return;
  }
  try {
    const source: AuditSource = { params: c.req.param(), body: (await body) ?? {}, result: await jsonResult(c.res) };
    const user = c.get('currentUser');
    await recordAuditLog(c.env.DB, {
      user,
      category: entry.category,
      ...(user?.connector ? { details: { connector: user.connector.name } } : {}),
      action: typeof entry.action === 'string' ? entry.action : entry.action(source),
      target: entry.target(source),
      request,
    });
  } catch (err) {
    console.error(`Failed to audit ${request.method} ${pattern}:`, err);
  }
}
