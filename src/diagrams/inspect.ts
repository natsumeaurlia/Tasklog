import { api, esc, icon, state, toast } from '../api.ts';
import { diagramsPath, type DiagramDetail } from './client.ts';
import { mountIssueSearch } from './issue-search.ts';
import type { DisplayOption, InspectorContext } from './view-modes.ts';

type Panel = 'links' | 'review' | 'progress' | 'backlinks';

interface Item {
  id: string;
  anchor_id: string;
  role: string;
  issue_id: number;
  issue_key: string;
  summary: string;
  status_name: string | null;
  is_closed: number | null;
  due_date: string | null;
  assignee_id: number | null;
  assignee_name: string | null;
  assignees?: Array<{ id: number; name: string }>;
}
interface Source {
  source_type: string;
  source_id: number;
  label: string;
  pinned_rev: number | null;
  project_id: number;
}
interface Review {
  id: string;
  anchor_id: string;
  rev: number;
  resolved_at: string | null;
}
interface ReviewMessage {
  id: string;
  thread_id: string;
  author: string | null;
  body: string;
}

async function allRows<T>(path: string, active: () => boolean) {
  const rows: T[] = [];
  const seen = new Set<string>();
  let next = '';
  while (active()) {
    const page: { items: T[]; next_cursor?: string | number | null } = await api(path + next);
    rows.push(...page.items);
    if (!page.next_cursor) break;
    next = '?cursor=' + encodeURIComponent(page.next_cursor);
    if (seen.has(next)) throw new Error('一覧の続きを取得できません。');
    seen.add(next);
  }
  return rows;
}

function unique(items: Item[]) {
  return [...new Map(items.map((item) => [item.issue_id, item])).values()];
}

function perAnchor<T extends { anchor_id: string }>(items: T[]) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    if (!groups.has(item.anchor_id)) groups.set(item.anchor_id, []);
    groups.get(item.anchor_id)!.push(item);
  }
  return [...groups];
}

function counts(items: Item[]) {
  const open = items.filter((item) => item.is_closed === 0).length;
  const closed = items.filter((item) => item.is_closed === 1).length;
  const unknown = items.length - open - closed;
  return [open + closed ? '未完了' + open + '/' + (open + closed) : '', unknown ? '状態不明 ' + unknown : ''].filter(Boolean).join('・');
}

function extras(item: Item, { options }: InspectorContext) {
  return [
    options.status ? item.status_name || '状態不明' : '',
    options.assignee ? '担当：' + (item.assignees?.map((user) => user.name).join('、') || item.assignee_name || '未設定') : '',
    options.due ? '期限：' + (item.due_date || '未設定') : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function optionBar(host: HTMLElement, ctx: InspectorContext, fields: [DisplayOption, string][], change: () => void) {
  const bar = document.createElement('div');
  bar.className = 'diagrams-bar diagram-options';
  for (const [key, label] of fields) {
    const control = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.name = key;
    input.checked = ctx.options[key];
    input.onchange = () => {
      ctx.setOption(key, input.checked);
      change();
    };
    control.append(input, label);
    bar.append(control);
  }
  host.append(bar);
  return bar;
}

function sourcePath(item: Source) {
  if (item.source_type === 'issue' || item.source_type === 'comment') {
    const url = '/view/' + encodeURIComponent(item.label);
    return item.source_type === 'comment' ? url + '?comment=' + encodeURIComponent(item.source_id) : url;
  }
  const key: unknown = state.projects.find((project) => project.id === item.project_id)?.project_key;
  if (typeof key !== 'string' || !key) return '';
  const base = '/projects/' + encodeURIComponent(key);
  if (item.source_type === 'wiki') return base + '/wiki?page=' + encodeURIComponent(item.label);
  if (item.source_type === 'document') return base + '/docs?doc=' + encodeURIComponent(item.source_id);
  return '';
}

function sourceList(host: HTMLElement, sources: Source[]) {
  const grouped = new Map<string, { item: Source; count: number }>();
  for (const item of sources) {
    const key = item.source_type + ':' + item.source_id + ':' + (item.pinned_rev ?? '');
    const group = grouped.get(key);
    if (group) group.count++;
    else grouped.set(key, { item, count: 1 });
  }
  host.innerHTML =
    '<h2>参照元</h2>' +
    (grouped.size
      ? [...grouped.values()]
          .map(({ item, count }) => {
            const type = { issue: '課題本文', comment: 'コメント', wiki: 'Wiki', document: 'ドキュメント' }[item.source_type] ?? '参照';
            const href = sourcePath(item);
            const label = href ? `<a href="${esc(href)}" data-nav="${esc(href)}">${esc(item.label)}</a>` : esc(item.label);
            return `<p>${esc(type)} · ${label}${item.pinned_rev ? '（版' + esc(item.pinned_rev) + '）' : ''} · ${count}件</p>`;
          })
          .join('')
      : '<p>表示できる参照元はありません。</p>');
}

function issueLabel(item: Item) {
  const href = '/view/' + encodeURIComponent(item.issue_key);
  return `<a href="${esc(href)}" data-nav="${esc(href)}"><strong>${esc(item.issue_key)}</strong> ${esc(item.summary)}</a>`;
}

export async function mountDiagramInspector(host: HTMLElement, detail: DiagramDetail, panel: Panel, ctx: InspectorContext): Promise<void> {
  const { diagram, revision, capabilities } = detail;
  if (!revision) {
    host.textContent = '先に図の版を保存してください。';
    return;
  }
  const { signal, options } = ctx;
  const active = () => !signal.aborted && host.isConnected;
  const path = diagramsPath(diagram.id);
  const url = (value: string) => path + value;
  const unconfirmed = new Map<string, string>();
  async function write<T = unknown>(route: string, method: string, body?: unknown): Promise<T> {
    const operation = JSON.stringify([method, route, body]);
    const key = unconfirmed.get(operation) ?? crypto.randomUUID();
    unconfirmed.set(operation, key);
    const result: T = await api(url(route), { method, headers: { 'Idempotency-Key': key }, body });
    unconfirmed.delete(operation);
    return result;
  }
  const error = (err: unknown) => {
    if (active()) toast(err instanceof Error ? err.message : '図の情報を更新できません', 'error');
  };

  if (panel === 'backlinks') {
    const items = await allRows<Source>(url('/backlinks'), active);
    if (active()) sourceList(host, items);
    return;
  }

  if (panel === 'links' || panel === 'progress') {
    const progress = panel === 'progress';
    const rev = revision.rev;
    const canLink = capabilities.can_edit && !diagram.archived_at;
    const canEdit = !progress && !ctx.pinned && canLink;
    let rows: Item[] = [];
    host.innerHTML = progress
      ? `<h2>関連課題の進捗</h2><p class="diagram-panel-note">${ctx.pinned ? '図は版' + revision.rev + '、課題の情報は現在のものです。' : '図に結び付いた課題の、現在の状況を表示します。'}</p>`
      : '';
    if (!progress && ctx.pinned && canLink) {
      const latest = '/diagrams/' + encodeURIComponent(diagram.id) + '?mode=links';
      host.innerHTML = `<p class="diagram-panel-note">課題の紐付けは最新版で変更できます。<a href="${esc(latest)}" data-nav="${esc(latest)}">最新版を開く</a></p>`;
    }
    const settings = document.createElement('div');
    if (progress) {
      settings.className = 'diagram-progress-options';
      settings.innerHTML = '<strong>表示項目</strong>';
      optionBar(
        settings,
        ctx,
        [
          ['assignee', '担当者'],
          ['due', '期限'],
          ['status', '状態'],
        ],
        draw
      );
      settings.insertAdjacentHTML('beforeend', '<strong>絞り込み</strong>');
      optionBar(
        settings,
        ctx,
        [
          ['open', '未完了のみ'],
          ['mine', '自分の課題'],
        ],
        draw
      );
      settings.hidden = true;
      host.append(settings);
    }
    const summary = document.createElement('p');
    summary.setAttribute('role', 'status');
    const list = document.createElement('ul');
    list.className = 'diagram-issue-list';
    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.className = 'btn btn-sm';
    refresh.textContent = '再読み込み';
    refresh.onclick = () => void reload();
    const row = document.createElement('div');
    row.className = 'diagram-panel-heading';
    row.append(summary, refresh);
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'btn';
    link.textContent = '「関連課題」を開く';
    link.hidden = true;
    link.onclick = () => ctx.showLinks();
    host.append(row, link, list);
    function draw() {
      const filtered = progress
        ? rows.filter(
            (item) =>
              (!options.open || item.is_closed === 0) &&
              (!options.mine || item.assignee_id === ctx.userId || item.assignees?.some((user) => user.id === ctx.userId))
          )
        : rows;
      const shown = progress ? unique(filtered) : filtered;
      const all = unique(rows);
      settings.hidden = !all.length;
      link.hidden = !!all.length || !progress || ctx.pinned || !canLink;
      list.hidden = !all.length;
      const selection = progress && (options.open || options.mine) ? ' · 表示 ' + shown.length + '件' : '';
      summary.textContent = !all.length
        ? 'まだ関連課題はありません'
        : '全体 ' + all.length + '件' + (progress ? ' · ' + counts(all) : '') + selection;
      const targets = new Map<number | string, HTMLElement>();
      list.replaceChildren();
      for (const item of shown) {
        const li = document.createElement('li');
        const label = progress ? extras(item, ctx) : ({ work: '作業', bug: '不具合', review: 'レビュー', test: 'テスト' }[item.role] ?? '');
        li.innerHTML = issueLabel(item) + (label ? `<small>${esc(label)}</small>` : '');
        if (canEdit) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'btn btn-sm';
          button.dataset.remove = item.id;
          button.textContent = '関連を解除';
          button.onclick = () => {
            button.disabled = move.disabled = true;
            void write('/links/' + encodeURIComponent(item.id), 'DELETE')
              .then(reload)
              .catch(error)
              .finally(() => {
                button.disabled = move.disabled = false;
              });
          };
          const move = document.createElement('button');
          move.type = 'button';
          move.className = 'btn btn-sm';
          move.dataset.reassign = item.id;
          move.textContent = '位置を再指定';
          move.setAttribute('aria-label', item.issue_key + '（' + label + '）の位置を再指定');
          move.title = '図の新しい位置を選択してから、この関連だけを移動します';
          move.onclick = () => {
            move.disabled = button.disabled = true;
            void ctx
              .anchor()
              .then(async (anchor_id) => {
                if (!active() || !li.isConnected) return;
                if (anchor_id === 'whole' || anchor_id === item.anchor_id)
                  throw new Error('図をクリックして新しい位置を選択してください。');
                if (rows.some((row) => row.issue_id === item.issue_id && row.role === item.role && row.anchor_id === anchor_id))
                  throw new Error('この課題は選択した位置にすでに関連付けられています。');
                await write('/links/' + encodeURIComponent(item.id), 'PATCH', {
                  from_anchor_id: item.anchor_id,
                  anchor_id,
                  rev,
                  epoch: diagram.epoch,
                });
                await reload();
              })
              .catch(error)
              .finally(() => {
                move.disabled = button.disabled = false;
              });
          };
          li.append(move, button);
        }
        targets.set(progress ? item.issue_id : item.id, li);
        list.append(li);
      }
      if (all.length && !shown.length) list.textContent = '条件に合う課題はありません。';
      ctx.pins(
        perAnchor(filtered).map(([anchor, linked]) => {
          const issues = unique(linked);
          const first = issues[0];
          const label = progress
            ? '現在 · ' + (issues.length > 1 ? counts(issues) : [first.issue_key, extras(first, ctx)].filter(Boolean).join(' · '))
            : first.issue_key + (issues.length > 1 ? ' ほか' + (issues.length - 1) + '件' : '');
          const caption =
            progress && issues.length === 1
              ? [first.issue_key, options.status && (first.status_name || '状態不明')].filter(Boolean).join(' · ')
              : label;
          const relatedRows = linked.map((item) => targets.get(progress ? item.issue_id : item.id)!);
          return { anchor, label, caption, row: relatedRows[0], relatedRows };
        })
      );
    }
    let generation = 0;
    async function reload() {
      if (!active()) return;
      const current = ++generation;
      const relevant = () => active() && generation === current;
      refresh.disabled = true;
      if (!rows.length) summary.textContent = '課題を読み込み中…';
      try {
        const items = await allRows<Item>(url('/issues'), relevant);
        if (!relevant()) return;
        rows = items;
        draw();
      } catch (err) {
        if (!relevant()) return;
        rows = [];
        draw();
        summary.textContent = err instanceof Error ? err.message : '課題を取得できません。';
      } finally {
        if (relevant()) refresh.disabled = false;
      }
    }
    if (canEdit) {
      mountIssueSearch(host, diagram, signal, async (issue_id) => {
        const anchor_id = await ctx.anchor();
        if (!active()) return false;
        const { link } = await write<{ link: { created: boolean } }>('/links', 'POST', { anchor_id, issue_id, role: 'work' });
        await reload();
        return link.created;
      });
    }
    if (canEdit && diagram.kind === 'project') {
      row.insertAdjacentHTML(
        'beforebegin',
        `<details class="diagram-create-issue"><summary>新しい課題を作成</summary>
          <form data-new-issue><label>課題の件名 <input class="form-control" name="summary" placeholder="例：申請フローを確認する" required maxlength="200"></label>
          <button type="submit" class="btn">課題を作成して紐付ける</button></form></details>`
      );
      formAction(
        host.querySelector<HTMLFormElement>('[data-new-issue]'),
        async (fields) => {
          const summary = fields.get('summary');
          if (typeof summary !== 'string' || !summary.trim()) return;
          const anchor_id = await ctx.anchor();
          if (!active()) return;
          await write('/issues', 'POST', { anchor_id, role: 'work', embed: true, issue: { summary: summary.trim() } });
          if (!active()) return;
          host.querySelector<HTMLDetailsElement>('.diagram-create-issue')!.open = false;
          toast('課題を作成して紐付けました');
          await reload();
        },
        error
      );
    }
    if (progress) {
      const visible = () => {
        if (!document.hidden && !refresh.disabled && active()) void reload();
      };
      window.addEventListener('focus', visible, { signal });
      document.addEventListener('visibilitychange', visible, { signal });
      const timer = window.setInterval(visible, 60_000);
      signal.addEventListener('abort', () => window.clearInterval(timer), { once: true });
    }
    await reload();
    return;
  }

  async function reloadReviews() {
    if (active()) await mountDiagramInspector(host, detail, 'review', ctx);
  }
  type Bundle = { items: Review[]; messages: ReviewMessage[]; next_before_message?: string };
  const result: Bundle = await api(url('/threads'));
  if (!active()) return;
  const reviews = result.items.filter((thread) => thread.rev <= revision.rev);
  host.innerHTML = capabilities.can_comment
    ? `<form data-new-thread>
      <label>指摘内容<textarea class="form-control" name="body" rows="3" placeholder="例：この分岐に差し戻しの手順を追加してください" required maxlength="10000"></textarea></label>
      <button class="btn btn-primary" type="submit">${icon('comment', 15)}第${revision.rev}版に指摘を追加</button>
      </form>`
    : '';
  const heading = document.createElement('div');
  heading.className = 'diagram-panel-heading diagram-review-count';
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  heading.append(status);
  if (reviews.length) optionBar(heading, ctx, [['unresolved', '未解決のみ']], drawReviews);
  host.append(heading);
  const articles = document.createElement('div');
  articles.innerHTML = reviews
    .map(
      (item) => `<article class="diagram-review-entry"><header>第${esc(item.rev)}版 · ${item.resolved_at ? '解決済み' : '未解決'}</header>
       <div data-messages></div>
      ${
        capabilities.can_comment
          ? `<button type="button" class="btn btn-sm" data-thread="${esc(item.id)}" data-resolved="${Boolean(item.resolved_at)}">
        ${item.resolved_at ? '再開する' : '解決済みにする'}</button>
        ${item.resolved_at ? '' : `<form data-reply="${esc(item.id)}"><label>返信 <input class="form-control" name="body" placeholder="返信を入力" required maxlength="10000"></label><button class="btn btn-sm">返信</button></form>`}`
          : ''
      }
      </article>`
    )
    .join('');
  host.append(articles);
  const messages = new Map<string, HTMLElement>();
  const seen = new Set<string>();
  const sections = articles.querySelectorAll<HTMLElement>('[data-messages]');
  reviews.forEach((item, i) => messages.set(item.id, sections[i]));
  function appendOlder(page: ReviewMessage[]) {
    // The server reserves the first page for original posts plus recent
    // replies. Insert older replies after the original, preserving open forms.
    for (const message of page) {
      const section = messages.get(message.thread_id);
      if (!section || (message.id && seen.has(message.id))) continue;
      if (message.id) seen.add(message.id);
      const p = document.createElement('p');
      p.textContent = (message.author ?? '退会済み') + '：' + message.body;
      const first = message.id === 'm_' + message.thread_id;
      if (first) p.dataset.original = '';
      const original = section.firstElementChild;
      if (!first && original?.hasAttribute('data-original')) original.after(p);
      else section.prepend(p);
    }
  }
  appendOlder(result.messages);
  if (result.next_before_message) {
    const older = document.createElement('button');
    older.type = 'button';
    older.className = 'btn';
    older.textContent = '以前の返信を表示';
    let cursor = result.next_before_message;
    older.onclick = async () => {
      older.disabled = true;
      try {
        const page: Bundle = await api(url('/threads?before_message=' + encodeURIComponent(cursor)));
        if (!active() || !older.isConnected) return;
        appendOlder(page.messages);
        if (page.next_before_message && page.next_before_message !== cursor) cursor = page.next_before_message;
        else older.remove();
      } catch (err) {
        error(err);
      } finally {
        older.disabled = false;
      }
    };
    host.append(older);
  }
  function drawReviews() {
    const shown: Review[] = [];
    const targets = new Map<string, HTMLElement>();
    const elements = articles.querySelectorAll<HTMLElement>('article');
    reviews.forEach((item, i) => {
      const el = elements[i];
      el.hidden = options.unresolved && !!item.resolved_at;
      if (!el.hidden) {
        targets.set(item.id, el);
        shown.push(item);
      }
    });
    status.textContent =
      (shown.length ? '指摘 ' + shown.length + '件' : reviews.length ? '未解決の指摘はありません。' : 'まだ指摘はありません。') +
      (result.items.length === 100 ? '（最新100件まで）' : '');
    ctx.pins(
      perAnchor(shown).map(([anchor, threads]) => ({
        anchor,
        label: '指摘 ' + threads.length + '件 · 未解決 ' + threads.filter((t) => !t.resolved_at).length,
        row: targets.get(threads[0].id)!,
        relatedRows: threads.map((thread) => targets.get(thread.id)!),
      }))
    );
  }
  drawReviews();
  for (const button of host.querySelectorAll<HTMLButtonElement>('[data-thread]')) {
    button.onclick = () => {
      button.disabled = true;
      void write('/threads/' + encodeURIComponent(button.dataset.thread ?? ''), 'PATCH', { resolved: button.dataset.resolved !== 'true' })
        .then(reloadReviews)
        .catch(error)
        .finally(() => {
          button.disabled = false;
        });
    };
  }
  for (const form of host.querySelectorAll<HTMLFormElement>('form[data-reply]')) {
    formAction(
      form,
      async (data) => {
        const body = data.get('body');
        if (typeof body === 'string' && body.trim())
          await write('/threads/' + encodeURIComponent(form.dataset.reply ?? '') + '/messages', 'POST', { body });
        await reloadReviews();
      },
      error
    );
  }
  formAction(
    host.querySelector<HTMLFormElement>('[data-new-thread]'),
    async (data) => {
      const body = data.get('body');
      if (typeof body !== 'string' || !body.trim()) return;
      const anchor_id = await ctx.anchor();
      if (!active()) return;
      await write('/threads', 'POST', { body, anchor_id, rev: revision.rev });
      await reloadReviews();
    },
    error
  );
}

function formAction(form: HTMLFormElement | null, run: (data: FormData) => Promise<void>, report: (e: unknown) => void): void {
  if (!form) return;
  form.onsubmit = (event) => {
    event.preventDefault();
    const button = form.querySelector('button');
    if (button?.disabled) return;
    if (button) button.disabled = true;
    void run(new FormData(form))
      .then(() => form.reset())
      .catch(report)
      .finally(() => {
        if (button) button.disabled = false;
      });
  };
}
