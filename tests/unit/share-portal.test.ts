import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { seedDemoDataIfEmpty } from '../../db/seed.ts';
import * as dashboardRoute from '../../routes/api/dashboard/index.ts';
import * as commentItemRoute from '../../routes/api/issues/[key]/comments/[id].ts';
import * as commentsRoute from '../../routes/api/issues/[key]/comments/index.ts';
import * as issueRoute from '../../routes/api/issues/[key]/index.ts';
import * as issueShareRoute from '../../routes/api/issues/[key]/share.ts';
import * as exportJsonRoute from '../../routes/api/projects/[key]/export/json.ts';
import * as projectHomeRoute from '../../routes/api/projects/[key]/home.ts';
import * as projectIssuesRoute from '../../routes/api/projects/[key]/issues/index.ts';
import * as wikiItemRoute from '../../routes/api/projects/[key]/wikis/[...wiki].ts';
import * as wikisRoute from '../../routes/api/projects/[key]/wikis/index.ts';
import * as searchIssuesRoute from '../../routes/api/search/issues.ts';
import * as searchRoute from '../../routes/api/search.ts';
import * as publicShareApproveRoute from '../../routes/api/share/[token]/approve.ts';
import * as publicShareCommentsRoute from '../../routes/api/share/[token]/comments.ts';
import * as publicShareRoute from '../../routes/api/share/[token]/index.ts';
import * as starsRoute from '../../routes/api/stars.ts';
import { createSession, sha256Hex } from '../../server/auth.ts';
import type { Env } from '../../server/types.ts';
import { requestUrl } from '../helpers/fetch.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

interface SentMail {
  to: string;
  subject: string;
  text: string;
}

async function setupWorkspace() {
  const { DB, sqlite } = createMemoryDb();
  await seedDemoDataIfEmpty({ DB });

  const sentMails: SentMail[] = [];
  const fakeEmailBinding = {
    async send(msg: { to?: string; subject?: string; text?: string }) {
      sentMails.push({ to: msg.to || '', subject: msg.subject || '', text: msg.text || '' });
    },
  };

  // Add a space-level guest and a project-level guest to TASK so both guest variants are exercised.
  const taskId = (sqlite.prepare("SELECT id FROM projects WHERE project_key = 'TASK'").get() as { id: number }).id;
  const insertUser = (handle: string, email: string, name: string, role: string) =>
    (
      sqlite
        .prepare("INSERT INTO users (user_id, email, name, password_hash, role, status) VALUES (?, ?, ?, '', ?, 'active') RETURNING id")
        .get(handle, email, name, role) as { id: number }
    ).id;

  const spaceGuestId = insertUser('client_guest', 'client-guest@example.com', '社外ゲスト', 'guest');
  const projGuestId = insertUser('proj_guest', 'proj-guest@example.com', '案件ゲスト', 'member');
  sqlite.prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'member')").run(taskId, spaceGuestId);
  sqlite.prepare("INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, 'guest')").run(taskId, projGuestId);

  const app = createRouteApp(
    {
      DB,
      SEND_EMAIL: fakeEmailBinding,
      APP_URL: 'http://localhost:8787',
    } as unknown as Env,
    {
      '/api/dashboard': dashboardRoute,
      '/api/issues/:key': issueRoute,
      '/api/issues/:key/comments': commentsRoute,
      '/api/issues/:key/comments/:id': commentItemRoute,
      '/api/issues/:key/share': issueShareRoute,
      '/api/projects/:key/export/json': exportJsonRoute,
      '/api/projects/:key/home': projectHomeRoute,
      '/api/projects/:key/issues': projectIssuesRoute,
      '/api/projects/:key/wikis': wikisRoute,
      '/api/projects/:key/wikis/:wiki{.+}': wikiItemRoute,
      '/api/search': searchRoute,
      '/api/search/issues': searchIssuesRoute,
      '/api/share/:token': publicShareRoute,
      '/api/share/:token/comments': publicShareCommentsRoute,
      '/api/share/:token/approve': publicShareApproveRoute,
      '/api/stars': starsRoute,
    }
  );

  const idOf = (handle: string) => (sqlite.prepare('SELECT id FROM users WHERE user_id = ?').get(handle) as { id: number }).id;
  const as = (handle: string) => ({ 'X-API-Key': issueApiKey(sqlite, idOf(handle)) });

  return { DB, sqlite, app, sentMails, taskId, idOf, as, spaceGuestId, projGuestId };
}

describe('internal notes vs public comments', () => {
  it('hides internal comments from space guests and project guests across issue detail, search, lists, home, dashboard, export, and stars', async () => {
    const w = await setupWorkspace();
    const sato = w.as('sato');
    const spaceGuest = w.as('client_guest');
    const projGuest = w.as('proj_guest');

    const pubRes = await w.app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers: sato,
      body: { content: '公開用の進捗連絡です', is_internal: false },
    });
    assert.equal(pubRes.status, 200);

    const internalRes = await w.app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers: sato,
      body: { content: '社内限定メモ: 見積原価 SECRET_MARGIN_999', is_internal: true },
    });
    assert.equal(internalRes.status, 200);
    const internalCommentId = internalRes.data.commentId as number;

    // Member sees both public and internal comments.
    const memberIssue = await w.app.request('/api/issues/TASK-1', { headers: sato });
    assert.equal(memberIssue.status, 200);
    assert.ok(
      memberIssue.data.comments.some((c: { id: number; is_internal: number }) => c.id === internalCommentId && c.is_internal === 1)
    );

    // Both guest variants never see the internal comment on issue detail, search, home, dashboard, export, or stars.
    for (const guestHeaders of [spaceGuest, projGuest]) {
      const guestIssue = await w.app.request('/api/issues/TASK-1', { headers: guestHeaders });
      assert.equal(guestIssue.status, 200);
      assert.ok(guestIssue.data.comments.every((c: { is_internal: number }) => c.is_internal === 0));
      assert.ok(guestIssue.data.comments.some((c: { content: string }) => c.content.includes('公開用の進捗連絡')));
      assert.ok(!guestIssue.data.comments.some((c: { content: string }) => c.content.includes('SECRET_MARGIN_999')));

      const searchRes = await w.app.request('/api/search/issues?keyword=SECRET_MARGIN_999', { headers: guestHeaders });
      assert.equal(searchRes.status, 200);
      assert.equal(searchRes.data.issues.length, 0);

      const homeRes = await w.app.request('/api/projects/TASK/home', { headers: guestHeaders });
      assert.equal(homeRes.status, 200);
      assert.ok(!JSON.stringify(homeRes.data.activities).includes('SECRET_MARGIN_999'));

      const dashRes = await w.app.request('/api/dashboard', { headers: guestHeaders });
      assert.equal(dashRes.status, 200);
      assert.ok(!JSON.stringify(dashRes.data.activities).includes('SECRET_MARGIN_999'));

      const exportRes = await w.app.request('/api/projects/TASK/export/json', { headers: guestHeaders });
      assert.equal(exportRes.status, 200);
      assert.ok(!JSON.stringify(exportRes.data).includes('SECRET_MARGIN_999'));

      const starRes = await w.app.request('/api/stars', {
        method: 'POST',
        headers: guestHeaders,
        body: { target_type: 'comment', target_id: internalCommentId },
      });
      assert.equal(starRes.status, 404);

      const editInternal = await w.app.request(`/api/issues/TASK-1/comments/${internalCommentId}`, {
        method: 'PATCH',
        headers: guestHeaders,
        body: { content: 'tampered' },
      });
      assert.equal(editInternal.status, 404);
    }

    // Comment counts on project issue list also exclude internal comments for guests.
    const memberList = await w.app.request('/api/projects/TASK/issues', { headers: sato });
    const guestList = await w.app.request('/api/projects/TASK/issues', { headers: spaceGuest });
    const memberTask1 = memberList.data.issues.find((i: { issue_key: string }) => i.issue_key === 'TASK-1');
    const guestTask1 = guestList.data.issues.find((i: { issue_key: string }) => i.issue_key === 'TASK-1');
    assert.equal(memberTask1.comment_count - guestTask1.comment_count, 1);
  });

  it('rejects guest attempts to post internal notes with 403 and suppresses guest notifications, emails, and webhooks for internal notes', async () => {
    const w = await setupWorkspace();
    const sato = w.as('sato');
    const spaceGuest = w.as('client_guest');
    const projGuest = w.as('proj_guest');

    // Guest cannot create internal comments via comments endpoint or direct PATCH.
    for (const guestHeaders of [spaceGuest, projGuest]) {
      const cmAttempt = await w.app.request('/api/issues/TASK-1/comments', {
        method: 'POST',
        headers: guestHeaders,
        body: { content: 'ゲストによる社内メモ試行', is_internal: true },
      });
      assert.equal(cmAttempt.status, 403);
      assert.equal(cmAttempt.data.error.code, 'FORBIDDEN');

      const patchAttempt = await w.app.request('/api/issues/TASK-1', {
        method: 'PATCH',
        headers: guestHeaders,
        body: { comment: '直接PATCHでの社内メモ試行', is_internal: true },
      });
      assert.equal(patchAttempt.status, 403);
      assert.equal(patchAttempt.data.error.code, 'FORBIDDEN');
    }

    // Configure an active webhook and make guests watch TASK-1.
    const issueId = (w.sqlite.prepare("SELECT id FROM issues WHERE issue_key = 'TASK-1'").get() as { id: number }).id;
    w.sqlite.prepare('INSERT OR IGNORE INTO issue_watchers (issue_id, user_id) VALUES (?, ?)').run(issueId, w.spaceGuestId);
    w.sqlite.prepare('INSERT OR IGNORE INTO issue_watchers (issue_id, user_id) VALUES (?, ?)').run(issueId, w.projGuestId);
    w.sqlite
      .prepare(
        "INSERT INTO project_webhooks (project_id, name, url, payload_format, active) VALUES (?, 'ext', 'https://example.invalid/hook', 'json', 1)"
      )
      .run(w.taskId);

    const webhookCalls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      webhookCalls.push(requestUrl(input));
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    try {
      w.sentMails.length = 0;
      const tanakaId = w.idOf('tanaka');
      const res = await w.app.request('/api/issues/TASK-1/comments', {
        method: 'POST',
        headers: sato,
        body: {
          content: '@client_guest @proj_guest @tanaka 社内限定の協議内容',
          is_internal: true,
          notify_user_ids: [w.spaceGuestId, w.projGuestId, tanakaId],
        },
      });
      assert.equal(res.status, 200);
      const commentId = res.data.commentId as number;

      // Neither space guest nor project guest gets an in-app notification or email.
      const notifiedUsers = w.sqlite
        .prepare('SELECT user_id FROM notifications WHERE comment_id = ?')
        .all(commentId)
        .map((r) => (r as { user_id: number }).user_id);
      assert.ok(notifiedUsers.includes(tanakaId));
      assert.ok(!notifiedUsers.includes(w.spaceGuestId));
      assert.ok(!notifiedUsers.includes(w.projGuestId));

      assert.ok(!w.sentMails.some((m) => m.to === 'client-guest@example.com' || m.to === 'proj-guest@example.com'));
      assert.equal(webhookCalls.length, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('login-less client share portal', () => {
  it('supports share link creation, masked metadata reads, setting toggles, regeneration, revocation, and blocks guests', async () => {
    const w = await setupWorkspace();
    const sato = w.as('sato');
    const spaceGuest = w.as('client_guest');
    const suzuki = w.as('suzuki');

    // Guest is forbidden from managing share links.
    for (const method of ['GET', 'POST', 'DELETE']) {
      const denied = await w.app.request('/api/issues/TASK-1/share', { method, headers: spaceGuest });
      assert.equal(denied.status, 403);
      assert.equal(denied.data.error.code, 'FORBIDDEN');
    }

    // Outsider cannot manage share link on a project they do not belong to.
    const webId = (w.sqlite.prepare("SELECT id FROM projects WHERE project_key = 'WEB'").get() as { id: number }).id;
    w.sqlite
      .prepare("INSERT INTO issues (project_id, key_id, issue_key, summary, created_by) VALUES (?, 801, 'WEB-801', '非公開案件', ?)")
      .run(webId, w.idOf('admin'));
    const outsider = await w.app.request('/api/issues/WEB-801/share', { method: 'GET', headers: suzuki });
    assert.equal(outsider.status, 404);

    // Initially no share link exists.
    const emptyGet = await w.app.request('/api/issues/TASK-1/share', { headers: sato });
    assert.equal(emptyGet.status, 200);
    assert.equal(emptyGet.data.share, null);

    // Create share link: returns raw token once and stores only SHA-256 hash.
    const created = await w.app.request('/api/issues/TASK-1/share', {
      method: 'POST',
      headers: sato,
      body: { enabled: true, allow_comments: true, allow_approval: true },
    });
    assert.equal(created.status, 201);
    assert.equal(typeof created.data.token, 'string');
    assert.equal(created.data.share_path, `#/share/${created.data.token}`);
    assert.equal(created.data.share.active, true);
    assert.equal(created.data.share.approval_status, 'pending');

    const storedRow = w.sqlite.prepare('SELECT token_hash FROM issue_share_links WHERE id = ?').get(created.data.share.id) as {
      token_hash: string;
    };
    assert.equal(storedRow.token_hash, await sha256Hex(created.data.token));
    assert.notEqual(storedRow.token_hash, created.data.token);

    // Subsequent GET never exposes raw token or token_hash.
    const meta = await w.app.request('/api/issues/TASK-1/share', { headers: sato });
    assert.equal(meta.status, 200);
    assert.equal(meta.data.token, undefined);
    assert.equal(meta.data.share.token, undefined);
    assert.equal(meta.data.share.token_hash, undefined);
    assert.equal(meta.data.share.active, true);

    // Disable without rotating token: public GET fails, re-enabling restores access with same token.
    const disabled = await w.app.request('/api/issues/TASK-1/share', {
      method: 'POST',
      headers: sato,
      body: { enabled: false },
    });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.data.token, undefined);
    assert.equal(disabled.data.share.active, false);

    const blockedPublic = await w.app.request(`/api/share/${created.data.token}`);
    assert.equal(blockedPublic.status, 404);

    const reenabled = await w.app.request('/api/issues/TASK-1/share', {
      method: 'POST',
      headers: sato,
      body: { enabled: true },
    });
    assert.equal(reenabled.status, 200);
    assert.equal((await w.app.request(`/api/share/${created.data.token}`)).status, 200);

    // Regenerate token: old token stops working, new token works.
    const regenerated = await w.app.request('/api/issues/TASK-1/share', {
      method: 'POST',
      headers: sato,
      body: { regenerate: true },
    });
    assert.equal(regenerated.status, 200);
    assert.ok(regenerated.data.token && regenerated.data.token !== created.data.token);
    assert.equal((await w.app.request(`/api/share/${created.data.token}`)).status, 404);
    assert.equal((await w.app.request(`/api/share/${regenerated.data.token}`)).status, 200);

    // Revoke link: token stops working and GET returns null.
    const revoked = await w.app.request('/api/issues/TASK-1/share', { method: 'DELETE', headers: sato });
    assert.equal(revoked.status, 200);
    assert.equal((await w.app.request(`/api/share/${regenerated.data.token}`)).status, 404);
    assert.equal((await w.app.request('/api/issues/TASK-1/share', { headers: sato })).data.share, null);
  });

  it('serves sanitized issue details and public comments only, and works even under forced MFA', async () => {
    const w = await setupWorkspace();
    const sato = w.as('sato');

    await w.app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers: sato,
      body: { content: 'お客様へ共有するデザイン案です', is_internal: false },
    });
    await w.app.request('/api/issues/TASK-1/comments', {
      method: 'POST',
      headers: sato,
      body: { content: '極秘社内メモ: INTERNAL_ONLY_42', is_internal: true },
    });

    const created = await w.app.request('/api/issues/TASK-1/share', {
      method: 'POST',
      headers: sato,
      body: { allow_comments: true, allow_approval: true },
    });
    const token = created.data.token as string;

    // Turn on forced MFA and send a password session cookie for a user without MFA enrolled.
    w.sqlite.prepare('UPDATE org_settings SET require_mfa = 1 WHERE id = 1').run();
    const session = await createSession(w.DB, w.idOf('sato'), 'password');

    const pub = await w.app.request(`/api/share/${token}`, {
      headers: { Cookie: `tasklog_session=${session.token}` },
    });
    assert.equal(pub.status, 200);
    assert.equal(pub.data.issue.issue_key, 'TASK-1');
    assert.ok(pub.data.issue.summary);
    assert.ok(pub.data.issue.status_name);
    assert.equal(pub.data.share.approval_status, 'pending');

    const serialized = JSON.stringify(pub.data);
    assert.ok(serialized.includes('お客様へ共有するデザイン案です'));
    assert.ok(!serialized.includes('INTERNAL_ONLY_42'));
    assert.ok(!serialized.includes('@example.com'));
    assert.ok(!serialized.includes('project_key'));
    assert.ok(!serialized.includes('token_hash'));
  });

  it('handles public client comments, approval and changes_requested flows, stakeholder notifications, and disabled flags', async () => {
    const w = await setupWorkspace();
    const sato = w.as('sato');
    const adminId = w.idOf('admin');
    const tanakaId = w.idOf('tanaka');

    // Ensure TASK-1 has distinct creator (admin) and assignee (tanaka) to verify notifications reach both.
    w.sqlite.prepare("UPDATE issues SET created_by = ?, assignee_id = ? WHERE issue_key = 'TASK-1'").run(adminId, tanakaId);

    const created = await w.app.request('/api/issues/TASK-1/share', {
      method: 'POST',
      headers: sato,
      body: { allow_comments: true, allow_approval: true },
    });
    const token = created.data.token as string;

    // Input validation for public comments.
    const emptyAuthor = await w.app.request(`/api/share/${token}/comments`, {
      method: 'POST',
      body: { author_name: '   ', content: '本文あり' },
    });
    assert.equal(emptyAuthor.status, 400);

    for (const badAuthor of [false, 0, {}, ['クライアント']]) {
      const badCm = await w.app.request(`/api/share/${token}/comments`, {
        method: 'POST',
        body: { author_name: badAuthor, content: '本文あり' },
      });
      assert.equal(badCm.status, 400);
      assert.equal(badCm.data.error.code, 'INVALID_INPUT');

      const badApprove = await w.app.request(`/api/share/${token}/approve`, {
        method: 'POST',
        body: { status: 'approved', author_name: badAuthor },
      });
      assert.equal(badApprove.status, 400);
      assert.equal(badApprove.data.error.code, 'INVALID_INPUT');
    }

    const longAuthor = await w.app.request(`/api/share/${token}/comments`, {
      method: 'POST',
      body: { author_name: 'a'.repeat(81), content: '本文あり' },
    });
    assert.equal(longAuthor.status, 400);

    const longContent = await w.app.request(`/api/share/${token}/comments`, {
      method: 'POST',
      body: { author_name: 'クライアント担当', content: 'x'.repeat(10001) },
    });
    assert.equal(longContent.status, 400);

    // Valid client comment posts as public comment and notifies assignee and creator.
    const cmRes = await w.app.request(`/api/share/${token}/comments`, {
      method: 'POST',
      body: { author_name: '株式会社ABC 鈴木', content: '確認しました。細部を確認中です。' },
    });
    assert.equal(cmRes.status, 201);
    assert.equal(cmRes.data.comment.author_name, '株式会社ABC 鈴木');
    assert.equal(cmRes.data.comment.is_client, true);

    const cmNotified = w.sqlite
      .prepare('SELECT user_id FROM notifications WHERE comment_id = ?')
      .all(cmRes.data.comment.id)
      .map((r) => (r as { user_id: number }).user_id);
    assert.ok(cmNotified.includes(adminId));
    assert.ok(cmNotified.includes(tanakaId));

    // Client submits changes_requested with note.
    const changesRes = await w.app.request(`/api/share/${token}/approve`, {
      method: 'POST',
      body: { status: 'changes_requested', author_name: '株式会社ABC 鈴木', note: '見出しの文言を修正してください' },
    });
    assert.equal(changesRes.status, 200);
    assert.equal(changesRes.data.share.approval_status, 'changes_requested');
    assert.equal(changesRes.data.share.approved_by_name, '株式会社ABC 鈴木');
    assert.equal(changesRes.data.share.approval_note, '見出しの文言を修正してください');
    assert.ok(changesRes.data.comment.content.includes('修正依頼'));

    // Client later approves.
    const approveRes = await w.app.request(`/api/share/${token}/approve`, {
      method: 'POST',
      body: { status: 'approved', author_name: '株式会社ABC 鈴木', note: '問題ありません。公開お願いします。' },
    });
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.data.share.approval_status, 'approved');
    assert.ok(approveRes.data.comment.content.includes('クライアント承認'));

    const appNotified = w.sqlite
      .prepare('SELECT user_id FROM notifications WHERE comment_id = ?')
      .all(approveRes.data.comment.id)
      .map((r) => (r as { user_id: number }).user_id);
    assert.ok(appNotified.includes(adminId));
    assert.ok(appNotified.includes(tanakaId));

    // Invalid status returns 400.
    const badStatus = await w.app.request(`/api/share/${token}/approve`, {
      method: 'POST',
      body: { status: 'pending', author_name: '株式会社ABC 鈴木' },
    });
    assert.equal(badStatus.status, 400);

    // Disable comments and approval -> both return 403.
    await w.app.request('/api/issues/TASK-1/share', {
      method: 'POST',
      headers: sato,
      body: { allow_comments: false, allow_approval: false },
    });

    const cmDisabled = await w.app.request(`/api/share/${token}/comments`, {
      method: 'POST',
      body: { author_name: 'クライアント', content: '投稿できるか確認' },
    });
    assert.equal(cmDisabled.status, 403);
    assert.equal(cmDisabled.data.error.code, 'COMMENTS_DISABLED');

    const apprDisabled = await w.app.request(`/api/share/${token}/approve`, {
      method: 'POST',
      body: { status: 'approved', author_name: 'クライアント' },
    });
    assert.equal(apprDisabled.status, 403);
    assert.equal(apprDisabled.data.error.code, 'APPROVAL_DISABLED');
  });
});

describe('wiki internal-only flag isolation', () => {
  it('hides internal wikis from guests in list, detail, search, and export, and blocks guests from creating them', async () => {
    const w = await setupWorkspace();
    const sato = w.as('sato');
    const spaceGuest = w.as('client_guest');
    const projGuest = w.as('proj_guest');

    // Guest cannot create internal wiki.
    const guestInternalCreate = await w.app.request('/api/projects/TASK/wikis', {
      method: 'POST',
      headers: spaceGuest,
      body: { name: 'ゲスト社内ページ', content: 'NG', is_internal: true },
    });
    assert.equal(guestInternalCreate.status, 403);

    // Member creates a public wiki and an internal wiki.
    const pubWiki = await w.app.request('/api/projects/TASK/wikis', {
      method: 'POST',
      headers: sato,
      body: { name: 'クライアント公開手順', content: '公開手順の本文', tags: ['公開タグ'], is_internal: false },
    });
    assert.equal(pubWiki.status, 201);
    assert.equal(pubWiki.data.wiki.is_internal, 0);

    const internalWiki = await w.app.request('/api/projects/TASK/wikis', {
      method: 'POST',
      headers: sato,
      body: { name: '社内運用マニュアル', content: '極秘トークン INTERNAL_WIKI_KEY_88', tags: ['社内極秘タグ'], is_internal: true },
    });
    assert.equal(internalWiki.status, 201);
    assert.equal(internalWiki.data.wiki.is_internal, 1);
    const internalWikiId = internalWiki.data.wiki.id as number;

    // Member sees both wikis.
    const memberList = await w.app.request('/api/projects/TASK/wikis', { headers: sato });
    assert.equal(memberList.status, 200);
    assert.ok(memberList.data.wikis.some((wk: { id: number }) => wk.id === internalWikiId));

    // Guests cannot see internal wiki in list, by name, by id, in search, or in export.
    for (const guestHeaders of [spaceGuest, projGuest]) {
      const guestList = await w.app.request('/api/projects/TASK/wikis', { headers: guestHeaders });
      assert.equal(guestList.status, 200);
      assert.ok(guestList.data.wikis.some((wk: { name: string }) => wk.name === 'クライアント公開手順'));
      assert.ok(!guestList.data.wikis.some((wk: { id: number }) => wk.id === internalWikiId));
      assert.ok(!guestList.data.tags.some((t: { name: string }) => t.name === '社内極秘タグ'));

      const byName = await w.app.request(`/api/projects/TASK/wikis/${encodeURIComponent('社内運用マニュアル')}`, {
        headers: guestHeaders,
      });
      assert.equal(byName.status, 404);

      const byId = await w.app.request(`/api/projects/TASK/wikis/${internalWikiId}`, { headers: guestHeaders });
      assert.equal(byId.status, 404);

      const searchRes = await w.app.request('/api/search?q=INTERNAL_WIKI_KEY_88', { headers: guestHeaders });
      assert.equal(searchRes.status, 200);
      assert.equal(searchRes.data.wikis.length, 0);

      const exportRes = await w.app.request('/api/projects/TASK/export/json', { headers: guestHeaders });
      assert.equal(exportRes.status, 200);
      assert.ok(!JSON.stringify(exportRes.data.wikis).includes('INTERNAL_WIKI_KEY_88'));
    }

    // Member can toggle internal wiki back to public; guest can then view it.
    const madePublic = await w.app.request(`/api/projects/TASK/wikis/${internalWikiId}`, {
      method: 'PATCH',
      headers: sato,
      body: { is_internal: false },
    });
    assert.equal(madePublic.status, 200);
    assert.equal(madePublic.data.wiki.is_internal, 0);

    const nowVisible = await w.app.request(`/api/projects/TASK/wikis/${internalWikiId}`, { headers: spaceGuest });
    assert.equal(nowVisible.status, 200);
  });
});

describe('what a guest sees of the time a page or note was internal', () => {
  type Activity = {
    id: number;
    project_key: string;
    wiki_id: number | null;
    content: { version?: number; name?: string; comment?: string; is_internal?: number };
  };

  async function setupInternalHistory() {
    const w = await setupWorkspace();
    const member = w.as('sato');
    const staff = [member, w.as('admin')];
    const guests = [w.as('client_guest'), w.as('proj_guest')];
    const send = async (path: string, method: string, body?: Record<string, unknown>) => {
      const res = await w.app.request(path, { method, headers: member, body });
      assert.ok(res.status < 300, `${method} ${path}`);
      return res.data;
    };
    const get = async (path: string, headers: Record<string, string>) => {
      const res = await w.app.request(path, { headers });
      assert.equal(res.status, 200, path);
      return res.data;
    };
    const create = async (name: string, isInternal: boolean) =>
      (await send('/api/projects/TASK/wikis', 'POST', { name, content: '一版', is_internal: isInternal })).wiki.id as number;
    const save = (id: number, body: Record<string, unknown>) => send(`/api/projects/TASK/wikis/${id}`, 'PATCH', body);
    const published = await create('INTERNAL_ERA_NAME', true);
    await save(published, { content: '社内の二版' });
    await save(published, { name: '公開後の名前', content: '公開版', is_internal: false });
    const alwaysPublic = await create('ずっと公開', false);
    await save(alwaysPublic, { content: '二版' });
    await save(alwaysPublic, { content: '三版' });
    const unreadable = `{"changes":${'['.repeat(1500)}${']'.repeat(1500)}}`;
    w.sqlite
      .prepare('INSERT INTO activities (project_id, type, wiki_id, content_json) VALUES (?, 6, ?, ?)')
      .run(w.taskId, alwaysPublic, unreadable);
    assert.equal((w.sqlite.prepare('SELECT json_valid(?) AS v').get(unreadable) as { v: number }).v, 0);
    return { member, staff, guests, send, get, create, save, published, alwaysPublic };
  }

  it('shows a guest only the versions saved while the page was public', async () => {
    const { staff, guests, get, create, save, published, alwaysPublic } = await setupInternalHistory();
    const reopened = await create('公開から社内', false);
    await save(reopened, { is_internal: true });
    await save(reopened, { is_internal: false });
    const toggled = await create('公開に切り替えのみ', true);
    await save(toggled, { is_internal: false });
    const versions = async (id: number, headers: Record<string, string>) =>
      (await get(`/api/projects/TASK/wikis/${id}`, headers)).revisions.map((r: { version: number }) => r.version);
    for (const headers of staff) assert.deepEqual(await versions(published, headers), [3, 2, 1]);
    for (const guest of guests) {
      assert.deepEqual(await versions(published, guest), [3]);
      assert.deepEqual(await versions(reopened, guest), [3, 1]);
      assert.deepEqual(await versions(toggled, guest), [2]);
      assert.deepEqual(await versions(alwaysPublic, guest), [3, 2, 1]);
    }
  });

  it("keeps out of a guest's feeds every activity recorded as internal, and nothing else", async () => {
    const { member, staff, guests, send, get, create, save, published } = await setupInternalHistory();
    const internalNow = await create('今は社内', false);
    await save(internalNow, { is_internal: true });
    await send(`/api/projects/TASK/wikis/${await create('DELETED_INTERNAL_PAGE', true)}`, 'DELETE');
    const comment = async (content: string, isInternal: boolean) =>
      (await send('/api/issues/TASK-1/comments', 'POST', { content, is_internal: isInternal })).commentId as number;
    await comment('公開の連絡', false);
    await comment('社内のメモ', true);
    await send(`/api/issues/TASK-1/comments/${await comment('DELETED_INTERNAL_NOTE', true)}`, 'DELETE');
    const feeds = async (headers: Record<string, string>) =>
      [await get('/api/projects/TASK/home', headers), await get('/api/dashboard', headers)].map((data) =>
        (data.activities as Activity[]).filter((a) => a.project_key === 'TASK').sort((a, b) => a.id - b.id)
      );
    const versions = (list: Activity[], id: number) => list.filter((a) => a.wiki_id === id).map((a) => a.content.version ?? 1);
    for (const headers of staff) {
      for (const list of await feeds(headers)) {
        assert.deepEqual(versions(list, published), [1, 2, 3]);
        assert.deepEqual(versions(list, internalNow), [1, 2]);
      }
    }
    const memberFeeds = await feeds(member);
    const deleted = memberFeeds[0]
      .filter((a) => [a.content.comment, a.content.name].some((t) => t?.startsWith('DELETED_INTERNAL_')))
      .map((a) => a.id);
    assert.equal(deleted.length, 2);
    for (const guest of guests) {
      const guestFeeds = await feeds(guest);
      assert.deepEqual(
        guestFeeds,
        memberFeeds.map((list) => list.filter((a) => !a.content.is_internal && a.wiki_id !== internalNow))
      );
      for (const list of guestFeeds) assert.ok(!list.some((a) => deleted.includes(a.id)));
    }
  });
});
