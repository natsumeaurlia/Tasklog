import '../css/brain.css';
import { api, esc, formatDateShort, formatDateTime, isSpaceAdmin, openModal, state, toast, type ApiData } from '../api.ts';
import { colorOf, mountBrainGraph, NODE_COLORS, weightOf, type BrainEdge, type BrainNode, type GraphHandle } from './brain-graph.ts';
import { renderMemories } from './memories.ts';
import { bindMemoryActions, KIND_LABELS, memoryCard } from './memory-ui.ts';

type Tab = 'graph' | 'search' | 'knowledge' | 'review' | 'skills' | 'usage' | 'settings';
interface Ctx {
  projectKey: string | null;
  admin: boolean;
  guest: boolean;
  show: (tab: Tab) => Promise<void>;
}
type View = (panel: HTMLElement, ctx: Ctx) => Promise<(() => void) | void>;

const TYPE_LABELS: Partial<Record<string, string>> = {
  memory: '知識',
  issue: '課題',
  wiki: 'Wiki',
  document: 'ドキュメント',
  skill: 'Skill',
  project: 'プロジェクト',
};
const ORIGIN_LABELS: Partial<Record<string, string>> = {
  manual: '人が登録',
  source: '出典から自動',
  ai: 'AI が抽出',
  connector: 'AI 連携が提出',
};
const STATUS_LABELS: Partial<Record<string, string>> = { approved: '承認済み', proposed: '候補', superseded: '置換済み' };
const LEVELS = ['取り込まない', '候補として（人が承認）', '確定として（自動で承認）'];
const BLOCKS: Partial<Record<string, string>> = { not_bound: '未接続', off: 'オフ', stopped: '停止中', quota: '上限のため翌日まで停止' };

const query = (ctx: Ctx, extra: Record<string, string> = {}) =>
  new URLSearchParams({ ...(ctx.projectKey ? { project: ctx.projectKey } : {}), ...extra });
const issueKeyOf = (label: string) => label.split(' ')[0];

/** Tasklog Brain for a project, or for the space when `projectKey` is null. */
export async function renderBrain(container: HTMLElement, projectKey: string | null) {
  const admin = isSpaceAdmin();
  const guest = state.user?.role === 'guest' || state.projectMeta?.project?.my_role === 'guest';
  const tabs: [Tab, string][] = [
    ['graph', 'ネットワーク'],
    ['search', '検索'],
    ['knowledge', '知識'],
    ...(guest ? [] : ([['review', '候補']] as [Tab, string][])),
    ['skills', 'Skills'],
    ['usage', '利用状況'],
    ...(admin ? ([['settings', '設定']] as [Tab, string][]) : []),
  ];
  container.innerHTML = `<div class="brain-page">
    <header class="brain-head">
      <h1>Tasklog Brain</h1>
      <p class="text-sm text-muted">${projectKey ? `${esc(projectKey)} で` : 'スペース全体で'}育った出典つきの知識と、その参照・Skills の利用を見られます。表示されるのは、あなたが閲覧できるものだけです。</p>
    </header>
    <div class="brain-tabs" role="tablist" aria-label="Tasklog Brain">${tabs
      .map(
        ([id, label]) =>
          `<button type="button" role="tab" id="brain-tab-${id}" aria-controls="brain-panel" data-brain-tab="${id}">${label}</button>`
      )
      .join('')}</div>
    <section id="brain-panel" class="brain-panel" role="tabpanel"></section>
  </div>`;
  const panel = container.querySelector<HTMLElement>('#brain-panel')!;
  const buttons = [...container.querySelectorAll<HTMLButtonElement>('[data-brain-tab]')];
  let dispose: (() => void) | void;
  let seq = 0;

  const ctx: Ctx = {
    projectKey,
    admin,
    guest,
    async show(tab) {
      const mine = ++seq;
      dispose?.();
      dispose = undefined;
      for (const b of buttons) {
        const on = b.dataset.brainTab === tab;
        b.setAttribute('aria-selected', String(on));
        b.tabIndex = on ? 0 : -1;
      }
      panel.setAttribute('aria-labelledby', `brain-tab-${tab}`);
      const url = new URL(location.href);
      url.searchParams.set('tab', tab);
      history.replaceState(history.state, '', url);
      panel.innerHTML = '<p class="text-sm text-muted">読み込み中...</p>';
      try {
        const done = await VIEWS[tab](panel, ctx);
        if (mine === seq) dispose = done;
        else done?.();
      } catch (err) {
        if (mine === seq) panel.innerHTML = `<div class="card card-body"><p class="memory-flag">${esc((err as Error).message)}</p></div>`;
      }
    },
  };
  for (const b of buttons) b.onclick = () => void ctx.show(b.dataset.brainTab as Tab);
  container.querySelector<HTMLElement>('.brain-tabs')!.onkeydown = (e) => {
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0 || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft')) return;
    const next = buttons[(i + (e.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length];
    next.focus();
    next.click();
  };
  const asked = new URLSearchParams(location.search).get('tab');
  await ctx.show(tabs.some(([id]) => id === asked) ? (asked as Tab) : 'graph');
}

function emptyBrain(ctx: Ctx) {
  const next = ctx.admin
    ? '<button type="button" class="btn btn-primary btn-sm" data-go="settings">取り込みを設定する</button>'
    : '<button type="button" class="btn btn-sm" data-go="knowledge">共有メモリを見る</button>';
  return `<div class="brain-empty card card-body">
    <strong>まだ表示できる知識がありません</strong>
    <p class="text-sm text-muted">承認された共有メモリや、管理者が許可した Wiki・完了した課題・ドキュメントから取り込んだ知識が、ここに光点としてつながります。</p>
    ${next}
  </div>`;
}

const graphView: View = async (panel, ctx) => {
  const data = await api('/api/brain/graph?' + query(ctx, { days: '90', candidates: ctx.guest ? 'false' : 'true' }));
  const nodes: BrainNode[] = data.nodes;
  const edges: BrainEdge[] = data.edges;
  const memories = nodes.filter((n) => n.type === 'memory');
  if (!memories.length) {
    panel.innerHTML = emptyBrain(ctx);
    panel.querySelector<HTMLButtonElement>('[data-go]')!.onclick = (e) => void ctx.show((e.currentTarget as HTMLElement).dataset.go as Tab);
    return;
  }
  const days = [...new Set(memories.map((n) => (n.created_at ?? '').slice(0, 10)).filter(Boolean))].sort();
  const legend = Object.entries({
    memory: '承認済みの知識',
    proposed: '候補',
    superseded: '置換済み',
    issue: '課題',
    wiki: 'Wiki',
    document: 'ドキュメント',
    skill: 'Skill',
    project: 'プロジェクト',
  })
    .map(([key, label]) => `<li><span class="brain-dot" style="background:${NODE_COLORS[key]}"></span>${label}</li>`)
    .join('');
  panel.innerHTML = `<div class="brain-controls">
      <label class="brain-time">この日までに作られた知識
        <input type="range" name="until" min="0" max="${days.length - 1}" value="${days.length - 1}" aria-valuetext="${esc(days.at(-1))}">
        <output>${esc(days.at(-1))}</output></label>
      ${ctx.guest ? '' : '<label class="text-sm"><input type="checkbox" name="candidates" checked> 候補も表示</label>'}
      <ul class="brain-legend" aria-label="色の意味">${legend}</ul>
    </div>
    <div class="brain-stage">
      <div class="brain-canvas-wrap">
        <canvas class="brain-canvas" tabindex="0" role="img" aria-describedby="brain-graph-help"></canvas>
        <p id="brain-graph-help" class="brain-help">ドラッグで回転、Shift+ドラッグか 2 本指で移動、ホイールかピンチで拡大。キーボードでは矢印で回転、+ と - で拡大縮小、[ と ] で順に選択、0 で元の向き、Esc で選択を外す。点の大きさは直近 90 日の参照と利用の多さです。</p>
      </div>
      <aside class="brain-detail card card-body" aria-live="polite"></aside>
    </div>
    <details class="brain-list card"><summary></summary><div class="brain-list-body"></div></details>
    ${data.truncated ? '<p class="text-xs text-muted">参照の多い 400 件までを表示しています。プロジェクトを選ぶと絞り込めます。</p>' : ''}`;
  const canvas = panel.querySelector<HTMLCanvasElement>('canvas')!;
  const detail = panel.querySelector<HTMLElement>('.brain-detail')!;
  const slider = panel.querySelector<HTMLInputElement>('[name="until"]')!;
  const output = panel.querySelector('output')!;
  const candidates = panel.querySelector<HTMLInputElement>('[name="candidates"]');
  const listBody = panel.querySelector<HTMLElement>('.brain-list-body')!;
  let handle: GraphHandle | null = null;
  let shown: { nodes: BrainNode[]; edges: BrainEdge[] } = { nodes: [], edges: [] };

  const select = (node: BrainNode | null) => {
    detail.innerHTML = node ? nodeDetail(node, shown) : overview(shown.nodes);
    for (const b of detail.querySelectorAll<HTMLButtonElement>('[data-select]')) {
      b.onclick = () => {
        handle?.select(b.dataset.select!);
        select(shown.nodes.find((n) => n.id === b.dataset.select) ?? null);
      };
    }
    detail
      .querySelector<HTMLButtonElement>('[data-open-memory]')
      ?.addEventListener('click', (e) => void openMemory(Number((e.currentTarget as HTMLElement).dataset.openMemory)));
    detail
      .querySelector<HTMLButtonElement>('[data-open-skill]')
      ?.addEventListener('click', (e) => void openSkill(Number((e.currentTarget as HTMLElement).dataset.openSkill), ctx, async () => {}));
  };

  const render = () => {
    const until = days[Number(slider.value)] ?? days.at(-1)!;
    output.textContent = until;
    slider.setAttribute('aria-valuetext', until);
    const keep = new Set(
      memories
        .filter((n) => (candidates?.checked ?? false) || n.status !== 'proposed')
        .filter((n) => (n.created_at ?? '').slice(0, 10) <= until)
        .map((n) => n.id)
    );
    const memoryIds = new Set(keep);
    for (const e of edges) {
      if (memoryIds.has(e.source) && !e.target.startsWith('m')) keep.add(e.target);
      if (memoryIds.has(e.target) && !e.source.startsWith('m')) keep.add(e.source);
    }
    shown = { nodes: nodes.filter((n) => keep.has(n.id)), edges: edges.filter((e) => keep.has(e.source) && keep.has(e.target)) };
    const count = (type: string) => shown.nodes.filter((n) => n.type === type).length;
    canvas.setAttribute(
      'aria-label',
      `知識 ${count('memory')} 件、課題 ${count('issue')} 件、Wiki ${count('wiki')} 件、ドキュメント ${count('document')} 件、Skill ${count('skill')} 件のつながり`
    );
    handle?.destroy();
    handle = mountBrainGraph(canvas, shown.nodes, shown.edges, select);
    panel.querySelector('.brain-list summary')!.textContent = `一覧で見る（${shown.nodes.length} 件）`;
    listBody.innerHTML = Object.keys(TYPE_LABELS)
      .map((type) => {
        const items = shown.nodes.filter((n) => n.type === type).sort((a, b) => weightOf(b) - weightOf(a));
        return items.length
          ? `<h3>${TYPE_LABELS[type]}（${items.length}）</h3><ul>${items
              .map(
                (n) =>
                  `<li><button type="button" class="link-btn" data-select="${esc(n.id)}">${esc(n.label)}</button>${weightOf(n) ? ` <small>参照・利用 ${weightOf(n)}</small>` : ''}</li>`
              )
              .join('')}</ul>`
          : '';
      })
      .join('');
    for (const b of listBody.querySelectorAll<HTMLButtonElement>('[data-select]')) {
      b.onclick = () => {
        handle?.select(b.dataset.select!);
        select(shown.nodes.find((n) => n.id === b.dataset.select) ?? null);
        detail.focus();
      };
    }
    select(null);
  };
  detail.tabIndex = -1;
  slider.oninput = () => (output.textContent = days[Number(slider.value)]);
  slider.onchange = render;
  if (candidates) candidates.onchange = render;
  render();
  return () => handle?.destroy();
};

function overview(nodes: BrainNode[]) {
  const top = nodes
    .filter((n) => weightOf(n) > 0)
    .sort((a, b) => weightOf(b) - weightOf(a))
    .slice(0, 6);
  return `<strong>選択していません</strong>
    <p class="text-sm text-muted">点を選ぶと、出典・関連する判断・Skills と利用の実績を表示します。</p>
    ${top.length ? `<h3>よく参照される知識と Skills</h3><ol class="brain-top">${top.map((n) => `<li><button type="button" class="link-btn" data-select="${esc(n.id)}">${esc(n.label)}</button> <small>${weightOf(n)}</small></li>`).join('')}</ol>` : '<p class="text-sm text-muted">直近 90 日の参照はまだありません。</p>'}`;
}

function sourceLink(n: BrainNode) {
  const key = esc(n.project_key ?? '');
  if (n.type === 'issue') return `/view/${esc(issueKeyOf(n.label))}`;
  if (n.type === 'wiki') return `/projects/${key}/wiki?page=${encodeURIComponent(n.label)}`;
  if (n.type === 'document') return `/projects/${key}/docs?doc=${n.ref}`;
  if (n.type === 'project') return `/projects/${key}`;
  return '';
}

function nodeDetail(n: BrainNode, shown: { nodes: BrainNode[]; edges: BrainEdge[] }) {
  const byId = new Map(shown.nodes.map((x) => [x.id, x]));
  const related = shown.edges.flatMap((e) =>
    e.source === n.id ? [[byId.get(e.target), e.relation] as const] : e.target === n.id ? [[byId.get(e.source), e.relation] as const] : []
  );
  const group = (title: string, items: (BrainNode | undefined)[]) => {
    const list = items.filter((x): x is BrainNode => !!x);
    return list.length
      ? `<h3>${title}</h3><ul>${list.map((x) => `<li><span class="brain-dot" style="background:${colorOf(x)}"></span><button type="button" class="link-btn" data-select="${esc(x.id)}">${esc(x.label)}</button></li>`).join('')}</ul>`
      : '';
  };
  const c = n.counts ?? {};
  const counts =
    n.type === 'memory'
      ? `<dl class="brain-counts"><div><dt>検索で表示</dt><dd>${c.retrieved ?? 0}</dd></div><div><dt>開かれた</dt><dd>${c.viewed ?? 0}</dd></div><div><dt>作業で使用</dt><dd>${c.used ?? 0}</dd></div></dl>`
      : n.type === 'skill'
        ? `<dl class="brain-counts"><div><dt>取得</dt><dd>${c.fetched ?? 0}</dd></div><div><dt>成功</dt><dd>${c.success ?? 0}</dd></div><div><dt>失敗</dt><dd>${c.failure ?? 0}</dd></div></dl>`
        : '';
  const meta = [
    TYPE_LABELS[n.type],
    n.kind && KIND_LABELS[n.kind],
    n.status && STATUS_LABELS[n.status],
    n.origin && ORIGIN_LABELS[n.origin],
    n.project_key,
    n.created_at && `作成 ${formatDateShort(n.created_at)}`,
    n.updated_at && `更新 ${formatDateShort(n.updated_at)}`,
  ].filter(Boolean);
  const link = sourceLink(n);
  const action =
    n.type === 'memory'
      ? `<button type="button" class="btn btn-sm" data-open-memory="${n.ref}">本文と履歴を見る</button>`
      : n.type === 'skill'
        ? `<button type="button" class="btn btn-sm" data-open-skill="${n.ref}">手順を見る</button>`
        : link
          ? `<a class="btn btn-sm" href="${link}" data-nav="${link}">開く</a>`
          : '';
  const others = related.map(([x]) => x);
  return `<div class="brain-node-head"><span class="brain-dot" style="background:${colorOf(n)}"></span><strong>${esc(n.label)}</strong></div>
    <p class="text-xs text-muted">${meta.map((m) => esc(m)).join(' ・ ')}</p>
    ${counts}
    ${n.type === 'memory' || n.type === 'skill' ? '<p class="text-xs text-muted">直近 90 日の件数です。誰が使ったかは記録していません。</p>' : ''}
    ${action}
    ${group(
      '出典',
      others.filter((x) => x && ['issue', 'wiki', 'document'].includes(x.type))
    )}
    ${group(
      '関連する判断・知識',
      others.filter((x) => x?.type === 'memory')
    )}
    ${group(
      'Skills',
      others.filter((x) => x?.type === 'skill')
    )}`;
}

async function openMemory(id: number) {
  const { memory, revisions } = await api(`/api/memories/${id}`);
  openModal(
    memory.title,
    `${memoryCard(memory)}
    <h3 class="brain-sub">版の履歴</h3>
    <ol class="brain-history">${revisions.map((r: ApiData) => `<li>v${r.version} ${esc(STATUS_LABELS[r.status] ?? r.status)} ・ ${esc(formatDateTime(r.created_at))} ・ ${esc(r.title)}</li>`).join('')}</ol>`
  );
}

const searchView: View = async (panel, ctx) => {
  panel.innerHTML = `<form class="memory-search card card-body" role="search">
      <input class="form-control" name="q" placeholder="例: 請求書の再発行の手順は？" aria-label="Tasklog Brain に質問" required>
      <label class="text-sm"><input type="checkbox" name="history"> 過去の版も含める</label>
      <button type="submit" class="btn btn-dark btn-sm">検索</button>
    </form>
    <p class="text-xs text-muted">検索語は外部の検索に送る前に個人情報や秘密値を除きます。判断できないときは Tasklog 内の検索だけで探します。検索語そのものは保存しません。</p>
    <div class="memory-result" aria-live="polite"></div>`;
  const form = panel.querySelector<HTMLFormElement>('form')!;
  const result = panel.querySelector<HTMLElement>('.memory-result')!;
  form.onsubmit = async (e) => {
    e.preventDefault();
    const q = form.q.value.trim();
    const found = await api(
      '/api/memories/recall?' + query(ctx, { q, limit: '10', ...(form.history.checked ? { include_history: 'true' } : {}) })
    );
    const notes = [
      found.insufficient_evidence && '出典のある記録が見つかりません。根拠不足として扱い、推測で補わないでください。',
      found.degraded.privacy_hold && '個人情報の可能性がある検索語のため、外部の検索には送らず Tasklog 内だけで探しました。',
      (found.degraded.ai_search || found.degraded.vector || found.degraded.agent_memory) &&
        '外部の検索に接続できなかったため、Tasklog 内の検索で補いました。',
    ].filter(Boolean);
    result.innerHTML = `<div class="card card-body">
      <strong class="text-sm">検索結果 ${found.memories.length} 件 ・ 独立した出典 ${found.independent_evidence_count} 件</strong>
      ${notes.map((n) => `<p class="memory-flag">${esc(n)}</p>`).join('')}
      <div class="memory-list">${found.memories
        .map(
          (m: ApiData) =>
            `${memoryCard(m)}${m.status === 'approved' && !m.historical ? `<button type="button" class="btn btn-xs brain-used" data-used="${m.id}">この記録を作業に使った</button>` : ''}`
        )
        .join('')}</div>
    </div>`;
  };
  result.onclick = async (e) => {
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-used]');
    if (!button) return;
    button.disabled = true;
    await api(`/api/memories/${button.dataset.used}/usage`, { method: 'POST' });
    button.textContent = '利用を記録しました';
  };
};

const knowledgeView: View = async (panel, ctx) => {
  await renderMemories(panel, ctx.projectKey);
};

const reviewView: View = async (panel, ctx) => {
  const load = async () => {
    const [{ memories }, { skills }] = await Promise.all([
      api('/api/memories?' + query(ctx, { status: 'proposed', include_expired: 'true', limit: '100' })),
      api('/api/brain/skills?' + query(ctx, { include_drafts: 'true' })),
    ]);
    const pending = skills.filter((s: ApiData) => s.proposed > 0);
    panel.innerHTML = `<p class="text-sm text-muted">AI の推測、矛盾、AI 連携からの提出、社内範囲を広げる候補は、ここで人が承認するまで検索にも AI にも使われません。</p>
      <h2 class="brain-sub">知識の候補（${memories.length}）</h2>
      <div class="memory-list" id="brain-review">${memories.length ? memories.map((m: ApiData) => memoryCard(m, true)).join('') : '<p class="text-sm text-muted">承認待ちの候補はありません。</p>'}</div>
      <h2 class="brain-sub">Skills の候補（${pending.length}）</h2>
      <div class="brain-cards">${pending.length ? pending.map(skillCard).join('') : '<p class="text-sm text-muted">承認待ちの版はありません。</p>'}</div>`;
    bindMemoryActions(panel.querySelector<HTMLElement>('#brain-review')!, load);
    bindSkillCards(panel, ctx, load);
  };
  await load();
};

function skillCard(s: ApiData) {
  const status = s.usable ? '使用中' : s.status === 'retired' ? '停止中' : '承認待ち';
  return `<article class="brain-skill card card-body">
    <header><strong>${esc(s.title)}</strong> <span class="memory-kind">${status}</span>${s.proposed ? ` <span class="memory-flag">候補 ${s.proposed} 件</span>` : ''}</header>
    <code class="text-xs">${esc(s.name)}${s.current_version ? ` v${s.current_version}` : ''}</code>
    <p class="text-sm">${esc(s.description ?? '承認済みの版はまだありません。')}</p>
    <small class="text-muted">取得 ${s.fetched} ・ 成功 ${s.succeeded} ・ 失敗 ${s.failed}</small>
    <div><button type="button" class="btn btn-xs" data-skill-open="${s.id}">開く</button></div>
  </article>`;
}

function bindSkillCards(host: HTMLElement, ctx: Ctx, reload: () => Promise<void>) {
  for (const b of host.querySelectorAll<HTMLButtonElement>('[data-skill-open]'))
    b.onclick = () => void openSkill(Number(b.dataset.skillOpen), ctx, reload);
}

const skillsView: View = async (panel, ctx) => {
  const load = async () => {
    const { skills } = await api('/api/brain/skills?' + query(ctx, { include_drafts: 'true' }));
    panel.innerHTML = `<div class="brain-bar">
        <p class="text-sm text-muted">Skill は承認済みの記録から作る再利用手順です。検証と承認のあとだけ AI に渡り、根拠の記録が失効するとその版は自動で使えなくなります。</p>
        ${ctx.projectKey && !ctx.guest ? '<button type="button" class="btn btn-primary btn-sm" data-reflect>記録から候補を作る</button>' : ''}
      </div>
      <div class="brain-cards">${skills.length ? skills.map(skillCard).join('') : '<p class="text-sm text-muted">まだ Skill はありません。承認済みの判断やルールが増えたら、候補を作れます。</p>'}</div>`;
    bindSkillCards(panel, ctx, load);
    const reflect = panel.querySelector<HTMLButtonElement>('[data-reflect]');
    if (reflect)
      reflect.onclick = async () => {
        reflect.disabled = true;
        try {
          const made = await api('/api/brain/reflect', { method: 'POST', body: { project: ctx.projectKey } });
          toast('Skill の候補を作りました。検証結果を確かめて承認してください');
          await load();
          await openSkill(made.skill.id, ctx, load);
        } catch (err) {
          toast((err as Error).message, 'error');
          reflect.disabled = false;
        }
      };
  };
  await load();
};

async function openSkill(id: number, ctx: Ctx, reload: () => Promise<void>) {
  const data = await api(`/api/brain/skills/${id}?purpose=view`);
  const { skill, current, versions, outcomes } = data;
  const manage = skill.manage && !ctx.guest;
  const versionHtml = (v: ApiData) => {
    const buttons = manage
      ? [
          v.status === 'proposed' &&
            v.checks_passed &&
            `<button type="button" class="btn btn-xs btn-primary" data-skill-action="approve" data-version="${v.version}">承認</button>`,
          v.status === 'proposed' &&
            `<button type="button" class="btn btn-xs" data-skill-action="reject" data-version="${v.version}">却下</button>`,
          (v.status === 'superseded' || (v.status === 'approved' && v.version !== skill.current_version)) &&
            `<button type="button" class="btn btn-xs" data-skill-action="rollback" data-version="${v.version}">この版に戻す</button>`,
        ].filter(Boolean)
      : [];
    return `<li class="brain-version">
      <strong>v${v.version}</strong> ${esc({ proposed: '候補', approved: '承認済み', rejected: '却下', superseded: '過去の版' }[v.status as string] ?? v.status)} ・ ${esc({ user: '人が作成', ai: 'AI が作成', template: 'テンプレート', rollback: '以前の版に戻した' }[v.origin as string] ?? v.origin)} ・ ${esc(formatDateShort(v.created_at))}
      ${v.change_note ? `<p class="text-xs">${esc(v.change_note)}</p>` : ''}
      ${v.readable ? (v.version === current?.version ? '' : `<details><summary class="text-xs">本文を見る</summary><p class="text-xs">${esc(v.description)}</p><pre class="brain-skill-md">${esc(v.body)}</pre></details>`) : '<p class="memory-flag">根拠の記録が失効したか閲覧できないため、この版は使えません。</p>'}
      <ul class="brain-checks">${v.checks.map((c: ApiData) => `<li class="${c.ok ? 'ok' : 'ng'}">${c.ok ? '合格' : '不合格'}: ${esc(c.message)}</li>`).join('')}</ul>
      <small class="text-muted">根拠: ${v.sources.map((s: ApiData) => `M${s.memory_id} v${s.memory_version}${s.current ? '' : '（更新・失効あり）'}`).join(', ') || 'なし'}</small>
      ${buttons.length ? `<div class="memory-actions">${buttons.join('')}</div>` : ''}
    </li>`;
  };
  const tally = (outcome: string) =>
    outcomes.filter((o: ApiData) => o.outcome === outcome).reduce((sum: number, o: ApiData) => sum + o.n, 0);
  openModal(
    skill.title,
    `<div class="brain-skill-modal">
      <p class="text-xs text-muted"><code>${esc(skill.name)}</code> ・ ${esc({ draft: '承認待ち', active: '有効', retired: '停止中' }[skill.status as string] ?? skill.status)} ・ 報告: 成功 ${tally('success')} / 一部 ${tally('partial')} / 失敗 ${tally('failure')}</p>
      ${current ? `<h3 class="brain-sub">現在の手順（v${current.version}）</h3><pre class="brain-skill-md">${esc(current.skill_md)}</pre>` : '<p class="memory-flag">承認済みの版はまだありません。</p>'}
      ${
        current && skill.status === 'active'
          ? `<form class="brain-report"><label class="form-label">使った結果<select class="form-control" name="outcome"><option value="success">成功</option><option value="partial">一部うまくいった</option><option value="failure">失敗</option></select></label>
            <label class="form-label">メモ（個人情報は自動で除きます）<input class="form-control" name="note" maxlength="1000"></label><button type="submit" class="btn btn-sm">結果を報告</button></form>`
          : ''
      }
      ${manage ? `<div class="memory-actions"><button type="button" class="btn btn-xs" data-skill-improve>記録と報告から改善版を作る</button><button type="button" class="btn btn-xs" data-skill-action="${skill.status === 'retired' ? 'activate' : 'retire'}">${skill.status === 'retired' ? '再開' : '停止'}</button></div>` : ''}
      <h3 class="brain-sub">版</h3><ol class="brain-versions">${versions.map(versionHtml).join('')}</ol>
    </div>`,
    (dialog, close) => {
      const run = async (work: () => Promise<unknown>, done: string) => {
        try {
          await work();
          toast(done);
          close();
          await reload();
          await openSkill(id, ctx, reload);
        } catch (err) {
          toast((err as Error).message, 'error');
        }
      };
      for (const b of dialog.querySelectorAll<HTMLButtonElement>('[data-skill-action]')) {
        b.onclick = () =>
          void run(
            () =>
              api(`/api/brain/skills/${id}`, {
                method: 'PATCH',
                body: { action: b.dataset.skillAction, version: Number(b.dataset.version) || undefined },
              }),
            '更新しました'
          );
      }
      const improve = dialog.querySelector<HTMLButtonElement>('[data-skill-improve]');
      if (improve)
        improve.onclick = () =>
          void run(() => api('/api/brain/reflect', { method: 'POST', body: { skill_id: id } }), '改善版の候補を作りました');
      const report = dialog.querySelector<HTMLFormElement>('.brain-report');
      if (report)
        report.onsubmit = (e) => {
          e.preventDefault();
          void run(
            () =>
              api(`/api/brain/skills/${id}/report`, { method: 'POST', body: { outcome: report.outcome.value, note: report.note.value } }),
            '結果を記録しました'
          );
        };
    }
  );
}

const usageView: View = async (panel, ctx) => {
  const s = await api('/api/brain/stats?' + query(ctx, { days: '30' }));
  const t = s.totals;
  const tiles: [string, number][] = [
    ['検索', t.searches],
    ['検索で表示', t.retrieved],
    ['開かれた', t.viewed],
    ['作業に使われた', t.used],
    ['Skill の取得', t.skill_fetched],
    ['Skill の成功', t.skill_success],
    ['Skill の失敗', t.skill_failure],
  ];
  const max = Math.max(1, ...s.series.map((d: ApiData) => Math.max(d.retrieved, d.used, d.search)));
  const w = Math.max(1, s.series.length);
  const bar = (d: ApiData, i: number, key: string, offset: number, color: string) => {
    const h = (d[key] / max) * 100;
    return `<rect x="${(i / w) * 100 + offset}%" y="${100 - h}%" width="${(100 / w) * 0.3}%" height="${h}%" fill="${color}"><title>${esc(d.day)} ${key === 'used' ? '作業に使われた' : key === 'retrieved' ? '検索で表示' : '検索'} ${d[key]}</title></rect>`;
  };
  panel.innerHTML = `<p class="text-sm text-muted">直近 ${s.days} 日の件数です。閲覧できる知識と Skills だけを数え、検索語や、誰が何をしたかは保存していません。</p>
    <div class="brain-tiles">${tiles.map(([label, n]) => `<div class="brain-tile card"><span>${label}</span><strong>${n}</strong></div>`).join('')}</div>
    ${
      s.series.length
        ? `<figure class="brain-chart card card-body"><figcaption class="text-sm">日ごとの検索・表示・利用</figcaption>
          <svg role="img" aria-label="日ごとの検索、検索で表示、作業に使われた件数" preserveAspectRatio="none" viewBox="0 0 100 100">${s.series
            .map(
              (d: ApiData, i: number) =>
                bar(d, i, 'search', 0, '#94a3b8') +
                bar(d, i, 'retrieved', (100 / w) * 0.32, '#38bdf8') +
                bar(d, i, 'used', (100 / w) * 0.64, '#f472b6')
            )
            .join('')}</svg>
          <ul class="brain-legend"><li><span class="brain-dot" style="background:#94a3b8"></span>検索</li><li><span class="brain-dot" style="background:#38bdf8"></span>検索で表示</li><li><span class="brain-dot" style="background:#f472b6"></span>作業に使われた</li></ul></figure>`
        : '<p class="text-sm text-muted">この期間の利用はまだありません。</p>'
    }
    <div class="brain-columns">
      <section class="card card-body"><h3 class="brain-sub">よく参照される知識</h3>${table(
        ['知識', '表示', '閲覧', '利用'],
        s.top_memories.map((m: ApiData) => [
          `${esc(m.title)} <small>${esc(m.project_key ?? '社内共通')}</small>`,
          m.retrieved,
          m.viewed,
          m.used,
        ])
      )}</section>
      <section class="card card-body"><h3 class="brain-sub">Skills の利用</h3>${table(
        ['Skill', '取得', '成功', '一部', '失敗'],
        s.skills.map((k: ApiData) => [esc(k.title), k.fetched, k.success, k.partial, k.failure])
      )}</section>
    </div>`;
};

function table(head: string[], rows: unknown[][]) {
  if (!rows.length) return '<p class="text-sm text-muted">まだありません。</p>';
  return `<table class="brain-table"><thead><tr>${head.map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${String(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

const settingsView: View = async (panel, ctx) => {
  const o = await api('/api/brain');
  const s = o.settings;
  const projects = o.projects.filter((p: ApiData) => !ctx.projectKey || p.project_key === ctx.projectKey);
  const select = (p: ApiData, kind: string) =>
    `<select class="form-control" name="${kind}" aria-label="${esc(p.project_key)} の${{ issues: '課題', wikis: 'Wiki', documents: 'ドキュメント' }[kind]}">${LEVELS.map((label, i) => `<option value="${i}"${p[kind] === i ? ' selected' : ''}>${label}</option>`).join('')}</select>`;
  const external = (key: string, label: string, note: string) => {
    const e = o.external[key];
    return `<label class="brain-switch"><input type="checkbox" name="${key}_enabled"${s[`${key}_enabled`] ? ' checked' : ''}${o.bound[key] ? '' : ' disabled'}>
      <span><strong>${label}</strong>（${e.ready ? '利用中' : esc(BLOCKS[e.block] ?? e.block)}）<br><small class="text-muted">${note}</small></span></label>`;
  };
  const queue = (o.queue.queue as ApiData[]).map((q) => `${q.task}/${q.state}: ${q.n}`).join(' ・ ') || '待ちなし';
  const deletes =
    (o.queue.external_deletes as ApiData[])
      .map((d) => `${d.target}: 待ち ${d.pending} / 再試行 ${d.retrying} / 失敗 ${d.failed}`)
      .join(' ・ ') || 'なし';
  panel.innerHTML = `<form class="brain-settings">
    <section class="card card-body">
      <h2 class="brain-sub">取り込み</h2>
      <label class="brain-switch"><input type="checkbox" name="enabled"${s.enabled ? ' checked' : ''}><span><strong>Wiki・完了した課題・ドキュメントの変更を取り込む</strong><br>
        <small class="text-muted">変更から数分後に、5 分ごとの処理で差分だけを取り込みます。個人の会話や本人専用のデータは取り込みません。</small></span></label>
      <table class="brain-table"><thead><tr><th scope="col">プロジェクト</th><th scope="col">完了した課題</th><th scope="col">Wiki</th><th scope="col">ドキュメント</th><th scope="col"></th></tr></thead>
      <tbody>${projects
        .map(
          (
            p: ApiData
          ) => `<tr data-project="${esc(p.project_key)}"><td>${esc(p.name)} <small>${esc(p.project_key)}</small></td><td>${select(p, 'issues')}</td><td>${select(p, 'wikis')}</td><td>${select(p, 'documents')}</td>
          <td><button type="button" class="btn btn-xs" data-level-save>保存</button> <button type="button" class="btn btn-xs" data-backfill>既存を取り込む</button></td></tr>`
        )
        .join('')}</tbody></table>
      <p class="text-xs text-muted">「確定として」は、管理者が信頼した出典の内容をそのまま承認済みにします。AI の推測、矛盾、指示のような文、個人情報の確認が必要な文は、この設定でも候補になります。</p>
    </section>
    ${
      ctx.projectKey
        ? '<p class="text-sm"><a href="/brain?tab=settings" data-nav="/brain?tab=settings">外部サービス・予算・外部へ出さない語は、スペースの Tasklog Brain 設定で変更します</a></p>'
        : `<section class="card card-body">
      <h2 class="brain-sub">外部サービス（初期はすべてオフ）</h2>
      ${external('ai', 'Workers AI で要約・抽出する', 'Gemma 4 で知識の抽出と Skill の下書きを作ります。')}
      ${external('vector', 'Vectorize で意味検索する', 'EmbeddingGemma で 768 次元のベクトルにして、バインディング VECTORIZE の索引に保存します。')}
      ${external('agent_memory', 'Agent Memory にも保存して検索する', 'バインディング AGENT_MEMORY のプロファイルに保存し、検索に使います。')}
      <div class="brain-consent">
        <p class="text-sm">送るのは、承認済みの知識と検索語から個人情報・顧客識別子・秘密値を除いた文だけです。判断できない文は送りません。Cloudflare アカウントの利用料が発生することがあり、下の上限に達すると翌日まで止まります。</p>
        ${
          s.consent_at
            ? `<p class="text-sm">同意済み: ${esc(s.consent_by ?? '')} ${esc(formatDateTime(s.consent_at))} <button type="button" class="btn btn-xs" data-revoke>同意を取り消す（送った複製も削除）</button></p>`
            : '<label class="text-sm"><input type="checkbox" name="consent"> 上記に同意して、選んだ外部サービスを有効にする</label>'
        }
      </div>
      <div class="memory-form-row">
        <label class="form-label">1 日の呼び出し上限<input class="form-control" type="number" name="daily_calls" min="0" max="100000" value="${s.daily_calls}"></label>
        <label class="form-label">1 日のトークン上限<input class="form-control" type="number" name="daily_tokens" min="0" max="50000000" value="${s.daily_tokens}"></label>
      </div>
      <p class="text-xs text-muted">今日の利用: 呼び出し ${o.budget.calls} 回 ・ トークン ${o.budget.tokens}${s.paused_until ? ` ・ ${esc(s.pause_reason)}（${esc(formatDateTime(s.paused_until))} まで停止）` : ''}</p>
      <label class="form-label">外部へ出さない語（顧客名など。1 行に 1 つ）<textarea class="form-control" name="private_terms" rows="3" maxlength="4000">${esc(s.private_terms)}</textarea></label>
      <button type="button" class="btn btn-xs" data-pause>${s.paused ? '外部サービスを再開する' : '外部サービスをすぐ止める'}</button>
    </section>`
    }
    <section class="card card-body">
      <h2 class="brain-sub">処理状況</h2>
      <p class="text-sm">取り込みの列: ${esc(queue)}</p>
      <p class="text-sm">外部の複製の削除: ${esc(deletes)}</p>
      <div class="memory-actions"><button type="button" class="btn btn-xs" data-process>今すぐ処理</button><button type="button" class="btn btn-xs" data-retry>失敗をやり直して処理</button></div>
    </section>
    <div class="memory-actions"><button type="submit" class="btn btn-primary">保存</button></div>
  </form>`;
  const form = panel.querySelector<HTMLFormElement>('form')!;
  const checked = (name: string) => form.querySelector<HTMLInputElement>(`[name="${name}"]`)?.checked;
  const value = (name: string) => form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`)?.value;
  const act = async (work: () => Promise<unknown>, done: string) => {
    try {
      await work();
      toast(done);
      await ctx.show('settings');
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    const body: Record<string, unknown> = { enabled: checked('enabled') };
    if (!ctx.projectKey) {
      Object.assign(body, {
        ai_enabled: checked('ai_enabled'),
        vector_enabled: checked('vector_enabled'),
        agent_memory_enabled: checked('agent_memory_enabled'),
        daily_calls: Number(value('daily_calls')),
        daily_tokens: Number(value('daily_tokens')),
        private_terms: value('private_terms'),
        ...(checked('consent') ? { consent: true } : {}),
      });
    }
    void act(() => api('/api/brain', { method: 'PATCH', body }), '保存しました');
  };
  form.onclick = (e) => {
    const target = (e.target as HTMLElement).closest<HTMLButtonElement>('button[type="button"]');
    if (!target) return;
    const row = target.closest<HTMLElement>('[data-project]');
    const level = (kind: string) => Number(row?.querySelector<HTMLSelectElement>(`[name="${kind}"]`)?.value ?? 0);
    if (target.hasAttribute('data-level-save'))
      void act(
        () =>
          api('/api/brain/projects', {
            method: 'PATCH',
            body: { project: row!.dataset.project, issues: level('issues'), wikis: level('wikis'), documents: level('documents') },
          }),
        '取り込み対象を保存しました'
      );
    if (target.hasAttribute('data-backfill')) {
      const types = (['issue', 'wiki', 'document'] as const).filter((t) => level(`${t}s`) > 0);
      if (!types.length) return toast('取り込む種類を「候補として」か「確定として」にして保存してください', 'error');
      void act(
        () => api('/api/brain/backfill', { method: 'POST', body: { project: row!.dataset.project, types } }),
        '既存のデータを取り込みの列に入れました'
      );
    }
    if (
      target.hasAttribute('data-revoke') &&
      confirm('同意を取り消すと外部サービスはすべてオフになり、送った複製は削除の列に入ります。よろしいですか？')
    )
      void act(() => api('/api/brain', { method: 'PATCH', body: { consent: false } }), '同意を取り消しました');
    if (target.hasAttribute('data-pause'))
      void act(() => api('/api/brain', { method: 'PATCH', body: { paused: !s.paused } }), s.paused ? '再開しました' : '止めました');
    if (target.hasAttribute('data-process') || target.hasAttribute('data-retry'))
      void act(
        () => api('/api/brain/process', { method: 'POST', body: { retry_failed: target.hasAttribute('data-retry') } }),
        '処理しました'
      );
  };
};

const VIEWS: Record<Tab, View> = {
  graph: graphView,
  search: searchView,
  knowledge: knowledgeView,
  review: reviewView,
  skills: skillsView,
  usage: usageView,
  settings: settingsView,
};
