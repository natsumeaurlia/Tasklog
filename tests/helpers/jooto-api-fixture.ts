import assert from 'node:assert/strict';

/** Synthetic responses with the fields of the public Jooto API v1 OpenAPI document. */
const times = { created_at: '2026-05-05T12:00:00+09:00', updated_at: '2026-05-06T10:15:00Z' };
const category = { id: 9, board_id: 7, name: '確認', color: '#114488', ...times };
const user = { id: 11, name: 'sample', display_name: 'テスト利用者', email: 'sample@example.com', ...times };
const attachment = {
  id: 91,
  board_id: '7',
  task_id: '51',
  comment_id: '71',
  owner_id: '11',
  name: '資料.txt',
  content_type: 'text/plain',
  size: '4',
  url: 'https://example.com/ignored',
  uploaded_at: times.created_at,
};
const task = {
  id: 51,
  task_number: 102,
  board_id: 7,
  list_id: 31,
  name: '見積もり',
  description: '説明',
  start_date_time: '2026-05-02T23:30:00Z',
  deadline_date_time: '2026-05-05T06:15:00Z',
  status: 'in_progress',
  archived: false,
  creator_id: 11,
  assigned_user_ids: [11],
  followed: true,
  categories: [category],
  effort: '2.5',
  actual: '2',
  ...times,
};
const pages: Record<string, unknown[]> = {
  '/v1/boards': [
    { id: 7, title: '公開 API', archived: false, ...times },
    { id: 8, title: '終了', archived: true, ...times },
  ],
  '/v1/users': [{ ...user, role: 'staff' }],
  '/v1/boards/7/users': [{ ...user, role: 'member', organization_role: 'staff' }],
  '/v1/boards/7/categories': [category],
  '/v1/boards/7/lists': [
    { id: 31, name: '対応中', order: 1, auto_task_status: 'in_progress', archived: false, ...times },
    { id: 32, name: '過去', order: 2, auto_task_status: null, archived: true, ...times },
  ],
  '/v1/boards/7/tasks': [task, { ...task, id: 52, task_number: 103, name: '過去分', archived: true, list_id: 32 }],
  '/v1/boards/7/attachments': [attachment],
  '/v1/tasks/51/checklists': [{ id: 61, task_id: 51, title: '進捗', percentage: 100, ...times }],
  '/v1/tasks/52/checklists': [],
  '/v1/checklists/61/items': [
    { id: 81, content: '金額を確認', assigned_user_ids: [11], checked: true, deadline_date_time: '2026-05-04T06:00:00Z', ...times },
  ],
  '/v1/tasks/51/comments': [
    {
      id: 71,
      task_id: 51,
      sender: { id: 11, name: 'sample', display_name: 'テスト利用者' },
      content: '確認しました',
      mentioned_users: [],
      attachments: [attachment],
      ...times,
    },
  ],
  '/v1/tasks/52/comments': [],
};

export function jootoApiFixture(intercept?: (url: URL) => Response | undefined) {
  const seen: URL[] = [];
  const fetch = (url: URL, init: RequestInit): Promise<Response> => {
    assert.equal(url.origin, 'https://api.jooto.com');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('X-Jooto-Api-Key'), 'jooto-test-only');
    assert.equal(headers.has('X-API-Key'), false);
    assert.equal(url.href.includes('jooto-test-only'), false);
    seen.push(url);
    const response = intercept?.(url);
    if (response) return Promise.resolve(response);
    if (url.pathname === '/v1/organization') return Promise.resolve(Response.json({ id: 1, name: '検証', ...times }));
    if (url.pathname === '/v1/attachments/91')
      return Promise.resolve(new Response('test', { headers: { 'Content-Type': 'application/octet-stream' } }));
    const rows = pages[url.pathname];
    assert.ok(rows, `unexpected request: ${url.href}`);
    const archived = url.searchParams.get('archived');
    const selected = archived === null ? rows : rows.filter((row) => String((row as { archived: boolean }).archived) === archived);
    const page = Number(url.searchParams.get('page'));
    assert.ok(page > 0);
    assert.ok(Number(url.searchParams.get('per_page')) > 0);
    const key = url.pathname.split('/').at(-1)!;
    return Promise.resolve(
      Response.json({
        [key]: selected.slice(page - 1, page),
        page,
        per_page: 1,
        total: selected.length,
        total_pages: selected.length,
      })
    );
  };
  return { fetch, seen };
}
