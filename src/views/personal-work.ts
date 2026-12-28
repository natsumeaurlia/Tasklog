import '../css/personal-work.css';
import { api, esc, formatMonthDayJa, icon, isOverdue, safeColor, state, toast } from '../api.ts';

type Task = {
  id: number;
  issue_key: string;
  summary: string;
  project_name: string;
  icon_color: string;
  due_date: string | null;
  holder_name: string | null;
  has_ball: number;
  is_closed: number;
  completed: number;
  pinned: number;
  work_version: number;
};
export function projectSelect(label: string, selected = '') {
  return `<label class="work-project">${icon('folder', 15)}
   <select aria-label="${esc(label)}"><option value="">全プロジェクト</option>
    ${state.projects.map((p) => `<option value="${esc(p.project_key)}" ${selected === p.project_key ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
   </select></label>`;
}

export function refreshPersonalWork(detail: { project?: string; reveal?: number } = {}) {
  document.getElementById('personal-work')?.dispatchEvent(new window.CustomEvent('workchange', { detail }));
}

function row(task: Task, waiting: boolean) {
  const done = !!task.completed;
  const link = '/view/' + encodeURIComponent(task.issue_key);
  const text = done ? 'やることに戻す' : '自分の対応を完了する';
  const pin = task.pinned ? 'ピン留めを外す' : '自分の仕事にピン留め';
  return `<div class="work-row" data-work-id="${task.id}">
   ${waiting ? icon('clock', 16) : `<button type="button" data-complete title="${text}" aria-label="${esc(task.issue_key)} ${text}">${icon(done ? 'checkSquare' : 'square', 18)}</button>`}
   <a href="${link}" data-nav="${link}">
    <strong>${esc(task.summary)}</strong>
    <span><b style="color:${safeColor(task.icon_color)}">${esc(task.issue_key)}</b> · ${esc(task.project_name)}
     ${waiting ? ' · ' + esc(task.holder_name || '担当者') + ' の対応待ち' : ''}</span>
   </a>
   ${!done && (task.pinned || waiting) ? `<button type="button" data-pin aria-pressed="${!!task.pinned}" aria-label="${esc(task.issue_key)} ${pin}" title="${pin}">${icon('pin', 15)}</button>` : ''}
   ${task.due_date && !done ? `<time class="${isOverdue(task.due_date, task.is_closed) ? 'late' : ''}" datetime="${esc(task.due_date)}">${icon('calendar', 13)} ${esc(formatMonthDayJa(task.due_date))}</time>` : ''}
   ${icon('chevronRight', 14)}
 </div>`;
}

export function mountPersonalWork(root: HTMLElement) {
  let active = 'todo';
  let issues: Task[] = [];
  let version = 0;
  let reveal = Number(new URLSearchParams(window.location.search).get('work')) || 0;
  const current = document.querySelector<HTMLSelectElement>('.global-inbox select')?.value;
  root.innerHTML = `<div class="work-title"><h2>自分の仕事</h2>${projectSelect('仕事をプロジェクトで絞り込む', current)}</div><div class="work-content" aria-live="polite"></div>`;
  const select = root.querySelector('select')!;
  const content = root.querySelector<HTMLElement>('.work-content')!;
  function draw() {
    const mine = issues.filter((x) => !x.completed && x.has_ball && !x.is_closed);
    const pins = issues.filter((x) => !x.completed && x.pinned && (!x.has_ball || x.is_closed));
    const waiting = issues.filter((x) => !x.completed && !x.has_ball && !x.is_closed && x.holder_name);
    const done = issues.filter((x) => x.completed);
    function group(name: string, items: Task[], symbol: 'pin' | 'clock' | 'check' | 'user') {
      return items.length
        ? `<div class="work-group"><h3>${icon(symbol, 16)} ${name} <span>${items.length}</span>${symbol === 'pin' ? '<small>自分だけに表示</small>' : ''}</h3>
       <div class="work-table">${items.map((i) => row(i, symbol === 'clock')).join('')}</div></div>`
        : '';
    }
    const groups =
      active === 'todo'
        ? group('自分の番', mine, 'user') + group('ピン留め', pins, 'pin')
        : active === 'waiting'
          ? group('相手の対応待ち', waiting, 'clock')
          : group('対応済み', done, 'check');
    content.innerHTML = `<div class="work-tabs">${[
      ['todo', 'やること', mine.length + pins.length],
      ['waiting', '相手待ち', waiting.length],
      ['done', '対応済み', done.length],
    ]
      .map(
        ([key, label, count]) =>
          `<button type="button" data-tab="${key}" aria-pressed="${active === key}">${label} <span>${count}</span></button>`
      )
      .join('')}</div>
     ${groups || `<p class="work-empty">${active === 'todo' ? '自分の番の課題や、お知らせからピン留めした課題がここに並びます。' : active === 'waiting' ? '相手の対応を待っている課題はありません。' : '対応済みの課題はありません。'}</p>`}`;
    if (reveal) {
      const target = content.querySelector<HTMLElement>(`[data-work-id="${reveal}"]`);
      target?.classList.add('just-pinned');
      target?.scrollIntoView({ block: 'nearest' });
      reveal = 0;
    }
  }
  async function load() {
    const request = ++version;
    content.setAttribute('aria-busy', 'true');
    try {
      const data = await api('/api/dashboard/work' + (select.value ? '?project=' + encodeURIComponent(select.value) : ''));
      if (!root.isConnected || request !== version) return;
      issues = data.issues;
      draw();
    } catch (err) {
      if (request !== version) return;
      content.innerHTML = `<p class="work-empty">${esc((err as Error).message)} <button type="button" class="btn" data-retry>再試行</button></p>`;
    } finally {
      if (request === version) content.removeAttribute('aria-busy');
    }
  }
  select.onchange = () => {
    const other = document.querySelector<HTMLSelectElement>('.global-inbox select');
    if (other && !other.disabled) {
      other.value = select.value;
      other.dispatchEvent(new window.Event('change'));
      return;
    }
    void load();
  };
  root.addEventListener('workchange', (event) => {
    const { project, reveal: id } = (event as CustomEvent<{ project?: string; reveal?: number }>).detail;
    if (project !== undefined) select.value = project;
    if (id) {
      reveal = id;
      active = 'todo';
    }
    void load();
  });
  content.onclick = async (e) => {
    const button = (e.target as Element).closest('button');
    if (!button || content.inert) return;
    if (button.dataset.tab) {
      active = button.dataset.tab;
      draw();
      content.querySelector<HTMLButtonElement>('[aria-pressed=true][data-tab]')?.focus();
      return;
    }
    if (button.hasAttribute('data-retry')) return load();
    const task = issues.find((x) => x.id === Number(button.closest<HTMLElement>('[data-work-id]')?.dataset.workId));
    if (!task) return;
    const pin = button.hasAttribute('data-pin');
    content.inert = true;
    try {
      await api('/api/dashboard/work', {
        method: 'PATCH',
        body: {
          issue_id: task.id,
          if_work_version: task.work_version,
          pinned: pin ? !task.pinned : !!task.pinned,
          completed: pin ? false : !task.completed,
          restore_to_todo: !pin && !!task.completed,
        },
      });
      if (!pin && task.completed) active = 'todo';
      toast(
        pin
          ? task.pinned
            ? 'ピン留めを外しました'
            : '自分の仕事にピン留めしました'
          : task.completed
            ? 'やることに戻しました'
            : '自分の対応を完了しました'
      );
      document.querySelector('.global-inbox')?.dispatchEvent(new window.CustomEvent('workchanged', { detail: task.id }));
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      await load();
      content.inert = false;
    }
  };
  void load();
}
