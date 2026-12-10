import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as downloadRoute from '../../routes/api/attachments/[id]/download.ts';
import * as commentsRoute from '../../routes/api/issues/[key]/comments/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as relationsRoute from '../../routes/api/issues/[key]/relations/index.ts';
import * as notificationsRoute from '../../routes/api/notifications/index.ts';
import * as uploadRoute from '../../routes/api/projects/[key]/files/upload.ts';
import * as batchRoute from '../../routes/api/projects/[key]/issues/batch.ts';
import * as bulkRoute from '../../routes/api/projects/[key]/issues/bulk.ts';
import * as issuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as membersRoute from '../../routes/api/projects/[key]/members/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryBucket, createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

/** The demo space, where suzuki belongs to TASK only and sato to TASK and WEB, plus a WEB issue, milestone, category and status. */
async function workspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });
  const app = createRouteApp({ DB, STORAGE: createMemoryBucket(), APP_URL: 'http://localhost:8787' } as unknown as Env, {
    '/api/attachments/:id/download': downloadRoute,
    '/api/issues/:key': issueRoute,
    '/api/issues/:key/comments': commentsRoute,
    '/api/issues/:key/relations': relationsRoute,
    '/api/notifications': notificationsRoute,
    '/api/projects/:key/files/upload': uploadRoute,
    '/api/projects/:key/issues': issuesRoute,
    '/api/projects/:key/issues/batch': batchRoute,
    '/api/projects/:key/issues/bulk': bulkRoute,
    '/api/projects/:key/members': membersRoute,
  });
  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const as = (handle: string) => ({ 'X-API-Key': issueApiKey(sqlite, idOf(handle)) });
  const webId = (sqlite.prepare("SELECT id FROM projects WHERE project_key = 'WEB'").get() as { id: number }).id;
  const insert = (sql: string, ...params: (string | number)[]) =>
    (sqlite.prepare(`${sql} RETURNING id`).get(...params) as { id: number }).id;
  const web = {
    issue: insert(
      "INSERT INTO issues (project_id, key_id, issue_key, summary, created_by) VALUES (?, 900, 'WEB-900', 'WEBの件名', ?)",
      webId,
      idOf('admin')
    ),
    milestone: insert("INSERT INTO milestones (project_id, name) VALUES (?, 'WEBのマイルストーン')", webId),
    category: insert("INSERT INTO categories (project_id, name) VALUES (?, 'WEBのカテゴリー')", webId),
    status: insert(
      "INSERT INTO statuses (project_id, name, color, display_order, is_closed) VALUES (?, 'WEBの状態', '#000', 99, 0)",
      webId
    ),
  };
  const issueRow = (key: string) =>
    sqlite
      .prepare('SELECT id, summary, status_id, category_id, milestone_id, assignee_id, parent_issue_id FROM issues WHERE issue_key = ?')
      .get(key) as {
      id: number;
      summary: string;
      status_id: number | null;
      category_id: number | null;
      milestone_id: number | null;
      assignee_id: number | null;
      parent_issue_id: number | null;
    };
  const issueCount = () => (sqlite.prepare('SELECT COUNT(*) AS n FROM issues').get() as { n: number }).n;
  return { app, sqlite, as, idOf, web, issueRow, issueCount };
}

describe('an issue names only what belongs to its project', () => {
  it('refuses a whole batch when one row names a parent issue of another project', async () => {
    const w = await workspace();
    const before = w.issueCount();
    const res = await w.app.request('/api/projects/TASK/issues/batch', {
      method: 'POST',
      headers: w.as('suzuki'),
      body: { issues: [{ summary: '一件目' }, { summary: '二件目', parent_issue_id: w.web.issue }] },
    });

    assert.equal(res.status, 400);
    assert.equal(res.data.error.message, '2行目: 親課題には同じプロジェクトの課題を指定してください');
    assert.equal(w.issueCount(), before);
  });

  it('refuses a status, category or milestone of another project on update, and leaves the issue as it was', async () => {
    const w = await workspace();
    const before = w.issueRow('TASK-1');
    const attempts: [Record<string, number>, string][] = [
      [{ status_id: w.web.status }, '状態にはこのプロジェクトのものを指定してください'],
      [{ category_id: w.web.category }, 'カテゴリーにはこのプロジェクトのものを指定してください'],
      [{ milestone_id: w.web.milestone }, 'マイルストーンにはこのプロジェクトのものを指定してください'],
    ];
    for (const [body, message] of attempts) {
      const res = await w.app.request('/api/issues/TASK-1', { method: 'PATCH', headers: w.as('suzuki'), body });
      assert.equal(res.status, 400);
      assert.deepEqual(res.data, { error: { code: 'ERROR', message } });
    }
    assert.deepEqual(w.issueRow('TASK-1'), before);
  });

  it('applies the same rule to a bulk change, a comment that changes the status, and a new issue', async () => {
    const w = await workspace();
    const suzuki = w.as('suzuki');
    const before = w.issueCount();

    const bulk = await w.app.request('/api/projects/TASK/issues/bulk', {
      method: 'POST',
      headers: suzuki,
      body: { issueIds: [w.issueRow('TASK-2').id], milestone_id: w.web.milestone },
    });
    assert.equal(bulk.status, 400);
    assert.equal(bulk.data.error.message, 'TASK-2: マイルストーンにはこのプロジェクトのものを指定してください');

    const comment = await w.app.request('/api/issues/TASK-3/comments', {
      method: 'POST',
      headers: suzuki,
      body: { content: '状態を変えます', status_id: w.web.status },
    });
    assert.equal(comment.status, 400);
    assert.equal(comment.data.error.message, '状態にはこのプロジェクトのものを指定してください');

    const created = await w.app.request('/api/projects/TASK/issues', {
      method: 'POST',
      headers: suzuki,
      body: { summary: '他プロジェクトの状態', status_id: w.web.status },
    });
    assert.equal(created.status, 400);
    assert.equal(created.data.error.message, '状態にはこのプロジェクトのものを指定してください');
    assert.equal(w.issueCount(), before);
  });

  it('takes as assignee only someone who can open the project, and tells nobody else about the issue', async () => {
    const w = await workspace();
    const sato = w.as('sato');
    const refused = await w.app.request('/api/issues/WEB-900', { method: 'PATCH', headers: sato, body: { assignee_id: w.idOf('suzuki') } });
    assert.equal(refused.status, 400);
    assert.equal(refused.data.error.message, '担当者にはこのプロジェクトのメンバーを指定してください');
    assert.equal(w.issueRow('WEB-900').assignee_id, null);

    const mention = await w.app.request('/api/issues/WEB-900/comments', {
      method: 'POST',
      headers: sato,
      body: { content: '@suzuki @tanaka 確認をお願いします', notify_user_ids: [w.idOf('suzuki')] },
    });
    assert.equal(mention.status, 200);
    const outsider = await w.app.request('/api/notifications', { headers: w.as('suzuki') });
    assert.deepEqual(
      outsider.data.notifications.filter((n: { issue_key: string }) => n.issue_key === 'WEB-900'),
      []
    );
    const member = await w.app.request('/api/notifications', { headers: w.as('tanaka') });
    assert.deepEqual(
      member.data.notifications.filter((n: { issue_key: string }) => n.issue_key === 'WEB-900').map((n: { reason: string }) => n.reason),
      ['mention']
    );
  });

  it('still saves an issue whose assignee left the project after being assigned', async () => {
    const w = await workspace();
    w.sqlite.prepare('UPDATE issues SET assignee_id = ? WHERE issue_key = ?').run(w.idOf('suzuki'), 'WEB-900');
    const res = await w.app.request('/api/issues/WEB-900', {
      method: 'PATCH',
      headers: w.as('sato'),
      body: { summary: '件名だけ変更', assignee_id: w.idOf('suzuki') },
    });

    assert.equal(res.status, 200);
    assert.equal(w.issueRow('WEB-900').summary, '件名だけ変更');
  });

  it('shows a related or parent issue of another project only to a reader who can open that project', async () => {
    const w = await workspace();
    const related = await w.app.request('/api/issues/TASK-1/relations', {
      method: 'POST',
      headers: w.as('sato'),
      body: { related_issue_key: 'WEB-900' },
    });
    assert.equal(related.status, 201);
    w.sqlite.prepare('UPDATE issues SET parent_issue_id = ? WHERE issue_key = ?').run(w.web.issue, 'TASK-1');

    const outsider = await w.app.request('/api/issues/TASK-1', { headers: w.as('suzuki') });
    assert.equal(outsider.status, 200);
    assert.deepEqual(outsider.data.relations, []);
    assert.equal(outsider.data.parent, null);

    const member = await w.app.request('/api/issues/TASK-1', { headers: w.as('sato') });
    assert.deepEqual(
      member.data.relations.map((r: { issue_key: string }) => r.issue_key),
      ['WEB-900']
    );
    assert.deepEqual(member.data.parent, { id: w.web.issue, issue_key: 'WEB-900', summary: 'WEBの件名' });
  });
});

describe('a downloaded attachment', () => {
  const upload = (w: Awaited<ReturnType<typeof workspace>>, filename: string, contentType: string) =>
    w.app.request('/api/projects/TASK/files/upload', {
      method: 'POST',
      headers: w.as('suzuki'),
      body: { filename, content_type: contentType, content_base64: Buffer.from('<script>alert(1)</script>').toString('base64') },
    });

  it('opens in the browser only when its type cannot run script, and is saved as a file otherwise', async () => {
    const w = await workspace();
    const expected: [string, string, string, 'inline' | 'attachment'][] = [
      ['report.html', 'text/html', 'application/octet-stream', 'attachment'],
      ['app.js', 'text/javascript', 'application/octet-stream', 'attachment'],
      ['app.css', 'text/css', 'application/octet-stream', 'attachment'],
      ['clip.xml', 'video/x+xml', 'application/octet-stream', 'attachment'],
      ['track.xml', 'audio/x+xml', 'application/octet-stream', 'attachment'],
      ['logo.svg', 'image/svg+xml', 'image/svg+xml', 'attachment'],
      ['photo.png', 'image/png', 'image/png', 'inline'],
      ['doc.pdf', 'application/pdf', 'application/pdf', 'inline'],
      ['notes.txt', 'text/plain; charset=utf-8', 'text/plain; charset=utf-8', 'inline'],
      ['quoted.txt', 'text/plain; charset="UTF-8"', 'text/plain; charset=UTF-8', 'inline'],
      ['euro.txt', 'text/plain; charset="iso-8859-15"', 'text/plain; charset=iso-8859-15', 'inline'],
      ['mixed.txt', 'text/plain; charset=utf-8,text/html', 'text/plain', 'inline'],
      ['inner.txt', 'text/plain; charset="utf-8,text/html"', 'text/plain', 'inline'],
      ['plain.txt', 'text/plain;,text/html', 'text/plain', 'inline'],
      ['quoted-name.txt', 'text/plain; name="a; charset=utf-8; b"; charset=iso-8859-1', 'text/plain; charset=iso-8859-1', 'inline'],
      ['escaped-name.txt', 'text/plain; name="a\\"; charset=utf-8; b"; charset=iso-8859-1', 'text/plain; charset=iso-8859-1', 'inline'],
      ['open-name.txt', 'text/plain; name="a; charset=utf-8', 'text/plain', 'inline'],
      ['open-charset.txt', 'text/plain; charset="iso-8859-1', 'text/plain; charset=iso-8859-1', 'inline'],
      ['shadowed.txt', 'text/plain; charset="a,b"; charset=utf-8', 'text/plain', 'inline'],
      ['escaped.txt', 'text/plain; charset="iso\\-8859-1"; charset=utf-8', 'text/plain; charset=iso-8859-1', 'inline'],
      ['control.txt', 'text/plain; charset=a\u007fb; charset=iso-8859-1', 'text/plain; charset=iso-8859-1', 'inline'],
      ['nbsp.txt', 'text/plain;\u00a0charset=utf-8; charset=iso-8859-1', 'text/plain; charset=iso-8859-1', 'inline'],
      ['tone.pcm', 'audio/L16; rate=44100; channels=2', 'audio/l16; rate=44100; channels=2', 'inline'],
      ['twice.pcm', 'audio/L16; rate=44100; rate=8000', 'audio/l16; rate=44100', 'inline'],
      ['clip.webm', 'video/webm;codecs=vp9', 'video/webm; codecs=vp9', 'inline'],
      ['clip.mp4', 'video/mp4; codecs="avc1.42E01E"', 'video/mp4; codecs=avc1.42E01E', 'inline'],
      ['list.txt', 'text/plain,text/html', 'application/octet-stream', 'attachment'],
      ['page.txt', 'text/html,text/plain', 'application/octet-stream', 'attachment'],
    ];
    for (const [filename, declaredType, servedType, disposition] of expected) {
      const up = await upload(w, filename, declaredType);
      assert.equal(up.status, 201);
      const res = await w.app.request(`/api/attachments/${up.data.attachment.id}/download`, { headers: w.as('admin') });
      assert.equal(res.status, 200);
      const policy = disposition === 'inline' ? null : "sandbox; default-src 'none'";
      assert.deepEqual(
        ['Content-Type', 'Content-Disposition', 'Content-Security-Policy', 'X-Content-Type-Options'].map((h) => res.headers.get(h)),
        [servedType, `${disposition}; filename*=UTF-8''${filename}`, policy, 'nosniff'],
        declaredType
      );
    }
  });

  it('is refused for a shared file while the project has file sharing turned off', async () => {
    const w = await workspace();
    const up = await upload(w, 'notes.txt', 'text/plain');
    w.sqlite.prepare("UPDATE projects SET files_enabled = 0 WHERE project_key = 'TASK'").run();
    const res = await w.app.request(`/api/attachments/${up.data.attachment.id}/download`, { headers: w.as('suzuki') });

    assert.equal(res.status, 403);
    assert.equal(res.data.error.code, 'FEATURE_DISABLED');
  });
});

describe('project members', () => {
  it('takes a space guest as a member and never as a project administrator', async () => {
    const w = await workspace();
    const guest = (
      w.sqlite
        .prepare(
          "INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES ('guest1', 'guest1@example.com', 'ゲスト', '', 'guest', 'active') RETURNING id"
        )
        .get() as { id: number }
    ).id;
    const role = () =>
      (w.sqlite.prepare('SELECT role FROM project_members WHERE user_id = ?').get(guest) as { role: string } | null)?.role ?? null;

    const asAdmin = await w.app.request('/api/projects/TASK/members', {
      method: 'POST',
      headers: w.as('admin'),
      body: { user_id: guest, role: 'admin' },
    });
    assert.equal(asAdmin.status, 400);
    assert.equal(asAdmin.data.error.message, 'ゲストはプロジェクト管理者にできません');
    assert.equal(role(), null);

    const asMember = await w.app.request('/api/projects/TASK/members', {
      method: 'POST',
      headers: w.as('admin'),
      body: { user_id: guest },
    });
    assert.equal(asMember.status, 201);
    assert.equal(role(), 'member');
  });
});
