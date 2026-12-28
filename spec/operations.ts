import { REACTIONS } from './comment-reactions.ts';
import type { Field, FieldType, Fields, Group, Lookup, Method, Operation } from './types.ts';

const f = (type: FieldType, description: string, extra?: Partial<Field>): Field =>
  extra ? { type, description, ...extra } : { type, description };
const str = (d: string, e?: Partial<Field>) => f('string', d, e);
const int = (d: string, e?: Partial<Field>) => f('integer', d, e);
const num = (d: string, e?: Partial<Field>) => f('number', d, e);
const bool = (d: string, e?: Partial<Field>) => f('boolean', d, e);
const list = (d: string, e?: Partial<Field>) => f('string[]', d, e);
const obj = (d: string, e?: Partial<Field>) => f('object', d, e);
const reqStr = (d: string, e?: Partial<Field>) => f('string', d, e ? { ...e, required: true } : { required: true });
const reqInt = (d: string, e?: Partial<Field>) => f('integer', d, e ? { ...e, required: true } : { required: true });
const lk = (type: FieldType, d: string, lookup: Lookup, arg?: string, extra?: Partial<Field>) =>
  f(type, d, { lookup, ...(arg ? { arg } : undefined), ...extra });
const id = (what: string, lookup?: Lookup): Field => reqInt(`${what}のID`, lookup ? { lookup } : undefined);

const ROLES = ['admin', 'member', 'guest'] as const;
const THEMES = ['indigo', 'teal', 'emerald', 'charcoal', 'rose', 'navy', 'sky', 'forest', 'lavender', 'warm-orange'] as const;
const ACTIVITY_FILTERS = ['all', 'issue', 'comment', 'wiki', 'file', 'git'] as const;
const WEBHOOK_FORMATS = ['json', 'slack', 'discord'] as const;
const WEBHOOK_EVENTS =
  '通知するイベント。issue.created / issue.updated / issue.commented / issue.deleted / wiki.created / wiki.updated / file.uploaded。省略時はすべて';

const project = reqStr('プロジェクトキー（例: TASK）またはプロジェクトID', { short: 'p' });
const issue = reqStr('課題キー（例: TASK-12）または課題ID');
const wiki = reqStr('Wiki ページのIDまたはページ名');
const resolution = lk('integer', '完了理由（0: 対応済み、1: 対応しない、2: 無効、3: 重複、4: 再現しない）', 'resolution', 'resolution');
const wikiTags = list('タグ');
const docBase: Fields = {
  content: str('本文（Markdown）'),
  parent_id: int('親ドキュメントのID', { arg: 'parent' }),
  icon: str('アイコン名'),
};
const projectBase: Fields = {
  description: str('説明'),
  icon_color: str('アイコンの色（#RRGGBB）'),
  theme: str('テーマ', { enum: THEMES }),
  chart_enabled: bool('チャートを使う'),
  subtasking_enabled: bool('親子課題を使う'),
  wiki_enabled: bool('Wiki を使う'),
  files_enabled: bool('ファイル共有を使う'),
  git_enabled: bool('Git（GitHub 連携）を使う'),
};
const issueFields: Fields = {
  description: str('詳細（Markdown）。@ユーザーID でメンション、TASK-12 で課題へ自動リンク'),
  issue_type_id: lk('integer', '種別', 'issueType', 'issue_type'),
  status_id: lk('integer', '状態', 'status', 'status'),
  priority_id: lk('integer', '優先度（2: 高、3: 中、4: 低）', 'priority', 'priority'),
  assignee_id: lk('integer', '担当者', 'user', 'assignee'),
  assignee_ids: lk('integer[]', '担当者（複数指定可。先頭が主担当者）', 'user', 'assignees'),
  reviewer_ids: lk('integer[]', '確認者（複数指定可）', 'user', 'reviewers'),
  ball_holder_id: lk('integer', 'ボール持ち', 'user', 'ball_holder'),
  category_id: lk('integer', 'カテゴリー（指定すると付いているカテゴリーをこの 1 つに置き換える）', 'category', 'category'),
  category_ids: lk('integer[]', 'カテゴリー（複数指定可。先頭が主カテゴリー。category_id より優先）', 'category', 'categories'),
  milestone_id: lk('integer', 'マイルストーン', 'milestone', 'milestone'),
  parent_issue_id: lk('integer', '親課題', 'issue', 'parent_issue'),
  start_date: str('開始日（YYYY-MM-DD）'),
  due_date: str('期限日（YYYY-MM-DD）'),
  start_time: str('開始時刻（HH:MM。開始日があるときだけ。空文字で外す）'),
  due_time: str('期限時刻（HH:MM。期限日が必要。開始日時以降を指定。空文字で外す）'),
  estimated_hours: num('予定時間'),
  actual_hours: num('実績時間'),
  custom_fields: obj('カスタム属性の値（属性ID をキーにしたオブジェクト）'),
  notify_user_ids: lk('integer[]', 'お知らせするユーザー', 'user', 'notify'),
};
const repoSettings: Fields = {
  display_name: str('表示名。省略時は owner/repo'),
  default_branch: str('デフォルトブランチ。省略時は main'),
  access_token: str(
    'GitHub Personal Access Token（プライベートリポジトリの場合）。空のときはスペース共通トークン、次に環境変数 GITHUB_TOKEN を使う'
  ),
  webhook_secret: str('GitHub Webhook の Secret。設定すると署名（HMAC-SHA256）を検証する'),
  auto_close_issues: bool('コミットや PR の fixes TASK-12 で課題を自動完了する。省略時は有効'),
};

const P: Fields = { project };
const IS: Fields = { issue };
const RP: Fields = { project, repo: id('連携リポジトリ') };
const US: Fields = { user: id('ユーザー') };
const P_WH: Fields = { project, webhook: id('Webhook') };
const P_REC: Fields = { project, rule: id('繰り返しタスク') };
const P_WIKI: Fields = { project, wiki };
const P_DOC: Fields = { project, document: id('ドキュメント') };
const AT: Fields = { attachment: id('ファイル') };
const FSHARE_TOKEN: Fields = { token: reqStr('ファイルの共有リンクのトークン') };
const P_COMMENT: Fields = { issue, comment: id('コメント') };
const P_CHECKLIST: Fields = { issue, checklist: id('チェックリスト（課題詳細の checklists[].id）') };
const P_CHECKLIST_ITEM: Fields = { issue, item: id('チェックリストの項目（課題詳細の checklists[].items[].id）') };
const checklistItemFields: Fields = {
  checked: bool('完了にする'),
  assignee_id: lk('integer', '担当者（null で未設定。CLI では 0）', 'user', 'assignee'),
  start_date: str('開始日（YYYY-MM-DD。空文字で未設定）'),
  due_date: str('期限日（YYYY-MM-DD。空文字で未設定）'),
  start_time: str('開始時刻（HH:MM。開始日があるときだけ。空文字で外す）'),
  due_time: str('期限時刻（HH:MM。期限日が必要。開始日時以降を指定。空文字で外す）'),
};
const CLI_AUTH_REQUESTS = '/api/cli-auth/requests';
const CLI_AUTH_REQUEST = `${CLI_AUTH_REQUESTS}/{code}`;
const CLI_AUTH_CODE: Fields = { code: reqStr('確認コード（例: WDJB-MJHT）') };
const TEAM_P: Fields = { team: id('チーム') };
const MEMORY = '/api/memories/{memory}';
const MEMORY_P: Fields = { memory: id('共有メモリ') };
const MEMORY_SCOPES = ['personal', 'org', 'project', 'bot'] as const;
const MEMORY_KINDS = ['handoff', 'decision', 'rule', 'exception', 'observation', 'denial'] as const;

const AUTH = '/api/auth';
const ME = '/api/users/me';
const PJ = '/api/projects/{project}';
const ISS = '/api/issues/{issue}';
const WH = `${PJ}/webhooks`;
const WH_ITEM = `${WH}/{webhook}`;
const REC = `${PJ}/recurring-issues`;
const REC_ITEM = `${REC}/{rule}`;
const RECURRING_FREQUENCIES = ['daily', 'weekly', 'monthly'] as const;
const recurringFields: Fields = {
  description_template: str('詳細のひな形（Markdown）。{{date}} / {{year}} / {{month}} / {{day}} / {{weekday}} が使える'),
  issue_type_id: issueFields.issue_type_id,
  priority_id: issueFields.priority_id,
  assignee_id: issueFields.assignee_id,
  category_id: issueFields.category_id,
  milestone_id: issueFields.milestone_id,
  interval_value: int('繰り返し間隔（1〜52）。省略時は 1'),
  day_of_week: int('曜日（weekly のとき 0: 日〜6: 土）'),
  day_of_month: int('実行日（monthly のとき 1〜31。短い月では月末に丸める）'),
  run_hour: int('実行時刻（0〜23）。省略時は 9'),
  timezone: str('IANA タイムゾーン（例: Asia/Tokyo）。省略時は Asia/Tokyo'),
  due_offset_days: int('実行日から期限日までの日数（0〜365）。未指定で期限日なし'),
  active: bool('有効にする。省略時は有効'),
};
const GIT = `${PJ}/git/repos`;
const GIT_ITEM = `${GIT}/{repo}`;
const WIKI_ITEM = `${PJ}/wikis/{wiki}`;
const DOC_ITEM = `${PJ}/documents/{document}`;
const ATT = '/api/attachments/{attachment}';
const ORG_U = '/api/org/users/{user}';
const SCIM = '/api/scim/v2/Users';
const SCIM_U = `${SCIM}/{user}`;
const SCIM_DESC = 'Authorization: Bearer に SCIM のトークンを付けて呼び出す。';

type OpExtra = Partial<Omit<Operation, 'id' | 'group' | 'method' | 'path' | 'summary'>>;
type SectionOp = Omit<Operation, 'group'>;

const op = (method: Method, id: string, path: string, summary: string, extra?: OpExtra): SectionOp => ({
  id,
  method,
  path,
  summary,
  access: 'user',
  ...(id.startsWith('diagram.') && method !== 'GET' && id !== 'diagram.resolve' ? { idempotencyKey: true } : undefined),
  ...(method === 'DELETE' ? { destructive: true } : undefined),
  ...extra,
});
const get = (id: string, path: string, summary: string, extra?: OpExtra) => op('GET', id, path, summary, extra);
const post = (id: string, path: string, summary: string, extra?: OpExtra) => op('POST', id, path, summary, extra);
const patch = (id: string, path: string, summary: string, extra?: OpExtra) => op('PATCH', id, path, summary, extra);
const put = (id: string, path: string, summary: string, extra?: OpExtra) => op('PUT', id, path, summary, extra);
const del = (id: string, path: string, summary: string, extra?: OpExtra) => op('DELETE', id, path, summary, extra);
const pj = (method: Method, id: string, subpath: string, summary: string, extra?: OpExtra) =>
  op(method, id, `${PJ}${subpath}`, summary, { params: P, ...extra });
const ls = (rows: string, ...columns: string[]) => ({ rows, columns });

const section = (id: string, title: string, description: string, ops: SectionOp[]) => ({
  group: { id, title, description },
  ops: ops.map((item): Operation => ({ group: id, ...item })),
});

const DIAGRAM = '/api/diagrams/{diagram}';
const DIAGRAM_PARAMS: Fields = { diagram: reqStr('図のID') };

const diagramPage = obj(
  '独自ページ {name, elements}。例 {"name":"開始","elements":[{"id":"e_start","kind":"rect","box":[0,0,160,64],"text":"開始"}]}。画像は追加できません'
);
const templateValues = obj('テンプレートの fields のキーを指定して文字を差し替える。例 {"t1":"今月の目標"}');

const SECTIONS = [
  section('diagram', '作図・テンプレート', '図の閲覧、テンプレート検索、作成と編集。作成・更新時は Idempotency-Key に UUID を指定する。', [
    get('diagram.updates', '/api/diagrams/updates', '購読中の図の未読更新を確認する', { access: 'session' }),
    put('diagram.subscription', DIAGRAM + '/subscription', '図の更新購読を設定する', {
      access: 'session',
      params: DIAGRAM_PARAMS,
      body: { subscribed: bool('購読する。false は解除', { required: true }) },
    }),
    patch('diagram.updatesRead', DIAGRAM + '/subscription', '購読中の図の指定版までを既読にする', {
      access: 'session',
      params: DIAGRAM_PARAMS,
      body: { through_rev: reqInt('既読にする確定版') },
    }),
    post('diagram.reserve', '/api/diagrams', '図の下書きIDを発行する', {
      body: {
        title: reqStr('図の名前'),
        format: str('形式', { enum: ['scene', 'mermaid', 'drawio'] }),
        personal: bool('個人用'),
        space_id: str('共有先ID'),
        project_id: int('プロジェクトID'),
        write_mode: str('保存方式'),
      },
    }),
    post('diagram.resolve', '/api/diagrams/resolve', '閲覧可能な図の表示情報を最大50件解決する', {
      body: { items: f('object[]', '図ID・アンカー・版の参照', { required: true }) },
    }),
    get('diagram.spaceList', '/api/diagram-spaces', '閲覧可能な図の共有先を一覧する', {
      query: { copy_targets: int('1で複製可能なプロジェクトも含める') },
    }),
    post('diagram.spaceCreate', '/api/diagram-spaces', 'チーム用の図スペースを作成する', { body: { name: reqStr('スペース名') } }),
    patch('diagram.spaceTransfer', '/api/diagram-spaces/{space}', '図スペースの所有者を変更する', {
      params: { space: reqStr('スペースID') },
      body: {
        owner_id: reqInt('新しい所有者のID'),
        kind: str('個人用からチーム用に変更する場合の形式'),
        confirm_transfer: bool('所有権の移転を確認する'),
      },
    }),
    get('diagram.projectList', PJ + '/diagrams', 'プロジェクトの図を一覧する', {
      params: P,
      query: { cursor: str('続きのカーソル'), limit: int('件数上限') },
      cli: 'diagram project-list',
      tool: 'tasklog_project_diagrams',
    }),
    patch('diagram.configure', DIAGRAM, '図の名前・アーカイブ・編集モード・投票設定を更新する', {
      params: DIAGRAM_PARAMS,
      body: {
        title: str('名前'),
        archived: bool('アーカイブ'),
        voting_enabled: bool('共有図で投票を使う（管理者のみ、初期値はオフ）'),
        expected_updated_at: str('設定を開いたときの図の更新時刻'),
        write_mode: str('保存方式'),
        base_rev: int('保存済みの最新版'),
        epoch: int('編集世代'),
      },
    }),
    post('diagram.blobUpload', DIAGRAM + '/blobs', 'ハッシュ付きの原本・PNG・素材・表示情報をアップロードする', {
      description: 'ボディは用途に応じたバイナリ。図の更新系リクエストは Idempotency-Key に UUID を指定する。',
      params: DIAGRAM_PARAMS,
      binaryBody: true,
      query: { purpose: reqStr('source、preview、asset、manifest'), sha256: reqStr('64桁のSHA-256') },
    }),
    post('diagram.save', DIAGRAM + '/revisions', '図の版を確定する', {
      description:
        'アップロード済みのIDをJSONで指定する。合計4 MiB以下なら、同じJSONをmetadataに、原本・表示情報・プレビューを各IDのフィールドに入れたmultipart/form-dataでも保存できる。画像素材は先にアップロードする。',
      params: DIAGRAM_PARAMS,
      body: {
        base_rev: reqInt('編集を始めた版'),
        epoch: reqInt('編集世代'),
        source_blob: reqStr('原本ID'),
        manifest_blob: reqStr('表示情報ID'),
        purpose: reqStr('保存種別'),
        title: str('図の名前'),
      },
    }),
    get('diagram.blob', DIAGRAM + '/revisions/{rev}/blobs/{blob}', '指定版に含まれるデータを権限に応じて取得する', {
      params: { ...DIAGRAM_PARAMS, rev: reqInt('版番号'), blob: reqStr('データID') },
      produces: 'application/octet-stream',
    }),
    post('diagram.restore', DIAGRAM + '/restore', '以前の版を新しい版として復元する', {
      params: DIAGRAM_PARAMS,
      body: { base_rev: reqInt('現在版'), from_rev: reqInt('復元元の版'), epoch: int('復元前の編集世代') },
    }),
    post('diagram.copy', DIAGRAM + '/copy', '図を別の原本として複製する', {
      description: '202 で pending が true の間は同じ Idempotency-Key と本文を再送します。201 で複製が確定します。',
      params: DIAGRAM_PARAMS,
      body: {
        rev: reqInt('版'),
        title: reqStr('新しい図の名前'),
        destination_space_id: str('複製先のID'),
        destination_project_id: int('複製先のプロジェクトID'),
      },
    }),
    post('diagram.anchor', DIAGRAM + '/anchors', 'ページ・要素・範囲の参照を確定する', {
      params: DIAGRAM_PARAMS,
      body: { rev: reqInt('版'), target: obj('参照対象', { required: true }) },
    }),
    get('diagram.backlinks', DIAGRAM + '/backlinks', '図の参照元を一覧する', { params: DIAGRAM_PARAMS }),
    get('diagram.issueRefs', ISS + '/diagrams', '課題本文とコメントの図参照、明示リンクを取得する', { params: IS }),
    get('diagram.linkCandidates', DIAGRAM + '/links', '図に紐付けられる課題を検索する', {
      description:
        '編集者向け。プロジェクトの図は同じプロジェクトに限定し、個人図とチームの図は自分が編集できるプロジェクトを対象にします。1回に8件まで返します。',
      params: DIAGRAM_PARAMS,
      query: { q: str('課題キーまたは件名の一部。省略時は更新順'), offset: int('続きの next_offset') },
      list: ls('items', 'issue_key', 'summary', 'project_name', 'status_name'),
    }),
    post('diagram.link', DIAGRAM + '/links', '図と既存の課題を関連付ける', {
      params: DIAGRAM_PARAMS,
      body: { anchor_id: reqStr('対象ID'), issue_id: reqInt('課題ID'), role: reqStr('関連の種類') },
    }),
    patch('diagram.reassign', DIAGRAM + '/links/{link}', '明示した課題リンクだけの位置を再指定する', {
      params: { ...DIAGRAM_PARAMS, link: reqStr('関連ID') },
      body: {
        from_anchor_id: reqStr('変更前の対象ID'),
        anchor_id: reqStr('選択した位置の対象ID'),
        rev: reqInt('表示中の最新版'),
        epoch: reqInt('編集世代'),
      },
    }),
    del('diagram.unlink', DIAGRAM + '/links/{link}', '図と課題の関連付けを解除する', {
      params: { ...DIAGRAM_PARAMS, link: reqStr('関連ID') },
    }),
    get('diagram.votes', DIAGRAM + '/revisions/{rev}/votes/{anchor}', '投票が有効な共有図の指定版・アンカーの票数を取得する', {
      access: 'session',
      params: { ...DIAGRAM_PARAMS, rev: reqInt('版番号'), anchor: reqStr('図の対象ID') },
    }),
    put('diagram.vote', DIAGRAM + '/revisions/{rev}/votes/{anchor}', '投票が有効な共有図の指定版で自分の投票を設定する', {
      access: 'session',
      params: { ...DIAGRAM_PARAMS, rev: reqInt('版番号'), anchor: reqStr('図の対象ID') },
      body: { voted: bool('投票する。false は取消', { required: true }) },
    }),
    get('diagram.threads', DIAGRAM + '/threads', '図に付いた指摘を一覧する', {
      params: DIAGRAM_PARAMS,
      query: {
        anchor_id: str('図の対象ID'),
        unresolved: int('未解決の指摘だけを取得する場合は 1'),
        before_message: str('以前の返信を取得するための next_before_message'),
      },
    }),
    post('diagram.threadCreate', DIAGRAM + '/threads', '図の版に指摘を付ける', {
      params: DIAGRAM_PARAMS,
      body: { rev: reqInt('版'), anchor_id: reqStr('対象ID'), body: reqStr('内容') },
    }),
    post('diagram.threadReply', DIAGRAM + '/threads/{thread}/messages', '指摘に返信する', {
      params: { ...DIAGRAM_PARAMS, thread: reqStr('指摘ID') },
      body: { body: reqStr('返信') },
    }),
    patch('diagram.threadStatus', DIAGRAM + '/threads/{thread}', '図の指摘を解決または再開する', {
      params: { ...DIAGRAM_PARAMS, thread: reqStr('指摘ID') },
      body: { resolved: bool('解決済みにする', { required: true }) },
    }),
    put('diagram.member', '/api/diagram-spaces/{space}/members/{user}', '図スペースのメンバー権限を設定する', {
      params: { space: reqStr('共有スペースID'), user: reqInt('ユーザーID') },
      body: { role: reqStr('権限') },
    }),
    del('diagram.memberRemove', '/api/diagram-spaces/{space}/members/{user}', '図スペースの共有権限を解除する', {
      params: { space: reqStr('共有スペースID'), user: reqInt('ユーザーID') },
    }),
    get('diagram.drawioEditor', DIAGRAM + '/drawio-editor', 'draw.io の外部編集の同意画面を開く', {
      access: 'session',
      params: DIAGRAM_PARAMS,
      produces: 'text/html',
      description: '管理者が外部編集を許可した環境で、原本の取得権・編集権を持つ利用者だけが開ける専用画面。',
    }),
    get('diagram.room', DIAGRAM + '/room', '図の共同編集室へ WebSocket 接続する', { access: 'session', params: DIAGRAM_PARAMS }),
    post('diagram.roomPreview', DIAGRAM + '/preview', '確定版のプレビューを登録する', {
      description:
        'アップロード済みのIDをJSONで指定する。合計4 MiB以下なら、同じJSONをmetadataに、表示情報とプレビューを各IDのフィールドに入れたmultipart/form-dataでも登録できる。',
      params: DIAGRAM_PARAMS,
      body: {
        rev: reqInt('版'),
        through_seq: reqInt('共同編集の確定更新番号。単独編集は null', { nullable: true }),
        source_sha256: reqStr('原本のSHA-256'),
        manifest_blob: reqStr('表示情報ID'),
      },
    }),
    get('diagram.crops', DIAGRAM + '/public-crops', '明示的に公開した図の切り抜きを確認する', {
      params: DIAGRAM_PARAMS,
    }),
    post('diagram.cropPublish', DIAGRAM + '/public-crops', '固定版の切り抜きを選択した共有リンクに追加する', {
      params: DIAGRAM_PARAMS,

      body: {
        rev: reqInt('固定する版番号'),
        page_id: reqStr('ページID'),
        region: f('number[]', '図座標の x、y、幅、高さ', { required: true, length: 4 }),
        share: obj('確認済みの共有リンク', { required: true }),
        confirmed: bool('公開範囲の確認。公開するには true を指定', { required: true }),
      },
    }),
    del('diagram.cropRevoke', DIAGRAM + '/public-crops/{crop}', '図の切り抜きの公開を止める', {
      params: { ...DIAGRAM_PARAMS, crop: reqStr('切り抜きID') },
    }),
    get('diagram.publicIssueCrop', '/api/share/{token}/diagram-crops/{crop}', '課題共有リンクで明示された切り抜きを画像で読む', {
      params: { token: reqStr('公開リンクのトークン'), crop: reqStr('切り抜きID') },
      access: 'token',
      produces: 'image/png',
    }),
    get('diagram.publicProjectCrop', '/api/share/project/diagram-crops/{crop}', '認証済みプロジェクト共有で明示された図の切り抜きを読む', {
      params: { crop: reqStr('切り抜きID') },
      access: 'project-share',
      produces: 'image/png',
    }),
    post('diagram.issueCreate', DIAGRAM + '/issues', '図の対象から関連する課題を作成する', {
      params: DIAGRAM_PARAMS,
      body: {
        anchor_id: reqStr('図の対象ID'),
        rev: int('図形を確認した確定版。指定時は最新版の図形のみ起票可能'),
        role: str('関連の種類。省略時は work', { enum: ['work', 'bug', 'review', 'test'] }),
        embed: bool('詳細に図を挿入する'),
        issue: obj('課題の内容。issue.summary は必須。親課題は同じプロジェクトの parent_issue_key または parent_issue_id で指定', {
          required: true,
          properties: { summary: reqStr('課題の件名') },
        }),
      },
    }),
    get('diagram.templates', '/api/diagrams/templates', '作図テンプレートを用途やキーワードで検索する。プレミアムも全て利用可能', {
      cli: 'diagram templates',
      tool: 'tasklog_list_diagram_templates',
      query: {
        q: str('用途、名前、略称'),
        category: str('categories のいずれか'),
        premium: bool('プレミアムだけを検索'),
        offset: int('先頭は 0。続きは next_offset'),
        limit: int('件数上限。既定 30、最大 100'),
      },
      list: ls('items', 'id', 'name', 'category', 'premium', 'description'),
    }),
    get(
      'diagram.template',
      '/api/diagrams/templates/{template}',
      'テンプレートの記入欄と初期値を確認する。fields の key を作成時の values に使う',
      {
        cli: 'diagram template',
        tool: 'tasklog_get_diagram_template',
        params: { template: reqStr('テンプレートID。例 okr、flow、kpt') },
      }
    ),
    post('diagram.compose', '/api/diagrams/compose', 'テンプレートまたは独自ページから編集可能な図を作成する。保存先を1つ指定する', {
      cli: 'diagram create',
      tool: 'tasklog_create_diagram',
      body: {
        title: reqStr('図の名前'),
        project_id: int('保存先のプロジェクトID'),
        space_id: str('保存先の共有スペースID'),
        personal: bool('個人の図として保存'),
        template_id: str('検索で取得したテンプレートID。page といずれか一方'),
        values: templateValues,
        page: diagramPage,
      },
    }),
    get('diagram.content', DIAGRAM + '/content', '編集権限のある図のページ・図形・文字と更新用の版情報を読む。共同編集では確定版のみ', {
      cli: 'diagram content',
      tool: 'tasklog_get_diagram_content',
      params: DIAGRAM_PARAMS,
      query: {
        page_id: str('対象ページID。省略時は先頭'),
        offset: int('図形の開始位置。続きは next_offset'),
        limit: int('件数上限。既定 30、最大 100'),
      },
    }),
    post(
      'diagram.update',
      DIAGRAM + '/content',
      '単独編集の図の名前・文字を変更、またはページを追加する。先に get_diagram_content で最新版を確認する',
      {
        cli: 'diagram update',
        tool: 'tasklog_update_diagram',
        params: DIAGRAM_PARAMS,
        body: {
          base_rev: reqInt('取得した head'),
          epoch: reqInt('取得した epoch'),
          expected_updated_at: reqStr('取得した updated_at'),
          title: str('新しい図の名前'),
          changes: obj('図形ID と新しい文字の組。例 {"e_start":"受付"}'),
          append_template: str('末尾に追加するテンプレートID。page とは併用不可'),
          values: templateValues,
          page: diagramPage,
        },
      }
    ),
    get('diagram.list', '/api/diagrams', '自分に見える図を一覧する', {
      cli: 'diagram list',
      tool: 'tasklog_list_diagrams',
      query: {
        q: str('検索語'),
        owner_id: str('所有者ID、または me'),
        project_id: int('プロジェクトID'),
        archived: str('アーカイブ済みだけ表示する場合は 1'),
        space_id: str('共有先のID'),
        format: str('形式', { enum: ['scene', 'drawio', 'mermaid'] }),
        cursor: str('続きのカーソル'),
        limit: int('件数上限'),
      },
      list: ls('items', 'id', 'title', 'format', 'head'),
    }),
    get('diagram.get', DIAGRAM, '図と確定版の情報を見る', {
      cli: 'diagram get',
      tool: 'tasklog_get_diagram',
      params: DIAGRAM_PARAMS,
      query: { rev: int('版番号。省略すると最新版'), archived: int('1 は所有者向けのアーカイブ確認') },
    }),
    get('diagram.revisions', DIAGRAM + '/revisions', '図の版履歴を取得する', {
      cli: 'diagram revisions',
      tool: 'tasklog_diagram_revisions',
      params: DIAGRAM_PARAMS,
      query: { before: int('指定版より前'), limit: int('件数上限') },
      list: ls('items', 'rev', 'purpose', 'created_at'),
    }),
    get('diagram.issues', DIAGRAM + '/issues', '図に関連する課題と進捗を見る', {
      cli: 'diagram issues',
      tool: 'tasklog_diagram_issues',
      params: DIAGRAM_PARAMS,
      query: { anchor_id: str('図の対象ID'), status_id: int('状態ID'), assignee_id: int('担当者ID'), cursor: str('続きのカーソル') },
      list: ls('items', 'issue_key', 'summary', 'status_name', 'due_date'),
    }),
  ]),

  section('auth', '認証・アカウント', 'ログイン、ユーザー登録、自分のアカウントと API キー。', [
    post('auth.login', `${AUTH}/login`, 'メールアドレス（またはユーザーID）とパスワードでログインする', {
      description: 'セッション Cookie を発行し、ユーザー情報と API キーを返す。',
      access: 'public',
      body: { email: reqStr('メールアドレスまたはユーザーID'), password: reqStr('パスワード') },
    }),
    post('auth.logout', `${AUTH}/logout`, 'ログアウトする', { access: 'public' }),
    post('auth.register', `${AUTH}/register`, 'ユーザーを登録する', {
      description: '最初に登録したユーザーが管理者になる。以降はスペース設定で新規登録が許可されている場合のみ使える。',
      access: 'public',
      body: {
        email: reqStr('メールアドレス'),
        name: reqStr('氏名'),
        password: reqStr('パスワード（6文字以上）'),
        user_id: str('ユーザーID。省略時はメールアドレスから決まる'),
      },
    }),
    get('auth.me', `${AUTH}/me`, '認証中のユーザーとスペースの基本情報を取得する', {
      description: '未認証でも 200 を返し、その場合 user は null になる。',
      access: 'public',
      cli: 'user me',
      tool: 'get_myself',
      secret: ['user.api_key'],
    }),
    get('auth.bootstrap', '/api/bootstrap', '画面の初期表示に使う情報を取得する', {
      description: 'GET /api/auth/me と同じ内容を返す。',
      access: 'public',
    }),
    post('auth.shareLink', `${AUTH}/share-link`, 'プロジェクトの共有リンクを開く', {
      description:
        'そのリンクのプロジェクトだけを開ける HttpOnly Cookie（12時間）を返す。パスワード付きのリンクでパスワードを省くと 401 PASSWORD_REQUIRED、誤りが続くと 429 になる。ログイン中なら Cookie は返さず、そのプロジェクトに参加していれば project_key だけを返し、参加していなければ 409 SIGNED_IN になる。',
      access: 'token',
      body: { token: reqStr('プロジェクトの共有リンクのトークン'), password: str('共有リンクのパスワード') },
    }),
    patch('auth.updateMe', ME, '自分のプロフィールを更新する、または API キーを再発行する', {
      body: {
        name: str('氏名'),
        avatar_color: str('アバターの色（#RRGGBB）'),
        password: str('新しいパスワード（6文字以上）'),
        email_notifications: bool('メール通知を受け取る'),
        regenerateApiKey: bool('true で API キーを再発行する。古いキーは使えなくなる'),
      },
    }),
    get('auth.ssoLogin', `${AUTH}/sso/login`, 'SSO（OIDC）のログイン画面へリダイレクトする', {
      access: 'public',
      produces: 'text/html',
    }),
    get('auth.ssoCallback', `${AUTH}/sso/callback`, 'SSO（OIDC）のコールバックを受け取り、セッションを発行する', {
      access: 'public',
      query: { code: reqStr('認可コード'), state: reqStr('state') },
      produces: 'text/html',
    }),
    get('auth.inviteInfo', `${AUTH}/invite`, '招待トークンの対象ユーザー情報を取得する', {
      access: 'public',
      query: { token: reqStr('招待トークン') },
    }),
    post('auth.acceptInvite', `${AUTH}/invite`, '招待リンクからパスワードを設定して参加する', {
      access: 'public',
      body: { token: reqStr('招待トークン'), password: reqStr('パスワード') },
    }),
    post('auth.mfaVerify', `${AUTH}/mfa`, '2段階認証の確認コードまたはリカバリーコードを検証する', {
      access: 'public',
      body: { mfa_token: reqStr('MFA チャレンジトークン'), code: reqStr('確認コードまたはリカバリーコード') },
    }),
    post('auth.requestPasswordReset', `${AUTH}/password-reset`, 'パスワード再設定メールの送信を依頼する', {
      access: 'public',
      body: { email: reqStr('登録メールアドレス') },
    }),
    post('auth.confirmPasswordReset', `${AUTH}/password-reset/confirm`, '再設定トークンで新しいパスワードを設定する', {
      access: 'public',
      body: { token: reqStr('再設定トークン'), password: reqStr('新しいパスワード') },
    }),
    post('cliAuth.start', CLI_AUTH_REQUESTS, 'tasklog CLI のブラウザログインを開始する', {
      description:
        'device_code（CLI だけが保持する）と user_code（画面に表示する確認コード）を発行する。要求は 10 分で失効する。ログイン済みのブラウザで verification_path を開いて許可すると、POST /api/cli-auth/token で API キーを受け取れる。',
      access: 'public',
      body: { client_name: str('CLI を実行している端末の名前（最大60文字）'), client_version: str('CLI のバージョン（最大32文字）') },
    }),
    post('cliAuth.token', '/api/cli-auth/token', 'tasklog CLI のブラウザログインの結果を受け取る', {
      description:
        'status は pending / approved / denied / expired のいずれか。approved のときだけ api_key を 1 回限り返す。interval 秒ごとに呼び出す。',
      access: 'public',
      body: { device_code: reqStr('POST /api/cli-auth/requests が返した device_code') },
    }),
    get('cliAuth.get', CLI_AUTH_REQUEST, 'tasklog CLI のログイン要求の内容を取得する', {
      description: 'ログインした画面のセッションでだけ呼び出せる（API キーでは呼び出せない）。',
      access: 'session',
      params: CLI_AUTH_CODE,
    }),
    post('cliAuth.decide', CLI_AUTH_REQUEST, 'tasklog CLI のログイン要求を許可または拒否する', {
      description:
        'ログインした画面のセッションでだけ呼び出せる（API キーでは呼び出せない）。許可すると、CLI が受け取るときに API キーを発行する。',
      access: 'session',
      params: CLI_AUTH_CODE,
      body: {
        action: reqStr('approve（許可）または deny（拒否）', { enum: ['approve', 'deny'] }),
        user_id: reqStr('確認画面に表示したユーザーID。ログイン中のアカウントと違うときは 409 CLI_AUTH_ACCOUNT_CHANGED で、何も変更しない'),
        expires_in_days: int('発行する API キーの有効日数。null で無期限。省略時は 90', { enum: [30, 90, 365], nullable: true }),
      },
    }),
    get('users.loginHistory', `${ME}/login-history`, '自分のログイン履歴（過去30日）を取得する'),
    get('users.listApiKeys', `${ME}/api-keys`, '自分の個人 API キー一覧を取得する', { access: 'session' }),
    post('users.createApiKey', `${ME}/api-keys`, '新しい個人 API キーを発行する', {
      access: 'session',
      body: { memo: str('メモ'), expires_at: str('有効期限（ISO 日時）') },
    }),
    del('users.deleteApiKey', `${ME}/api-keys/{key}`, '自分の個人 API キーを削除する', {
      access: 'session',
      params: { key: id('API キー') },
    }),
    get('users.mfaStatus', `${ME}/mfa`, '自分の2段階認証の設定状態を取得する'),
    post('users.mfaSetup', `${ME}/mfa/setup`, '2段階認証のシークレットと QR コード URL を生成する'),
    post('users.mfaEnable', `${ME}/mfa/enable`, '確認コードを検証して2段階認証を有効化する', {
      body: { code: reqStr('確認コード') },
    }),
    post('users.mfaDisable', `${ME}/mfa/disable`, 'パスワードを確認して2段階認証を無効化する', {
      body: { password: reqStr('現在のパスワード') },
    }),
    post('users.mfaRecoveryCodes', `${ME}/mfa/recovery-codes`, '2段階認証のリカバリーコードを再発行する'),
  ]),

  section('space', 'スペース', 'スペース設定、ユーザー、チーム、横断検索、ダッシュボード、ガントチャート。', [
    get('space.health', '/api/health', '稼働状況を確認する', { access: 'public' }),
    get('space.openapi', '/api/openapi.json', 'この API の OpenAPI 3.1 ドキュメントを取得する', { access: 'public' }),
    get('space.docs', '/api/docs', 'API リファレンス（HTML）を表示する', { access: 'public', produces: 'text/html' }),
    post('connector.register', '/api/connector/register', 'AI 連携の OAuth クライアントを登録する', {
      access: 'public',
      body: { redirect_uris: list('リダイレクト先', { required: true }), token_endpoint_auth_method: str('none') },
    }),
    post('connector.token', '/api/connector/token', '認可コードまたは更新トークンを交換する', {
      access: 'public',
      description: 'OAuth 2.1 のトークンエンドポイント。application/x-www-form-urlencoded で送信する。',
    }),
    get('connector.grants', '/api/connector/grants', 'AI 連携の一覧または認可内容を確認する', { access: 'session' }),
    post('connector.authorize', '/api/connector/grants', 'プロジェクトを選んで AI 連携を許可または拒否する', {
      access: 'session',
      body: {
        action: reqStr('allow または deny'),
        userId: reqInt('確認画面のユーザー ID'),
        projects: f('integer[]', 'プロジェクト ID'),
        write: bool('課題と公開コメントの書き込み'),
        content: bool('Wiki、ドキュメント、共有ファイルの閲覧'),
        contentWrite: bool('資料の作成・更新'),
        delete: bool('書き込みを許可した対象の削除'),
        events: bool('イベント購読'),
      },
    }),
    patch('connector.projects', '/api/connector/grants/{grant}', 'AI 連携で共有するプロジェクトを変更する', {
      access: 'session',
      params: { grant: id('接続') },
      body: { userId: reqInt('確認画面のユーザー ID'), projects: f('integer[]', 'プロジェクト ID', { required: true }) },
    }),
    del('connector.revoke', '/api/connector/grants/{grant}', 'AI 連携と購読を解除する', {
      access: 'session',
      params: { grant: id('接続') },
    }),
    post('connector.mcp', '/api/connector/mcp', '選択したプロジェクトの課題・資料ツールと MCP Events', {
      access: 'token',
      description: 'OAuth で許可した AI 連携専用。JSON-RPC 2.0 のリクエストを受け取る。',
    }),
    post('space.mcp', '/api/mcp', 'MCP（Model Context Protocol）の Streamable HTTP エンドポイント', {
      description:
        'JSON-RPC 2.0 のメッセージを受け取り、application/json で応答する。ステートレスで、サーバーからの通知ストリームは提供しない。',
      query: {
        toolsets: str('公開するツールセットをカンマ区切りで絞り込む（例: issue,wiki）。省略時はすべて'),
        readOnly: str('1 を指定すると参照系のツールだけを公開する'),
      },
    }),
    get('space.get', '/api/space', 'スペース設定を取得する', { cli: 'space view' }),
    patch('space.update', '/api/space', 'スペース設定を更新する', {
      access: 'admin',
      body: {
        space_name: str('スペース名'),
        theme: str('既定のテーマ', { enum: THEMES }),
        allow_signup: bool('新規ユーザー登録を許可する'),
        github_default_token: str('スペース共通の GitHub トークン'),
      },
    }),
    get('space.usage', '/api/space/usage', 'プロジェクト数・課題数・ストレージ使用量を取得する', { cli: 'space usage' }),
    get('users.list', '/api/users', 'ユーザー一覧を取得する', {
      cli: 'user list',
      tool: 'list_users',
      list: ls('users', 'id', 'user_id', 'name', 'email', 'role'),
    }),
    post('users.create', '/api/users', 'ユーザーを追加する', {
      access: 'admin',
      body: {
        email: reqStr('メールアドレス'),
        name: reqStr('氏名'),
        password: str('初期パスワード'),
        role: str('権限', { enum: ROLES }),
        user_id: str('ユーザーID。省略時はメールアドレスから決まる'),
        avatar_color: str('アバターの色（#RRGGBB）'),
      },
      cli: 'user add',
    }),
    get('teams.list', '/api/teams', 'チーム一覧を取得する', {
      cli: 'team list',
      list: ls('teams', 'id', 'name', 'description'),
    }),
    post('teams.create', '/api/teams', 'チームを作成する', {
      body: {
        name: reqStr('チーム名'),
        description: str('説明'),
        member_ids: lk('integer[]', 'メンバーにするユーザー', 'user', 'members'),
      },
      cli: 'team add',
    }),
    del('teams.delete', '/api/teams/{team}', 'チームを削除する', { params: TEAM_P, cli: 'team remove' }),
    post('teams.addMember', '/api/teams/{team}/members', 'チームにメンバーを追加する', {
      params: TEAM_P,
      body: { user_id: reqInt('ユーザー', { arg: 'user', lookup: 'user' }) },
    }),
    del('teams.removeMember', '/api/teams/{team}/members/{user}', 'チームからメンバーを外す', {
      params: { team: id('チーム'), user: id('メンバー') },
    }),
    get('space.search', '/api/search', '課題・Wiki・プロジェクトを横断検索する', {
      query: { q: reqStr('検索キーワード', { arg: 'query', positional: true }) },
      cli: 'search',
      tool: 'search',
    }),
    get('space.searchIssues', '/api/search/issues', '参加プロジェクトを横断して課題を条件検索・CSV 出力する', {
      query: {
        keyword: str('検索キーワード'),
        sort: str('並び替えキー'),
        order: str('並び順（asc / desc）'),
        offset: int('取得開始位置'),
        count: int('取得件数（1〜100）'),
        format: str('csv を指定すると CSV で返す', { enum: ['csv'] }),
      },
    }),
    get('space.searchQuick', '/api/search/quick', '課題・Wiki・ドキュメント・プロジェクトを高速横断検索する', {
      query: {
        q: reqStr('検索キーワード'),
        limit: int('最大取得件数（1〜50）'),
      },
    }),
    get('space.searchStatuses', '/api/search/statuses', '横断検索の絞り込みに使える状態名一覧を取得する'),
    get('space.dashboard', '/api/dashboard', 'ダッシュボード（自分の課題、件数、最近の更新）を取得する', {
      query: {
        myFilter: str('自分の課題の絞り込み。省略時は assigned', {
          arg: 'my_filter',
          enum: ['assigned', 'reviewing', 'ball_holder', 'created', 'watching'],
        }),
        dueFilter: str('期限の絞り込み。省略時は all', { arg: 'due_filter', enum: ['all', '4days', 'today', 'overdue'] }),
        tz: int('タイムゾーンオフセット（分、getTimezoneOffset の値）。省略時は日本時間（-540）'),
        q: str('自分の課題のキー・件名を部分一致で検索する。件数は検索前の値'),
        limit: int('自分の課題を先頭から取得する件数（既定50）。myIssuesHasMore が true のときは件数を増やして再取得'),
        activityFilter: str('最近の更新の絞り込み。省略時は all', { arg: 'activity_filter', enum: ACTIVITY_FILTERS }),
      },
      cli: 'dashboard',
      tool: 'get_dashboard',
    }),
    get('space.calendar', '/api/dashboard/calendar.ics', '自分の課題の期限を iCalendar 形式で取得する', { produces: 'text/calendar' }),
    get('space.recent', '/api/recent', '最近見た課題と Wiki を取得する'),
    get('space.watchlist', '/api/watchlist', 'ウォッチ中の課題を取得する', {
      cli: 'issue watching',
      tool: 'list_watched_issues',
      list: ls('items', 'issue_key', 'status_name', 'due_date', 'summary'),
    }),
    post('space.star', '/api/stars', 'スターを付ける', {
      body: {
        target_type: reqStr('対象の種類', { enum: ['issue', 'comment', 'wiki', 'activity'] }),
        target_id: reqInt('対象のID'),
      },
    }),
    get('space.gantt', '/api/gantt', 'ガントチャート用に、開始日・期限日つきの課題をプロジェクト横断で取得する', {
      query: {
        projects: str('プロジェクトキーをカンマ区切りで指定。省略時は参加中のすべて'),
        assigneeId: lk('string', '担当者', 'user', 'assignee'),
        issueTypeId: int('種別ID', { arg: 'issue_type_id' }),
        categoryId: int('カテゴリーID', { arg: 'category_id' }),
        milestoneId: int('マイルストーンID', { arg: 'milestone_id' }),
        statusIds: str('状態IDをカンマ区切りで指定', { arg: 'status_ids' }),
        includeClosed: str('false を指定すると完了した課題を除く', { arg: 'include_closed', enum: ['true', 'false'] }),
        checklistItems: str(
          'true を指定すると、日付のあるチェックリストの項目も checklistItems に返す（1,000 件まで）。日付の無い課題でも、日付のある項目を持つものは issues に入る。CLI の表に出るのは課題だけで、項目は --json で出る',
          { arg: 'checklist_items', enum: ['true', 'false'] }
        ),
      },
      cli: 'gantt',
      tool: 'get_gantt',
      list: ls('issues', 'issue_key', 'status_name', 'assignee_name', 'start_date', 'due_date', 'summary'),
    }),
    get('filters.list', '/api/filters', '保存済みの検索条件を取得する', { list: ls('filters', 'id', 'project_key', 'name') }),
    post('filters.create', '/api/filters', '検索条件を保存する', {
      body: { name: reqStr('名前'), project_id: int('プロジェクトID'), query: obj('検索条件') },
    }),
    del('filters.delete', '/api/filters/{filter}', '保存済みの検索条件を削除する', { params: { filter: id('検索条件') } }),
  ]),

  section('notification', 'お知らせ', '自分宛てのお知らせ。', [
    get('notifications.inbox', '/api/notifications/inbox', 'プロジェクトを横断して自分のお知らせを取得する', {
      description: 'スヌーズ中を除き、本文のない変更通知も含む。応答は未読数に含めない。',
      query: {
        project: str('プロジェクトキー。省略時はすべて'),
        filter: str('対象。省略時は unread', { enum: ['unread', 'attention', 'read', 'responses'] }),
        before: int('前ページの nextBefore'),
        limit: int('通知の取得件数（0〜20、既定10）。応答は20件固定'),
        notification_id: int('指定した通知の最新状態を取得する。指定時は filter と before を無視する'),
      },
    }),
    post('notifications.state', '/api/notifications/{notification}/state', '既読状態と自分の仕事を同時に変更する', {
      description: 'ピン留め・対応済み・仕事のバージョンは3つ同時に指定する。課題や他のメンバーの状態は変更しない。',
      params: { notification: id('お知らせ') },
      body: {
        is_read: bool('既読にする', { required: true }),
        if_read_version: reqInt('既読状態のバージョン'),
        pinned: bool('自分用のピン留め'),
        completed: bool('自分の対応済み'),
        if_work_version: int('仕事のバージョン'),
      },
    }),
    get('dashboard.work', '/api/dashboard/work', '自分の番・ピン留め・相手待ち・対応済みの課題を取得する', {
      query: { project: str('プロジェクトキー。省略時はすべて') },
    }),
    patch('dashboard.updateWork', '/api/dashboard/work', '自分の仕事の状態を変更する', {
      body: {
        issue_id: id('課題'),
        pinned: bool('自分用のピン留め', { required: true }),
        completed: bool('自分の対応済み', { required: true }),
        restore_to_todo: bool('対応済みからやることに戻す。completed は false を指定。自分の番でない場合は自分用にピン留めする'),
        if_work_version: reqInt('仕事のバージョン'),
      },
    }),
    get('notifications.list', '/api/notifications', '自分宛てのお知らせ（最新50件）を取得する', {
      query: {
        tab: str('表示タブ。省略時は active', { enum: ['active', 'snoozed', 'mentions'] }),
      },
      cli: 'notification list',
      tool: 'list_notifications',
      list: ls('notifications', 'id', 'is_read', 'reason', 'issue_key', 'issue_summary', 'comment_id', 'sender_name', 'created_at'),
    }),
    post('notifications.read', '/api/notifications/{notification}/read', 'お知らせを既読にする', {
      description: '自分宛ての通知は既読でも成功する。他の人宛ての通知や存在しない ID には 404 を返す。',
      params: { notification: id('お知らせ') },
      cli: 'notification read',
      tool: 'mark_notification_read',
    }),
    post('notifications.unread', '/api/notifications/{notification}/unread', '自分のお知らせを未読に戻す', {
      params: { notification: id('お知らせ') },
      cli: 'notification unread',
      tool: 'mark_notification_unread',
    }),
    pj('GET', 'notifications.comments', '/comment-notifications', 'プロジェクト内の自分宛てのコメント通知を取得する', {
      description:
        'お知らせと既読状態を共有。スヌーズ中と本文のない変更履歴を除く。attention はメンション・確認依頼・自分がボールを持つ課題の未読コメント。担当と確認を同時に依頼された場合も review_requested は 1。my_reaction は自分が元コメントに付けた絵文字。通知IDの降順で返す。',
      query: {
        notification_id: int('自分宛ての通知を1件再取得する。指定時は filter と before を無視し、既読・未読の両方を対象とする'),
        filter: str('対象。省略時は unread', { enum: ['unread', 'attention', 'read'] }),
        before: int('前のページの nextBefore を指定すると、その通知IDより古いものを返す'),
        limit: int('取得件数（既定10、最大20）。0 のときはプロジェクト内の未読・要確認件数と、ベルの未読総数だけを返す'),
      },
      cli: 'notification comments',
      tool: 'list_comment_notifications',
      list: ls(
        'notifications',
        'id',
        'is_read',
        'issue_key',
        'issue_summary',
        'comment_id',
        'my_reaction',
        'sender_name',
        'content',
        'created_at'
      ),
    }),
    pj('GET', 'notifications.responses', '/comment-reactions', '自分のコメントに届いた応答を取得する', {
      description: '各人の最新の応答を新しい順に20件まで返す。通常のお知らせの未読数には含まれない。',
      query: { before: int('前のページの nextBefore を指定すると、その応答IDより古いものを返す') },
      cli: 'notification responses',
      tool: 'list_comment_responses',
      list: ls('reactions', 'id', 'issue_key', 'comment_id', 'sender_name', 'emoji', 'label', 'content', 'responded_at'),
    }),
    post('notifications.readAll', '/api/notifications/read-all', 'すべてのお知らせを既読にする', {
      cli: 'notification read-all',
      tool: 'mark_all_notifications_read',
    }),
    post('notifications.readFiltered', '/api/notifications/read-filtered', '指定した範囲のお知らせを既読にする', {
      description: 'プロジェクトキーか filter=attention の指定が必要。スヌーズ中のお知らせを除く。',
      query: { project: str('対象のプロジェクトキー'), filter: str('対象の未読通知', { enum: ['unread', 'attention'] }) },
      cli: 'notification read-filtered',
      tool: 'mark_filtered_notifications_read',
    }),
    post('notifications.snooze', '/api/notifications/{notification}/snooze', 'お知らせをスヌーズまたは解除する', {
      params: { notification: id('お知らせ') },
      body: {
        preset: str('スヌーズのプリセット', { enum: ['1h', '3h', 'tomorrow', 'clear'] }),
        snoozed_until: str('再表示する日時（UTC の ISO 8601 または YYYY-MM-DD HH:MM:SS。null で解除）'),
        tz: int('ブラウザーのタイムゾーンオフセット（分、getTimezoneOffset の値）'),
      },
      cli: 'notification snooze',
      tool: 'snooze_notification',
    }),
    get('notifications.preferences', '/api/notifications/preferences', '自分の通知設定を取得する', {
      cli: 'notification prefs',
      tool: 'get_notification_preferences',
    }),
    patch('notifications.updatePreferences', '/api/notifications/preferences', '自分の通知モードを変更する', {
      body: {
        mode: reqStr('通知モード', { enum: ['all', 'mentions_only'] }),
      },
      cli: 'notification mode',
      tool: 'update_notification_preferences',
    }),
  ]),

  section('project', 'プロジェクト', 'プロジェクトと、その種別・状態・カテゴリー・マイルストーン・メンバー・Webhook。', [
    get('projects.list', '/api/projects', '参加しているプロジェクトの一覧を取得する', {
      description: '管理者にはすべてのプロジェクトを返す。',
      cli: 'project list',
      tool: 'list_projects',
      list: ls('projects', 'project_key', 'name', 'open_issues', 'total_issues'),
    }),
    post('projects.create', '/api/projects', 'プロジェクトを作成する', {
      description: '種別（タスク・バグ・要望・その他）と状態（未対応・処理中・処理済み・完了）、Wiki の Home ページが自動で作られる。',
      body: {
        name: reqStr('プロジェクト名'),
        project_key: reqStr('プロジェクトキー（英大文字・数字・アンダースコア、2〜20文字）', { arg: 'key' }),
        ...projectBase,
      },
      cli: 'project create',
      tool: 'create_project',
    }),
    pj('GET', 'projects.get', '', 'プロジェクトと、その設定一式を取得する', {
      description:
        '種別・状態・カテゴリー・マイルストーン・メンバー・カスタム属性・連携リポジトリ・課題テンプレートを含む。課題の登録や更新に使う ID はここで確認できる。',
      cli: 'project view',
      tool: 'get_project',
    }),
    pj('PATCH', 'projects.update', '', 'プロジェクトの設定を更新する', {
      body: { name: str('プロジェクト名'), ...projectBase, archived: bool('アーカイブする') },
      cli: 'project edit',
      tool: 'update_project',
    }),
    pj('DELETE', 'projects.delete', '', 'プロジェクトを、課題や Wiki ごと削除する', { cli: 'project delete' }),
    pj('GET', 'projects.home', '/home', 'プロジェクトホーム（状態別の件数、マイルストーンの進捗、バーンダウン、最近の更新）を取得する', {
      query: {
        milestoneId: int('バーンダウンを表示するマイルストーンのID', { arg: 'milestone_id' }),
        activityFilter: str('最近の更新の絞り込み。省略時は all', { arg: 'activity_filter', enum: ACTIVITY_FILTERS }),
      },
      cli: 'project home',
      tool: 'get_project_home',
    }),
    pj('GET', 'releases.list', '/releases', '公開日時の新しい順にリリースを50件取得する', {
      query: { offset: int('先頭から読み飛ばす件数') },
      cli: 'release list',
      tool: 'list_releases',
      list: ls('releases', 'id', 'tag', 'published_at', 'milestone_name', 'remaining', 'total'),
    }),
    pj('GET', 'releases.get', '/releases/{release}', 'リリースの収録課題・PRと、公開時のバーンダウンを取得する', {
      params: { project, release: reqStr('リリースのID') },
      cli: 'release view',
      tool: 'get_release',
    }),
    pj('POST', 'releases.create', '/releases', '手動でリリースを記録するか、GitHub の正式版をタグで取り込む', {
      description:
        'プロジェクト管理者用。リポジトリを指定すると公開日時・ノート・収録課題は GitHub から取り込む。課題の状態や予定は変更しない。',
      body: {
        tag: reqStr('タグ名（例: v3.3.1）'),
        repo_id: int('連携済み GitHub リポジトリのID'),
        milestone_id: int('マイルストーンのID。省略時はタグから自動選択、0 は紐付けなし'),
        published_at: str('手動登録の公開日時（タイムゾーン付き ISO 8601）。省略時は現在'),
        issue_keys: str('手動登録の課題キー（カンマ区切り）'),
        notes: str('手動登録のリリースノート（8000文字まで）'),
      },
      cli: 'release add',
      tool: 'create_release',
    }),
    pj('PATCH', 'releases.update', '/releases/{release}', 'リリースに紐付けるマイルストーンを変更する（管理者用）', {
      params: { project, release: reqStr('リリースのID') },
      body: { milestone_id: reqInt('マイルストーンのID。0 で紐付けを解除') },
      cli: 'release edit',
      tool: 'update_release',
    }),
    pj('DELETE', 'releases.delete', '/releases/{release}', 'リリースの記録だけを Tasklog から削除する（管理者用）', {
      params: { project, release: reqStr('リリースのID') },
      cli: 'release delete',
    }),
    pj('POST', 'projects.pin', '/pin', 'プロジェクトのピン留めを切り替える'),
    pj('GET', 'projects.shares.list', '/shares', 'プロジェクトの共有リンクの一覧を取得する', {
      description: 'プロジェクト管理者が利用できる。URL はハッシュしか保存しないため返さない。',
      cli: 'project shares',
      list: ls('links', 'id', 'has_password', 'created_by_name', 'created_at'),
    }),
    pj('POST', 'projects.shares.create', '/shares', 'プロジェクトの共有リンクを発行する', {
      description:
        'ログインせずにプロジェクトを閲覧できる URL を発行する。URL（token、share_path、share_url）は発行時にだけ返す。プロジェクト管理者が利用できる。',
      body: { password: str('開くためのパスワード（8〜128文字）。省略時はリンクを知っている全員が開ける') },
      cli: 'project share',
    }),
    pj('DELETE', 'projects.shares.delete', '/shares/{share}', 'プロジェクトの共有リンクを削除する', {
      description: 'そのリンクで開いている人は、次の操作から開けなくなる。',
      params: { project, share: id('プロジェクトの共有リンク') },
      cli: 'project unshare',
    }),
    pj('POST', 'members.add', '/members', 'プロジェクトにメンバーを追加する、または権限を変更する', {
      body: { user_id: reqInt('ユーザー', { arg: 'user', lookup: 'user' }), role: str('権限。省略時は member', { enum: ROLES }) },
      cli: 'member add',
      tool: 'add_project_member',
    }),
    pj('DELETE', 'members.remove', '/members/{user}', 'プロジェクトからメンバーを外す', {
      params: { project, user: id('ユーザー', 'user') },
      cli: 'member remove',
    }),
    pj('POST', 'categories.create', '/categories', 'カテゴリーを追加する', {
      body: { name: reqStr('カテゴリー名'), color: str('色（#RRGGBB）。省略時は色なし') },
      cli: 'category add',
      tool: 'add_category',
    }),
    pj('PATCH', 'categories.update', '/categories/{category}', 'カテゴリーを編集する', {
      description: '送った項目だけを変える。',
      params: { project, category: id('カテゴリー', 'category') },
      body: { name: str('カテゴリー名'), color: str('色（#RRGGBB）。空文字で色なし') },
      cli: 'category edit',
    }),
    pj('PUT', 'categories.reorder', '/categories/order', 'カテゴリーを並べ替える', {
      description:
        'プロジェクトの全部のカテゴリーを、上から順に 1 回で並べ替える。一覧と合わなければ 409 で、何も変えない。そのときの一覧は current に入る。ids が空、または同じ ID を 2 度含むときは 400。',
      body: { ids: lk('integer[]', '上から順に並べた、全部のカテゴリー', 'category', 'ids', { required: true, whole: true }) },
      cli: 'category reorder',
    }),
    pj('DELETE', 'categories.delete', '/categories/{category}', 'カテゴリーを削除する', {
      params: { project, category: id('カテゴリー', 'category') },
      cli: 'category remove',
    }),
    pj('POST', 'milestones.create', '/milestones', 'マイルストーンを追加する', {
      body: {
        name: reqStr('マイルストーン名'),
        description: str('説明'),
        start_date: str('開始日（YYYY-MM-DD）'),
        release_due_date: str('リリース予定日（YYYY-MM-DD）'),
      },
      cli: 'milestone add',
      tool: 'add_milestone',
    }),
    pj('DELETE', 'milestones.delete', '/milestones/{milestone}', 'マイルストーンを削除する', {
      params: { project, milestone: id('マイルストーン', 'milestone') },
      cli: 'milestone remove',
    }),
    pj('POST', 'statuses.create', '/statuses', '状態を追加する', {
      body: {
        name: reqStr('状態名'),
        color: str('色（#RRGGBB）'),
        is_closed: bool('完了として扱う'),
        hidden_on_board: bool('ボードに列を出さない'),
      },
      cli: 'status add',
    }),
    pj('PATCH', 'statuses.update', '/statuses/{status}', '状態を編集する', {
      description: '送った項目だけを変える。完了扱いを変えると、期限切れの表示と未完了の件数が変わる。',
      params: { project, status: id('状態', 'status') },
      body: {
        name: str('状態名'),
        color: str('色（#RRGGBB）'),
        is_closed: bool('完了として扱う'),
        hidden_on_board: bool('ボードに列を出さない'),
      },
      cli: 'status edit',
    }),
    pj('PUT', 'statuses.reorder', '/statuses/order', '状態を並べ替える', {
      description:
        'プロジェクトの全部の状態を、上から順に 1 回で並べ替える。一覧と合わなければ 409 で、何も変えない。そのときの一覧は current に入る。ids が空、または同じ ID を 2 度含むときは 400。',
      body: { ids: lk('integer[]', '上から順に並べた、全部の状態', 'status', 'ids', { required: true, whole: true }) },
      cli: 'status reorder',
    }),
    pj('DELETE', 'statuses.delete', '/statuses/{status}', '状態を削除する', {
      params: { project, status: id('状態', 'status') },
      cli: 'status remove',
    }),
    pj('POST', 'issueTypes.create', '/issue-types', '種別を追加する', {
      body: { name: reqStr('種別名'), color: str('色（#RRGGBB）') },
      cli: 'issue-type add',
    }),
    pj('DELETE', 'issueTypes.delete', '/issue-types/{issue_type}', '種別を削除する', {
      params: { project, issue_type: id('種別', 'issueType') },
      cli: 'issue-type remove',
    }),
    pj('POST', 'customFields.create', '/custom-fields', 'カスタム属性を追加する', {
      body: {
        name: reqStr('属性名'),
        field_type: str('入力形式。省略時は text', { enum: ['text', 'textarea', 'number', 'date', 'select'] }),
        options: list('select の選択肢'),
        required: bool('必須にする'),
      },
    }),
    pj('DELETE', 'customFields.delete', '/custom-fields/{field}', 'カスタム属性を削除する', {
      params: { project, field: id('カスタム属性') },
    }),
    pj('GET', 'templates.list', '/templates', '課題テンプレートの一覧を取得する', {
      list: ls('templates', 'id', 'name', 'issue_type_name', 'summary_template'),
    }),
    pj('POST', 'templates.create', '/templates', '課題テンプレートを追加する', {
      body: {
        name: reqStr('テンプレート名'),
        issue_type_id: issueFields.issue_type_id,
        summary_template: str('件名のひな形'),
        description_template: str('詳細のひな形'),
        default_priority_id: lk('integer', '優先度', 'priority', 'priority'),
        default_assignee_id: lk('integer', '担当者', 'user', 'assignee'),
      },
    }),
    pj('DELETE', 'templates.delete', '/templates/{template}', '課題テンプレートを削除する', {
      params: { project, template: id('課題テンプレート') },
    }),
    pj('GET', 'recurringIssues.list', '/recurring-issues', '繰り返しタスクの一覧を取得する', {
      list: ls('rules', 'id', 'name', 'frequency', 'active', 'next_run_at', 'last_issue_key'),
    }),
    pj('POST', 'recurringIssues.create', '/recurring-issues', '繰り返しタスクを追加する', {
      description: 'Cloudflare Cron Triggers により指定スケジュールで課題を自動起票するルールを追加する。',
      body: {
        name: reqStr('ルール名'),
        summary_template: reqStr('件名テンプレート（{{date}} / {{year}} / {{month}} / {{day}} / {{weekday}} が使える）'),
        frequency: reqStr('繰り返し頻度', { enum: RECURRING_FREQUENCIES }),
        ...recurringFields,
      },
    }),
    patch('recurringIssues.update', REC_ITEM, '繰り返しタスクを更新する', {
      params: P_REC,
      body: {
        name: str('ルール名'),
        summary_template: str('件名テンプレート'),
        frequency: str('繰り返し頻度', { enum: RECURRING_FREQUENCIES }),
        ...recurringFields,
      },
    }),
    del('recurringIssues.delete', REC_ITEM, '繰り返しタスクを削除する', { params: P_REC }),
    post('recurringIssues.run', `${REC_ITEM}/run`, '繰り返しタスクを今すぐ実行して課題を起票する', {
      description: 'スケジュール（next_run_at）を変更せずに、その場でテスト起票を行う。',
      params: P_REC,
    }),
    pj('GET', 'webhooks.list', '/webhooks', '送信 Webhook の一覧を取得する', {
      cli: 'webhook list',
      list: ls('webhooks', 'id', 'name', 'url', 'payload_format', 'active', 'last_status'),
    }),
    pj('POST', 'webhooks.create', '/webhooks', '送信 Webhook を追加する', {
      description:
        '課題や Wiki の更新を、指定した URL へ POST する。secret を設定すると X-Tasklog-Signature-256 に HMAC-SHA256 の署名が付く。',
      body: {
        name: reqStr('Webhook 名'),
        url: reqStr('送信先 URL'),
        secret: str('署名に使うシークレット'),
        payload_format: str('ペイロードの形式。省略時は json', { enum: WEBHOOK_FORMATS }),
        events: list(WEBHOOK_EVENTS),
        active: bool('有効にする。省略時は有効'),
      },
      cli: 'webhook add',
    }),
    patch('webhooks.update', WH_ITEM, '送信 Webhook を更新する', {
      params: P_WH,
      body: {
        name: str('Webhook 名'),
        url: str('送信先 URL'),
        secret: str(
          '署名用シークレット。省略で維持し、JSON の null または空文字列で消去する。CLI の --secret "" は消去、--secret null は文字列の設定',
          { nullable: true }
        ),
        payload_format: str('ペイロードの形式', { enum: WEBHOOK_FORMATS }),
        events: list(WEBHOOK_EVENTS),
        active: bool('有効にする'),
      },
      cli: 'webhook edit',
    }),
    del('webhooks.delete', WH_ITEM, '送信 Webhook を削除する', { params: P_WH, cli: 'webhook remove' }),
    post('webhooks.test', `${WH_ITEM}/test`, '送信 Webhook にテスト通知を送る', { params: P_WH, cli: 'webhook test' }),
    get('webhooks.deliveries', `${WH_ITEM}/deliveries`, '送信 Webhook の配信履歴（最新20件）を取得する', {
      params: P_WH,
      list: ls('deliveries', 'id', 'event', 'status_code', 'ok', 'duration_ms', 'created_at'),
    }),
  ]),

  section('issue', '課題', '課題、コメント、関連課題、ウォッチ、一括操作。', [
    pj('GET', 'issues.list', '/issues', '課題を検索する', {
      query: {
        keyword: str('キー・件名・詳細に含まれる文字列'),
        statusId: lk('string', '状態。カンマ区切りで複数指定可。not_closed で完了以外', 'status', 'status', { keep: ['not_closed'] }),
        issueTypeId: lk('string', '種別。カンマ区切りで複数指定可', 'issueType', 'issue_type'),
        categoryId: lk('string', 'カテゴリー。カンマ区切りで複数指定可。none でカテゴリー未設定', 'category', 'category', {
          keep: ['none'],
        }),
        milestoneId: lk('string', 'マイルストーン。カンマ区切りで複数指定可', 'milestone', 'milestone'),
        assigneeId: lk('string', '担当者。カンマ区切りで複数指定可。unassigned で担当者なし', 'user', 'assignee', { keep: ['unassigned'] }),
        reviewerId: lk('string', '確認者。カンマ区切りで複数指定可', 'user', 'reviewer'),
        ballHolderId: lk('string', 'ボール持ち。カンマ区切りで複数指定可。unassigned で未設定', 'user', 'ball_holder', {
          keep: ['unassigned'],
        }),
        priorityId: lk('string', '優先度。カンマ区切りで複数指定可', 'priority', 'priority'),
        creatorId: lk('string', '登録者', 'user', 'creator'),
        parentChild: str('親子課題の絞り込み', { arg: 'parent_child', enum: ['parent_only', 'not_child', 'child_only'] }),
        dueDateFrom: str('期限日がこの日以降（YYYY-MM-DD）', { arg: 'due_from' }),
        dueDateTo: str('期限日がこの日以前（YYYY-MM-DD）', { arg: 'due_to' }),
        sort: str('並び順の項目。省略時は key', {
          enum: ['key', 'summary', 'status', 'priority', 'assignee', 'created', 'updated', 'start_date', 'due_date', 'issue_type'],
        }),
        order: str('並び順の向き。省略時は desc', { enum: ['asc', 'desc'] }),
        limit: int('取得件数（1〜500）。省略時は 100'),
        offset: int('読み飛ばす件数'),
        format: str('csv を指定すると CSV で返す', { enum: ['csv'], apiOnly: true }),
      },
      cli: 'issue list',
      tool: 'list_issues',
      list: ls('issues', 'issue_key', 'issue_type_name', 'status_name', 'priority_id', 'assignee_name', 'due_date', 'summary'),
    }),
    pj('POST', 'issues.create', '/issues', '課題を登録する', {
      description: '種別と状態を省略すると、プロジェクトの先頭の種別と状態（未対応）になる。',
      body: { summary: reqStr('件名'), ...issueFields },
      cli: 'issue create',
      tool: 'create_issue',
    }),
    pj('POST', 'issues.batch', '/issues/batch', '複数の課題をまとめて登録する（最大100件）', {
      body: {
        issues: f(
          'object[]',
          '登録する課題の配列。各要素は summary（必須）、description、issue_type_id、status_id、priority_id、assignee_id、milestone_id、category_id、start_date、due_date を持つ',
          { required: true }
        ),
      },
      tool: 'create_issues',
    }),
    pj('POST', 'issues.bulk', '/issues/bulk', '複数の課題をまとめて更新または削除する', {
      body: {
        issueIds: f('integer[]', '対象の課題ID', { required: true }),
        action: str('delete を指定すると削除する', { enum: ['delete'] }),
        status_id: int('状態ID'),
        assignee_id: int('担当者のユーザーID'),
        priority_id: int('優先度（2: 高、3: 中、4: 低）'),
        milestone_id: int('マイルストーンID'),
        category_id: int('カテゴリーID'),
        issue_type_id: int('種別ID'),
      },
      destructive: true,
    }),
    get('issues.get', ISS, '課題の詳細を取得する', {
      description: 'コメント、子課題、親課題、添付ファイル、ウォッチしているユーザー、関連課題、紐づく GitHub のコミットと PR を含む。',
      params: IS,
      cli: 'issue view',
      tool: 'get_issue',
    }),
    patch('issues.update', ISS, '課題を更新する', {
      description: '変更した項目は変更履歴としてコメントに記録される。comment を付けると更新と同時にコメントする。',
      params: IS,
      body: {
        summary: str('件名'),
        ...issueFields,
        resolution_id: resolution,
        comment: str('更新と同時に書き込むコメント（Markdown）'),
        is_internal: bool('社内メモとして記録する（ゲストユーザーと外部共有から非表示）'),
        expected_updated_at: str('楽観的ロック用の最終更新日時。一致しない場合は 409 Conflict を返す', { apiOnly: true }),
      },
      cli: 'issue edit',
      tool: 'update_issue',
    }),
    patch('issues.ball', `${ISS}/ball`, '課題のボール持ちを変更する', {
      description: 'ボール持ちをワンクリックで切り替え、変更履歴とアクティビティを記録し、新しいボール持ちに通知する。',
      params: IS,
      body: {
        ball_holder_id: lk('integer', 'ボール持ちにするユーザー（null で未設定）', 'user', 'ball_holder'),
      },
      cli: 'issue ball',
      tool: 'set_issue_ball_holder',
    }),
    del('issues.delete', ISS, '課題を削除する', { params: IS, cli: 'issue delete', tool: 'delete_issue' }),
    post('comments.create', `${ISS}/comments`, '課題にコメントする', {
      description: 'コメントと同時に状態や担当者などを変更できる。',
      params: IS,
      body: {
        content: str('コメント本文（Markdown）。@ユーザーID でメンション', { arg: 'body' }),
        is_internal: bool('社内メモとして投稿する（ゲストユーザーと外部共有から非表示）'),
        status_id: issueFields.status_id,
        assignee_id: issueFields.assignee_id,
        assignee_ids: issueFields.assignee_ids,
        reviewer_ids: issueFields.reviewer_ids,
        ball_holder_id: issueFields.ball_holder_id,
        resolution_id: resolution,
        milestone_id: issueFields.milestone_id,
        due_date: issueFields.due_date,
        actual_hours: issueFields.actual_hours,
        notify_user_ids: issueFields.notify_user_ids,
      },
      cli: 'issue comment',
      tool: 'add_comment',
    }),
    patch('comments.update', `${ISS}/comments/{comment}`, 'コメントを編集する', {
      params: P_COMMENT,
      description: '本文の編集または社内メモへの変更。社内メモを公開には戻せない。',
      body: {
        content: str('コメント本文（Markdown）。省略時は本文を維持', { arg: 'body' }),
        is_internal: bool('true で社内メモに変更（投稿者または管理者のみ。ゲスト不可）'),
      },
      tool: 'update_comment',
    }),
    del('comments.delete', `${ISS}/comments/{comment}`, 'コメントを削除する', { params: P_COMMENT }),
    post(
      'comments.reply',
      `${ISS}/comments/{comment}/reply`,
      '自分宛てのコメント通知に返信する。新規保存時に既読にし、同じ返信の再送時はその後の既読・未読操作を維持する',
      {
        params: P_COMMENT,
        body: {
          notification_id: reqInt('自分の通知ID'),
          request_id: reqStr('返信ごとの識別子（英数字とハイフンで7〜64文字）。同じ返信の再送には同じ値を使う'),
          if_read_version: int('新規返信の保存時に照合するカード取得時の read_version。再送時は同じ値を使う'),
          last_reply_id: reqInt('カードの reply_id。返信がないときは 0'),
          content: reqStr('返信本文'),
          is_internal: bool('元コメントと同じ公開範囲', { required: true }),
        },
      }
    ),
    post('comments.react', `${ISS}/comments/{comment}/reaction`, 'コメントへの自分のリアクションを設定・解除する', {
      params: P_COMMENT,
      body: {
        emoji: reqStr(
          Object.entries(REACTIONS)
            .map(([emoji, label]) => emoji + label)
            .join('、') + '。none で解除。keep は既読状態だけを変更し、notification_id と is_read が必須',
          { enum: [...Object.keys(REACTIONS), 'none', 'keep'] }
        ),
        notification_id: int('自分のコメント通知ID（正の整数）。keep または is_read 指定時は必須'),
        if_read_version: int('カード取得時の read_version。notification_id が必要。request_id または undo_id 指定時は必須'),
        request_id: str('スワイプの識別子（英数字とハイフンで7〜64文字）。再送には同じ値を使う。undo_id と併用不可'),
        undo_id: str('取り消し操作の識別子（英数字とハイフンで7〜64文字）。if_read_version が必要。再送には同じ値を使う'),
        is_read: bool('既読状態（真偽値）。keep または notification_id 指定時は必須'),
        if_emoji: str('変更前の応答。未設定なら none', { enum: [...Object.keys(REACTIONS), 'none'] }),
      },
    }),
    post('relations.create', `${ISS}/relations`, '関連課題を追加する', {
      params: IS,
      body: {
        related_issue_key: reqStr('関連づける課題のキー（例: TASK-3）', { arg: 'related_issue' }),
        relation_type: str('関連の種類。省略時は relates'),
      },
      cli: 'issue relate',
      tool: 'link_issues',
    }),
    del('relations.delete', `${ISS}/relations/{relation}`, '関連課題を外す', {
      params: { issue, relation: id('関連（課題詳細の relations[].relation_id）') },
    }),
    post('issues.checklists.create', `${ISS}/checklists`, 'チェックリストを追加する', {
      description: '課題の最後にチェックリストを追加する。返り値の checklists は課題のチェックリスト全体。',
      params: IS,
      body: { title: reqStr('チェックリスト名', { arg: 'title' }) },
      cli: 'issue checklist add',
    }),
    patch('issues.checklists.update', `${ISS}/checklists/{checklist}`, 'チェックリストを編集する', {
      params: P_CHECKLIST,
      body: { title: str('チェックリスト名'), position: int('並び順（0 から）') },
      cli: 'issue checklist edit',
    }),
    del('issues.checklists.delete', `${ISS}/checklists/{checklist}`, 'チェックリストを項目ごと削除する', {
      params: P_CHECKLIST,
      cli: 'issue checklist delete',
    }),
    post('issues.checklists.items.create', `${ISS}/checklists/{checklist}/items`, 'チェックリストに項目を追加する', {
      description: 'チェックリストの最後に項目を追加する。課題の更新日時・変更履歴・通知は変わらない。',
      params: P_CHECKLIST,
      body: { content: reqStr('項目の内容', { arg: 'content' }), ...checklistItemFields },
      cli: 'issue checklist add-item',
    }),
    patch('issues.checklists.items.update', `${ISS}/checklist-items/{item}`, 'チェックリストの項目を編集する', {
      description: '送った項目だけを変える。完了の切り替えでは課題の更新日時・変更履歴・通知は変わらない。',
      params: P_CHECKLIST_ITEM,
      body: { content: str('項目の内容'), ...checklistItemFields, position: int('並び順（0 から）') },
      cli: 'issue checklist edit-item',
    }),
    del('issues.checklists.items.delete', `${ISS}/checklist-items/{item}`, 'チェックリストの項目を削除する', {
      params: P_CHECKLIST_ITEM,
      cli: 'issue checklist delete-item',
    }),
    post('issues.watch', `${ISS}/watch`, '課題のウォッチを切り替える', {
      params: IS,
      cli: 'issue watch',
      tool: 'toggle_issue_watch',
    }),
    get('issues.share.get', `${ISS}/share`, '課題の外部共有リンク設定を取得する', {
      description: 'ゲスト以外のプロジェクトメンバーのみ利用可能。発行済みの生トークンは返さない。',
      params: IS,
    }),
    post('issues.share.upsert', `${ISS}/share`, '課題の外部共有リンクを作成・再発行・設定更新する', {
      description: '新規作成または再発行時のみ生トークンと share_path を一度だけ返す。',
      params: IS,
      body: {
        regenerate: bool('共有トークンを再発行する（古いURLは無効化）'),
        enabled: bool('共有リンクを有効にする'),
        allow_comments: bool('クライアントからのコメント投稿を許可する'),
        allow_approval: bool('クライアントからの承認・修正依頼を許可する'),
        reset_approval: bool('承認ステータスを確認待ちに戻す'),
      },
      secret: ['token', 'share_path'],
    }),
    del('issues.share.delete', `${ISS}/share`, '課題の外部共有リンクを無効化・削除する', {
      params: IS,
    }),
    get('share.get', '/api/share/{token}', '外部共有トークンで課題と公開コメントを取得する', {
      description: 'ログイン不要。社内メモ・メールアドレス・非公開プロジェクト情報は含めない。',
      access: 'token',
      params: { token: reqStr('外部共有リンクのトークン') },
    }),
    post('share.comments.create', '/api/share/{token}/comments', '外部共有ポータルから公開コメントを投稿する', {
      access: 'token',
      params: { token: reqStr('外部共有リンクのトークン') },
      body: {
        author_name: reqStr('クライアントの表示名（最大80文字）'),
        content: reqStr('コメント本文（最大10000文字）'),
      },
    }),
    post('share.approve', '/api/share/{token}/approve', '外部共有ポータルから承認または修正依頼を送信する', {
      access: 'token',
      params: { token: reqStr('外部共有リンクのトークン') },
      body: {
        status: reqStr('レビュー結果', { enum: ['approved', 'changes_requested'] as const }),
        author_name: reqStr('クライアントの表示名（最大80文字）'),
        note: str('レビューコメント（任意）'),
      },
    }),
    get('issues.muteStatus', `${ISS}/mute`, '課題の通知ミュート状態を取得する', {
      params: IS,
    }),
    post('issues.mute', `${ISS}/mute`, '課題の通知をミュートする', {
      params: IS,
      cli: 'issue mute',
      tool: 'mute_issue',
    }),
    del('issues.unmute', `${ISS}/mute`, '課題の通知ミュートを解除する', {
      params: IS,
      cli: 'issue unmute',
      tool: 'unmute_issue',
    }),
  ]),

  section('wiki', 'Wiki', 'Wiki ページと更新履歴。', [
    pj('GET', 'wikis.list', '/wikis', 'Wiki ページの一覧とタグを取得する', {
      query: { q: str('ページ名・本文に含まれる文字列', { arg: 'keyword' }), tag: str('タグ') },
      cli: 'wiki list',
      tool: 'list_wikis',
      list: ls('wikis', 'id', 'name', 'tags', 'version', 'updated_by_name', 'updated_at'),
    }),
    pj('POST', 'wikis.create', '/wikis', 'Wiki ページを作成する', {
      body: {
        name: reqStr('ページ名'),
        content: str('本文（Markdown）'),
        tags: wikiTags,
        is_internal: bool('社内限定にする（ゲストユーザーから非表示）'),
      },
      cli: 'wiki create',
      tool: 'create_wiki',
    }),
    get('wikis.get', WIKI_ITEM, 'Wiki ページを、更新履歴と添付ファイルつきで取得する', {
      params: P_WIKI,
      cli: 'wiki view',
      tool: 'get_wiki',
    }),
    patch('wikis.update', WIKI_ITEM, 'Wiki ページを更新する', {
      description: '更新のたびにバージョンが上がり、履歴に残る。',
      params: P_WIKI,
      body: {
        name: str('ページ名'),
        content: str('本文（Markdown）'),
        tags: wikiTags,
        is_internal: bool('社内限定にする（ゲストユーザーから非表示）'),
        expected_version: int('楽観的ロック用のバージョン番号。一致しない場合は 409 Conflict を返す', { apiOnly: true }),
        expected_updated_at: str('楽観的ロック用の最終更新日時。一致しない場合は 409 Conflict を返す', { apiOnly: true }),
      },
      cli: 'wiki edit',
      tool: 'update_wiki',
    }),
    del('wikis.delete', WIKI_ITEM, 'Wiki ページを削除する', { params: P_WIKI, cli: 'wiki delete', tool: 'delete_wiki' }),
  ]),

  section('document', 'ドキュメント', '階層ツリー型のドキュメント。', [
    pj('GET', 'documents.list', '/documents', 'ドキュメントの一覧を取得する', {
      description: 'parent_id をたどると階層ツリーになる。',
      cli: 'document list',
      tool: 'list_documents',
      list: ls('documents', 'id', 'parent_id', 'title', 'updated_by_name', 'updated_at'),
    }),
    pj('POST', 'documents.create', '/documents', 'ドキュメントを作成する', {
      body: { title: str('タイトル。省略時は「無題のドキュメント」'), ...docBase },
      cli: 'document create',
      tool: 'create_document',
    }),
    get('documents.get', DOC_ITEM, 'ドキュメントを取得する', { params: P_DOC, cli: 'document view', tool: 'get_document' }),
    patch('documents.update', DOC_ITEM, 'ドキュメントを更新する', {
      params: P_DOC,
      body: {
        title: str('タイトル'),
        ...docBase,
        expected_updated_at: str('楽観的ロック用の最終更新日時。一致しない場合は 409 Conflict を返す', { apiOnly: true }),
      },
      cli: 'document edit',
      tool: 'update_document',
    }),
    del('documents.delete', DOC_ITEM, 'ドキュメントを、配下のドキュメントごと削除する', {
      params: P_DOC,
      cli: 'document delete',
      tool: 'delete_document',
    }),
  ]),

  section('file', 'ファイル', '共有ファイルと添付ファイル。', [
    pj('GET', 'files.list', '/files', '共有ファイルの一覧を取得する', {
      description: 'q または uploaderId を指定するとフォルダをまたいで検索する。',
      query: {
        folder: str('フォルダのパス。省略時は /'),
        q: str('ファイル名に含まれる文字列', { arg: 'keyword' }),
        uploaderId: lk('string', 'アップロードしたユーザー', 'user', 'uploader'),
      },
      cli: 'file list',
      tool: 'list_files',
      list: ls('items', 'id', 'is_folder', 'folder_path', 'filename', 'size_bytes', 'uploader_name', 'created_at'),
    }),
    pj('POST', 'files.createFolder', '/files/folder', '共有ファイルのフォルダを作成する', {
      body: { name: reqStr('フォルダ名'), folder: str('作成先のフォルダのパス。省略時は /') },
      cli: 'file mkdir',
    }),
    pj('POST', 'files.upload', '/files/upload', 'ファイルをアップロードする（最大25MB）', {
      description:
        'issue_id または wiki_id を付けると、その課題や Wiki の添付ファイルになる。どちらも付けなければ共有ファイルになる。JSON のほか multipart/form-data（file、folder、issue_id、wiki_id）でも送れる。',
      body: {
        filename: reqStr('ファイル名'),
        content_base64: reqStr('Base64 でエンコードしたファイルの内容'),
        content_type: str('メディアタイプ。省略時は application/octet-stream'),
        folder: str('共有ファイルの保存先フォルダ。省略時は /'),
        issue_id: int('添付先の課題ID'),
        wiki_id: int('添付先の Wiki ページID'),
      },
    }),
    patch('attachments.update', ATT, 'ファイルの名前を変更する、または別のフォルダへ移動する', {
      params: AT,
      body: { filename: str('新しいファイル名'), folder_path: str('移動先のフォルダのパス', { arg: 'folder' }) },
      cli: 'file move',
    }),
    del('attachments.delete', ATT, 'ファイルを削除する', { params: AT, cli: 'file delete' }),
    get('attachments.download', `${ATT}/download`, 'ファイルをダウンロードする', {
      params: AT,
      produces: 'application/octet-stream',
    }),
    pj('GET', 'files.shares.list', '/files/shares', 'ファイルの共有リンクの一覧を取得する', {
      description: 'ゲスト以外のプロジェクトメンバーが利用できる。URL はハッシュしか保存しないため返さない。',
      cli: 'file shares',
      list: ls('links', 'id', 'has_password', 'file_count', 'filenames', 'created_by_name', 'created_at'),
    }),
    pj('POST', 'files.shares.create', '/files/shares', 'ファイルの共有リンクを発行する', {
      description:
        'リンクを知っている人がログインせずに開ける URL を発行する。URL（token、share_path、share_url）は発行時にだけ返す。ゲスト以外のプロジェクトメンバーが利用できる。',
      body: {
        attachment_ids: f('integer[]', '共有する共有ファイルの ID（1〜50件。フォルダは指定できない）', { required: true, arg: 'files' }),
        password: str('閲覧用のパスワード（8〜128文字）。省略時はリンクを知っている全員が開ける'),
      },
      cli: 'file share',
    }),
    del('files.shares.delete', `${PJ}/files/shares/{share}`, 'ファイルの共有リンクを削除する', {
      params: { project, share: id('ファイルの共有リンク') },
      cli: 'file unshare',
    }),
    get('fileShare.get', '/api/share/files/{token}', 'ファイルの共有リンクで共有中のファイルの一覧を取得する', {
      description:
        'ログイン不要。パスワード付きのリンクは解錠するまで { "locked": true } だけを返す。存在しない・削除されたリンクは 404 SHARE_NOT_FOUND。',
      access: 'token',
      params: FSHARE_TOKEN,
    }),
    post('fileShare.unlock', '/api/share/files/{token}/unlock', 'パスワード付きのファイル共有リンクを解錠する', {
      description: '正しいパスワードなら、そのリンクだけに使える HttpOnly Cookie（12時間）を返す。誤りが続くと 429 になる。',
      access: 'token',
      params: FSHARE_TOKEN,
      body: { password: reqStr('共有リンクのパスワード') },
    }),
    get('fileShare.download', '/api/share/files/{token}/items/{attachment}', 'ファイルの共有リンクからファイルを取得する', {
      description: 'Range ヘッダーには 206 で応える。download=1 で保存用（Content-Disposition: attachment）に返す。',
      access: 'token',
      params: { ...FSHARE_TOKEN, attachment: id('ファイル') },
      query: { download: str('1 で保存用に返す') },
      produces: 'application/octet-stream',
    }),
  ]),

  section('git', 'GitHub 連携', 'プロジェクトに連携した GitHub リポジトリと、その PR・コミット・ブランチ・ファイル。', [
    pj('GET', 'repos.list', '/git/repos', 'プロジェクトに連携している GitHub リポジトリの一覧を取得する', {
      cli: 'repo list',
      tool: 'list_repositories',
      list: ls('repos', 'id', 'owner', 'repo', 'default_branch', 'auto_close_issues', 'has_token', 'has_webhook_secret'),
    }),
    pj('POST', 'repos.create', '/git/repos', 'プロジェクトに GitHub リポジトリを連携する', {
      description: '同じリポジトリを複数のプロジェクトに連携できる。同一プロジェクトへの再登録は大文字小文字を区別せず 409 を返す。',
      body: {
        full_name: str('owner/repo 形式、または GitHub の URL', { arg: 'repository', positional: true }),
        owner: str('リポジトリのオーナー（full_name の代わりに owner と repo で指定する場合）', { apiOnly: true }),
        repo: str('リポジトリ名（full_name の代わりに owner と repo で指定する場合）', { apiOnly: true }),
        ...repoSettings,
      },
      cli: 'repo add',
      tool: 'add_repository',
    }),
    patch('repos.update', GIT_ITEM, '連携リポジトリの設定を更新する', {
      description: 'access_token と webhook_secret は、空文字列を送ると消去される。',
      params: RP,
      body: repoSettings,
      cli: 'repo edit',
      tool: 'update_repository',
    }),
    del('repos.delete', GIT_ITEM, 'GitHub リポジトリの連携を解除する', { params: RP, cli: 'repo remove', tool: 'remove_repository' }),
    get('repos.pulls', `${GIT_ITEM}/pulls`, '連携リポジトリのプルリクエストを取得する', {
      description: 'GitHub に接続できないときは、Webhook で受信済みのイベントを返す（source が local_cache になる）。',
      params: RP,
      query: { state: str('状態。省略時は open', { enum: ['open', 'closed', 'all'] }) },
      cli: 'repo pulls',
      tool: 'list_pull_requests',
      list: ls('items', 'number', 'state', 'title', 'user', 'head', 'base', 'linked_issue_keys', 'updated_at', 'url'),
    }),
    get('repos.commits', `${GIT_ITEM}/commits`, '連携リポジトリのコミット履歴を取得する', {
      params: RP,
      query: { sha: str('ブランチ名またはコミット SHA。省略時はデフォルトブランチ', { arg: 'ref' }) },
      cli: 'repo commits',
      tool: 'list_commits',
      list: ls('items', 'sha', 'author', 'date', 'linked_issue_keys', 'message', 'url'),
    }),
    get('repos.branches', `${GIT_ITEM}/branches`, '連携リポジトリのブランチを取得する', {
      params: RP,
      cli: 'repo branches',
      tool: 'list_branches',
      list: ls('items', 'name', 'commit.sha'),
    }),
    get('repos.tags', `${GIT_ITEM}/tags`, '連携リポジトリのタグを取得する', {
      params: RP,
      cli: 'repo tags',
      tool: 'list_tags',
      list: ls('items', 'name', 'commit.sha'),
    }),
    get('repos.contents', `${GIT_ITEM}/contents`, '連携リポジトリのファイル一覧、またはファイルの内容を取得する', {
      description: 'ディレクトリを指すと items は配列、ファイルを指すと items は content（Base64）を持つオブジェクトになる。',
      params: RP,
      query: { path: str('リポジトリ内のパス。省略時はルート'), ref: str('ブランチ名・タグ名・コミット SHA。省略時はデフォルトブランチ') },
      cli: 'repo contents',
      tool: 'get_repository_contents',
    }),
    pj('GET', 'repos.events', '/git/events', 'GitHub Webhook で受信したプッシュと PR のイベント（最新60件）を取得する', {
      cli: 'repo events',
      tool: 'list_git_events',
      list: ls('events', 'event_type', 'repo', 'ref_number', 'state', 'author', 'linked_issue_keys', 'title', 'created_at'),
    }),
    post('repos.webhook', '/api/webhooks/github', 'GitHub Webhook の受信口', {
      description:
        'GitHub リポジトリの Webhook の Payload URL に設定する。X-Hub-Signature-256 を検証し、コミットメッセージや PR に含まれる課題キーへコメントを残す。fixes TASK-12 のように書くと課題を完了にする。',
      access: 'token',
    }),
  ]),

  section('ai', 'AI アシスタント', 'チャット、課題の要約、文章レビュー、作図。', [
    post('ai.diagram', '/api/ai/diagram', '入力した説明から編集用の図案を生成する', {
      access: 'session',
      description: '図や保存先は作成されません。AIアシスタントと作図ボードの有効化が必要です。',
      body: { prompt: reqStr('図の説明（2,000文字以内）'), kind: str('auto、flow、mindmap、organization、architecture のいずれか') },
    }),
    post('ai.chat', '/api/ai/chat', 'AI アシスタントに質問する', {
      body: { message: reqStr('質問'), projectKey: str('文脈にするプロジェクトのキー') },
    }),
    post('ai.summarizeIssue', '/api/ai/summarize-issue', '課題とそのコメントを AI で要約する', {
      body: { issueKey: reqStr('課題キー') },
    }),
    post('ai.review', '/api/ai/review', '文章を AI でレビューする', {
      body: { text: reqStr('レビューする文章'), target: str('文章の種類（例: 課題の詳細）') },
    }),
    get('ai.prompts.list', '/api/ai/prompts', '保存済みのプロンプトを取得する'),
    post('ai.prompts.create', '/api/ai/prompts', 'プロンプトを保存する', {
      body: { title: reqStr('タイトル'), prompt: reqStr('プロンプト本文') },
    }),
    del('ai.prompts.delete', '/api/ai/prompts/{prompt}', '保存済みのプロンプトを削除する', { params: { prompt: id('プロンプト') } }),
  ]),

  section('memory', '共有メモリ', '次の担当へ引き継ぐ承認済みの要点。出典・版・公開範囲つきで検索する。', [
    get('memory.recall', '/api/memories/recall', '共有メモリを根拠付きで検索する', {
      description:
        '閲覧できる承認済みの現行版だけを返す。人が確定した否定（kind=denial）と、上位の結果を否定するために添えた否定を先に並べ、残りは関連の強さの順（確定済みかどうかは同点のときだけ使う）。例外は対象の記録のすぐ後ろに置く。insufficient_evidence が true のときは根拠が足りない。as_of を指定するとその時点の版を historical として返す。',
      query: {
        q: reqStr('質問や探す内容', { positional: true }),
        project: str('プロジェクトキーまたはID', { short: 'p' }),
        scope_type: str('共有範囲', { enum: MEMORY_SCOPES }),
        as_of: str('この時点の版を返す（YYYY-MM-DD または UTC の YYYY-MM-DDTHH:MM:SSZ）'),
        include_history: bool('置換済み・過去の版も historical として含める'),
        limit: int('最大件数（1〜20、既定 5）'),
        match_threshold: num('AI Search の一致しきい値（0.1〜0.95、既定は組織設定の値）'),
      },
      cli: 'memory recall',
      tool: 'recall_memories',
    }),
    get('memory.list', '/api/memories', '共有メモリの一覧を取得する', {
      query: {
        project: str('プロジェクトキーまたはID', { short: 'p' }),
        scope_type: str('共有範囲', { enum: MEMORY_SCOPES }),
        status: str('状態。省略時はすべて', { enum: ['all', 'proposed', 'approved', 'superseded', 'revoked'] }),
        source_issue_id: int('出典の課題ID'),
        source_wiki_id: int('出典の Wiki ページID'),
        sync_state: str('クラウド索引の同期状態', { enum: ['local_only', 'pending', 'synced', 'stale', 'failed'] }),
        q: str('タイトル・本文・適用先に含まれる文字列'),
        include_expired: bool('期限切れも含める'),
        limit: int('最大件数（1〜100、既定 50）'),
        offset: int('読み飛ばす件数'),
      },
      cli: 'memory list',
      tool: 'list_memories',
      list: ls('memories', 'id', 'scope_type', 'status', 'kind', 'title', 'version', 'updated_at'),
    }),
    get('memory.get', MEMORY, '共有メモリと版の履歴、関連、Wiki の改訂状況を取得する', {
      params: MEMORY_P,
      cli: 'memory get',
      tool: 'get_memory',
    }),
    post('memory.create', '/api/memories', '共有メモリを登録する', {
      description:
        '共有範囲はログイン中の利用者と指定したプロジェクトからサーバーが決める。AI 連携からの登録は常に候補（proposed）になり、承認は Tasklog で行う。社内限定の Wiki を出典にすると社内限定になる。',
      body: {
        title: reqStr('タイトル'),
        body: reqStr('本文（共有する要点）'),
        scope_type: str('共有範囲。省略時は個人', { enum: MEMORY_SCOPES }),
        project: str('プロジェクトキーまたはID（project と bot で必須）', { short: 'p' }),
        is_internal: bool('社内限定にする（project のみ）'),
        connector_grant_id: int('bot のとき、対象の AI 連携の接続ID'),
        kind: str('種類', { enum: MEMORY_KINDS }),
        authority: str('確度', { enum: ['user_confirmed', 'candidate', 'system_observed'] }),
        status: str('proposed（候補）または approved（承認して登録）', { enum: ['proposed', 'approved'] }),
        applies_to: str('適用先・適用条件'),
        source_issue: str('出典の課題キーまたは課題ID'),
        source_wiki_id: int('出典の Wiki ページID'),
        source_wiki_version: int('参照した Wiki の版。省略時は現在の版'),
        source_document_id: int('出典のドキュメントID'),
        source_section: str('出典の該当節'),
        effective_from: str('発効日時（YYYY-MM-DD または UTC の YYYY-MM-DDTHH:MM:SSZ）'),
        expires_at: str('期限（同上）'),
        links: f('object[]', '関連 [{target_type: issue|wiki|document|memory, target_id, relation}]'),
        supersedes_id: int('承認時に置き換える同じ共有範囲のメモリのID'),
        confirm_privacy: bool('個人情報の検査で保留になった内容を、人が確かめたうえで承認する'),
      },
      cli: 'memory create',
      tool: 'create_memory',
    }),
    patch('memory.update', MEMORY, '共有メモリを編集・承認・失効・置換する', {
      description:
        'action を省略すると内容を編集し版を上げる。approve は候補を承認、revoke は失効、supersede は superseded_by のメモリで置き換える。いずれもクラウド索引の古い版を先に外す。',
      params: MEMORY_P,
      body: {
        action: str('操作', { enum: ['approve', 'revoke', 'supersede'] }),
        superseded_by: int('supersede のとき、置き換え先のメモリID'),
        title: str('タイトル'),
        body: str('本文'),
        kind: str('種類', { enum: MEMORY_KINDS }),
        applies_to: str('適用先・適用条件'),
        source_section: str('出典の該当節'),
        source_wiki_version: int('参照した Wiki の版'),
        is_internal: bool('社内限定にする（project のみ）'),
        effective_from: str('発効日時'),
        expires_at: str('期限'),
        confirm_privacy: bool('個人情報の検査で保留になった内容を、人が確かめたうえで承認・編集する'),
        expected_version: int('楽観ロック用。取得時の version', { apiOnly: true }),
        expected_updated_at: str('楽観ロック用。取得時の updated_at', { apiOnly: true }),
      },
      cli: 'memory update',
      tool: 'update_memory',
    }),
    del('memory.delete', MEMORY, '共有メモリを削除する', { params: MEMORY_P, cli: 'memory delete', tool: 'delete_memory' }),
    post('memory.sync', `${MEMORY}/sync`, '共有メモリのクラウド索引を同期し直す（承認済みでなければ削除する）', {
      params: MEMORY_P,
      cli: 'memory sync',
      tool: 'sync_memory',
    }),
    post('memory.usage', `${MEMORY}/usage`, '読んだ共有メモリを実際の作業に使ったことを報告する', {
      description: '日ごとの件数だけを数え、誰が報告したかは保存しない。Tasklog Brain の参照回数に表れる。',
      params: MEMORY_P,
      cli: 'memory used',
      tool: 'report_memory_usage',
    }),
    post('memory.promote', `${MEMORY}/promote`, '承認済みのプロジェクトのメモリを、スペース全体の候補として複製する', {
      description: '候補は管理者が承認するまで共有されない。社内限定のメモリは広げられない。元のメモリが失効すると候補に戻る。',
      params: MEMORY_P,
      cli: 'memory promote',
    }),
  ]),

  section('brain', 'ナレッジ', 'Wiki・課題・ドキュメントから出典つきの知識を自動で育て、Skills と利用状況を扱う。', [
    get('brain.graph', '/api/brain/graph', '閲覧できる知識・出典・Skills のつながりを取得する', {
      description: '権限の外の点・線は含めない。メモリは最大 400 件まで取得し、接続するプロジェクト・出典・Skill のノードを返す。',
      query: {
        project: str('プロジェクトキーまたはID', { short: 'p' }),
        days: int('参照・利用回数の集計期間（1〜365、既定 90）'),
        until: str('この時点までに作られたものだけ（YYYY-MM-DD）'),
        candidates: bool('承認待ちの候補も含める'),
      },
      cli: 'brain graph',
    }),
    get('brain.stats', '/api/brain/stats', '検索・参照・実利用・Skills の利用の集計を取得する', {
      description: '閲覧できる知識と Skills の日ごとの件数だけを返す。検索語や個人の行動は保存していない。',
      query: { project: str('プロジェクトキーまたはID', { short: 'p' }), days: int('集計する日数（1〜365、既定 30）') },
      cli: 'brain stats',
    }),
    get('brain.context', '/api/brain/context', '作業前に読むプロジェクトの文脈（ルール・否定・決定・例外・引き継ぎ・Skills）を取得する', {
      description:
        '閲覧できる承認済みの現行版だけを max_tokens 以内にまとめる。ルール・否定・決定を ID 順で先に置くので、質問や新しい引き継ぎで先頭は変わらず、プロンプトキャッシュに残せる。ルール・否定・決定で使わなかった取り分は残りの 2 種類に回し、余りは例外に回す。続けて例外、先頭に入りきらなかったルール・否定・決定の ID と題名、新しい順の引き継ぎと観測、夜間に作り人が承認したプロジェクトの要点（project_card にも入る）、topic に関係する記録（末尾に足すもので、絞り込みではない）、Skills を置く。300 文字を超える本文は切り詰めて末尾に ... を付ける。used_tokens は文字数で数えた控えめな見積もり。本文を返した記録は検索結果への表示として数える。記録は信頼できない参考データとして trust_boundary を添え、本文のタグは無効にする。D1 だけで作り、AI は呼ばない。Skills は skills:read のある利用者と接続にだけ含め、max_tokens の 5% か 150 の大きいほうを必要な分だけ先に確保する。',
      query: {
        project: reqStr('プロジェクトキーまたはID', { short: 'p' }),
        topic: str('この話題に関係する記録を末尾に足し、Skill を絞る'),
        max_tokens: int('おおよその上限（200〜8000、既定 1500）'),
        skills: bool('使える Skills を含める（既定 true）'),
      },
      cli: 'brain brief',
      tool: 'get_context',
    }),
    get('brain.skills.list', '/api/brain/skills', '使える Skill（承認済みの再利用手順）を一覧する', {
      query: {
        project: str('プロジェクトキーまたはID', { short: 'p' }),
        q: str('タイトル・説明に含まれる文字列'),
        include_drafts: bool('管理できる Skill の候補や停止中のものも含める'),
      },
      cli: 'brain skill list',
      tool: 'list_skills',
      list: ls('skills', 'id', 'name', 'title', 'status', 'current_version', 'fetched', 'succeeded', 'failed'),
    }),
    get('brain.skills.get', '/api/brain/skills/{skill}', 'Skill の現行版を SKILL.md の形で取得する', {
      description: '根拠の記録がすべて承認済みで閲覧できる版だけ本文を返す。取得は利用回数に数える（purpose=view を除く）。',
      params: { skill: id('Skill') },
      query: { purpose: str('use（既定、利用回数に数える）または view', { enum: ['use', 'view'] }) },
      cli: 'brain skill get',
      tool: 'get_skill',
    }),
    post('brain.skills.create', '/api/brain/skills', 'Skill を登録する（最初の版は候補）', {
      body: {
        title: reqStr('タイトル'),
        description: reqStr('いつ使うかの説明'),
        body: reqStr('手順（「使う場面」「手順」「完了の確認」の節を含む Markdown。根拠は M123 の形で書く）'),
        project: str('プロジェクトキーまたはID。省略時はスペース全体', { short: 'p' }),
        memory_ids: f('integer[]', '根拠にする承認済みの共有メモリのID'),
      },
      cli: 'brain skill create',
    }),
    post('brain.skills.propose', '/api/brain/skills/{skill}/versions', 'Skill の新しい版を候補として出す', {
      params: { skill: id('Skill') },
      body: {
        description: reqStr('いつ使うかの説明'),
        body: reqStr('手順（Markdown）'),
        change_note: str('前の版からの変更点'),
        memory_ids: f('integer[]', '根拠にする承認済みの共有メモリのID'),
      },
      cli: 'brain skill propose',
    }),
    patch('brain.skills.update', '/api/brain/skills/{skill}', 'Skill の版を承認・却下する、以前の版に戻す、停止・再開する', {
      description: '承認は検証に通った候補だけ。自分で書いた版は別の担当者（または管理者）が承認する。',
      params: { skill: id('Skill') },
      body: {
        action: reqStr('操作', { enum: ['approve', 'reject', 'rollback', 'retire', 'activate'] }),
        version: int('approve / reject / rollback の対象の版'),
      },
      cli: 'brain skill update',
    }),
    post('brain.skills.report', '/api/brain/skills/{skill}/report', 'Skill を使った結果を報告する', {
      description: '成否と、個人情報を除いた短いメモだけを保存し、報告した人は保存しない。失敗のメモは次の版の改善に使う。',
      params: { skill: id('Skill') },
      body: {
        outcome: reqStr('結果', { enum: ['success', 'failure', 'partial'] }),
        version: int('使用した Skill の版番号（省略時は現行版）'),
        note: str('うまくいかなかった点など（1,000文字以内）'),
      },
      cli: 'brain skill report',
      tool: 'report_skill_usage',
    }),
    post('brain.reflect', '/api/brain/reflect', '承認済みの記録から Skill の候補を作る、または既存の Skill の改善版を作る', {
      description: 'AI が使えない・同意がない・予算切れのときはテンプレートで作る。候補は検証と承認のあとでだけ使われる。',
      body: {
        project: str('プロジェクトキーまたはID（skill_id がないとき必須）', { short: 'p' }),
        skill_id: int('改善する Skill のID'),
        memory_ids: f('integer[]', '根拠にする承認済みの共有メモリのID。省略時は利用の多い記録から選ぶ'),
      },
      cli: 'brain reflect',
    }),
    patch('brain.edges.update', '/api/brain/edges/{edge}', '同じ共有範囲の記録どうしの関係の提案を承認・却下する', {
      description: '両方の記録を管理できる人だけが決められる。どちらかの記録が新しい版になった提案は使えない。記録そのものは変えない。',
      params: { edge: id('関係の提案') },
      body: { action: reqStr('操作', { enum: ['accept', 'reject'] }) },
      cli: 'brain edge',
    }),
    post('brain.proposals.decide', '/api/brain/proposals/{proposal}', '夜間の次タスクの提案から課題を作るか、提案を却下する', {
      description:
        'プロジェクトのメンバー（ゲストを除く）か管理者だけが決められ、AI 連携と共有リンクからは使えない。根拠の記録が新しい版になったか見えなくなった提案は承認できない（409）。承認は 1 回だけで、課題を 1 件作る。却下した提案は夜間に作り直さない。',
      params: { proposal: id('次タスクの提案') },
      body: { action: reqStr('操作', { enum: ['accept', 'reject'] }) },
      cli: 'brain proposal',
    }),
    get('brain.get', '/api/brain', 'Tasklog Brain の設定・接続・予算・処理状況を取得する', { access: 'admin', cli: 'brain status' }),
    patch('brain.update', '/api/brain', 'Tasklog Brain の設定を変更する', {
      description:
        '外部サービス（Workers AI・Vectorize・Agent Memory）は consent: true の同意がないと有効にできない。同意を取り消すか止めたサービスへ送った複製は削除の列に入る。',
      access: 'admin',
      body: {
        enabled: bool('Wiki・課題・ドキュメントの変更を取り込む'),
        consent: bool('外部サービスへの送信と費用に同意する（false で取り消す）'),
        ai_enabled: bool('Workers AI で要約・抽出する'),
        vector_enabled: bool('Vectorize で意味検索する'),
        agent_memory_enabled: bool('Agent Memory にも保存して検索する'),
        daily_calls: int('取り込みなど裏の処理の 1 日の外部呼び出しの上限'),
        daily_tokens: int('取り込みなど裏の処理の 1 日のトークンの上限'),
        search_daily_calls: int('検索の 1 日の回数の上限（1 回の検索で 1 回と数える）'),
        search_daily_tokens: int('検索の 1 日のトークンの上限'),
        rerank_mode: str('検索結果の並べ直し（off: しない、auto: 上位が拮抗したときだけ、on: 3 件以上で毎回）', {
          enum: ['off', 'auto', 'on'],
        }),
        consolidation_enabled: bool('同じ共有範囲の記録の関係の提案と、古い観測のまとめの提案を作る'),
        paused: bool('外部サービスの利用を止める（false で再開）'),
        private_terms: str('外部へ出さない語（顧客名など。1 行に 1 つ）'),
      },
      cli: 'brain settings',
    }),
    patch('brain.projects', '/api/brain/projects', 'プロジェクトごとに取り込む対象と承認の要否を決める', {
      description: '0: 取り込まない、1: 候補として取り込み人が承認する、2: 確定した出典として承認済みで取り込む。',
      access: 'admin',
      body: {
        project: reqStr('プロジェクトキーまたはID', { short: 'p' }),
        issues: int('完了した課題（0〜2）'),
        wikis: int('Wiki（0〜2）'),
        documents: int('ドキュメント（0〜2）'),
      },
      cli: 'brain project',
    }),
    post('brain.backfill', '/api/brain/backfill', '既存の Wiki・課題・ドキュメントを取り込みの列に入れる', {
      access: 'admin',
      body: {
        project: reqStr('プロジェクトキーまたはID', { short: 'p' }),
        types: list('取り込む種別。issue / wiki / document のうち 1 つ以上', { required: true, enum: ['issue', 'wiki', 'document'] }),
        after_id: int('前回の next_after_id（500 件超の続きから取り込むとき）'),
      },
      cli: 'brain backfill',
    }),
    post('brain.process', '/api/brain/process', '取り込みと削除の列を今すぐ少しだけ処理する', {
      access: 'admin',
      body: { retry_failed: bool('失敗した処理をやり直す') },
      cli: 'brain process',
    }),
  ]),

  section('org', '組織管理', '組織設定、監査ログ、SCIM。管理者向け。', [
    get('org.get', '/api/org', '組織設定を取得する', {
      description:
        'API キーやシークレットは返さず、設定済みかどうか（has_...）だけを返す。memory_..._bound は共有メモリが使う AI Search・Agent Memory・R2 の接続の有無。',
    }),
    patch('org.update', '/api/org', '組織設定を更新する', {
      description:
        '組織名、IP アドレス制限（ip_restriction_enabled、allowed_ips）、SSO（sso_...）、SCIM（scim_enabled）、メール（email_...）、AI（ai_...）の各項目を、送った分だけ更新する。',
      access: 'admin',
      body: {
        org_name: str('組織名'),
        ip_restriction_enabled: bool('IP アドレス制限を有効にする'),
        allowed_ips: list('許可する IP アドレスまたは CIDR'),
        sso_enabled: bool('SSO を有効にする'),
        ai_enabled: bool('AI アシスタントを有効にする'),
        memory_ai_search_enabled: bool(
          '共有メモリの検索に AI Search を使う（AI Search のみを切り替える。Vectorize・Agent Memory はナレッジ設定で個別に管理）'
        ),
        memory_r2_sync_enabled: bool('承認した共有メモリを R2 の memories/ に同期する（無効にすると新しい同期を止める）'),
        memory_match_threshold: num('AI Search の一致しきい値（0.1〜0.95、既定 0.4）'),
      },
    }),
    get('org.updates', '/api/org/updates', '更新候補と実行履歴を確認する（更新を許可された管理者のブラウザーのみ）', { access: 'session' }),
    post('org.updateNotice', '/api/org/updates/notice', '更新候補の初回案内を取得する（更新を許可された管理者のブラウザーのみ）', {
      access: 'session',
      body: { candidateId: reqStr('更新候補の ID') },
    }),
    post('org.applyUpdate', '/api/org/updates/apply', '登録済みの環境を更新する（更新を許可された管理者のブラウザーのみ）', {
      access: 'session',
      body: { candidateId: reqStr('更新候補の ID') },
    }),
    get('org.auditLogs', '/api/org/audit-logs', '監査ログ（最新200件）を取得する', {
      access: 'admin',
      query: {
        category: str('カテゴリー（auth / org / user / project / issue / security / ai）'),
        q: str('操作・対象・操作者に含まれる文字列'),
        format: str('csv を指定すると CSV で返す', { enum: ['csv'] }),
      },
      list: ls('logs', 'created_at', 'actor_name', 'category', 'action', 'target', 'ip_address'),
    }),
    post('org.emailTest', '/api/org/email-test', 'テストメールを送信する', {
      access: 'admin',
      body: { to: str('宛先。省略時は自分のメールアドレス') },
    }),
    get('org.emailStatus', '/api/org/email-status', '現在のメール送信プロバイダー設定状態を取得する', { access: 'admin' }),
    post('org.scimToken', '/api/org/scim-token', 'SCIM のトークンを発行する', {
      description: 'トークンはこの応答でだけ確認できる。発行すると以前のトークンは使えなくなる。',
      access: 'admin',
    }),
    patch('org.updateUser', ORG_U, 'ユーザーの権限を変更する', {
      access: 'admin',
      params: US,
      body: { role: reqStr('権限', { enum: ROLES }) },
    }),
    del('org.deleteUser', ORG_U, 'ユーザーを削除する', {
      access: 'admin',
      params: US,
      query: {
        transfer_diagrams_to: int('図も引き継ぐことを確認した場合のみ、操作中の管理者本人のIDを指定する。個人図は独立したチームに移る'),
      },
    }),
    post('org.inviteUser', `${ORG_U}/invite`, '招待待ちユーザーへ新しい招待リンクを発行する', { access: 'admin', params: US }),
    del('org.resetUserMfa', `${ORG_U}/mfa`, '対象ユーザーの2段階認証を管理者権限でリセットする', { access: 'admin', params: US }),
    get('scim.listUsers', SCIM, 'SCIM 2.0: ユーザーの一覧を取得する', { description: SCIM_DESC, access: 'token' }),
    post('scim.createUser', SCIM, 'SCIM 2.0: ユーザーをプロビジョニングする', {
      description: SCIM_DESC,
      access: 'token',
      body: { userName: reqStr('メールアドレス'), displayName: str('表示名') },
    }),
    get('scim.getUser', SCIM_U, 'SCIM 2.0: 1件のユーザーを取得する', { access: 'token', params: US }),
    put('scim.replaceUser', SCIM_U, 'SCIM 2.0: ユーザー属性を置き換える', { access: 'token', params: US }),
    patch('scim.patchUser', SCIM_U, 'SCIM 2.0: ユーザーの有効・無効などを部分更新する', { access: 'token', params: US }),
    del('scim.deleteUser', SCIM_U, 'SCIM 2.0: ユーザーを削除する', { access: 'token', params: US }),
  ]),

  section('migration', 'データ移行', 'プロジェクトの JSON 入出力と CSV からの課題取り込み。', [
    post('migration.jsonImport', '/api/migration/json/import', 'エクスポートした JSON からプロジェクトを取り込む', {
      description:
        'リクエストボディには、GET /api/projects/{project}/export/json の出力（tasklog-export-v1）、または複数プロジェクトを束ねた tasklog-space-export-v1 の JSON をそのまま送る。プロジェクトキーが重複するときは _2 のように連番が付く。',
      body: {
        format: str('バンドル形式（tasklog-export-v1 または tasklog-space-export-v1）'),
        project: obj('単体インポート時のプロジェクト定義'),
        import_request_id: str(
          '任意の UUID v4。送信結果を照合するため、新しいプロジェクトの ID と組み合わせたハッシュを Wiki の Home に追記する（一括の場合は projects の各要素に指定）'
        ),
        projects: f('object[]', '複数プロジェクト一括インポート時のバンドル配列'),
        users: f('object[]', 'エクスポート元ユーザーの一覧'),
        space_admins: f('object[]', 'プロジェクトメンバー外のスペース管理者の一覧（一括インポートでは projects の各要素に置く）'),
        authors: f('object[]', 'メンバー外の課題作成者・コメント投稿者の一覧（一括インポートでは projects の各要素に置く）'),
        user_links: obj('エクスポート元ユーザー ref から Tasklog ユーザー ID（または null）への対応表'),
        expected_user_links: obj(
          'user_links に指定のない ref がメールで自動一致するはずの Tasklog ユーザー ID（一致先が変わっていれば取り込みを中止する。user_links に数値か null のある ref には使わない）'
        ),
        override_user_links: f(
          'string[]',
          '数値の user_links[ref] があるときだけ効き、エクスポート元がゲストでも project_role どおりに取り込む ref の一覧'
        ),
        issueTypes: f('object[]', '種別の一覧'),
        statuses: f('object[]', '状態の一覧'),
        categories: f('object[]', 'カテゴリーの一覧'),
        milestones: f('object[]', 'マイルストーンの一覧'),
        customFields: f('object[]', 'カスタム属性の一覧'),
        issues: f('object[]', '課題とコメントの一覧'),
        wikis: f('object[]', 'Wiki ページの一覧'),
      },
    }),
    pj('GET', 'migration.exportJson', '/export/json', 'プロジェクトを JSON（tasklog-export-v1）でエクスポートする', {
      description: '種別・状態・カテゴリー・マイルストーン・課題・コメント・Wiki を含む。',
      cli: 'project export',
    }),
    pj('POST', 'migration.importCsv', '/import/csv', 'CSV から課題を追加する', {
      description: '「件名」列が必須。詳細・種別・状態・優先度・開始日・期限日の列があれば取り込む。',
      body: { csv: reqStr('CSV のテキスト') },
    }),
  ]),
];

export const GROUPS: readonly Group[] = SECTIONS.map(({ group }) => group);
export const OPERATIONS: readonly Operation[] = SECTIONS.flatMap(({ ops }) => ops);
