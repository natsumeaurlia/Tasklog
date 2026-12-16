/** Renders the API reference page from the catalogue. */
import { GROUPS, OPERATIONS } from './operations.ts';
import type { Access, Field, Operation } from './types.ts';

const ACCESS_LABELS: Record<Access, string> = {
  public: '認証不要',
  user: '要認証',
  admin: '管理者のみ',
  token: '専用の認証',
  session: '画面のログインのみ',
  'project-share': 'プロジェクト共有 Cookie（tasklog_pshare）',
};

const STYLE = `
  :root { --accent: #3341a8; --line: #dfe1e8; --muted: #666b78; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.7 -apple-system, "Hiragino Kaku Gothic ProN", "Noto Sans JP", Meiryo, sans-serif; color: #222; background: #f6f7fb; }
  header { background: #4655c4; color: #fff; padding: 20px 32px; }
  header h1 { margin: 0; font-size: 22px; }
  header p { margin: 4px 0 0; opacity: 0.9; }
  .layout { display: flex; align-items: flex-start; max-width: 1180px; margin: 0 auto; }
  nav { position: sticky; top: 0; flex: 0 0 200px; padding: 24px 0 24px 32px; }
  nav a { display: block; padding: 3px 0; color: var(--accent); text-decoration: none; }
  main { flex: 1; min-width: 0; padding: 24px 32px 80px; }
  h2 { margin: 40px 0 4px; padding-bottom: 6px; border-bottom: 2px solid var(--accent); font-size: 18px; }
  section > p { margin: 4px 0 12px; color: var(--muted); }
  article { margin: 12px 0; padding: 12px 16px; background: #fff; border: 1px solid var(--line); border-radius: 6px; }
  article h3 { margin: 0; font-size: 14px; font-weight: 400; overflow-wrap: anywhere; }
  article p { margin: 6px 0 0; }
  .method { display: inline-block; min-width: 58px; margin-right: 8px; padding: 0 8px; border-radius: 3px; color: #fff; font-weight: 700; text-align: center; }
  .GET { background: #2f7aa8; } .POST { background: #00836b; } .PATCH, .PUT { background: #b56528; } .DELETE { background: #b0565d; }
  .badge { margin-left: 8px; padding: 1px 8px; border: 1px solid var(--line); border-radius: 10px; color: var(--muted); font-size: 12px; white-space: nowrap; }
  .summary { font-weight: 700; }
  .also { color: var(--muted); font-size: 12px; }
  code, pre { font: 13px ui-monospace, Menlo, Consolas, monospace; }
  pre { padding: 12px 14px; background: #1f2230; color: #e8eaf2; border-radius: 6px; overflow-x: auto; }
  table { width: 100%; margin-top: 8px; border-collapse: collapse; font-size: 13px; }
  th, td { padding: 4px 8px; border-top: 1px solid var(--line); text-align: left; vertical-align: top; }
  th { color: var(--muted); font-weight: 400; white-space: nowrap; }
  td:nth-child(-n + 4) { white-space: nowrap; }
  @media (max-width: 760px) { nav { display: none; } main { padding: 16px; } }
`;

function esc(value: unknown): string {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function parameterRows(op: Operation): string {
  const sections = [
    ['パス', op.params],
    ['クエリ', op.query],
    ['ボディ', op.body],
  ] as const;
  const rows: string[] = [];
  if (op.idempotencyKey)
    rows.push(
      '<tr><td><code>Idempotency-Key</code></td><td>ヘッダー</td><td>UUID</td><td>必須</td><td>同じ操作の再送には同じ値を指定</td></tr>'
    );
  if (op.binaryBody) rows.push('<tr><td>ファイル</td><td>ボディ</td><td>binary</td><td>必須</td><td>application/octet-stream</td></tr>');
  for (const [where, fields] of sections) {
    for (const [name, field] of Object.entries<Field>(fields ?? {})) {
      const required = where === 'パス' || field.required ? '必須' : '';
      const choices = field.enum ? `（${field.enum.join(' / ')}）` : '';
      rows.push(
        `<tr><td><code>${esc(name)}</code></td><td>${where}</td><td>${esc(field.type)}</td><td>${required}</td><td>${esc(field.description + choices)}</td></tr>`
      );
    }
  }
  if (rows.length === 0) return '';
  return `<table><thead><tr><th>名前</th><th>場所</th><th>型</th><th></th><th>説明</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

function renderOperation(op: Operation): string {
  const also = [op.cli ? `CLI: <code>tasklog ${esc(op.cli)}</code>` : '', op.tool ? `MCP ツール: <code>${esc(op.tool)}</code>` : ''].filter(
    Boolean
  );
  return `
    <article id="${esc(op.id)}">
      <h3><span class="method ${op.method}">${op.method}</span><code>${esc(op.path)}</code><span class="badge">${ACCESS_LABELS[op.access]}</span></h3>
      <p class="summary">${esc(op.summary)}</p>
      ${op.description ? `<p>${esc(op.description)}</p>` : ''}
      ${also.length > 0 ? `<p class="also">${also.join(' / ')}</p>` : ''}
      ${parameterRows(op)}
    </article>`;
}

export function renderDocs(options: { version: string; origin: string }): string {
  const origin = esc(options.origin);
  const groups = GROUPS.map((group) => ({ group, operations: OPERATIONS.filter((op) => op.group === group.id) }));
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Tasklog API リファレンス</title>
<style>${STYLE}</style>
</head>
<body>
<header>
  <h1>Tasklog API リファレンス</h1>
  <p>バージョン ${esc(options.version)} / <a href="/api/openapi.json" style="color:#fff;">OpenAPI 3.1 (JSON)</a></p>
</header>
<div class="layout">
<nav>
  <a href="#overview">概要</a>
  ${groups.map(({ group }) => `<a href="#${group.id}">${esc(group.title)}</a>`).join('\n  ')}
</nav>
<main>
  <section id="overview">
    <h2>概要</h2>
    <p>画面が使っている REST API と同じものを、API キーを付けて外部のプログラムから呼び出せます。</p>
    <article>
      <p class="summary">認証</p>
      <p>API キー（<code>pk_...</code>）は画面右上のメニュー「個人設定・APIキー」で確認・再発行できます。次のいずれかで送ります。</p>
      <table><tbody>
        <tr><td><code>X-API-Key: pk_...</code></td><td>ヘッダー</td></tr>
        <tr><td><code>Authorization: Bearer pk_...</code></td><td>ヘッダー</td></tr>
        <tr><td><code>?apiKey=pk_...</code></td><td>クエリパラメーター</td></tr>
      </tbody></table>
      <pre>curl -H "X-API-Key: $TASKLOG_API_KEY" "${origin}/api/projects/TASK/issues?statusId=not_closed"

curl -X POST -H "X-API-Key: $TASKLOG_API_KEY" -H "Content-Type: application/json" \\
  -d '{"summary": "API から登録した課題"}' "${origin}/api/projects/TASK/issues"</pre>
    </article>
    <article>
      <p class="summary">リクエストとレスポンス</p>
      <p>リクエストボディとレスポンスは JSON です。プロジェクトはキー（<code>TASK</code>）または ID、課題はキー（<code>TASK-12</code>）または ID で指定します。状態や種別などの ID は <a href="#projects.get"><code>GET /api/projects/{project}</code></a> で確認できます。</p>
      <p>エラーは HTTP ステータスとともに次の形で返ります。</p>
      <pre>{ "error": { "code": "NOT_FOUND", "message": "課題が見つかりません" } }</pre>
    </article>
    <article>
      <p class="summary">CLI と MCP</p>
      <p>同じ API を、コマンドライン（<code>tasklog</code>）と AI エージェント向けの MCP サーバーからも使えます。MCP はこのサーバーが直接提供しており、インストールは不要です。</p>
      <pre>claude mcp add --transport http tasklog ${origin}/api/mcp --header "Authorization: Bearer $TASKLOG_API_KEY"</pre>
    </article>
  </section>
  ${groups
    .map(
      ({ group, operations }) => `
  <section id="${group.id}">
    <h2>${esc(group.title)}</h2>
    <p>${esc(group.description)}</p>
    ${operations.map(renderOperation).join('')}
  </section>`
    )
    .join('')}
</main>
</div>
</body>
</html>`;
}
