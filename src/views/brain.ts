import '../css/brain.css';
import { api, esc, formatDateShort, formatDateTime, isSpaceAdmin, openModal, state, toast, type ApiData } from '../api.ts';
import {
  colorOf,
  mountBrainGraph,
  NODE_COLORS,
  weightOf,
  type BrainEdge,
  type BrainNode,
  type GraphHandle,
  type GraphLayout,
} from './brain-graph.ts';
import { renderMemories } from './memories.ts';
import { bindMemoryActions, KIND_LABELS, memoryCard, openHandoff } from './memory-ui.ts';

type Tab = 'graph' | 'search' | 'knowledge' | 'review' | 'skills' | 'usage' | 'settings';
interface Ctx {
  projectKey: string | null;
  admin: boolean;
  guest: boolean;
  activeTab: () => Tab;
  refreshSummary: () => void;
  show: (tab: Tab) => Promise<void>;
}
type View = (panel: HTMLElement, ctx: Ctx) => Promise<(() => void) | void>;

const TYPE_LABELS: Partial<Record<string, string>> = {
  memory: 'ナレッジ',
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
const RELATION_LABELS: Partial<Record<string, string>> = {
  derived_from: '抽出元',
  evidenced_by: '根拠',
  cites: '参照',
  implements: '実装',
  observes: '観測',
  supersedes: '置換',
  contradicts: '矛盾',
  updates: '更新',
  extends: '補足',
  duplicates: '重複',
  promoted_from: '昇格元',
  in_project: '所属',
  uses: '根拠',
};
const LEVELS = ['取り込まない', '候補として（人が承認）', '確定として（自動で承認）'];
const BLOCKS: Partial<Record<string, string>> = { not_bound: '未接続', off: 'オフ', stopped: '停止中', quota: '上限のため翌日まで停止' };
const CANDIDATE_PAGE = 50;

const query = (ctx: Ctx, extra: Record<string, string> = {}) =>
  new URLSearchParams({ ...(ctx.projectKey ? { project: ctx.projectKey } : {}), ...extra });
const issueKeyOf = (label: string) => label.split(' ')[0];

/** Knowledge control plane for a project, or across the whole space when `projectKey` is null. */
export async function renderBrain(container: HTMLElement, projectKey: string | null) {
  const admin = isSpaceAdmin();
  const guest = state.user?.role === 'guest' || state.projectMeta?.project?.my_role === 'guest';
  const tabs: [Tab, string][] = [
    ['graph', '星座ビュー'],
    ['search', '検索'],
    ['knowledge', 'ナレッジ一覧'],
    ...(guest ? [] : ([['review', '候補']] as [Tab, string][])),
    ['skills', 'Skills'],
    ['usage', '利用状況'],
    ...(admin ? ([['settings', '設定']] as [Tab, string][]) : []),
  ];

  container.innerHTML = `<div class="brain-page">
    <header class="kn-header">
      <div class="kn-title-group">
        <div class="kn-title-row">
          <h1>ナレッジ</h1>
          <span class="kn-scope-pill">${projectKey ? esc(projectKey) : 'スペース全体'}</span>
        </div>
        <p class="kn-subtitle">${projectKey ? `${esc(projectKey)} で` : 'スペース全体で'}育った判断・手順・根拠のつながりと活用状況を横断して確認できます。閲覧権限のある記録だけが表示されます。</p>
      </div>
      <div class="kn-header-actions">
        ${projectKey ? '<button type="button" class="btn btn-primary btn-sm" id="kn-quick-add">+ ナレッジを登録</button>' : ''}
        <button type="button" class="btn btn-sm" id="kn-quick-search">質問して探す</button>
      </div>
    </header>
    <section class="kn-kpi-strip" aria-label="ナレッジの概要指標">
      <button type="button" class="kn-kpi" data-kpi-tab="knowledge"><span class="kn-kpi-label"><span class="brain-dot" style="background:${NODE_COLORS.memory}"></span>承認済みナレッジ</span><strong data-kpi="approved">-</strong></button>
      ${guest ? '' : `<button type="button" class="kn-kpi" data-kpi-tab="review"><span class="kn-kpi-label"><span class="brain-dot" style="background:${NODE_COLORS.proposed}"></span>承認待ち候補</span><strong data-kpi="proposed">-</strong></button>`}
      <button type="button" class="kn-kpi" data-kpi-tab="graph"><span class="kn-kpi-label"><span class="brain-dot" style="background:${NODE_COLORS.wiki}"></span>接続ソース</span><strong data-kpi="sources">-</strong></button>
      <button type="button" class="kn-kpi" data-kpi-tab="skills"><span class="kn-kpi-label"><span class="brain-dot" style="background:${NODE_COLORS.skill}"></span>有効 Skills</span><strong data-kpi="skills">-</strong></button>
      <button type="button" class="kn-kpi" data-kpi-tab="usage"><span class="kn-kpi-label"><span class="brain-dot" style="background:#a78bfa"></span>直近30日の利用</span><strong data-kpi="activity">-</strong></button>
    </section>
    <div class="brain-tabs" role="tablist" aria-label="ナレッジの表示切替">${tabs
      .map(
        ([id, label]) =>
          `<button type="button" role="tab" id="brain-tab-${id}" aria-controls="brain-panel" data-brain-tab="${id}">${label}${id === 'review' ? '<span class="kn-tab-badge" data-review-badge hidden></span>' : ''}</button>`
      )
      .join('')}</div>
    <section id="brain-panel" class="brain-panel" role="tabpanel"></section>
  </div>`;

  const panel = container.querySelector<HTMLElement>('#brain-panel')!;
  const buttons = [...container.querySelectorAll<HTMLButtonElement>('[data-brain-tab]')];
  let dispose: (() => void) | void;
  let seq = 0;
  let summarySeq = 0;
  let currentTab: Tab = 'graph';

  const setKpi = (key: string, value: number) => {
    const el = container.querySelector<HTMLElement>(`[data-kpi="${key}"]`);
    if (el) el.textContent = value.toLocaleString('ja-JP');
  };

  const refreshSummary = () => {
    const mine = ++summarySeq;
    const scopeQs = new URLSearchParams(projectKey ? { project: projectKey } : {});
    void Promise.all([
      api(
        '/api/brain/graph?' +
          new URLSearchParams({ ...(projectKey ? { project: projectKey } : {}), days: '90', candidates: guest ? 'false' : 'true' })
      ).catch(() => null),
      api('/api/brain/stats?' + new URLSearchParams({ ...(projectKey ? { project: projectKey } : {}), days: '30' })).catch(() => null),
      api('/api/brain/skills?' + new URLSearchParams({ ...(projectKey ? { project: projectKey } : {}), include_drafts: 'true' })).catch(
        () => null
      ),
      guest
        ? Promise.resolve(null)
        : api('/api/memories?' + new URLSearchParams({ ...Object.fromEntries(scopeQs), status: 'proposed', limit: '1' })).catch(() => null),
    ]).then(([graphData, statsData, skillsData, pendingData]) => {
      if (mine !== summarySeq || container.isConnected === false) return;
      if (graphData?.nodes) {
        const gNodes: BrainNode[] = graphData.nodes;
        const approved = gNodes.filter((n) => n.type === 'memory' && n.status === 'approved').length;
        const sources = gNodes.filter((n) => n.type === 'wiki' || n.type === 'issue' || n.type === 'document').length;
        setKpi('approved', approved);
        setKpi('sources', sources);
      }
      if (pendingData) {
        const pendingTotal = Number(pendingData.total ?? pendingData.memories?.length ?? 0);
        setKpi('proposed', pendingTotal);
        const badge = container.querySelector<HTMLElement>('[data-review-badge]');
        if (badge) {
          badge.hidden = pendingTotal <= 0;
          badge.textContent = String(pendingTotal);
        }
      }
      if (skillsData?.skills) {
        const usableCount = (skillsData.skills as ApiData[]).filter((s) => s.usable).length;
        setKpi('skills', usableCount);
      }
      if (statsData?.totals) {
        const t = statsData.totals;
        setKpi('activity', (t.retrieved ?? 0) + (t.viewed ?? 0) + (t.used ?? 0) + (t.skill_fetched ?? 0));
      }
    });
  };

  const ctx: Ctx = {
    projectKey,
    admin,
    guest,
    activeTab: () => currentTab,
    refreshSummary,
    async show(tab) {
      const mine = ++seq;
      currentTab = tab;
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

      // Mount each tab inside its own isolated root so stale async completions can never touch a newer tab.
      const mount = document.createElement('div');
      mount.className = 'kn-tab-root';
      mount.innerHTML = '<div class="kn-loading"><span class="kn-spinner" aria-hidden="true"></span><span>読み込み中...</span></div>';
      panel.replaceChildren(mount);

      try {
        const done = await VIEWS[tab](mount, ctx);
        if (mine === seq && mount.isConnected !== false) dispose = done;
        else done?.();
      } catch (err) {
        if (mine === seq && mount.isConnected !== false) {
          mount.innerHTML = `<div class="card card-body"><p class="memory-flag">${esc((err as Error).message)}</p></div>`;
        }
      }
    },
  };

  for (const b of buttons) b.onclick = () => void ctx.show(b.dataset.brainTab as Tab);
  for (const kpi of container.querySelectorAll<HTMLButtonElement>('[data-kpi-tab]')) {
    kpi.onclick = () => {
      const target = kpi.dataset.kpiTab as Tab;
      if (tabs.some(([id]) => id === target)) void ctx.show(target);
    };
  }
  container.querySelector<HTMLButtonElement>('#kn-quick-search')?.addEventListener('click', () => void ctx.show('search'));
  const quickAdd = container.querySelector<HTMLButtonElement>('#kn-quick-add');
  if (quickAdd && projectKey) {
    quickAdd.onclick = () =>
      openHandoff({ projectKey, guest }, () => {
        refreshSummary();
        void ctx.show(currentTab);
      });
  }
  container.querySelector<HTMLElement>('.brain-tabs')!.onkeydown = (e) => {
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0 || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft')) return;
    const next = buttons[(i + (e.key === 'ArrowRight' ? 1 : buttons.length - 1)) % buttons.length];
    next.focus();
    next.click();
  };

  refreshSummary();
  const asked = new URLSearchParams(location.search).get('tab');
  await ctx.show(tabs.some(([id]) => id === asked) ? (asked as Tab) : 'graph');
}

function emptyBrain(ctx: Ctx) {
  const next = ctx.admin
    ? '<button type="button" class="kn-action-primary" data-go="settings">取り込みを設定する</button>'
    : '<button type="button" class="kn-action-primary" data-go="knowledge">ナレッジ一覧を見る</button>';
  return `<div class="brain-empty kn-workbench-empty">
    <div class="kn-empty-orb" aria-hidden="true"></div>
    <strong>まだ星座に表示できるナレッジがありません</strong>
    <p>承認された共有ナレッジや、管理者が許可した Wiki・完了した課題・ドキュメントから取り込んだ記録が、ここに立体的なつながりとして現れます。</p>
    ${next}
  </div>`;
}

const graphView: View = async (panel, ctx) => {
  const data = await api('/api/brain/graph?' + query(ctx, { days: '90', candidates: ctx.guest ? 'false' : 'true' }));
  if (panel.isConnected === false) return;
  const allNodes: BrainNode[] = data.nodes;
  const allEdges: BrainEdge[] = data.edges;
  const memories = allNodes.filter((n) => n.type === 'memory');
  if (!memories.length) {
    panel.innerHTML = emptyBrain(ctx);
    panel.querySelector<HTMLButtonElement>('[data-go]')!.onclick = (e) => void ctx.show((e.currentTarget as HTMLElement).dataset.go as Tab);
    return;
  }

  const days = [...new Set(memories.map((n) => (n.created_at ?? '').slice(0, 10)).filter(Boolean))].sort();
  if (!days.length) days.push(new Date().toISOString().slice(0, 10));

  const filterTypes: { id: string; label: string; color: string }[] = [
    { id: 'memory', label: 'ナレッジ', color: NODE_COLORS.memory },
    { id: 'wiki', label: 'Wiki', color: NODE_COLORS.wiki },
    { id: 'issue', label: '課題', color: NODE_COLORS.issue },
    { id: 'document', label: 'ドキュメント', color: NODE_COLORS.document },
    { id: 'skill', label: 'Skill', color: NODE_COLORS.skill },
    { id: 'project', label: 'プロジェクト', color: NODE_COLORS.project },
  ];
  const presentTypes = filterTypes.filter((t) => allNodes.some((n) => n.type === t.id));
  const enabledTypes = new Set(presentTypes.map((t) => t.id));
  let layoutMode: GraphLayout = 'constellation';
  let autoRotate = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  let showCandidates = !ctx.guest;
  let searchQuery = '';

  panel.innerHTML = `<div class="kn-workbench">
      <div class="kn-canvas-stage">
        <div class="kn-hud-top">
          <div class="kn-hud-search">
            <input type="search" name="graph-q" placeholder="星座内を絞り込み..." aria-label="星座内のノードを絞り込み">
          </div>
          <div class="kn-type-chips" role="group" aria-label="表示する種別">
            ${presentTypes
              .map(
                (t) =>
                  `<button type="button" class="kn-chip" data-type-toggle="${t.id}" aria-pressed="true"><span class="brain-dot" style="background:${t.color}"></span>${t.label}<span class="kn-chip-count" data-type-count="${t.id}">0</span></button>`
              )
              .join('')}
          </div>
          <div class="kn-layout-switch" role="group" aria-label="レイアウト切替">
            <button type="button" class="kn-seg" data-layout="constellation" aria-pressed="true">3D 星座</button>
            <button type="button" class="kn-seg" data-layout="clusters" aria-pressed="false">クラスター</button>
            <button type="button" class="kn-seg" data-layout="timeline" aria-pressed="false">年表</button>
          </div>
        </div>

        <canvas class="brain-canvas" tabindex="0" role="img" aria-describedby="brain-graph-help"></canvas>

        <div class="kn-hud-bottom">
          <div class="kn-cam-controls">
            <button type="button" class="kn-hud-btn" data-cam="in" title="拡大" aria-label="拡大">+</button>
            <button type="button" class="kn-hud-btn" data-cam="out" title="縮小" aria-label="縮小">−</button>
            <button type="button" class="kn-hud-btn" data-cam="reset" title="全体表示">全体</button>
            <button type="button" class="kn-hud-btn" data-cam="rotate" aria-pressed="${autoRotate}">${autoRotate ? '自動回転' : '回転停止'}</button>
            ${ctx.guest ? '' : '<button type="button" class="kn-hud-btn" data-toggle-candidates aria-pressed="true">候補を含む</button>'}
          </div>
          <div class="kn-hud-timeline">
            <label class="kn-time-label">
              <span>作成日</span>
              <input type="range" name="until" min="0" max="${days.length - 1}" value="${days.length - 1}" aria-valuetext="${esc(days.at(-1))}">
              <output>${esc(days.at(-1))}</output>
            </label>
            <span class="kn-telemetry" data-telemetry></span>
          </div>
        </div>
        <p id="brain-graph-help" class="sr-only">ドラッグで回転、Shift+ドラッグか 2 本指で移動、ホイールかピンチで拡大。キーボードでは矢印で回転、+ と - で拡大縮小、[ と ] で順に選択、0 で元の向き、Esc で選択を外せます。</p>
      </div>
      <aside class="kn-inspector" aria-live="polite"></aside>
    </div>
    <details class="brain-list card"><summary></summary><div class="brain-list-body"></div></details>
    ${data.truncated ? '<p class="text-xs text-muted" style="margin-top:8px;">参照の多い 400 件までを表示しています。プロジェクトを選ぶと絞り込めます。</p>' : ''}`;

  const canvas = panel.querySelector<HTMLCanvasElement>('canvas')!;
  const inspector = panel.querySelector<HTMLElement>('.kn-inspector')!;
  const slider = panel.querySelector<HTMLInputElement>('[name="until"]')!;
  const output = panel.querySelector<HTMLOutputElement>('output')!;
  const searchInput = panel.querySelector<HTMLInputElement>('[name="graph-q"]')!;
  const telemetry = panel.querySelector<HTMLElement>('[data-telemetry]')!;
  const listBody = panel.querySelector<HTMLElement>('.brain-list-body')!;

  let handle: GraphHandle | null = null;
  let shown: { nodes: BrainNode[]; edges: BrainEdge[] } = { nodes: [], edges: [] };
  let selectedId: string | null = null;

  const bindInspectorEvents = () => {
    inspector.querySelector<HTMLButtonElement>('[data-clear-select]')?.addEventListener('click', () => {
      selectedId = null;
      handle?.select(null);
      renderInspector(null);
    });
    for (const b of inspector.querySelectorAll<HTMLButtonElement>('[data-select]')) {
      b.onclick = () => {
        const id = b.dataset.select!;
        selectedId = id;
        handle?.focus(id);
        renderInspector(shown.nodes.find((n) => n.id === id) ?? null);
      };
    }
    inspector.querySelector<HTMLButtonElement>('[data-focus-self]')?.addEventListener('click', (e) => {
      const id = (e.currentTarget as HTMLElement).dataset.focusSelf!;
      handle?.focus(id);
    });
    inspector.querySelector<HTMLButtonElement>('[data-open-memory]')?.addEventListener('click', (e) => {
      const id = Number((e.currentTarget as HTMLElement).dataset.openMemory);
      void openMemory(id).catch((err) => toast((err as Error).message, 'error'));
    });
    inspector.querySelector<HTMLButtonElement>('[data-open-skill]')?.addEventListener('click', (e) => {
      const id = Number((e.currentTarget as HTMLElement).dataset.openSkill);
      void openSkill(id, ctx, async () => {
        ctx.refreshSummary();
      }).catch((err) => toast((err as Error).message, 'error'));
    });
  };

  const renderInspector = (node: BrainNode | null) => {
    selectedId = node?.id ?? null;
    inspector.innerHTML = node ? nodeDetail(node, shown) : bankOverview(shown);
    bindInspectorEvents();
  };

  const renderGraph = () => {
    const until = days[Number(slider.value)] ?? days.at(-1)!;
    output.textContent = until;
    slider.setAttribute('aria-valuetext', until);

    const keep = new Set(
      memories
        .filter((n) => showCandidates || n.status !== 'proposed')
        .filter((n) => (n.created_at ?? '').slice(0, 10) <= until)
        .map((n) => n.id)
    );
    const memoryIds = new Set(keep);
    for (const e of allEdges) {
      if (memoryIds.has(e.source) && !e.target.startsWith('m')) keep.add(e.target);
      if (memoryIds.has(e.target) && !e.source.startsWith('m')) keep.add(e.source);
    }

    const timeFiltered = allNodes.filter((n) => keep.has(n.id));
    for (const t of presentTypes) {
      const countEl = panel.querySelector<HTMLElement>(`[data-type-count="${t.id}"]`);
      if (countEl) countEl.textContent = String(timeFiltered.filter((n) => n.type === t.id).length);
    }

    const visibleNodes = timeFiltered.filter((n) => enabledTypes.has(n.type));
    const visibleIds = new Set(visibleNodes.map((n) => n.id));
    const visibleEdges = allEdges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target));
    shown = { nodes: visibleNodes, edges: visibleEdges };

    telemetry.textContent = `${shown.nodes.length} ノード ・ ${shown.edges.length} リンク`;
    const count = (type: string) => shown.nodes.filter((n) => n.type === type).length;
    canvas.setAttribute(
      'aria-label',
      `ナレッジ ${count('memory')} 件、課題 ${count('issue')} 件、Wiki ${count('wiki')} 件、ドキュメント ${count('document')} 件、Skill ${count('skill')} 件のつながり`
    );

    handle?.destroy();
    handle = mountBrainGraph(canvas, shown.nodes, shown.edges, renderInspector, layoutMode);
    handle.setAutoRotate(autoRotate);
    if (searchQuery) handle.setQuery(searchQuery);

    const activeNode = selectedId ? (shown.nodes.find((n) => n.id === selectedId) ?? null) : null;
    if (activeNode) handle.select(activeNode.id);
    renderInspector(activeNode);

    panel.querySelector('.brain-list summary')!.textContent = `ノードを一覧で見る（${shown.nodes.length} 件）`;
    listBody.innerHTML = Object.keys(TYPE_LABELS)
      .map((type) => {
        const items = shown.nodes.filter((n) => n.type === type).sort((a, b) => weightOf(b) - weightOf(a));
        return items.length
          ? `<h3>${TYPE_LABELS[type]}（${items.length}）</h3><ul>${items
              .map(
                (n) =>
                  `<li><span class="brain-dot" style="background:${colorOf(n)}"></span><button type="button" class="link-btn" data-select="${esc(n.id)}">${esc(n.label)}</button>${weightOf(n) ? ` <small class="text-muted">参照・利用 ${weightOf(n)}</small>` : ''}</li>`
              )
              .join('')}</ul>`
          : '';
      })
      .join('');
    for (const b of listBody.querySelectorAll<HTMLButtonElement>('[data-select]')) {
      b.onclick = () => {
        const id = b.dataset.select!;
        handle?.focus(id);
        renderInspector(shown.nodes.find((n) => n.id === id) ?? null);
        inspector.focus();
      };
    }
  };

  inspector.tabIndex = -1;
  slider.oninput = () => (output.textContent = days[Number(slider.value)] ?? days.at(-1)!);
  slider.onchange = renderGraph;
  searchInput.oninput = () => {
    searchQuery = searchInput.value;
    handle?.setQuery(searchQuery);
  };
  searchInput.onkeydown = (e) => {
    if (e.key === 'Escape') {
      searchInput.value = '';
      searchQuery = '';
      handle?.setQuery('');
    }
  };
  for (const chip of panel.querySelectorAll<HTMLButtonElement>('[data-type-toggle]')) {
    chip.onclick = () => {
      const type = chip.dataset.typeToggle!;
      if (enabledTypes.has(type)) {
        if (enabledTypes.size === 1) return;
        enabledTypes.delete(type);
      } else {
        enabledTypes.add(type);
      }
      chip.setAttribute('aria-pressed', String(enabledTypes.has(type)));
      renderGraph();
    };
  }
  for (const seg of panel.querySelectorAll<HTMLButtonElement>('[data-layout]')) {
    seg.onclick = () => {
      layoutMode = seg.dataset.layout as GraphLayout;
      for (const s of panel.querySelectorAll<HTMLButtonElement>('[data-layout]')) {
        s.setAttribute('aria-pressed', String(s.dataset.layout === layoutMode));
      }
      handle?.setLayout(layoutMode);
    };
  }
  for (const cam of panel.querySelectorAll<HTMLButtonElement>('[data-cam]')) {
    cam.onclick = () => {
      const mode = cam.dataset.cam;
      if (mode === 'in') handle?.zoomBy(1.24);
      else if (mode === 'out') handle?.zoomBy(1 / 1.24);
      else if (mode === 'reset') handle?.resetView();
      else if (mode === 'rotate') {
        autoRotate = !autoRotate;
        cam.setAttribute('aria-pressed', String(autoRotate));
        cam.textContent = autoRotate ? '自動回転' : '回転停止';
        handle?.setAutoRotate(autoRotate);
      }
    };
  }
  const candBtn = panel.querySelector<HTMLButtonElement>('[data-toggle-candidates]');
  if (candBtn) {
    candBtn.onclick = () => {
      showCandidates = !showCandidates;
      candBtn.setAttribute('aria-pressed', String(showCandidates));
      candBtn.textContent = showCandidates ? '候補を含む' : '承認済みのみ';
      renderGraph();
    };
  }

  renderGraph();
  return () => handle?.destroy();
};

function bankOverview(shown: { nodes: BrainNode[]; edges: BrainEdge[] }) {
  const degree = new Map<string, number>();
  for (const e of shown.edges) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
  }
  const total = Math.max(1, shown.nodes.length);
  const buckets = [
    {
      key: 'memory',
      label: '承認済み',
      color: NODE_COLORS.memory,
      n: shown.nodes.filter((n) => n.type === 'memory' && n.status === 'approved').length,
    },
    {
      key: 'proposed',
      label: '候補',
      color: NODE_COLORS.proposed,
      n: shown.nodes.filter((n) => n.type === 'memory' && n.status === 'proposed').length,
    },
    { key: 'wiki', label: 'Wiki', color: NODE_COLORS.wiki, n: shown.nodes.filter((n) => n.type === 'wiki').length },
    { key: 'issue', label: '課題', color: NODE_COLORS.issue, n: shown.nodes.filter((n) => n.type === 'issue').length },
    { key: 'document', label: '文書', color: NODE_COLORS.document, n: shown.nodes.filter((n) => n.type === 'document').length },
    { key: 'skill', label: 'Skill', color: NODE_COLORS.skill, n: shown.nodes.filter((n) => n.type === 'skill').length },
  ].filter((b) => b.n > 0);

  const hubs = [...shown.nodes]
    .sort((a, b) => (degree.get(b.id) ?? 0) * 2 + weightOf(b) - ((degree.get(a.id) ?? 0) * 2 + weightOf(a)))
    .slice(0, 7);

  return `<div class="kn-ins-head">
      <span class="kn-ins-eyebrow">OVERVIEW</span>
      <h2>ナレッジ構成</h2>
      <p class="kn-ins-sub">星座のノードをクリックすると、根拠・関連判断・活用状況を確認できます。</p>
    </div>
    <div class="kn-dist-bar" aria-hidden="true">${buckets
      .map((b) => `<span style="width:${((b.n / total) * 100).toFixed(1)}%;background:${b.color}"></span>`)
      .join('')}</div>
    <ul class="kn-dist-legend">${buckets
      .map((b) => `<li><span class="brain-dot" style="background:${b.color}"></span><span>${b.label}</span><strong>${b.n}</strong></li>`)
      .join('')}</ul>
    <div class="kn-ins-section">
      <h3>中心的なノード・ハブ</h3>
      ${
        hubs.length
          ? `<ol class="kn-hub-list">${hubs
              .map((n) => {
                const deg = degree.get(n.id) ?? 0;
                const w = weightOf(n);
                const stat = w > 0 ? `利用 ${w}` : `${deg} 接続`;
                return `<li><button type="button" class="kn-hub-btn" data-select="${esc(n.id)}">
                  <span class="brain-dot" style="background:${colorOf(n)}"></span>
                  <span class="kn-hub-title">${esc(n.label)}</span>
                  <span class="kn-hub-stat">${stat}</span>
                </button></li>`;
              })
              .join('')}</ol>`
          : '<p class="kn-ins-muted">表示中のノードはありません。</p>'
      }
    </div>
    <p class="kn-ins-tip">操作: ドラッグで回転 / ホイールで拡大 / Shift+ドラッグで移動 / Esc で選択解除</p>`;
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
  const group = (title: string, items: readonly (readonly [BrainNode | undefined, string])[]) => {
    const valid = items.filter((x): x is readonly [BrainNode, string] => !!x[0]);
    if (!valid.length) return '';
    return `<div class="kn-ins-section"><h3>${title}（${valid.length}）</h3><ul class="kn-rel-list">${valid
      .map(
        ([x, rel]) =>
          `<li><button type="button" class="kn-hub-btn" data-select="${esc(x.id)}">
            <span class="brain-dot" style="background:${colorOf(x)}"></span>
            <span class="kn-hub-title">${esc(x.label)}</span>
            <span class="kn-rel-tag">${esc(RELATION_LABELS[rel] ?? rel)}</span>
          </button></li>`
      )
      .join('')}</ul></div>`;
  };

  const c = n.counts ?? {};
  const counts =
    n.type === 'memory'
      ? `<dl class="kn-metrics"><div><dt>検索表示</dt><dd>${c.retrieved ?? 0}</dd></div><div><dt>閲覧</dt><dd>${c.viewed ?? 0}</dd></div><div><dt>作業利用</dt><dd>${c.used ?? 0}</dd></div></dl>`
      : n.type === 'skill'
        ? `<dl class="kn-metrics"><div><dt>取得</dt><dd>${c.fetched ?? 0}</dd></div><div><dt>成功</dt><dd>${c.success ?? 0}</dd></div><div><dt>失敗</dt><dd>${c.failure ?? 0}</dd></div></dl>`
        : `<dl class="kn-metrics kn-metrics-2"><div><dt>接続ノード</dt><dd>${related.length}</dd></div><div><dt>関連ナレッジ</dt><dd>${related.filter(([x]) => x?.type === 'memory').length}</dd></div></dl>`;

  const meta = [
    n.kind && KIND_LABELS[n.kind],
    n.status && STATUS_LABELS[n.status],
    n.origin && ORIGIN_LABELS[n.origin],
    n.project_key,
    n.created_at && `作成 ${formatDateShort(n.created_at)}`,
    n.updated_at && `更新 ${formatDateShort(n.updated_at)}`,
  ].filter(Boolean);

  const link = sourceLink(n);
  const primaryAction =
    n.type === 'memory'
      ? `<button type="button" class="kn-action-primary" data-open-memory="${n.ref}">本文と履歴を見る</button>`
      : n.type === 'skill'
        ? `<button type="button" class="kn-action-primary" data-open-skill="${n.ref}">手順を見る</button>`
        : link
          ? `<a class="kn-action-primary" href="${link}" data-nav="${link}">元ページを開く</a>`
          : '';

  return `<div class="kn-ins-nav">
      <button type="button" class="kn-back-btn" data-clear-select>← 概要に戻る</button>
      <span class="kn-type-pill" style="--pill-color:${colorOf(n)}"><span class="brain-dot" style="background:${colorOf(n)}"></span>${esc(TYPE_LABELS[n.type] ?? n.type)}</span>
    </div>
    <h2 class="kn-node-title">${esc(n.label)}</h2>
    <p class="kn-ins-meta">${meta.map((m) => esc(m)).join(' ・ ')}</p>
    ${counts}
    ${n.type === 'memory' || n.type === 'skill' ? '<p class="kn-ins-note">直近 90 日の件数です。利用者の個人情報は記録していません。</p>' : ''}
    <div class="kn-ins-actions">
      ${primaryAction}
      <button type="button" class="kn-action-ghost" data-focus-self="${esc(n.id)}">中心に表示</button>
    </div>
    ${group(
      '出典',
      related.filter(([x]) => x && ['issue', 'wiki', 'document'].includes(x.type))
    )}
    ${group(
      '関連するナレッジ',
      related.filter(([x]) => x?.type === 'memory')
    )}
    ${group(
      '関連 Skills',
      related.filter(([x]) => x?.type === 'skill')
    )}
    ${group(
      'プロジェクト',
      related.filter(([x]) => x?.type === 'project')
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
  let searchSeq = 0;
  panel.innerHTML = `<form class="memory-search card card-body" role="search">
      <input class="form-control" name="q" placeholder="例: 請求書の再発行の手順は？" aria-label="ナレッジに質問" required>
      <label class="text-sm"><input type="checkbox" name="history"> 過去の版も含める</label>
      <button type="submit" class="btn btn-dark btn-sm">検索</button>
    </form>
    <p class="text-xs text-muted">検索語は外部検索に送る前に個人情報や秘密値を除きます。判断できないときは Tasklog 内の検索だけで探します。検索語そのものは保存しません。</p>
    <div class="memory-result" aria-live="polite"></div>`;
  const form = panel.querySelector<HTMLFormElement>('form')!;
  const result = panel.querySelector<HTMLElement>('.memory-result')!;
  form.onsubmit = async (e) => {
    e.preventDefault();
    const q = form.q.value.trim();
    if (!q) return;
    const mine = ++searchSeq;
    result.innerHTML = '<p class="text-sm text-muted">検索中...</p>';
    try {
      const found = await api(
        '/api/memories/recall?' + query(ctx, { q, limit: '10', ...(form.history.checked ? { include_history: 'true' } : {}) })
      );
      if (mine !== searchSeq || panel.isConnected === false) return;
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
    } catch (err) {
      if (mine !== searchSeq || panel.isConnected === false) return;
      result.innerHTML = `<div class="card card-body"><p class="memory-flag">${esc((err as Error).message)}</p></div>`;
    }
  };
  bindMemoryActions(result, async () => {
    ctx.refreshSummary();
    if (form.q.value.trim()) form.requestSubmit();
  });
  result.addEventListener('click', async (e) => {
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-used]');
    if (!button) return;
    button.disabled = true;
    try {
      await api(`/api/memories/${button.dataset.used}/usage`, { method: 'POST' });
      button.textContent = '利用を記録しました';
      ctx.refreshSummary();
    } catch (err) {
      toast((err as Error).message, 'error');
      button.disabled = false;
    }
  });
};

const knowledgeView: View = async (panel, ctx) => {
  await renderMemories(panel, ctx.projectKey);
};

const reviewView: View = async (panel, ctx) => {
  let loadedMemories: ApiData[] = [];
  let totalMemories = 0;
  let pendingSkills: ApiData[] = [];
  let proposals: ApiData[] = [];
  let failed: ApiData[] = [];
  let loadSeq = 0;

  const render = () => {
    panel.innerHTML = `<p class="text-sm text-muted">AI の推測、矛盾、AI 連携からの提出、社内範囲を広げる候補は、ここで人が承認するまで検索にも AI にも使われません。</p>
      <h2 class="brain-sub">ナレッジの候補（${totalMemories}）</h2>
      <div class="memory-list" id="brain-review">${loadedMemories.length ? loadedMemories.map((m) => memoryCard(m)).join('') : '<p class="text-sm text-muted">承認待ちの候補はありません。</p>'}</div>
      ${loadedMemories.length < totalMemories ? `<div class="memory-pager"><button type="button" class="btn btn-sm" data-review-more>さらに読み込む（${loadedMemories.length} / ${totalMemories} 件）</button></div>` : ''}
      <h2 class="brain-sub">Skills の候補（${pendingSkills.length}）</h2>
      <div class="brain-cards">${pendingSkills.length ? pendingSkills.map(skillCard).join('') : '<p class="text-sm text-muted">承認待ちの版はありません。</p>'}</div>
      ${proposals.length ? `<h2 class="brain-sub">夜間の次タスク提案（${proposals.length}）</h2><div class="memory-list">${proposals.map(proposalCard).join('')}</div>` : ''}
      ${failed.length ? `<h2 class="brain-sub">課題にできたか確認できなかった提案（${failed.length}）</h2><p class="text-sm text-muted">課題の作成中に処理が止まりました。同じ題名の課題があるか確かめ、なければ課題の追加画面から登録してください。</p><ul class="text-sm">${failed.map((p) => `<li>${esc(p.project_key)} ・ ${esc(p.title)}</li>`).join('')}</ul>` : ''}`;

    bindMemoryActions(panel.querySelector<HTMLElement>('#brain-review')!, async () => {
      ctx.refreshSummary();
      await load(false);
    });
    bindSkillCards(panel, ctx, async () => {
      ctx.refreshSummary();
      await load(false);
    });
    panel.querySelectorAll<HTMLButtonElement>('[data-proposal-action]').forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        const action = b.dataset.proposalAction;
        try {
          const res = await api(`/api/brain/proposals/${b.closest<HTMLElement>('[data-proposal]')?.dataset.proposal}`, {
            method: 'POST',
            body: { action },
          });
          toast(action === 'accept' ? `課題 ${res.issue.issue_key} を作成しました` : '提案を却下しました');
        } catch (err) {
          toast((err as Error).message, 'error');
        }
        await load(false);
      };
    });
    const more = panel.querySelector<HTMLButtonElement>('[data-review-more]');
    if (more) {
      more.onclick = () => {
        more.disabled = true;
        void load(true);
      };
    }
  };

  const load = async (append = false) => {
    const seq = ++loadSeq;
    const offset = append ? loadedMemories.length : 0;
    const [memRes, skillRes, brainRes] = await Promise.all([
      api(
        '/api/memories?' +
          query(ctx, { status: 'proposed', include_expired: 'true', limit: String(CANDIDATE_PAGE), offset: String(offset) })
      ),
      append ? Promise.resolve(null) : api('/api/brain/skills?' + query(ctx, { include_drafts: 'true' })),
      append || !ctx.admin ? Promise.resolve(null) : api('/api/brain'),
    ]);
    if (seq !== loadSeq || panel.isConnected === false) return;
    loadedMemories = append ? [...loadedMemories, ...memRes.memories] : memRes.memories;
    totalMemories = Number(memRes.total ?? loadedMemories.length);
    if (skillRes) pendingSkills = skillRes.skills.filter((s: ApiData) => s.proposed > 0);
    if (brainRes) {
      const inProject = (p: ApiData) => !ctx.projectKey || p.project_key === ctx.projectKey;
      proposals = (brainRes.task_proposals as ApiData[]).filter(inProject);
      failed = (brainRes.failed_task_proposals as ApiData[]).filter(inProject);
    }
    render();
  };

  await load(false);
};

function proposalCard(p: ApiData) {
  const cited = (p.memory_ids as number[]).map((id) => `M${Number(id)}`).join(', ');
  return `<div class="memory-card" data-proposal="${Number(p.id)}">
    <strong>${esc(p.title)}</strong> <small class="text-muted">${esc(p.project_key)} ・ 根拠 ${esc(cited)}</small>
    <p class="text-sm">${esc(p.description)}</p>
    <div class="memory-actions"><button type="button" class="btn btn-xs" data-proposal-action="accept">課題として作成</button><button type="button" class="btn btn-xs" data-proposal-action="reject">却下</button></div>
  </div>`;
}

function skillCard(s: ApiData) {
  const status = s.usable ? '使用中' : s.status === 'retired' ? '停止中' : '承認待ち';
  const statusClass = s.usable ? 'kn-status-on' : s.status === 'retired' ? 'kn-status-off' : 'kn-status-wait';
  return `<article class="brain-skill card card-body">
    <header class="kn-skill-head">
      <strong>${esc(s.title)}</strong>
      <span class="kn-status-pill ${statusClass}">${status}</span>
      ${s.proposed ? `<span class="memory-flag">候補 ${s.proposed} 件</span>` : ''}
    </header>
    <code class="text-xs">${esc(s.name)}${s.current_version ? ` v${s.current_version}` : ''}</code>
    <p class="text-sm">${esc(s.description ?? '承認済みの版はまだありません。')}</p>
    <div class="kn-skill-foot">
      <small class="text-muted">取得 ${s.fetched} ・ 成功 ${s.succeeded} ・ 失敗 ${s.failed}</small>
      <button type="button" class="btn btn-xs" data-skill-open="${s.id}">開く</button>
    </div>
  </article>`;
}

function bindSkillCards(host: HTMLElement, ctx: Ctx, reload: () => Promise<void>) {
  for (const b of host.querySelectorAll<HTMLButtonElement>('[data-skill-open]')) {
    b.onclick = () => void openSkill(Number(b.dataset.skillOpen), ctx, reload).catch((err) => toast((err as Error).message, 'error'));
  }
}

const skillsView: View = async (panel, ctx) => {
  const load = async () => {
    const { skills } = await api('/api/brain/skills?' + query(ctx, { include_drafts: 'true' }));
    if (panel.isConnected === false) return;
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
          ctx.refreshSummary();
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
          ctx.refreshSummary();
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
      if (report && current)
        report.onsubmit = (e) => {
          e.preventDefault();
          void run(
            () =>
              api(`/api/brain/skills/${id}/report`, {
                method: 'POST',
                body: { version: current.version, outcome: report.outcome.value, note: report.note.value },
              }),
            '結果を記録しました'
          );
        };
    }
  );
}

const usageView: View = async (panel, ctx) => {
  const s = await api('/api/brain/stats?' + query(ctx, { days: '30' }));
  if (panel.isConnected === false) return;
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
    return `<rect x="${(i / w) * 100 + offset}%" y="${100 - h}%" width="${(100 / w) * 0.28}%" height="${h}%" rx="1" fill="${color}"><title>${esc(d.day)} ${key === 'used' ? '作業に使われた' : key === 'retrieved' ? '検索で表示' : '検索'} ${d[key]}</title></rect>`;
  };
  panel.innerHTML = `<p class="text-sm text-muted">直近 ${s.days} 日の件数です。閲覧できるナレッジと Skills だけを数え、検索語や個人の行動は保存していません。</p>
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
      <section class="card card-body"><h3 class="brain-sub">よく参照されるナレッジ</h3>${table(
        ['ナレッジ', '表示', '閲覧', '利用'],
        s.top_memories.map((m: ApiData) => [
          `${esc(m.title)} <small class="text-muted">${esc(m.project_key ?? '社内共通')}</small>`,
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

const RERANK_MODES = { off: 'しない（既定）', auto: '上位が拮抗したときだけ', on: '3 件以上なら毎回' };
const LEG_LABELS: Partial<Record<string, string>> = {
  exact: '語句',
  loose: '部分一致',
  lookup: '識別子',
  temporal: '時期',
  semantic: '意味',
  agent_memory: 'Agent Memory',
  ai_search: 'AI Search',
  graph: '関係',
  route_identifier: '識別子だけで回答',
  route_time: '時期だけで回答',
};
const HEALTH_LABELS = {
  fallback_rate: 'D1 だけで回答',
  empty_result_rate: '該当なし',
  retrieval_error_rate: '失敗',
  usefulness_rate: '作業での利用',
  staleness_rate: '出典が古い',
  conflict_rate: '矛盾あり',
};

const settingsView: View = async (panel, ctx) => {
  const o = await api('/api/brain');
  if (panel.isConnected === false) return;
  const s = o.settings;
  const projects = o.projects.filter((p: ApiData) => !ctx.projectKey || p.project_key === ctx.projectKey);
  const savedLevels = new Map<string, { issues: number; wikis: number; documents: number }>(
    projects.map((p: ApiData) => [
      String(p.project_key),
      { issues: Number(p.issues), wikis: Number(p.wikis), documents: Number(p.documents) },
    ])
  );
  const backfillCursors = new Map<string, number>();

  const select = (p: ApiData, kind: string) =>
    `<select class="form-control" name="${kind}" aria-label="${esc(p.project_key)} の${{ issues: '課題', wikis: 'Wiki', documents: 'ドキュメント' }[kind]}">${LEVELS.map((label, i) => `<option value="${i}"${p[kind] === i ? ' selected' : ''}>${label}</option>`).join('')}</select>`;
  const external = (key: string, label: string, note: string) => {
    const e = o.external[key];
    return `<label class="brain-switch"><input type="checkbox" name="${key}_enabled"${s[`${key}_enabled`] ? ' checked' : ''}${o.bound[key] ? '' : ' disabled'}>
      <span><strong>${label}</strong>（${e.ready ? '利用中' : esc(BLOCKS[e.block] ?? e.block)}）<br><small class="text-muted">${note}</small></span></label>`;
  };
  const queue = (o.queue.queue as ApiData[]).map((q) => `${q.task}/${q.state}: ${q.n}`).join(' ・ ') || '待ちなし';
  const legs =
    (o.leg_stats as ApiData[]).map((l) => `${LEG_LABELS[l.leg] ?? l.leg} ${l.found} / ${l.kept}`).join(' ・ ') || 'まだありません';
  const health = [
    ...Object.entries(HEALTH_LABELS).map(([key, label]) => {
      const value = o.health[key] as number | null;
      return `${label} ${value === null ? '-' : `${Math.round(value * 1000) / 10}%`}`;
    }),
    `最も古い待ち ${o.health.write_queue_lag_seconds} 秒`,
  ].join(' ・ ');
  const projectId = projects.find((p: ApiData) => p.project_key === ctx.projectKey)?.project_id;
  const edges = (o.pending_edges as ApiData[]).filter((e) => !ctx.projectKey || e.project_id === projectId);
  const deletes =
    (o.queue.external_deletes as ApiData[])
      .map((d) => `${d.target}: 待ち ${d.pending} / 再試行 ${d.retrying} / 失敗 ${d.failed}`)
      .join(' ・ ') || 'なし';

  panel.innerHTML = `<form class="brain-settings">
    <section class="card card-body">
      <h2 class="brain-sub">自動取り込み</h2>
      <label class="brain-switch"><input type="checkbox" name="enabled"${s.enabled ? ' checked' : ''}><span><strong>Wiki・完了した課題・ドキュメントの変更を取り込む</strong><br>
        <small class="text-muted">変更から数分後に、5 分ごとの処理で差分だけを取り込みます。個人の会話や本人専用のデータは取り込みません。</small></span></label>
      <table class="brain-table"><thead><tr><th scope="col">プロジェクト</th><th scope="col">完了した課題</th><th scope="col">Wiki</th><th scope="col">ドキュメント</th><th scope="col"></th></tr></thead>
      <tbody>${projects
        .map(
          (
            p: ApiData
          ) => `<tr data-project="${esc(p.project_key)}"><td>${esc(p.name)} <small class="text-muted">${esc(p.project_key)}</small></td><td>${select(p, 'issues')}</td><td>${select(p, 'wikis')}</td><td>${select(p, 'documents')}</td>
          <td><button type="button" class="btn btn-xs" data-level-save>保存</button> <button type="button" class="btn btn-xs" data-backfill>既存を取り込む</button></td></tr>`
        )
        .join('')}</tbody></table>
      <p class="text-xs text-muted">「確定として」は、管理者が信頼した出典の内容をそのまま承認済みにします。AI の推測、矛盾、指示のような文、個人情報の確認が必要な文は、この設定でも候補になります。</p>
    </section>
    ${
      ctx.projectKey
        ? '<p class="text-sm"><a href="/brain?tab=settings" data-nav="/brain?tab=settings">外部サービス・予算・外部へ出さない語は、スペースのナレッジ設定で変更します</a></p>'
        : `<section class="card card-body">
      <h2 class="brain-sub">外部サービス（初期はすべてオフ）</h2>
      ${external('ai', 'Workers AI で要約・抽出する', 'Gemma 4 でナレッジの抽出と Skill の下書きを作ります。')}
      ${external('vector', 'Vectorize で意味検索する', 'EmbeddingGemma で 768 次元のベクトルにして、バインディング VECTORIZE の索引に保存します。')}
      ${external('agent_memory', 'Agent Memory にも保存して検索する', 'バインディング AGENT_MEMORY のプロファイルに保存し、検索に使います。')}
      <div class="brain-consent">
        <p class="text-sm">送るのは、承認済みのナレッジと検索語から個人情報・顧客識別子・秘密値を除いた文だけです。判断できない文は送りません。Cloudflare アカウントの利用料が発生することがあり、下の上限に達すると翌日まで止まります。</p>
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
      <div class="memory-form-row">
        <label class="form-label">検索の 1 日の回数上限<input class="form-control" type="number" name="search_daily_calls" min="0" max="1000000" value="${s.search_daily_calls}"></label>
        <label class="form-label">検索の 1 日のトークン上限<input class="form-control" type="number" name="search_daily_tokens" min="0" max="500000000" value="${s.search_daily_tokens}"></label>
        <label class="form-label">検索結果の並べ直し<select class="form-control" name="rerank_mode">${Object.entries(RERANK_MODES)
          .map(([mode, label]) => `<option value="${mode}"${s.rerank_mode === mode ? ' selected' : ''}>${label}</option>`)
          .join('')}</select></label>
      </div>
      <p class="text-xs text-muted">今日の利用: 取り込み ${o.budget.calls} 回・${o.budget.tokens} トークン ・ 検索 ${o.budget.search_calls} 回・${o.budget.search_tokens} トークン ・ 概算 ${(o.budget.estimated_micro_usd / 1_000_000).toFixed(4)} USD${s.paused_until ? ` ・ ${esc(s.pause_reason)}（${esc(formatDateTime(s.paused_until))} まで停止）` : ''}${s.rerank_paused_until ? ` ・ 並べ直しは ${esc(formatDateTime(s.rerank_paused_until))} まで休止` : ''}</p>
      <label class="form-label">外部へ出さない語（顧客名など。1 行に 1 つ）<textarea class="form-control" name="private_terms" rows="3" maxlength="4000">${esc(s.private_terms)}</textarea></label>
      <button type="button" class="btn btn-xs" data-pause>${s.paused ? '外部サービスを再開する' : '外部サービスをすぐ止める'}</button>
    </section>`
    }
    <section class="card card-body">
      <h2 class="brain-sub">記録の関係の提案</h2>
      ${
        ctx.projectKey
          ? ''
          : `<label class="brain-switch"><input type="checkbox" name="consolidation_enabled"${s.consolidation_enabled ? ' checked' : ''}><span><strong>関係の提案と、古い観測・引き継ぎのまとめの候補を作る</strong><br>
        <small class="text-muted">同じ共有範囲の記録だけを比べます。元の記録は変えず、承認した関係だけを検索に使います。まとめは候補として「確認待ち」に入ります。</small></span></label>`
      }
      ${table(
        ['記録', '関係', '相手', ''],
        edges.map((e: ApiData) => [
          `${esc(e.memory_title)}${e.quote_a ? `<br><small class="text-muted">${esc(e.quote_a)}</small>` : ''}`,
          esc(RELATION_LABELS[e.relation] ?? e.relation),
          `${esc(e.target_title)}${e.quote_b ? `<br><small class="text-muted">${esc(e.quote_b)}</small>` : ''}`,
          `<span data-edge="${Number(e.id)}"><button type="button" class="btn btn-xs" data-edge-action="accept">承認</button> <button type="button" class="btn btn-xs" data-edge-action="reject">却下</button></span>`,
        ])
      )}
    </section>
    <section class="card card-body">
      <h2 class="brain-sub">処理状況</h2>
      <p class="text-sm">検索の系統（直近 7 日、見つけた件数 / 回答に残った件数）: ${esc(legs)}</p>
      <p class="text-sm">検索の状態（直近 7 日）: ${esc(health)}</p>
      <p class="text-sm">取り込みの列: ${esc(queue)}</p>
      <p class="text-sm">外部の複製の削除: ${esc(deletes)}</p>
      <div class="memory-actions"><button type="button" class="btn btn-xs" data-process>今すぐ処理</button><button type="button" class="btn btn-xs" data-retry>失敗をやり直して処理</button></div>
    </section>
    <div class="memory-actions"><button type="submit" class="btn btn-primary">保存</button></div>
  </form>`;

  const form = panel.querySelector<HTMLFormElement>('form')!;
  const checked = (name: string) => form.querySelector<HTMLInputElement>(`[name="${name}"]`)?.checked;
  const value = (name: string) => form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`)?.value;
  const act = async (work: () => Promise<unknown>, done: string | ((res: ApiData) => string), reloadSettings = true) => {
    try {
      const res = (await work()) as ApiData;
      toast(typeof done === 'function' ? done(res) : done);
      ctx.refreshSummary();
      if (reloadSettings && form.isConnected !== false && ctx.activeTab() === 'settings') await ctx.show('settings');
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
        search_daily_calls: Number(value('search_daily_calls')),
        search_daily_tokens: Number(value('search_daily_tokens')),
        rerank_mode: value('rerank_mode'),
        consolidation_enabled: checked('consolidation_enabled'),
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
    const project = row?.dataset.project ?? '';
    const level = (kind: string) => Number(row?.querySelector<HTMLSelectElement>(`[name="${kind}"]`)?.value ?? 0);
    if (target.hasAttribute('data-level-save'))
      void act(
        () =>
          api('/api/brain/projects', {
            method: 'PATCH',
            body: { project, issues: level('issues'), wikis: level('wikis'), documents: level('documents') },
          }),
        '取り込み対象を保存しました'
      );
    if (target.hasAttribute('data-backfill')) {
      const saved = savedLevels.get(project) ?? { issues: 0, wikis: 0, documents: 0 };
      if (saved.issues !== level('issues') || saved.wikis !== level('wikis') || saved.documents !== level('documents')) {
        return toast('取り込み設定に未保存の変更があります。先に「保存」を押してください', 'error');
      }
      const types = (['issue', 'wiki', 'document'] as const).filter((t) => saved[`${t}s`] > 0);
      if (!types.length) return toast('取り込む種類を「候補として」か「確定として」にして保存してください', 'error');
      const afterId = backfillCursors.get(project) ?? 0;
      void act(
        () => api('/api/brain/backfill', { method: 'POST', body: { project, types, ...(afterId > 0 ? { after_id: afterId } : {}) } }),
        (res) => {
          if (res?.has_more && typeof res.next_after_id === 'number') {
            backfillCursors.set(project, res.next_after_id);
            target.textContent = '続きを取り込む';
            return `${res.queued} 件を取り込みの列に入れました。残りがあるため「続きを取り込む」で続行できます`;
          }
          backfillCursors.delete(project);
          target.textContent = '既存を取り込む';
          return `${res?.queued ?? 0} 件を取り込みの列に入れました`;
        },
        false
      );
    }
    if (
      target.hasAttribute('data-revoke') &&
      confirm('同意を取り消すと外部サービスはすべてオフになり、送った複製は削除の列に入ります。よろしいですか？')
    )
      void act(() => api('/api/brain', { method: 'PATCH', body: { consent: false } }), '同意を取り消しました');
    const edge = target.dataset.edgeAction;
    if (edge)
      void act(
        () =>
          api(`/api/brain/edges/${target.closest<HTMLElement>('[data-edge]')?.dataset.edge}`, { method: 'PATCH', body: { action: edge } }),
        edge === 'accept' ? '関係を承認しました' : '提案を却下しました'
      );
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
