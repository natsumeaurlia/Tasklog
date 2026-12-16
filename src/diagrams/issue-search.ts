import { api, esc, icon, toast } from '../api.ts';
import { attachImeGuard, isImeComposing } from '../ime.ts';
import { diagramsPath, type DiagramInfo } from './client.ts';

interface Candidate {
  id: number;
  issue_key: string;
  summary: string;
  project_name: string;
  status_name: string | null;
}

function candidateLabel(issue: Candidate, project: boolean) {
  const context = [project ? '' : issue.project_name, issue.status_name].filter(Boolean).join(' · ');
  return `<span><strong>${esc(issue.issue_key)}</strong> <small>${esc(context)}</small></span><span>${esc(issue.summary)}</span>`;
}

export function mountIssueSearch(host: HTMLElement, diagram: DiagramInfo, signal: AbortSignal, link: (id: number) => Promise<boolean>) {
  const project = diagram.kind === 'project';
  const hint = project
    ? 'このプロジェクトの課題を検索できます。'
    : diagram.kind === 'personal'
      ? '紐付けても個人図は共有されません。'
      : '図と課題の両方を開ける人にだけ表示されます。';
  const form = document.createElement('form');
  form.dataset.linkForm = '';
  form.className = 'diagram-issue-search';
  form.innerHTML = `<div data-query>
    <label for="diagram-issue-query">課題を検索</label>
    <div class="diagram-query-field">${icon('search', 17)}
      <input class="form-control" id="diagram-issue-query" type="search" placeholder="件名・課題キーで検索"
        maxlength="200" autocomplete="off" role="combobox" aria-autocomplete="list" aria-expanded="false"
        aria-controls="diagram-issue-results" aria-describedby="diagram-search-hint">
    </div><p class="diagram-panel-note" id="diagram-search-hint">${hint}</p>
    <output aria-live="polite"></output>
    <ul id="diagram-issue-results" role="listbox" aria-label="課題の候補" hidden></ul>
    <button class="btn btn-sm" type="button" data-more hidden>さらに表示</button>
    </div>
    <div data-choice hidden>
      <div class="diagram-panel-heading"><strong>紐付ける課題</strong><button type="button" class="btn btn-sm" data-change>選び直す</button></div>
      <div class="diagram-chosen-issue"></div>
      <button type="button" class="btn btn-primary" data-link-confirm>${icon('link')}この課題を紐付ける</button>
    </div>`;
  host.prepend(form);
  const query = form.querySelector<HTMLElement>('[data-query]')!;
  const input = form.querySelector('input')!;
  const list = form.querySelector('ul')!;
  const status = form.querySelector('output')!;
  const more = form.querySelector<HTMLButtonElement>('[data-more]')!;
  const choice = form.querySelector<HTMLElement>('[data-choice]')!;
  const confirm = form.querySelector<HTMLButtonElement>('[data-link-confirm]')!;
  const change = form.querySelector<HTMLButtonElement>('[data-change]')!;
  let timer: number | undefined;
  let request: AbortController | undefined;
  let composing = false;
  let highlighted = -1;
  let candidates: Candidate[] = [];
  const active = () => !signal.aborted && form.isConnected;

  function closeResults() {
    window.clearTimeout(timer);
    request?.abort();
    request = undefined;
    highlighted = -1;
    candidates = [];
    input.removeAttribute('aria-activedescendant');
    input.setAttribute('aria-expanded', 'false');
    list.replaceChildren();
    list.hidden = more.hidden = true;
    status.textContent = '';
  }

  function select(issue: Candidate) {
    closeResults();
    choice.querySelector('.diagram-chosen-issue')!.innerHTML = candidateLabel(issue, project);
    query.hidden = true;
    choice.hidden = false;
    confirm.focus();
    confirm.onclick = async () => {
      if (!active() || confirm.disabled) return;
      change.disabled = confirm.disabled = true;
      confirm.textContent = '紐付け中…';
      try {
        const created = await link(issue.id);
        if (!active()) return;
        toast(issue.issue_key + (created ? ' を紐付けました' : ' はこの場所に紐付け済みです'));
        input.value = '';
        choice.hidden = true;
        query.hidden = false;
      } catch (err) {
        if (active()) toast(err instanceof Error ? err.message : '課題を紐付けられませんでした。', 'error');
      } finally {
        change.disabled = confirm.disabled = false;
        confirm.innerHTML = icon('link') + 'この課題を紐付ける';
      }
    };
  }

  function highlight(index: number) {
    list.children.item(highlighted)?.setAttribute('aria-selected', 'false');
    const option = list.children.item(index);
    if (!option) return;
    highlighted = index;
    option.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }

  async function search(offset = 0) {
    if (!active() || composing || query.hidden) return;
    const key = input.value.trim();
    const params = new URLSearchParams({ q: key });
    if (offset) params.set('offset', String(offset));
    request?.abort();
    const controller = (request = new AbortController());
    more.disabled = true;
    status.textContent = '検索中…';
    try {
      const page: { items: Candidate[]; next_offset: number | null } = await api(diagramsPath(diagram.id) + '/links?' + params, {
        signal: controller.signal,
      });
      if (!active() || controller.signal.aborted) return;
      const previous = candidates.length;
      for (const issue of page.items) {
        const option = document.createElement('li');
        option.id = 'diagram-candidate-' + candidates.length;
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', 'false');
        option.innerHTML = candidateLabel(issue, project);
        option.onmousedown = (e) => e.preventDefault();
        option.onclick = () => select(issue);
        list.append(option);
        candidates.push(issue);
      }
      list.hidden = !candidates.length;
      input.setAttribute('aria-expanded', String(!list.hidden));
      status.textContent = list.hidden
        ? key
          ? '該当する課題がありません。'
          : '紐付けられる課題がありません。'
        : (key ? '検索結果' : '最近更新された課題') + ' · ' + candidates.length + '件' + (page.next_offset != null ? 'を表示中' : '');
      if (!offset && document.activeElement === input && !list.hidden) {
        const viewport = window.visualViewport;
        const bottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
        if (list.getBoundingClientRect().top + Math.min(160, list.clientHeight) > bottom) query.scrollIntoView({ block: 'start' });
      }
      const next = page.next_offset;
      more.hidden = next == null;
      more.onclick = () => {
        if (next != null) {
          input.focus({ preventScroll: true });
          void search(next);
        }
      };
      if (offset && candidates.length > previous) {
        input.focus({ preventScroll: true });
        highlight(previous);
      }
    } catch (err) {
      if (!active() || controller.signal.aborted) return;
      status.textContent = err instanceof Error ? err.message : '課題を検索できませんでした。';
    } finally {
      if (request === controller) {
        request = undefined;
        more.disabled = false;
      }
    }
  }

  const detachIme = attachImeGuard(input);
  signal.addEventListener(
    'abort',
    () => {
      closeResults();
      detachIme();
    },
    { once: true }
  );
  function schedule() {
    closeResults();
    if (!composing) timer = window.setTimeout(() => void search(), 180);
  }
  form.onsubmit = (e) => e.preventDefault();
  input.addEventListener('compositionstart', () => {
    composing = true;
    closeResults();
  });
  input.addEventListener('compositionend', () => {
    composing = false;
    schedule();
  });
  input.oninput = (event) => {
    if ('isComposing' in event && event.isComposing) closeResults();
    else schedule();
  };
  input.onfocus = input.onclick = () => {
    if (!request && list.hidden && !composing) {
      window.clearTimeout(timer);
      void search();
    }
  };
  input.onkeydown = (event) => {
    if (event.defaultPrevented || isImeComposing(event)) return;
    if (event.key === 'Escape') {
      if (request || !list.hidden) event.preventDefault();
      closeResults();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!candidates.length) {
        if (!request) {
          window.clearTimeout(timer);
          void search();
        }
        return;
      }
      const count = candidates.length;
      highlight(event.key === 'ArrowDown' ? (highlighted + 1) % count : (highlighted <= 0 ? count : highlighted) - 1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const issue = candidates.at(Math.max(0, highlighted));
      if (issue && !event.repeat) select(issue);
    }
  };
  form.addEventListener('focusout', (e) => {
    if (!form.contains(e.relatedTarget as Node | null)) closeResults();
  });
  change.onclick = () => {
    choice.hidden = true;
    query.hidden = false;
    input.focus();
    input.select();
  };
}
