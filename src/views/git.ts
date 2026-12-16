import { api, bindSelectOnClick, esc, refreshView, safeHttpUrl, toast, openModal, formatDateTime, ICONS } from '../api.ts';
import type { ApiData } from '../api.ts';

export async function renderGit(container: HTMLElement, projectKey: string) {
  let repos: ApiData[] = [];
  let selectedRepoId: number | null = null;
  let activeTab = 'pulls'; // files | commits | branches | tags | pulls | webhook
  let prState = 'open';
  let currentPath = '';

  function openAddRepoModal() {
    openModal(
      'GitHubリポジトリを連携',
      `
        <form id="gh-add-repo-form">
          <div class="form-group">
            <label class="form-label">GitHubリポジトリ（owner/repo または URL）*</label>
            <input class="form-control" name="full_name" required placeholder="例: your-org/your-repo" />
          </div>
          <div class="form-group">
            <label class="form-label">デフォルトブランチ</label>
            <input class="form-control" name="default_branch" value="main" />
          </div>
          <div class="form-group">
            <label class="form-label">GitHub Personal Access Token（プライベートリポジトリの場合）</label>
            <input class="form-control" type="password" name="access_token" placeholder="ghp_... または github_pat_...（スペース管理者は空欄可。スペース共通トークンを使います）" />
          </div>
          <div class="form-group">
            <label class="form-label">Webhook Secret（必須。GITHUB_WEBHOOK_SECRET を設定した環境のスペース管理者だけ省略可）</label>
            <input class="form-control" name="webhook_secret" placeholder="GitHub Webhook設定と一致させるシークレット文字列" />
          </div>
          <div class="form-group">
            <label class="flex items-center gap-2" style="cursor:pointer;">
              <input type="checkbox" name="auto_close_issues" checked />
              コミット/PRの <code>fixes ${esc(projectKey)}-123</code> で課題を自動完了する
            </label>
          </div>
          <div class="modal-footer" style="padding:12px 0 0;border:none;">
            <button type="button" class="btn" id="gh-cancel">キャンセル</button>
            <button type="submit" class="btn btn-primary">連携する</button>
          </div>
        </form>
      `,
      (box, close) => {
        box.querySelector<HTMLElement>('#gh-cancel')!.onclick = close;
        box.querySelector<HTMLFormElement>('#gh-add-repo-form')!.onsubmit = async (e: SubmitEvent) => {
          e.preventDefault();
          const fd = new FormData(e.target as HTMLFormElement);
          const body: Record<string, unknown> = Object.fromEntries(fd.entries());
          body.auto_close_issues = !!(e.target as HTMLFormElement).auto_close_issues.checked;
          let res: ApiData;
          try {
            res = await api(`/api/projects/${encodeURIComponent(projectKey)}/git/repos`, { method: 'POST', body });
          } catch (err) {
            toast((err as Error).message, 'error');
            return;
          }
          toast(`GitHubリポジトリ ${res.repo.owner}/${res.repo.repo} を連携しました`);
          selectedRepoId = res.repo.id;
          close();
          await refreshView(load);
        };
      }
    );
  }

  function openEditRepoModal(repo: ApiData) {
    openModal(
      `${repo.owner}/${repo.repo} の連携設定`,
      `
        <form id="gh-edit-repo-form">
          <div class="form-group">
            <label class="form-label">表示名</label>
            <input class="form-control" name="display_name" value="${esc(repo.display_name || '')}" placeholder="${esc(repo.owner)}/${esc(repo.repo)}" />
          </div>
          <div class="form-group">
            <label class="form-label">デフォルトブランチ</label>
            <input class="form-control" name="default_branch" value="${esc(repo.default_branch || 'main')}" />
          </div>
          <div class="form-group">
            <label class="form-label">GitHub Personal Access Token（${repo.has_token ? '設定済み' : '未設定'}）</label>
            <input class="form-control" type="password" name="access_token" autocomplete="off" placeholder="${repo.has_token ? '変更する場合のみ入力' : 'ghp_... または github_pat_...'}" />
            ${repo.has_token ? '<label class="flex items-center gap-2 text-sm mt-2" style="cursor:pointer;"><input type="checkbox" name="clear_access_token" /> 設定済みのトークンを削除する</label>' : ''}
          </div>
          <div class="form-group">
            <label class="form-label">Webhook Secret（${repo.has_webhook_secret ? '設定済み' : '未設定'}）</label>
            <input class="form-control" type="password" name="webhook_secret" autocomplete="off" placeholder="${repo.has_webhook_secret ? '変更する場合のみ入力' : 'GitHub Webhook設定と一致させるシークレット文字列'}" />
            ${repo.has_webhook_secret ? '<label class="flex items-center gap-2 text-sm mt-2" style="cursor:pointer;"><input type="checkbox" name="clear_webhook_secret" /> 設定済みの Secret を削除する</label>' : ''}
          </div>
          <div class="form-group">
            <label class="flex items-center gap-2" style="cursor:pointer;">
              <input type="checkbox" name="auto_close_issues" ${repo.auto_close_issues ? 'checked' : ''} />
              コミット/PRの <code>fixes ${esc(projectKey)}-123</code> で課題を自動完了する
            </label>
          </div>
          <div class="modal-footer" style="padding:12px 0 0;border:none;">
            <button type="button" class="btn" id="gh-edit-cancel">キャンセル</button>
            <button type="submit" class="btn btn-primary">保存する</button>
          </div>
        </form>
      `,
      (box, close) => {
        box.querySelector<HTMLElement>('#gh-edit-cancel')!.onclick = close;
        const form = box.querySelector<HTMLFormElement>('#gh-edit-repo-form')!;
        form.onsubmit = async (e: SubmitEvent) => {
          e.preventDefault();
          const fd = new FormData(form);
          const body: Record<string, unknown> = {
            display_name: fd.get('display_name'),
            default_branch: fd.get('default_branch'),
            auto_close_issues: fd.has('auto_close_issues'),
          };
          // A secret that is left blank keeps its value. Clearing one takes its checkbox.
          for (const secret of ['access_token', 'webhook_secret']) {
            if (fd.has(`clear_${secret}`)) body[secret] = '';
            else if (fd.get(secret)) body[secret] = fd.get(secret);
          }
          try {
            await api(`/api/projects/${encodeURIComponent(projectKey)}/git/repos/${repo.id}`, { method: 'PATCH', body });
          } catch (err) {
            toast((err as Error).message, 'error');
            return;
          }
          toast('連携設定を保存しました');
          close();
          await refreshView(load);
        };
      }
    );
  }

  async function renderTabBody(repo: ApiData) {
    const bodyEl = container.querySelector<HTMLElement>('#git-tab-body');
    if (!bodyEl) return;

    if (activeTab === 'webhook') {
      const webhookUrl = `${location.origin}/api/webhooks/github`;
      bodyEl.innerHTML = `
        <div class="card">
          <div class="card-header"><span>GitHub Webhook 連携設定</span></div>
          <div class="card-body">
            <p>GitHubリポジトリの <strong>Settings → Webhooks → Add webhook</strong> に以下を設定すると、Push・Pull Request と課題を紐付け、正式版の公開時にリリースを記録できます。</p>
            <div class="form-group">
              <label class="form-label">Payload URL</label>
              <input class="form-control" readonly value="${esc(webhookUrl)}" data-select-on-click />
            </div>
            <div class="form-group">
              <label class="form-label">Content type</label>
              <input class="form-control" readonly value="application/json" />
            </div>
            <div class="form-group">
              <label class="form-label">Events</label>
              <div class="text-sm text-muted">「Pushes」「Pull requests」を選択してください。公開した正式版も取り込む場合は「Releases」を追加します。</div>
            </div>
            <div class="auth-hint">
              <strong>課題の自動リンク記法:</strong> コミットメッセージやPRタイトルに <code>${esc(projectKey)}-12</code> を含めると自動で課題にリンクされます。デフォルトブランチへのコミットや、デフォルトブランチへマージされたプルリクエストに <code>fixes ${esc(projectKey)}-12</code> または <code>closes ${esc(projectKey)}-12</code> を含めると、課題が完了扱いの状態へ自動で更新されます（連携の「課題の自動完了」が有効な場合）。
            </div>
          </div>
        </div>
      `;
      bindSelectOnClick(bodyEl);
      return;
    }

    bodyEl.innerHTML = '<div class="card"><div class="empty-state">GitHubからデータを取得しています...</div></div>';
    try {
      let endpoint = `/api/projects/${encodeURIComponent(projectKey)}/git/repos/${repo.id}/${activeTab}`;
      if (activeTab === 'pulls') endpoint += `?state=${prState}`;
      if (activeTab === 'files') {
        endpoint = `/api/projects/${encodeURIComponent(projectKey)}/git/repos/${repo.id}/contents?path=${encodeURIComponent(currentPath)}`;
      }
      const res = await api(endpoint);
      const notice = res.github_error
        ? `<div style="padding:8px 12px;background:var(--brand-tint);border:1px solid color-mix(in srgb, var(--brand-primary) 25%, #fff);border-radius:4px;color:var(--link-hover);font-size:12px;margin-bottom:12px;">
            GitHubからデータを取得できませんでした（${esc(res.github_error)}）。${
              res.source === 'local_cache'
                ? 'GitHub Webhookで受信済みのイベントを表示しています。'
                : 'リポジトリ名とアクセストークン（プライベートリポジトリの場合）を確認してください。'
            }
          </div>`
        : '';

      if (activeTab === 'pulls') {
        const items = res.items || [];
        bodyEl.innerHTML = `
          ${notice}
          <div class="flex justify-between items-center mb-2">
            <div class="filter-pills">
              <button class="filter-pill ${prState === 'open' ? 'active' : ''}" data-pr-state="open">Open</button>
              <button class="filter-pill ${prState === 'closed' ? 'active' : ''}" data-pr-state="closed">Closed / Merged</button>
              <button class="filter-pill ${prState === 'all' ? 'active' : ''}" data-pr-state="all">すべて</button>
            </div>
            <a href="https://github.com/${esc(repo.owner)}/${esc(repo.repo)}/pulls" target="_blank" rel="noopener" class="btn btn-xs">GitHubで開く ${ICONS.externalLink}</a>
          </div>
          <div class="card">
            <table class="data-table">
              <thead>
                <tr>
                  <th style="width:64px;">#</th>
                  <th>件名</th>
                  <th style="width:130px;">関連課題</th>
                  <th style="width:120px;">登録者</th>
                  <th style="width:90px;">状態</th>
                  <th style="width:150px;">更新日</th>
                </tr>
              </thead>
              <tbody>
                ${
                  items.length
                    ? items
                        .map((pr: ApiData) => {
                          const num = pr.number || pr.ref_number || '';
                          const stateCls =
                            pr.state === 'merged' ? 'pill-pr-merged' : pr.state === 'closed' ? 'pill-pr-closed' : 'pill-pr-open';
                          const keys = pr.linked_issue_keys || [];
                          const safeUrl = safeHttpUrl(pr.url);
                          return `
                            <tr>
                              <td><strong>#${esc(num)}</strong></td>
                              <td>
                                ${safeUrl ? `<a href="${esc(safeUrl)}" target="_blank" rel="noopener" style="font-weight:600;color:#222;">${esc(pr.title)}</a>` : `<strong>${esc(pr.title)}</strong>`}
                                ${pr.head ? `<div class="text-xs text-muted">${esc(pr.head)} → ${esc(pr.base || '')}</div>` : ''}
                              </td>
                              <td>
                                ${keys.map((k: string) => `<a href="/view/${esc(k)}" data-nav="/view/${esc(k)}" style="font-weight:700;margin-right:4px;">${esc(k)}</a>`).join('') || '<span class="text-muted">-</span>'}
                              </td>
                              <td class="text-sm">${esc(pr.user || pr.author || '')}</td>
                              <td><span class="pill ${stateCls}">${esc(pr.state || 'open')}</span></td>
                              <td class="text-xs text-muted">${esc(formatDateTime(pr.updated_at || pr.created_at))}</td>
                            </tr>
                          `;
                        })
                        .join('')
                    : '<tr><td colspan="6"><div class="empty-state">プルリクエストはありません</div></td></tr>'
                }
              </tbody>
            </table>
          </div>
        `;
        bodyEl.querySelectorAll<HTMLElement>('[data-pr-state]').forEach((b) => {
          b.onclick = () => {
            prState = b.dataset.prState!;
            void renderTabBody(repo);
          };
        });
      } else if (activeTab === 'commits') {
        const items = res.items || [];
        bodyEl.innerHTML = `
          ${notice}
          <div class="card">
            <table class="data-table">
              <thead>
                <tr>
                  <th style="width:90px;">SHA</th>
                  <th>コミットメッセージ</th>
                  <th style="width:130px;">関連課題</th>
                  <th style="width:120px;">作成者</th>
                  <th style="width:150px;">日時</th>
                </tr>
              </thead>
              <tbody>
                ${
                  items.length
                    ? items
                        .map((c: ApiData) => {
                          const msg = (c.message || c.title || '').split('\n')[0];
                          const keys = c.linked_issue_keys || [];
                          const safeUrl = safeHttpUrl(c.url);
                          return `
                            <tr>
                              <td><code>${esc(c.sha || '')}</code></td>
                              <td>${safeUrl ? `<a href="${esc(safeUrl)}" target="_blank" rel="noopener" style="color:#222;">${esc(msg)}</a>` : esc(msg)}</td>
                              <td>${keys.map((k: string) => `<a href="/view/${esc(k)}" data-nav="/view/${esc(k)}" style="font-weight:700;margin-right:4px;">${esc(k)}</a>`).join('') || '-'}</td>
                              <td class="text-sm">${esc(c.author || '')}</td>
                              <td class="text-xs text-muted">${esc(formatDateTime(c.date || c.created_at))}</td>
                            </tr>
                          `;
                        })
                        .join('')
                    : '<tr><td colspan="5"><div class="empty-state">コミット履歴はありません</div></td></tr>'
                }
              </tbody>
            </table>
          </div>
        `;
      } else if (activeTab === 'branches' || activeTab === 'tags') {
        const items = Array.isArray(res.items) ? res.items : [];
        bodyEl.innerHTML = `
          ${notice}
          <div class="card">
            <table class="data-table">
              <thead><tr><th>名前</th><th>コミットSHA</th></tr></thead>
              <tbody>
                ${
                  items.length
                    ? items
                        .map(
                          (x: ApiData) =>
                            `<tr><td><strong>${esc(x.name)}</strong></td><td><code>${esc((x.commit?.sha || '').slice(0, 10))}</code></td></tr>`
                        )
                        .join('')
                    : `<tr><td colspan="2"><div class="empty-state">データがありません（GitHubトークンを設定するとプライベートリポジトリも閲覧できます）</div></td></tr>`
                }
              </tbody>
            </table>
          </div>
        `;
      } else if (activeTab === 'files') {
        const items = res.items;
        if (items && !Array.isArray(items) && typeof items.content === 'string') {
          let decoded = '';
          try {
            const bytes = Uint8Array.from(atob(items.content.replace(/\n/g, '')), (ch) => ch.charCodeAt(0));
            decoded = new TextDecoder('utf-8').decode(bytes);
          } catch {
            decoded = '（ファイルをデコードできませんでした）';
          }
          bodyEl.innerHTML = `
            <div class="mb-2"><a href="#" id="gh-back-dir" style="display:inline-flex;align-items:center;gap:4px;">${ICONS.chevronLeft} フォルダ一覧に戻る</a> / <strong>${esc(items.path)}</strong></div>
            <div class="card"><pre style="margin:0;padding:14px;overflow:auto;font-size:12px;"><code>${esc(decoded)}</code></pre></div>
          `;
          bodyEl.querySelector<HTMLElement>('#gh-back-dir')!.onclick = (e: MouseEvent) => {
            e.preventDefault();
            currentPath = currentPath.split('/').slice(0, -1).join('/');
            void renderTabBody(repo);
          };
        } else {
          const list = Array.isArray(items) ? items : [];
          bodyEl.innerHTML = `
            ${notice}
            <div class="card">
              <div class="card-header">
                <span>${esc(repo.owner)}/${esc(repo.repo)} / ${esc(currentPath || '')}</span>
                ${currentPath ? `<button class="btn btn-xs" id="gh-up-dir">${ICONS.arrowUp} 上へ</button>` : ''}
              </div>
              <table class="data-table">
                <tbody>
                  ${
                    list.length
                      ? list
                          .sort((a: ApiData, b: ApiData) => (a.type === 'dir' ? -1 : 1) - (b.type === 'dir' ? -1 : 1))
                          .map(
                            (f: ApiData) => `
                        <tr>
                          <td><span class="icon-inline" style="color:${f.type === 'dir' ? '#eab308' : '#64748b'};margin-right:5px;">${f.type === 'dir' ? ICONS.folder : ICONS.file}</span><a href="#" data-gh-path="${esc(f.path)}">${esc(f.name)}</a></td>
                          <td class="text-xs text-muted" style="width:90px;">${f.size ? `${Math.max(1, Math.round(f.size / 1024))} KB` : '-'}</td>
                        </tr>
                      `
                          )
                          .join('')
                      : '<tr><td><div class="empty-state">ファイル一覧を取得できませんでした（GitHub連携設定を確認してください）</div></td></tr>'
                  }
                </tbody>
              </table>
            </div>
          `;
          const upBtn = bodyEl.querySelector<HTMLElement>('#gh-up-dir');
          if (upBtn) {
            upBtn.onclick = () => {
              currentPath = currentPath.split('/').slice(0, -1).join('/');
              void renderTabBody(repo);
            };
          }
          bodyEl.querySelectorAll<HTMLElement>('[data-gh-path]').forEach((a) => {
            a.onclick = (e: MouseEvent) => {
              e.preventDefault();
              currentPath = a.dataset.ghPath!;
              void renderTabBody(repo);
            };
          });
        }
      }
    } catch (err) {
      bodyEl.innerHTML = `<div class="card"><div class="empty-state">${esc((err as Error).message)}</div></div>`;
    }
  }

  async function load() {
    const data = await api(`/api/projects/${encodeURIComponent(projectKey)}/git/repos`);
    repos = data.repos || [];
    if (!selectedRepoId && repos.length > 0) selectedRepoId = repos[0].id;
    const activeRepo = repos.find((r: ApiData) => r.id === selectedRepoId) || repos[0];

    container.innerHTML = `
      <div class="flex justify-between items-center mb-3" style="flex-wrap:wrap;gap:10px;">
        <div class="flex items-center gap-2">
          <strong style="font-size:16px;color:var(--link);">Git</strong>
          ${
            repos.length
              ? `<select class="form-control" id="gh-repo-select" style="width:auto;font-weight:700;">
                  ${repos.map((r: ApiData) => `<option value="${r.id}" ${r.id === activeRepo?.id ? 'selected' : ''}>${esc(r.owner)}/${esc(r.repo)}</option>`).join('')}
                </select>`
              : ''
          }
        </div>
        <div class="flex gap-2">
          ${activeRepo ? `<button class="btn btn-xs" id="gh-edit-repo">連携設定</button>` : ''}
          ${activeRepo ? `<button class="btn btn-xs" id="gh-del-repo" style="color:#D9534F;">連携解除</button>` : ''}
          <button class="btn btn-primary btn-sm" id="gh-add-repo-btn">+ GitHubリポジトリを連携</button>
        </div>
      </div>

      ${
        activeRepo
          ? `
            <div class="tabs-bar">
              <button class="tab-btn ${activeTab === 'files' ? 'active' : ''}" data-git-tab="files">ファイル</button>
              <button class="tab-btn ${activeTab === 'commits' ? 'active' : ''}" data-git-tab="commits">コミット履歴</button>
              <button class="tab-btn ${activeTab === 'branches' ? 'active' : ''}" data-git-tab="branches">ブランチ</button>
              <button class="tab-btn ${activeTab === 'tags' ? 'active' : ''}" data-git-tab="tags">タグ</button>
              <button class="tab-btn ${activeTab === 'pulls' ? 'active' : ''}" data-git-tab="pulls">プルリクエスト</button>
              <button class="tab-btn ${activeTab === 'webhook' ? 'active' : ''}" data-git-tab="webhook">Webhook設定</button>
            </div>
            <div id="git-tab-body"></div>
          `
          : `
            <div class="card">
              <div class="empty-state">
                <p style="font-size:15px;font-weight:700;color:#333;">GitHubリポジトリがまだ連携されていません</p>
                <p>ご自身のGitHubリポジトリを連携すると、ファイル閲覧・コミット履歴・プルリクエスト確認・課題の自動クローズが行えます。</p>
                <button class="btn btn-primary" id="gh-add-repo-empty">+ GitHubリポジトリを連携する</button>
              </div>
            </div>
          `
      }
    `;

    container.querySelector<HTMLElement>('#gh-add-repo-btn')!.onclick = openAddRepoModal;
    const emptyBtn = container.querySelector<HTMLElement>('#gh-add-repo-empty');
    if (emptyBtn) emptyBtn.onclick = openAddRepoModal;

    const sel = container.querySelector<HTMLSelectElement>('#gh-repo-select');
    if (sel) {
      sel.onchange = (e: Event) => {
        selectedRepoId = Number((e.target as HTMLSelectElement).value);
        currentPath = '';
        void load();
      };
    }
    const editBtn = container.querySelector<HTMLElement>('#gh-edit-repo');
    if (editBtn && activeRepo) editBtn.onclick = () => openEditRepoModal(activeRepo);
    const delBtn = container.querySelector<HTMLElement>('#gh-del-repo');
    if (delBtn && activeRepo) {
      delBtn.onclick = async () => {
        if (!confirm(`${activeRepo.owner}/${activeRepo.repo} の連携を解除しますか？`)) return;
        await api(`/api/projects/${encodeURIComponent(projectKey)}/git/repos/${activeRepo.id}`, { method: 'DELETE' });
        toast('連携を解除しました');
        selectedRepoId = null;
        await load();
      };
    }

    container.querySelectorAll<HTMLElement>('[data-git-tab]').forEach((btn) => {
      btn.onclick = () => {
        activeTab = btn.dataset.gitTab!;
        currentPath = '';
        container.querySelectorAll<HTMLElement>('[data-git-tab]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        void renderTabBody(activeRepo);
      };
    });

    if (activeRepo) void renderTabBody(activeRepo);
  }

  await load();
}
