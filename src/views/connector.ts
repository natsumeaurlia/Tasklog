import { api, copyText, esc, safeColor, ICONS, state } from '../api.ts';
import '../css/connector.css';

const endpoint = '/api/connector/grants';
interface Project {
  id: number;
  name: string;
  project_key: string;
  icon_color: string;
}
interface Grant {
  id: number;
  client_name: string;
  projects: Project[];
  scope: string;
  watches: { project_id: number; name: string }[];
  expires_at: number;
}
interface Account {
  userId: number;
  account: string;
  projects: Project[];
}
interface Consent extends Account {
  client: string;
  scope: string[];
}
interface Settings extends Account {
  enabled: boolean;
  endpoint: string;
  grants: Grant[];
}

const message = (err: unknown) => (err instanceof Error ? err.message : '操作に失敗しました。');

const eventLabels = new Map([
  ['issue.created', '課題の作成'],
  ['issue.updated', '更新'],
  ['issue.commented', '公開コメント'],
]);

function grantCard(grant: Grant) {
  const canWatch = grant.scope.includes('events:subscribe');
  const edits = grant.scope.includes('items:delete') ? '・編集・削除' : '・編集';
  const permissions = ['課題の閲覧' + (grant.scope.includes('tasks:write') ? edits : '')];
  if (grant.scope.includes('diagrams:read')) permissions.push(grant.scope.includes('diagrams:write') ? '図の閲覧・作成・編集' : '図の閲覧');
  if (grant.scope.includes('content:read')) permissions.push('資料の閲覧' + (grant.scope.includes('content:write') ? edits : ''));
  const memory = ['memory:read', 'memory:propose'].filter((s) => grant.scope.includes(s));
  if (memory.length)
    permissions.push(
      memory.length === 2 ? '共有メモリの閲覧・候補提出' : memory[0] === 'memory:read' ? '共有メモリの閲覧' : '共有メモリの候補提出'
    );
  if (grant.scope.includes('skills:read')) permissions.push('Skills の取得と結果の報告');
  const projects = grant.projects
    .map((project) => {
      const events = grant.watches.filter((s) => s.project_id === project.id).map((s) => eventLabels.get(s.name) ?? s.name);
      const key = esc(project.project_key);
      const target = /^\d+$/.test(key) ? `プロジェクト ID ${project.id}` : key;
      return `<div class="flex items-start gap-2 mt-3"><span class="connector-mark" style="background:${safeColor(project.icon_color)}"></span>
        <div>${esc(project.name)} (${key})
        ${events.length ? `<small class="connector-watch">${ICONS.bell} ${esc([...new Set(events)].join('・'))}を購読中</small>` : ''}
        ${canWatch && grant.client_name === 'ChatGPT' ? `<button type="button" class="auth-link-button" data-copy="${target}">${ICONS.copy} Dots 用の依頼文をコピー</button>` : ''}
        </div></div>`;
    })
    .join('');
  return `<article class="connector-grant">
    <strong>${esc(grant.client_name)}</strong>
    <small>${permissions.join('、')} ・ ${new Date(grant.expires_at).toLocaleDateString('ja-JP')} まで</small>
    ${projects || '<p>共有中のプロジェクトはありません。</p>'}
    ${canWatch ? (grant.watches.length ? '' : '<p class="auth-notice mt-3">購読は許可済みです。通知を始めるには、連携先に対象と通知条件を一度伝えてください。</p>') : '<p>通知の購読は許可されていません。</p>'}
    <div class="connector-actions flex justify-end gap-2 mt-3"><button class="btn" data-edit="${grant.id}">プロジェクトを変更</button>
    <button class="btn" data-revoke="${grant.id}">連携を解除</button></div></article>`;
}

export async function renderConnector(root: HTMLElement, current: () => boolean) {
  root.innerHTML = `<main class="auth-page connector"><section class="auth-card auth-card-wide">
    <div class="auth-brand"><div class="auth-brand-icon">T</div><strong>Tasklog</strong>
    <a href="/" data-nav="/">Tasklog に戻る</a></div>
    <div class="connector-body" aria-live="polite">読み込み中...</div>
    <p class="connector-error" role="alert"></p>
    </section></main>`;
  const panel = root.querySelector<HTMLElement>('.connector-body')!;
  const notice = root.querySelector<HTMLElement>('.connector-error')!;
  const query = new URLSearchParams(location.search).toString();
  const consentUrl = `${endpoint}?${query}`;
  const showError = (err: unknown) => {
    notice.textContent = message(err);
  };

  function choose(data: Account, client: string, scope: string[], grant?: Grant) {
    notice.textContent = '';
    const selected = new Set(grant?.projects.map((p) => p.id));
    const option = (id: string, title: string, detail: string) =>
      `<label class="flex items-start gap-2 mb-2"><input type="checkbox" name="${id}"><span><strong>${title}</strong><small>${detail}</small></span></label>`;
    panel.innerHTML = `<h1>${esc(client)}${grant ? ' の共有範囲' : ' と連携'}</h1>
      <p>${esc(data.account)} さんとして共有します。社内メモと社内限定 Wiki は対象外です。</p>
      <form>
        <div class="flex items-center justify-between gap-2"><h2>共有するプロジェクト</h2><span class="text-sm mt-3" id="chosen" role="status"></span></div>
        <input type="search" class="form-control" placeholder="プロジェクト名・キーで検索" aria-label="プロジェクトを検索">
        <div class="connector-list">${data.projects
          .map(
            (p) => `<label class="connector-project flex items-center gap-2">
          <input type="checkbox" name="project" value="${p.id}" ${selected.has(p.id) ? 'checked' : ''}>
          <span class="connector-mark" style="background:${safeColor(p.icon_color)}"></span>
          <strong>${esc(p.name)}</strong><small>${esc(p.project_key)}</small></label>`
          )
          .join('')}
          <p class="connector-none" hidden>該当するプロジェクトがありません。</p></div>
        ${
          grant
            ? '<p>選択を外したプロジェクトのイベント購読は停止します。</p>'
            : `<h2>許可する操作</h2>
        <p class="flex items-center gap-2">${ICONS.check} 課題・公開コメントの閲覧と担当者候補の確認</p>
        ${scope.includes('tasks:write') ? option('write', '課題と公開コメントの編集', '課題の作成、担当者・確認者の変更、ボールの受け渡し、コメントの投稿ができます。') : ''}
        ${scope.includes('content:read') ? option('content', '資料の閲覧', 'Wiki、ドキュメント、共有ファイルを読めます。') : ''}
        ${scope.includes('content:read') && scope.includes('content:write') ? option('contentWrite', '資料の編集', 'Wiki や文書の作成・更新、ファイルの追加や移動ができます。') : ''}
        ${scope.includes('diagrams:read') ? option('diagrams', '図とテンプレートの閲覧', '選択したプロジェクトの図と履歴を確認できます。自分が編集できる図では図形と文字も読めます。') : ''}
        ${scope.includes('diagrams:read') && scope.includes('diagrams:write') ? option('diagramsWrite', '図の作成と編集', 'テンプレートから作成し、単独編集中の図の名前や文字の変更、ページの追加ができます。') : ''}
        ${scope.includes('items:delete') && (scope.includes('tasks:write') || scope.includes('content:write')) ? option('delete', '削除を許可', '編集できる対象を1件ずつ削除できます。課題や Wiki を消すと、そのコメントや添付も消えます。') : ''}
        ${scope.includes('events:subscribe') ? option('events', '通知の購読を許可', '接続後、Dots などに対象と通知条件を一度伝えると、以降は自動で届きます。') : ''}
        ${scope.includes('memory:read') ? option('memoryRead', '共有メモリの閲覧', '選択したプロジェクトで承認済みの引き継ぎを、出典と版つきで読めます。個人・社内共通・社内限定のメモリは含みません。') : ''}
        ${scope.includes('memory:propose') ? option('memoryPropose', '共有メモリの候補提出', '次回への引き継ぎを候補として送れます。承認と失効は Tasklog で行います。') : ''}
        ${scope.includes('skills:read') ? option('skillsRead', 'Skills の取得と結果の報告', '選択したプロジェクトで承認済みの再利用手順を取得し、使った結果を報告できます。社内限定・スペース共通の Skill は含みません。') : ''}`
        }
        <div class="connector-actions flex justify-end gap-2 mt-3"><button class="btn" type="button" id="deny">${grant ? 'キャンセル' : '拒否'}</button>
        <button class="btn btn-primary" type="submit" disabled>${grant ? '変更を保存' : '選択したプロジェクトを許可'}</button></div>
      </form>`;
    const form = panel.querySelector('form')!;
    const projects = [...form.querySelectorAll<HTMLInputElement>('input[name=project]')];
    const search = form.querySelector<HTMLInputElement>('input[type=search]')!;
    const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    const deny = form.querySelector<HTMLButtonElement>('#deny')!;
    let busy = false;
    function refresh() {
      const checked = (name: string) => !!form.querySelector<HTMLInputElement>('input[name="' + name + '"]:checked');
      const enable = (name: string, allowed: boolean) => {
        const box = form.querySelector<HTMLInputElement>('input[name="' + name + '"]');
        if (!box) return;
        box.disabled = !allowed;
        if (!allowed) box.checked = false;
      };
      enable('contentWrite', checked('content'));
      enable('diagramsWrite', checked('diagrams'));
      enable('delete', checked('write') || checked('contentWrite'));
      const count = projects.filter((p) => p.checked).length;
      panel.querySelector('#chosen')!.textContent = count + ' 件選択';
      submit.disabled = busy || !count;
      deny.disabled = busy;
      const filter = search.value.trim().toLowerCase();
      for (const input of projects) {
        const label = input.closest('label')!;
        label.hidden = !label.textContent.toLowerCase().includes(filter);
      }
      panel.querySelector<HTMLElement>('.connector-none')!.hidden = projects.some((p) => !p.closest('label')!.hidden);
    }
    form.onchange = refresh;
    search.oninput = refresh;
    refresh();
    async function decide(allow: boolean) {
      if (busy) return;
      if (!allow && grant) {
        await load();
        return;
      }
      const selection = new FormData(form);
      const body = { userId: data.userId, projects: selection.getAll('project').map(Number) };
      busy = true;
      refresh();
      try {
        if (grant) {
          await api(endpoint + '/' + grant.id, { method: 'PATCH', body });
          if (current()) await load();
        } else {
          const result = await api(consentUrl, {
            method: 'POST',
            body: {
              ...body,
              action: allow ? 'allow' : 'deny',
              write: selection.has('write'),
              content: selection.has('content'),
              contentWrite: selection.has('contentWrite'),
              diagrams: selection.has('diagrams'),
              diagramsWrite: selection.has('diagramsWrite'),
              delete: selection.has('delete'),
              events: selection.has('events'),
              memoryRead: selection.has('memoryRead'),
              memoryPropose: selection.has('memoryPropose'),
              skillsRead: selection.has('skillsRead'),
            },
          });
          if (current()) location.replace(result.redirect);
        }
      } catch (err) {
        showError(err);
        busy = false;
        refresh();
      }
    }
    form.onsubmit = (e) => {
      e.preventDefault();
      void decide(true);
    };
    deny.onclick = () => void decide(false);
  }

  function manage(data: Settings) {
    const connected = data.grants.length > 0;
    const setup = `<h2>MCP 接続先 URL</h2>
      <div class="flex items-center justify-between gap-2">
        <input class="form-control" readonly aria-label="接続先 URL" value="${esc(data.endpoint)}">
        <button type="button" class="btn btn-primary" id="copy">${ICONS.copy} コピー</button>
      </div>
      ${location.protocol === 'https:' ? '' : '<p class="auth-notice">ローカル確認用の URL です。外部のアプリからは、公開した HTTPS の URL を使ってください。</p>'}
      <p>Web 版の <a href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer">ChatGPT Plugins ${ICONS.externalLink}</a> で「＋ → Add custom MCP server」を開きます。名前を Tasklog にして URL を貼り付け、OAuth の動的登録（DCR）を選んでください。</p>
      <p>追加後、Tasklog にログインし、共有するプロジェクトと許可する操作を選びます。Claude のカスタムコネクタにも同じ URL を使えます。</p>`;
    panel.innerHTML = `<h1>AI 連携</h1>
      ${
        state.diagramsEnabled && state.user?.role !== 'guest' && !state.user?.link
          ? `<section class="connector-create-diagram">
        <h2>Tasklogで図を作る</h2>
        <p>${document.body.dataset.ai === 'on' ? '作りたい図を文章で説明すると、編集できる図案を生成します。' : '手順を矢印や改行で区切ると、編集できる図になります。'}外部アプリとの接続は不要です。</p>
        <a class="btn btn-primary" href="/diagrams?ai=1" data-nav="/diagrams?ai=1">${document.body.dataset.ai === 'on' ? ICONS.sparkle + ' AIで作図' : ICONS.diagram + ' テキストから作図'}${ICONS.arrowRight}</a>
      </section>`
          : ''
      }
      <h2>外部AIを接続（MCP）</h2>
      <p>ChatGPT や Dots から、タスクの受け渡しや資料の確認ができます。</p>
      ${data.enabled ? (connected ? '' : setup) : '<p class="auth-notice">AI 連携は未設定です。スペースの運用者が MCP_CONNECTOR_SECRET を設定すると接続できます。</p>'}
      ${
        connected
          ? `<div class="flex items-center justify-between"><h2>接続中のアプリ</h2><button type="button" class="auth-link-button" id="reload">購読状況を更新</button></div>
        ${data.grants.map(grantCard).join('')}`
          : ''
      }
      ${data.enabled && connected ? `<details class="mt-3"><summary>別のアプリを接続する</summary>${setup}</details>` : ''}
      ${
        data.enabled && state.diagramsEnabled
          ? `<details class="mt-3"><summary>外部AIから図を作るには</summary>
        <p>接続時に保存先のプロジェクトを選び、「図とテンプレートの閲覧」と「図の作成と編集」を許可します。以前の接続に権限を加えるには再接続してください。</p>
        <p>依頼例　「次の四半期の目標」という図を OKR 計画のテンプレートから作って。目標は「初回登録を簡単にする」。編集リンクも教えて。</p>
        <p>共同編集中の図は確定版を読めます。個人用の図は共有されません。</p></details>`
          : ''
      }
      <details class="mt-3"><summary>スマホから Dots に頼むには</summary>
        <p>Web 版で接続した後、スマホで Dots を開き、Tasklog を利用できることを確認します。</p>
        <p>「今週が期限の自分のタスクを見せて」<br>「金曜までに見積書を送るタスクを作って」<br>「自分がボールを持っている課題を見せて」<br>「最新の議事録を Wiki にまとめて」</p>
      </details>`;
    const reload = panel.querySelector<HTMLButtonElement>('#reload');
    if (reload) reload.onclick = () => void load();
    const copy = panel.querySelector<HTMLButtonElement>('#copy');
    if (copy) copy.onclick = () => void copyText(data.endpoint, '接続先 URL をコピーしました');
    for (const button of panel.querySelectorAll<HTMLButtonElement>('[data-copy]')) {
      button.onclick = () =>
        void copyText(
          `Tasklog の ${button.dataset.copy} で課題の作成・更新・公開コメントの追加を購読して。変化があったら要点と課題のリンクをこのチャットに知らせて。課題は変更しないで。`,
          '依頼文をコピーしました。Dots に貼り付けて送信してください。'
        );
    }
    for (const grant of data.grants) {
      panel.querySelector<HTMLButtonElement>(`[data-edit="${grant.id}"]`)!.onclick = () =>
        choose(data, grant.client_name, grant.scope.split(' '), grant);
      const revoke = panel.querySelector<HTMLButtonElement>(`[data-revoke="${grant.id}"]`)!;
      revoke.onclick = async () => {
        if (!confirm(grant.client_name + ' の連携を解除しますか？ この接続のイベント購読も停止します。')) return;
        revoke.disabled = true;
        try {
          await api(endpoint + '/' + grant.id, { method: 'DELETE' });
          if (current()) await load();
        } catch (err) {
          revoke.disabled = false;
          showError(err);
        }
      };
    }
  }

  async function load() {
    notice.textContent = '';
    try {
      if (query) {
        const data: Consent = await api(consentUrl);
        if (current()) choose(data, data.client, data.scope);
      } else {
        const data: Settings = await api(endpoint);
        if (current()) manage(data);
      }
    } catch (err) {
      panel.textContent = '';
      showError(err);
    }
  }
  await load();
}
