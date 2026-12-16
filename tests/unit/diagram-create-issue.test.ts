import { describe, expect, test } from 'bun:test';
import { notifyUsersAndEmail } from '../../server/db.ts';
import { reindexIssue } from '../../server/jp-search.ts';
import { POST } from '../../server/diagrams/create-issue.ts';
import { runDiagramIssueEffects } from '../../server/diagrams/issue-effects.ts';
import { sha256 } from '../../server/diagrams/storage.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb } from '../helpers/memory-db.ts';
import { sessionCookieFor } from '../helpers/org.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const target = '{"kind":"element","pageId":"p_1","elementId":"e_1"}';
const defaultIssue = {
  summary: '受付画面を確認',
  description: '![参考](/api/attachments/1/download)\n\n[別の図](/diagrams/d_2?view=embed&anchor=whole&rev=1)',
  assignee_ids: [3, 2, 3],
  reviewer_ids: [2],
  ball_holder_id: 3,
  category_ids: [2, 1],
  due_date: '2027-01-18',
  due_time: '16:45',
  status_id: 2,
  notify_user_ids: [4],
};

async function fixture() {
  const { DB, sqlite } = createMemoryDb();
  const env = { DB, DIAGRAMS_ENABLED: '1' } as unknown as Env;
  const anchor = 'a_' + (await sha256(target));
  sqlite.exec(`
    INSERT INTO users(id,user_id,email,name,password_hash,role,email_notifications)
    VALUES(1,'author','a@example.test','Author','','member',0),(2,'review','b@example.test','Reviewer','','member',0),
          (3,'worker','c@example.test','Worker','','member',0),(4,'stakeholder','d@example.test','Observer','','member',0),
          (5,'guest','e@example.test','Guest','','guest',0),(6,'outsider','f@example.test','Outside','','member',0);
    INSERT INTO projects(id,project_key,name) VALUES(1,'TASK','開発'),(2,'WEB','サイト');
    INSERT INTO project_members(project_id,user_id,role) VALUES(1,1,'member'),(1,2,'member'),(1,3,'member'),(1,4,'guest'),(1,5,'admin'),(2,6,'admin');
    INSERT INTO statuses(id,project_id,name,is_closed) VALUES(1,1,'準備',0),(2,1,'検収',1),(3,2,'確認',0);
    INSERT INTO categories(id,project_id,name) VALUES(1,1,'UI'),(2,1,'API'),(3,2,'Other');
    INSERT INTO attachments(id,project_id,uploaded_by,filename) VALUES(1,1,1,'test.png');
    INSERT INTO diagram_spaces(id,kind,name,project_id) VALUES('s_1','project','開発',1);
    INSERT INTO diagram_spaces(id,kind,name,owner_id) VALUES('s_2','personal','個人',1);
    INSERT INTO diagrams(id,space_id,title,format,head) VALUES('d_1','s_1','受付','scene',1),('d_2','s_1','参照','scene',1),('d_3','s_2','個人','scene',1);
    INSERT INTO diagram_revisions(diagram_id,rev,request_id,request_hash,source_key,manifest_key,sha256,purpose)
       SELECT id,1,'req','hash','source','manifest','hash','manual' FROM diagrams;
    INSERT INTO diagram_anchors(diagram_id,id,target_json,created_rev) SELECT id,'whole','{"kind":"whole"}',1 FROM diagrams;
  `);
  sqlite.prepare('INSERT INTO diagram_anchors(diagram_id,id,target_json,created_rev) VALUES(?,?,?,1)').run('d_1', anchor, target);
  const app = createRouteApp(env, { '/api/diagrams/:id/issues': { POST } });
  const key = crypto.randomUUID();
  const body = { anchor_id: anchor, role: 'review', issue: defaultIssue };
  const post = (data: unknown = body, actor = 1, requestId: string = key, id = 'd_1') =>
    app.request('/api/diagrams/' + id + '/issues', {
      method: 'POST',
      body: data,
      headers: { ...(actor ? { Cookie: sessionCookieFor(sqlite, actor) } : {}), 'Idempotency-Key': requestId },
    });
  const count = (table: string) => sqlite.prepare('SELECT COUNT(*) AS n FROM ' + table).get()?.n;
  return { env, sqlite, key, post, body, count };
}

describe('creating an issue at a committed diagram anchor', () => {
  test('indexes only visible references from the first 80 occurrences when creating a linked issue', async () => {
    const { sqlite, post, body } = await fixture();
    sqlite.exec("UPDATE diagrams SET archived_at=CURRENT_TIMESTAMP WHERE id='d_2'; UPDATE diagram_spaces SET owner_id=2 WHERE id='s_2'");
    const description = ['[非公開](/diagrams/d_3)', '[保管済み](/diagrams/d_2)', ...Array(90).fill('[可視](/diagrams/d_1)')].join(' ');
    expect((await post({ ...body, embed: false, issue: { summary: '確認', description } })).status).toBe(201);
    const rows = sqlite.prepare('SELECT diagram_id,occurrence FROM diagram_mentions ORDER BY occurrence').all();
    expect(rows).toHaveLength(78);
    expect(rows.every((r) => r.diagram_id === 'd_1')).toBe(true);
    expect(rows.at(-1)?.occurrence).toBe(79);
  });

  test('A08: lost response and concurrent retries return the same hydrated issue and link, with one activity', async () => {
    const { post, sqlite, count, body } = await fixture();
    const results = await Promise.all([post(), post(), post()]);
    const first = results[0];
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    const retry = await post();
    expect(retry.data).toEqual(first.data);
    expect(results.map((r) => r.data.link.id)).toEqual(Array(3).fill(first.data.link.id));
    const { issue, link } = retry.data;
    expect(link).toMatchObject({ issue_id: issue.id, diagram_id: 'd_1', anchor_id: body.anchor_id, role: 'review', created_by: 1 });
    expect(issue).toMatchObject({
      assignee_id: 3,
      assignee_ids: [3, 2],
      reviewer_ids: [2],
      ball_holder_id: 3,
      category_ids: [2, 1],
      due_time: '16:45',
      status_id: 2,
      created_by: 1,
    });
    expect(issue.description).toContain('/diagrams/d_1?view=embed&anchor=' + body.anchor_id);
    const rows = sqlite
      .prepare('SELECT source_id,diagram_id,anchor_id,pinned_rev,embedded,body_hash FROM diagram_mentions ORDER BY occurrence')
      .all();
    expect(rows).toEqual([
      {
        source_id: issue.id,
        diagram_id: 'd_1',
        anchor_id: body.anchor_id,
        pinned_rev: null,
        embedded: 1,
        body_hash: await sha256(issue.description),
      },
      {
        source_id: issue.id,
        diagram_id: 'd_2',
        anchor_id: 'whole',
        pinned_rev: 1,
        embedded: 1,
        body_hash: await sha256(issue.description),
      },
    ]);
    for (const table of ['issues', 'diagram_requests', 'diagram_issue_links', 'activities', 'search_index_meta'])
      expect(count(table)).toBe(1);
    expect(sqlite.prepare('SELECT issue_id FROM attachments WHERE id=1').get()?.issue_id).toBe(issue.id);
    expect(
      sqlite.prepare('SELECT COUNT(*) AS n FROM notifications n JOIN activities a ON n.activity_id=a.id WHERE n.issue_id=a.issue_id').get()
        ?.n
    ).toBe(3);
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM diagram_effects WHERE state='done' AND attempts=1 AND payload_json IS NULL").get()?.n
    ).toBe(4);
    expect(sqlite.prepare("SELECT head FROM diagrams WHERE id='d_1'").get()?.head).toBe(1);
    expect(sqlite.prepare('SELECT target_json FROM diagram_anchors WHERE id=?').get(body.anchor_id)?.target_json).toBe(target);
    expect((await post({ ...body, role: 'bug' })).status).toBe(409);
    expect((await post({ ...body, issue: { ...defaultIssue, summary: '別件' } })).status).toBe(409);
    expect(count('issues')).toBe(1);
  });

  test('reads the receipt even when D1 loses the response to a committed batch', async () => {
    const { env, count, post, body, key, sqlite } = await fixture();
    const execute = env.DB.batch.bind(env.DB);
    let lost = false;
    env.DB.batch = (async (stmts: D1PreparedStatement[]) => {
      const rows = await execute(stmts);
      if (!lost && count('diagram_requests') === 1) {
        lost = true;
        throw new Error('Response lost after commit');
      }
      return rows;
    }) as D1Database['batch'];
    const recovered = await post();
    expect(lost).toBe(true);
    expect(recovered.status).toBe(201);
    expect((await post()).data).toEqual(recovered.data);
    expect((await post({ ...body, anchor_id: 'whole' }, 1, key, 'd_2')).status).toBe(409);
    expect(count('issues')).toBe(1);
    expect(count('activities')).toBe(1);
    expect(count('notifications')).toBe(3);
    sqlite.exec('DELETE FROM diagram_issue_links');
    expect((await post()).status).toBe(404);
    expect(count('diagram_issue_links')).toBe(0);
    expect(count('issues')).toBe(1);
  });

  test('validates the project, actor, times, custom fields and references before issuing a number', async () => {
    const { post, sqlite, body, key, count } = await fixture();
    expect((await post(body, 0)).status).toBe(401);
    expect((await post(body, 6)).status).toBe(404);
    expect((await post(body, 5)).status).toBe(403);
    expect((await post(body, 4)).status).toBe(403);
    expect((await post(body, 1, '')).status).toBe(422);
    expect((await post(body, 1, key, 'd_3')).status).toBe(422);
    expect((await post({ ...body, anchor_id: 'absent' })).status).toBe(422);
    for (const invalid of [
      { summary: '' },
      { project_id: 2 },
      { category_ids: [3] },
      { assignee_ids: [6] },
      { reviewer_ids: [6] },
      { status_id: 3 },
      { due_time: '33:22' },
    ]) {
      expect((await post({ ...body, issue: { ...defaultIssue, ...invalid } })).status).toBe(422);
    }
    sqlite.exec("INSERT INTO custom_fields(id,project_id,name,required) VALUES(1,1,'対象',1)");
    expect((await post()).status).toBe(422);
    expect(count('issues')).toBe(0);
    expect(sqlite.prepare('SELECT issue_seq FROM projects WHERE id=1').get()?.issue_seq).toBe(0);
    const created = await post({ ...body, embed: false, issue: { summary: '参照なし', custom_fields: { 1: '検収' }, user_id: 6 } });
    expect(created.status).toBe(201);
    expect(created.data.issue).toMatchObject({ created_by: 1, description: '' });
    expect(count('diagram_mentions')).toBe(0);
    expect(count('diagram_issue_links')).toBe(1);
    sqlite.exec('DELETE FROM project_members WHERE user_id=1');
    expect((await post()).status).toBe(404);
  });

  test('a rejected link or receipt rolls back the issue, categories, people, index, activity and effects', async () => {
    const { post, sqlite, count } = await fixture();
    for (const table of ['diagram_issue_links', 'diagram_requests']) {
      sqlite.exec(`CREATE TRIGGER rejected BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'write rejected'); END;`);
      expect((await post()).status).toBe(500);
      sqlite.exec('DROP TRIGGER rejected');
      for (const tracked of [
        'issues',
        'issue_categories',
        'issue_assignees',
        'issue_ball_holders',
        'diagram_issue_links',
        'diagram_mentions',
        'activities',
        'diagram_requests',
        'diagram_effects',
      ])
        expect(count(tracked)).toBe(0);
    }
    expect((await post()).data.issue.issue_key).toBe('TASK-3');
  });

  test('revocation after validation aborts the entire write', async () => {
    const { env, post, sqlite, count } = await fixture();
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (query: string) => {
      if (query.includes('INSERT INTO diagram_issue_links')) sqlite.exec("UPDATE project_members SET role='guest' WHERE user_id=1");
      return prepare(query);
    };
    expect((await post()).status).toBe(403);
    expect(count('issues')).toBe(0);
    expect(count('diagram_requests')).toBe(0);
  });

  test('the recovery tick repairs failed local effects without duplicating existing in-app notifications', async () => {
    const { env, post, sqlite, count } = await fixture();
    sqlite.exec(`CREATE TRIGGER failed_search BEFORE INSERT ON search_index_meta BEGIN SELECT RAISE(ABORT,'index unavailable'); END;
      CREATE TRIGGER failed_delivery BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT,'local failure'); END;`);
    expect((await post()).status).toBe(201);
    expect(count('search_index_meta')).toBe(0);
    expect(sqlite.prepare("SELECT state FROM diagram_effects WHERE effect='notify'").get()?.state).toBe('pending');
    sqlite.exec(`DROP TRIGGER failed_search; DROP TRIGGER failed_delivery;
      UPDATE diagram_effects SET retry_after=NULL WHERE effect IN ('search','notify');
      INSERT INTO notifications(user_id,project_id,issue_id,activity_id,reason,sender_id)
      SELECT 2,project_id,issue_id,id,'assign',created_by FROM activities;`);
    await Promise.all([runDiagramIssueEffects(env), runDiagramIssueEffects(env)]);
    expect(count('search_index_meta')).toBe(1);
    expect(count('notifications')).toBe(3);
    expect(sqlite.prepare("SELECT attempts FROM diagram_effects WHERE effect='notify'").get()?.attempts).toBe(2);
    expect(sqlite.prepare("SELECT attempts FROM diagram_effects WHERE effect='search'").get()?.attempts).toBe(2);
  });

  test('a delayed index writer cannot restore a superseded issue or a comment that became internal', async () => {
    const { env, post, sqlite } = await fixture();
    const {
      data: { issue },
    } = await post();
    sqlite.prepare("INSERT INTO issue_comments(issue_id,content) VALUES(?,'beforechange')").run(issue.id);
    const batch = env.DB.batch.bind(env.DB);
    let concurrent = false;
    env.DB.batch = (async (stmts: D1PreparedStatement[]) => {
      const result = await batch(stmts);
      if (!concurrent) {
        concurrent = true;
        sqlite.prepare('UPDATE issue_comments SET is_internal=1 WHERE issue_id=?').run(issue.id);
        await reindexIssue(env.DB, issue.id);
      }
      return result;
    }) as D1Database['batch'];
    await reindexIssue(env.DB, issue.id);
    expect(concurrent).toBe(true);
    expect(sqlite.prepare("SELECT 1 FROM search_index_fts WHERE search_index_fts MATCH 'beforechange'").get()).toBeUndefined();
    expect(sqlite.prepare('SELECT snippet_source FROM search_index_meta WHERE entity_id=?').get(issue.id)?.snippet_source).not.toContain(
      'beforechange'
    );
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM search_index_fts').get()?.n).toBe(1);
  });

  test('rechecks recipients and delivery settings after the delivery claim', async () => {
    const { env, sqlite } = await fixture();
    sqlite.exec('UPDATE users SET email_notifications=1');
    let claimed = false;
    const outcomes = await notifyUsersAndEmail(env, null, {
      origin: 'https://example.test',
      projectId: 1,
      userIds: [2, 3, 4],
      reason: 'create',
      sender: null,
      issueKey: 'TASK-1',
      summary: 'test',
      beforeDelivery: async () => {
        claimed = true;
        sqlite.exec('DELETE FROM project_members WHERE user_id=2; UPDATE users SET email_notifications=0 WHERE id=4');
      },
    });
    expect(claimed).toBe(true);
    expect(outcomes.map((item) => item.userId)).toEqual([3]);
  });

  test('only a still active HTTPS subscription receives the diagram event', async () => {
    const { post, sqlite } = await fixture();
    sqlite.exec(`INSERT INTO project_webhooks(project_id,name,url) VALUES
       (1,'enabled','https://hook.example.test/yes'),(1,'disabled','https://hook.example.test/no'),(1,'http','http://hook.example.test/no');
       CREATE TRIGGER after_claim AFTER UPDATE OF state ON diagram_effects
       WHEN new.effect='webhook' AND new.state='uncertain' BEGIN UPDATE project_webhooks SET active=0 WHERE name='disabled'; END;`);
    const original = globalThis.fetch;
    const deliveries: string[] = [];
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
      deliveries.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return new Response(null, { status: 204 });
    }, original);
    try {
      expect((await post()).status).toBe(201);
      expect(deliveries).toEqual(['https://hook.example.test/yes']);
      expect(sqlite.prepare("SELECT active FROM project_webhooks WHERE name='disabled'").get()?.active).toBe(0);
    } finally {
      globalThis.fetch = original;
    }
  });

  test('one recovery tick handles multiple issues after diagrams are disabled and uses each current description', async () => {
    const { env, post, sqlite, body } = await fixture();
    sqlite.exec(`CREATE TRIGGER fail_claim BEFORE UPDATE OF issue_id ON attachments BEGIN SELECT RAISE(ABORT,'try later'); END;`);
    const first = await post();
    expect(first.status).toBe(201);
    expect((await post(body, 1, crypto.randomUUID())).status).toBe(201);
    sqlite.exec(`DROP TRIGGER fail_claim; UPDATE issues SET description='changed';
      UPDATE diagram_effects SET retry_after=NULL WHERE state='pending';`);
    expect(sqlite.prepare("SELECT count(*) AS n FROM diagram_effects WHERE state='pending'").get()?.n).toBe(2);
    env.DIAGRAMS_ENABLED = '0';
    await runDiagramIssueEffects(env);
    expect(sqlite.prepare("SELECT count(*) AS n FROM diagram_effects WHERE state='done'").get()?.n).toBe(8);
    expect(sqlite.prepare('SELECT issue_id FROM attachments WHERE id=1').get()?.issue_id).toBeNull();
  });

  test('an uncertain external handoff is not sent again on recovery or replay', async () => {
    const { env, post, sqlite, count } = await fixture();
    sqlite.exec("INSERT INTO project_webhooks(project_id,name,url) VALUES(1,'Fixture','https://hook.example.test/fixture')");
    const original = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts++;
      throw new Error('Response lost');
    }) as unknown as typeof fetch;
    try {
      expect((await post()).status).toBe(201);
      expect(sqlite.prepare("SELECT state FROM diagram_effects WHERE effect='webhook'").get()?.state).toBe('uncertain');
      await runDiagramIssueEffects(env);
      expect((await post()).status).toBe(201);
      expect(attempts).toBe(1);
      expect(count('webhook_deliveries')).toBe(1);
    } finally {
      globalThis.fetch = original;
    }
  });
});
