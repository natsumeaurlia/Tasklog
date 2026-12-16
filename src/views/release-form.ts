import { api, asText, esc, navigate, openModal, state, toast, type ApiData } from '../api.ts';
import { releasePath } from './burndown.ts';

function planPicker(release?: ApiData) {
  const plans: ApiData[] = state.projectMeta?.milestones ?? [];
  const selected = release ? (release.milestone_id ?? 0) : 'auto';
  return `<div class="form-group">
    <label for="release-plan" class="form-label">マイルストーン</label>
    <select id="release-plan" name="milestone_id" class="form-control">
      ${release ? '' : '<option value="auto">タグから自動選択</option>'}
      <option value="0" ${selected === 0 ? 'selected' : ''}>紐付けなし</option>
      ${plans.map((m) => `<option value="${m.id}" ${selected === m.id ? 'selected' : ''}>${esc(m.name)}${m.archived ? '（アーカイブ）' : ''}</option>`).join('')}
    </select>
    <small>${release ? '変更すると新しい計画の公開時点を履歴から再集計します。課題の予定と状態は変わりません。' : 'v3.3.1 なら「3.3.1」、次に「3.3」を探します。一致しなければ後から選べます。'}</small>
  </div>`;
}

function newReleaseFields(projectKey: string) {
  const repos: ApiData[] = state.currentProject?.git_enabled ? (state.projectMeta?.githubRepos ?? []) : [];
  return `${
    repos.length
      ? `<div class="form-group">
    <label for="release-source" class="form-label">登録方法</label>
    <select name="repo_id" id="release-source" class="form-control">
      <option value="">手動で登録</option>
      ${repos.map((repo) => `<option value="${repo.id}">GitHub から取得 · ${esc(repo.owner)}/${esc(repo.repo)}</option>`).join('')}
    </select>
  </div>`
      : ''
  }
  <div class="form-group">
    <label for="release-tag" class="form-label">タグ名（必須）</label>
    <input id="release-tag" class="form-control" name="tag" placeholder="v3.3.1" maxlength="128" required />
  </div>
  ${planPicker()}
  <p data-github hidden>GitHub の公開済み正式版から、公開日時・変更内容・関連課題を取り込みます。</p>
  <fieldset data-manual>
    <div class="form-group">
      <label for="release-at" class="form-label">公開日時</label>
      <input class="form-control" id="release-at" type="datetime-local" step="1" name="published_at"/>
      <small>端末の時刻で入力します。空欄なら登録時刻を使います。</small>
    </div>
    <div class="form-group">
      <label for="release-keys" class="form-label">収録した課題のキー</label>
      <input class="form-control" id="release-keys" name="issue_keys" maxlength="8000" placeholder="${esc(projectKey)}-12, ${esc(projectKey)}-15"/>
      <small>複数のキーはカンマか空白で区切ってください。</small>
    </div>
    <div class="form-group">
      <label for="release-notes" class="form-label">リリースノート</label>
      <textarea class="form-control" name="notes" id="release-notes" rows="3" maxlength="8000" placeholder="今回の主な変更点"></textarea>
    </div>
  </fieldset>`;
}

function requestBody(data: FormData, editing: boolean) {
  const milestone = data.get('milestone_id');
  const body: Record<string, unknown> = milestone === 'auto' ? {} : { milestone_id: Number(milestone) };
  if (editing) return body;
  body.tag = asText(data.get('tag')).trim();
  if (data.get('repo_id')) body.repo_id = Number(data.get('repo_id'));
  else {
    if (data.get('published_at')) body.published_at = new Date(asText(data.get('published_at'))).toISOString();
    body.issue_keys = data.get('issue_keys');
    body.notes = data.get('notes');
  }
  return body;
}

export function openReleaseForm(projectKey: string, release?: ApiData) {
  const base = '/projects/' + encodeURIComponent(projectKey) + '/releases';
  const path = '/api' + base + (release ? '/' + encodeURIComponent(release.id) : '');
  openModal(
    release ? `${release.tag} の設定` : 'リリースを登録',
    `<form class="release-form">
      ${release ? planPicker(release) : newReleaseFields(projectKey)}
      <div role="alert" class="release-error"></div>
      <div class="release-actions">
        ${release ? '<button type="button" data-delete class="btn">記録を削除</button>' : ''}
        <button type="button" data-cancel class="btn">キャンセル</button>
        <button type="submit" class="btn btn-primary">${release ? '保存' : '登録する'}</button>
      </div>
    </form>`,
    (dialog, close) => {
      const form = dialog.querySelector('form')!;
      const source = form.querySelector<HTMLSelectElement>('#release-source');
      const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!;
      const failure = form.querySelector<HTMLElement>('[role=alert]')!;
      const remove = form.querySelector<HTMLButtonElement>('[data-delete]');
      if (source)
        source.onchange = () => {
          const manual = form.querySelector('fieldset')!;
          manual.hidden = manual.disabled = Boolean(source.value);
          form.querySelector<HTMLElement>('[data-github]')!.hidden = !source.value;
          submit.textContent = source.value ? '取り込む' : '登録する';
        };
      form.querySelector<HTMLButtonElement>('[data-cancel]')!.onclick = close;
      const save = async (deleting: boolean) => {
        if (submit.disabled) return;
        failure.textContent = '';
        const text = submit.textContent;
        submit.textContent = deleting ? '削除中…' : '保存中…';
        submit.disabled = true;
        if (remove) remove.disabled = true;
        try {
          const res = await api(
            path,
            deleting
              ? { method: 'DELETE' }
              : { method: release ? 'PATCH' : 'POST', body: requestBody(new FormData(form), Boolean(release)) }
          );
          if (!dialog.open) return;
          close();
          toast(deleting ? 'リリースの記録を削除しました' : 'リリースを保存しました');
          navigate(deleting ? base : releasePath(projectKey, res.release.id));
        } catch (err) {
          failure.textContent = (err as Error).message;
          submit.disabled = false;
          submit.textContent = text;
          if (remove) remove.disabled = false;
        }
      };
      if (remove)
        remove.onclick = () => {
          if (confirm(`${release.tag} の記録と公開時の集計を削除しますか？ 課題や GitHub のリリースはそのまま残ります。`)) void save(true);
        };
      form.onsubmit = (e) => {
        e.preventDefault();
        void save(false);
      };
    }
  );
}
