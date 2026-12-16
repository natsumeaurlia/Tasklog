import { api, esc, isSpaceAdmin } from '../api.ts';
import { icon } from '../icons.ts';
import { attachImeGuard, isImeComposing } from '../ime.ts';
import { diagramKinds, diagramPromptLimit, type DiagramPlan, type DiagramPrompt } from '../../spec/diagrams/ai-plan.ts';
import type { Scene } from '../../spec/diagrams/scene.ts';
import { diagramFromTemplate } from '../../spec/diagrams/templates.ts';
import { prepareIcons } from './icon-fonts.ts';
import { openDiagramPanel } from './dialog.ts';
import { drawTemplate } from './template-previews.ts';
import './ai-dialog.css';

const formats = {
  flow: [
    '業務フロー',
    '経費申請',
    '経費を申請し、上司が確認します。承認なら経理が支払い、差し戻しなら申請者が修正して再申請します。',
    'flow',
  ],
  mindmap: [
    'マインドマップ',
    '新サービス',
    '新しい家計簿アプリの企画を、利用者、主な機能、集客方法の3つの観点から広げてください。',
    'mind',
  ],
  organization: [
    '組織図',
    '開発チーム',
    '開発部長の下にプロダクトチームと基盤チームを置きます。プロダクトは企画・デザイン・開発、基盤は運用・品質管理を担当します。',
    'organization',
  ],
  architecture: [
    'システム構成図',
    '予約システム',
    '利用者のブラウザから予約APIを呼び出し、空き状況をデータベースで確認します。予約が確定したらメール配信サービスで通知します。',
    'system',
  ],
} as const;

interface Options {
  destinations: HTMLSelectElement | null;
  destination: string;
  onUse: (scene: Scene, title: string, projectId?: number) => void;
}

export function openDiagramGenerator(signal: AbortSignal, options: Options) {
  const ai = document.body.dataset.ai === 'on';
  const title = ai ? 'AIで作図' : 'テキストから作図';
  openDiagramPanel(title, signal, (panel, close, dialog) => {
    dialog.classList.add('diagram-generator');
    const describe = ai ? 'どんな図を作りますか？' : '手順を順番に入力してください';
    const example = ai ? formats.flow[2] : '問い合わせを受け付ける → 内容を確認する → 回答する → 完了';
    panel.innerHTML = `<form>
      <fieldset>
        <label for="diagram-prompt">${describe}</label>
        <textarea id="diagram-prompt" class="form-control" name="prompt" maxlength="${diagramPromptLimit}" placeholder="例　${example}" required></textarea>
        <div class="generator-count"><small></small></div>
        <div class="generator-examples"><span>入力例</span>
          ${(ai ? diagramKinds : (['flow'] as const)).map((kind) => `<button type="button" data-example="${kind}">${ai ? formats[kind][1] : '問い合わせ対応'}</button>`).join('')}
          ${ai ? '<button type="button" data-example="ecs">AWS ECS</button>' : ''}
        </div>
        ${
          ai
            ? `<label for="diagram-kind">図の種類</label>
        <select class="form-control" id="diagram-kind" name="kind">
          <option value="auto">おまかせ</option>
          ${diagramKinds.map((kind) => `<option value="${kind}">${formats[kind][0]}</option>`).join('')}
        </select>`
            : '<p>矢印（→）か改行で2〜24個の手順に区切ると、順番につなぎます。</p>'
        }
        <button type="submit" class="btn btn-primary" disabled>${icon(ai ? 'sparkle' : 'diagram')}<span>図案を生成</span></button>
        <p class="generator-privacy">${ai ? '入力文と図の種類だけを、スペースで設定したAIに送ります。' : 'この図案はブラウザ内で作ります。文章からのAI作図には、' + (isSpaceAdmin() ? '<a href="/org?section=ai" data-nav="/org?section=ai">AIアシスタントの設定</a>' : '管理者によるAIアシスタントの設定') + 'が必要です。'}</p>
      </fieldset>
      <p role="alert" hidden></p>
    </form>
    <section class="generator-preview" aria-label="図のプレビュー">
      <header><strong></strong><span></span>
        <button type="button" data-connections aria-pressed="false" hidden>文字で確認</button>
        <button type="button" data-zoom aria-pressed="false">${icon('search', 14)}拡大</button>
      </header>
      <div class="generator-canvas">
        <div class="generator-viewport" tabindex="0" aria-label="図案の表示領域"><canvas width="1320" height="960" role="img"></canvas></div>
        <ol class="generator-connections" aria-label="図形のつながり" hidden></ol>
        <div class="generator-loading" hidden><div class="diagram-spinner" aria-hidden="true"></div><strong>図案を生成しています</strong></div>
      </div>
      <div class="generator-options">
        <p role="status" aria-live="polite">図案を確認してから作成できます。</p>
        <label hidden><input type="checkbox" checked> アイコンを表示</label>
      </div>
      <footer>
        <label>保存先<span data-destination>${esc(options.destination)}</span></label>
        <button type="button" class="btn btn-primary" data-use disabled>作成して編集${icon('arrowRight')}</button>
      </footer>
    </section>`;
    const form = panel.querySelector('form')!;
    const controls = form.querySelector('fieldset')!;
    const input = form.querySelector('textarea')!;
    const select = form.querySelector('select');
    const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!;
    const error = form.querySelector<HTMLElement>('[role=alert]')!;
    const count = form.querySelector('small')!;
    const preview = panel.querySelector<HTMLElement>('.generator-preview')!;
    const status = preview.querySelector<HTMLElement>('[role=status]')!;
    const icons = preview.querySelector<HTMLInputElement>('[type=checkbox]')!;
    const loading = preview.querySelector<HTMLElement>('.generator-loading')!;
    const canvas = preview.querySelector('canvas')!;
    const use = preview.querySelector<HTMLButtonElement>('[data-use]')!;
    const destinations = options.destinations?.cloneNode(true) as HTMLSelectElement | undefined;
    if (destinations && options.destinations) {
      destinations.value = options.destinations.value;
      preview.querySelector('[data-destination]')!.replaceWith(destinations);
    }
    const controller = new AbortController();
    const release = attachImeGuard(input);
    const viewport = preview.querySelector<HTMLElement>('.generator-viewport')!;
    const zoom = preview.querySelector<HTMLButtonElement>('[data-zoom]')!;
    const toggle = preview.querySelector<HTMLButtonElement>('[data-connections]')!;
    const connections = preview.querySelector<HTMLOListElement>('.generator-connections')!;
    let shownKind: DiagramPlan['kind'] = 'flow';
    let showing: Scene['pages'][number] | undefined;
    function redraw() {
      if (!showing || !dialog.open || viewport.hidden) return;
      drawTemplate(canvas, showing, undefined, {
        width: viewport.clientWidth,
        height: viewport.clientHeight,
        zoom: zoom.getAttribute('aria-pressed') === 'true',
      });
    }
    function magnify(enabled: boolean) {
      zoom.setAttribute('aria-pressed', String(enabled));
      zoom.innerHTML = enabled ? '全体表示' : icon('search', 14) + '拡大';
      redraw();
      const wide = viewport.scrollWidth - viewport.clientWidth;
      const tall = viewport.scrollHeight - viewport.clientHeight;
      // Trees grow down from the middle, service flows from the left, maps from the centre.
      viewport.scrollLeft = enabled && shownKind !== 'architecture' ? wide / 2 : 0;
      viewport.scrollTop = enabled && ['mindmap', 'architecture'].includes(shownKind) ? tall / 2 : 0;
    }
    function showConnections(open: boolean) {
      viewport.hidden = zoom.hidden = open;
      connections.hidden = !open;
      toggle.textContent = open ? '図に戻る' : '文字で確認';
      toggle.setAttribute('aria-pressed', String(open));
    }
    toggle.onclick = () => {
      showConnections(!!connections.hidden);
      redraw();
    };
    zoom.onclick = () => magnify(zoom.getAttribute('aria-pressed') !== 'true');
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(redraw);
    observer?.observe(viewport);
    dialog.addEventListener(
      'close',
      () => {
        observer?.disconnect();
        controller.abort();
        release();
      },
      { once: true }
    );
    let result: { scene: Scene; source: DiagramPrompt } | undefined;
    const current = (): DiagramPrompt => ({ kind: (select?.value ?? 'flow') as DiagramPrompt['kind'], prompt: input.value.trim() });
    function paint(scene: Scene, kind: DiagramPlan['kind'], plan?: DiagramPlan) {
      shownKind = kind;
      const sample = !plan;
      toggle.hidden = sample;
      if (plan) {
        const names = new Map(plan.nodes.map((node) => [node.id, node.label]));
        connections.innerHTML = plan.edges
          .map(
            (edge) => `<li>
          <span>${esc(names.get(edge.from))}</span>
          <span>${edge.label ? '<small>' + esc(edge.label) + '</small>' : ''}${icon('arrowRight', 16)}</span>
          <span>${esc(names.get(edge.to))}</span>
        </li>`
          )
          .join('');
        connections.scrollTop = 0;
      }
      showConnections(false);
      const page = scene.pages[0];
      const labels = page.elements.flatMap((n) => (n.kind !== 'connector' && 'text' in n && n.text ? [n.text] : []));
      preview.querySelector('header strong')!.textContent = page.name;
      preview.querySelector('header span')!.textContent = sample ? '見本' : labels.length + '個の図形';
      canvas.setAttribute('aria-label', (sample ? '見本　' : '') + page.name + '　' + labels.join('、'));
      showing = page;
      magnify(false);
    }
    function sample() {
      const choice = current().kind;
      const kind = choice === 'auto' ? 'flow' : choice;
      paint(diagramFromTemplate(formats[kind][3]), kind);
    }
    function update() {
      const { prompt, kind } = current();
      count.textContent = input.value.length.toLocaleString('ja-JP') + ' / 2,000';
      submit.disabled = !prompt;
      const matches = result?.source.prompt === prompt && result.source.kind === kind;
      use.disabled = controls.disabled || !matches;
      if (result && error.hidden)
        status.textContent = matches ? '作成後も図形や線、文字を編集できます。' : '入力が変わりました。もう一度生成してください。';
      submit.querySelector('span')!.textContent = controls.disabled ? '生成中…' : matches && ai ? 'もう一度生成' : '図案を生成';
    }
    function changed() {
      error.hidden = true;
      update();
    }
    for (const button of form.querySelectorAll<HTMLButtonElement>('[data-example]')) {
      button.onclick = () => {
        const ecs = button.dataset.example === 'ecs';
        const kind = ecs ? 'architecture' : (button.dataset.example as DiagramPlan['kind']);
        input.value = ecs ? 'AWS の ECS の標準の構成' : ai ? formats[kind][2] : example;
        if (select) select.value = kind;
        if (!result) sample();
        changed();
        input.focus();
      };
    }
    input.oninput = changed;
    if (select)
      select.onchange = () => {
        if (!result) sample();
        changed();
      };
    input.onkeydown = (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !isImeComposing(event)) {
        event.preventDefault();
        form.requestSubmit();
      }
    };
    const active = () => !signal.aborted && dialog.isConnected && dialog.open;
    async function generate() {
      const source = current();
      if (controls.disabled || !source.prompt) return;
      controls.disabled = true;
      icons.disabled = toggle.disabled = zoom.disabled = true;
      error.hidden = true;
      loading.hidden = false;
      preview.setAttribute('aria-busy', 'true');
      update();
      status.textContent = '図案を生成しています…';
      try {
        const { sceneFromPlan, planFromSteps } = await import('./ai-scene.ts');
        if (!active()) return;
        const plan: DiagramPlan = ai
          ? (await api('/api/ai/diagram', { method: 'POST', body: source, signal: controller.signal })).plan
          : planFromSteps(source.prompt);
        if (!active()) return;
        const decorated = sceneFromPlan(plan);
        const hasIcons = decorated.pages[0].elements.some((e) => e.kind === 'rect' && e.icon);
        if (hasIcons) await prepareIcons(decorated.pages[0]);
        if (!active()) return;
        icons.closest('label')!.hidden = !hasIcons;
        // This toggle only changes local presentation, even when the prompt has been edited.
        const showResult = () => {
          const scene = hasIcons && !icons.checked ? sceneFromPlan(plan, false) : decorated;
          paint(scene, plan.kind, plan);
          result = { scene, source };
        };
        icons.onchange = showResult;
        showResult();
        if (preview.getBoundingClientRect().top > form.getBoundingClientRect().top) preview.scrollIntoView({ block: 'nearest' });
      } catch (err) {
        if (!active()) return;
        error.hidden = false;
        error.textContent = err instanceof Error ? err.message : '図案を生成できませんでした。もう一度お試しください。';
        status.textContent = result ? '直前の図案を表示しています。' : '見本を表示しています。';
      } finally {
        loading.hidden = true;
        preview.setAttribute('aria-busy', 'false');
        controls.disabled = false;
        icons.disabled = toggle.disabled = zoom.disabled = false;
        update();
      }
    }
    form.onsubmit = (event) => {
      event.preventDefault();
      void generate();
    };
    use.onclick = () => {
      if (!result || use.disabled || signal.aborted) return;
      use.disabled = true;
      close();
      options.onUse(result.scene, result.scene.pages[0].name, destinations?.value ? Number(destinations.value) : undefined);
    };
    sample();
    update();
    input.focus({ preventScroll: true });
  });
}
