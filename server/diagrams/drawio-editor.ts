import { requireSession } from '../auth.ts';
import { DRAWIO_DOCUMENT_POLICY } from '../security.ts';
import { diagramsEnabled, type DiagramAccess } from './access.ts';
import { visibleDiagram, type DiagramContext } from './api.ts';
import { unavailable } from './errors.ts';
import { requireRevision } from './revisions.ts';

/** Use the same policy for discovery and direct navigation. A project guest, link or API key cannot launch the editor. */
export function canOpenDrawioEditor(ctx: DiagramContext, d: DiagramAccess): boolean {
  const setting = ctx.env.DIAGRAMS_DRAWIO_EMBED;
  return (
    (setting === '1' || setting === 'true') &&
    diagramsEnabled(ctx.env) &&
    d.format === 'drawio' &&
    d.head > 0 &&
    !d.archived_at &&
    d.write_mode === 'single' &&
    d.canEdit &&
    d.canReadSource &&
    !ctx.user.link &&
    ctx.user.role !== 'guest' &&
    !requireSession(ctx.user, ctx.request).denied
  );
}

/** A full document, not the SPA. The initial HTML contains neither diagram data nor an iframe. */
export async function drawioEditor(ctx: DiagramContext) {
  const { id, env, url } = ctx;
  if (!/^d_[A-Za-z0-9_-]{1,126}$/.test(id) || url.pathname !== '/api/diagrams/' + id + '/drawio-editor' || url.search) return unavailable();
  const d = await visibleDiagram(ctx);
  if (!canOpenDrawioEditor(ctx, d)) return unavailable();
  await requireRevision(env.DB, id, d.head);
  const src = import.meta.env.DEV ? '/src/diagrams/formats/editor-page.ts' : '/drawio-editor.js';
  const page = `<!doctype html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="same-origin">
  <title>draw.io で編集 | Tasklog</title>
  <link rel="stylesheet" href="/drawio-editor.css">
</head>
<body>
  <header>
    <a id="back" href="/diagrams/${id}">図に戻る</a>
    <strong id="name">Tasklog</strong>
    <button type="button" id="download" hidden>編集中のXMLを取得</button>
  </header>
  <p id="status" role="status">編集権限を確認しています…</p>
  <main data-id="${id}" data-actor="${ctx.user.id}">
    <section id="consent">
      <h1>外部の draw.io エディターを使いますか？</h1>
      <p>同意すると、図の全ページのXMLを <strong>https://embed.diagrams.net</strong> に渡します。非表示の内容、埋め込み画像、メタデータも含みます。外部画像などの参照先に通信する場合があります。</p>
      <p>Tasklogの課題・コメント・認証情報は追加で渡しません。機密情報が含まれる場合は「図に戻る」から原本を取得し、手元で編集して再アップロードしてください。</p>
      <p>変更中のXMLはこの端末に退避します。draw.ioで「保存」を押すと、XMLと各ページのPNGをTasklogの新しい版として保存します。</p>
      <button type="button" id="start" disabled>同意して最新版を開く</button>
      <div id="recovery"></div>
    </section>
    <noscript>編集にはJavaScriptが必要です。図に戻り、原本を取得してください。</noscript>
  </main>
  <script type="module" src="${src}"></script>
</body>
</html>`;
  return new Response(page, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': DRAWIO_DOCUMENT_POLICY,
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'same-origin',
    },
  });
}
