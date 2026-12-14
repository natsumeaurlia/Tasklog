import { describe, expect, test } from 'bun:test';
import * as anchors from '../../routes/api/diagrams/[id]/anchors.ts';
import * as issues from '../../routes/api/diagrams/[id]/issues.ts';
import { commitRoomCheckpoint } from '../../server/diagrams/revisions.ts';
import type { Env } from '../../server/types.ts';
import type { Scene } from '../../spec/diagrams/scene.ts';
import { fixedRow, issueBatch, issueRow } from '../../src/diagrams/batch-issues.ts';
import { createMemoryBucket, createMemoryDb } from '../helpers/memory-db.ts';
import { sessionCookieFor } from '../helpers/org.ts';
import { createRouteApp } from '../helpers/route-app.ts';

const scope = { diagramId: 'd_batch', pageId: 'p_1', rev: 1, projectId: 1, projectKey: 'TASK' };
const base = '/api/diagrams/d_batch';
type Send = Parameters<typeof issueBatch>[2];

async function fixture() {
  const { DB, sqlite } = createMemoryDb();
  const env = { DB, STORAGE: createMemoryBucket(), DIAGRAMS_MODE: 'room' } as unknown as Env;
  sqlite.exec(`
    INSERT INTO users(id,user_id,email,name,password_hash,role,email_notifications)
    VALUES(1,'author','author@example.test','作成者','','member',0),
          (2,'worker','worker@example.test','担当者','','member',0),
          (3,'other','other@example.test','別担当','','member',0);
    INSERT INTO projects(id,project_key,name,issue_seq) VALUES(1,'TASK','開発',7),(2,'WEB','別プロジェクト',1);
    INSERT INTO project_members(project_id,user_id,role) VALUES(1,1,'member'),(1,2,'member'),(2,3,'member');
    INSERT INTO statuses(id,project_id,name) VALUES(1,1,'未着手');
    INSERT INTO issue_types(id,project_id,name,color) VALUES(1,1,'作業','#333333'),(2,2,'調査','#333333');
    INSERT INTO issues(id,project_id,key_id,issue_key,summary) VALUES(7,1,7,'TASK-7','親'),(8,2,1,'WEB-1','別件');
    INSERT INTO diagram_spaces(id,kind,name,project_id) VALUES('s_1','project','開発',1);
    INSERT INTO diagrams(id,space_id,title,format,write_mode) VALUES('d_batch','s_1','受付','scene','room');
  `);
  const scene: Scene = {
    schema: 1,
    pages: [
      {
        id: 'p_1',
        name: '申請',
        elements: Array.from({ length: 8 }, (_, i) => ({ id: 'e_' + i, kind: 'rect', text: '確認' + i, box: [i * 100, 0, 80, 40] })),
      },
    ],
  };
  const commit = (baseRev: number) =>
    commitRoomCheckpoint(DB, env.STORAGE, {
      diagramId: scope.diagramId,
      actor: 1,
      epoch: 1,
      baseRev,
      throughSeq: baseRev + 1,
      requestId: crypto.randomUUID(),
      scene,
      purpose: 'manual',
    });
  await commit(0);
  const app = createRouteApp(env, { '/api/diagrams/:id/anchors': anchors, '/api/diagrams/:id/issues': issues });
  const cookie = sessionCookieFor(sqlite, 1);
  const rows = scene.pages[0].elements.map((el, i) => issueRow(el.id, '確認' + i, 1));
  const post = (path: string, body: unknown, key: string = crypto.randomUUID()) =>
    app.request(base + path, { method: 'POST', body, headers: { Cookie: cookie, 'Idempotency-Key': key } });
  const send: Send = async (url, opts) => {
    const result = await app.request(url, { ...opts, headers: { ...opts?.headers, Cookie: cookie } });
    if (result.status !== 201)
      throw Object.assign(new Error(result.data.error?.message ?? result.data.error), {
        status: result.status,
        code: result.data.code ?? result.data.error?.code,
      });
    return result.data;
  };
  const count = (table: string) => sqlite.prepare('SELECT COUNT(*) AS n FROM ' + table).get()?.n;
  return { sqlite, scene, commit, rows, post, send, count };
}

describe('diagram shape batch creation with actual anchor and issue routes', () => {
  test('three workers, fixed successes, and safe failed-row replay including a lost HTTP acknowledgement', async () => {
    const { rows, send, count, sqlite } = await fixture();
    Object.assign(rows[0].fields, { assigneeId: 2, parentKey: ' task-7 ', dueDate: '2027-02-01' });
    rows[2].fields.assigneeId = 3;
    rows[3].fields.embed = false;
    let running = 0,
      max = 0;
    const attempts: string[] = [];
    let lost = false;
    const run: Send = async <T>(url: string, opts?: Parameters<Send>[1]) => {
      max = Math.max(max, ++running);
      try {
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
        attempts.push(opts!.headers['Idempotency-Key']);
        const response = await send<T>(url, opts);
        if (!lost && url.endsWith('/issues') && (opts!.body as { issue: { summary: string } }).issue.summary === '確認1') {
          lost = true;
          throw new Error('Response lost after commit');
        }
        return response;
      } finally {
        running--;
      }
    };
    const batch = issueBatch(scope, rows, run, () => true);
    const changed = () => {};
    await Promise.all([batch.submit(changed), batch.submit(changed)]);
    expect(max).toBe(3);
    expect(attempts).toHaveLength(16);
    expect(new Set(attempts).size).toBe(16);
    expect(rows.filter((r) => r.state === 'created')).toHaveLength(6);
    expect(fixedRow(rows[0])).toBe(true);
    expect(fixedRow(rows[1])).toBe(true);
    expect(fixedRow(rows[2])).toBe(false);
    expect(count('diagram_issue_links')).toBe(7);
    const lostKey = rows[1].request!.key;
    const badKey = rows[2].request!.key;
    await batch.submit(changed);
    expect(attempts.slice(16).sort()).toEqual([badKey, lostKey].sort());
    expect(rows[1].state).toBe('created');
    rows[2].fields.assigneeId = 2;
    await batch.submit(changed);
    await batch.submit(changed);
    expect(attempts).toHaveLength(19);
    expect(attempts[18]).not.toBe(badKey);
    expect(rows.every((r) => r.state === 'created')).toBe(true);
    expect(count('diagram_issue_links')).toBe(8);
    expect(count('diagram_mentions')).toBe(7);
    expect(count('issues')).toBe(10);
    expect(count('recently_viewed')).toBe(0);
    expect(count('activities')).toBe(8);
    expect(sqlite.prepare("SELECT parent_issue_id,issue_type_id,assignee_id,due_date FROM issues WHERE summary='確認0'").get()).toEqual({
      parent_issue_id: 7,
      issue_type_id: 1,
      assignee_id: 2,
      due_date: '2027-02-01',
    });
  });

  test('replay on a later revision returns the committed result, but fresh writes reject old or detached targets', async () => {
    const { scene, commit, rows, post, send, count } = await fixture();
    await issueBatch(scope, rows.slice(0, 2), send, () => true).submit(() => {});
    const first = rows[0].request!;
    const retained = rows[1].request!;
    scene.pages[0].elements.shift();
    await commit(1);
    expect((await post('/issues', first.body, first.key)).data.issue.issue_key).toBe(rows[0].issueKey);
    expect((await post('/issues', first.body)).status).toBe(409);
    expect((await post('/issues', { ...first.body, rev: 2 })).status).toBe(422);
    expect((await post('/issues', { ...retained.body, rev: 2 })).status).toBe(201);
    expect(count('diagram_issue_links')).toBe(3);
    expect(count('issues')).toBe(5);
  });

  test('lost anchor acknowledgement reuses its key; cross-project parent keys or mixed identifiers cannot create a child', async () => {
    const { rows, send, post, count } = await fixture();
    let first = true;
    const keys: string[] = [];
    const run: Send = async <T>(url: string, opts?: Parameters<Send>[1]) => {
      keys.push(opts!.headers['Idempotency-Key']);
      const result = await send<T>(url, opts);
      if (first) {
        first = false;
        throw new Error('Anchor acknowledgement lost');
      }
      return result;
    };
    const batch = issueBatch(scope, [rows[0]], run, () => true);
    await batch.submit(() => {});
    expect(count('diagram_issue_links')).toBe(0);
    await batch.submit(() => {});
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    const body = rows[0].request!.body;
    for (const patch of [{ parent_issue_key: 'WEB-1' }, { parent_issue_key: 'TASK-7', parent_issue_id: 8 }, { issue_type_id: 2 }]) {
      expect((await post('/issues', { ...body, issue: { ...body.issue, ...patch } })).status).toBe(422);
    }
    expect(count('diagram_issue_links')).toBe(1);
    expect(count('issues')).toBe(3);
  });

  test('malformed success is confirmed with the original key; a stale rejection can be reviewed on the new head', async () => {
    const { rows, commit, send, count } = await fixture();
    const first = rows[0];
    const second = rows[1];
    const run: Send = async <T>(url: string, opts?: Parameters<Send>[1]) => {
      const result = await send<T>(url, opts);
      if (url.endsWith('/issues')) {
        const data = result as { issue: { id?: number }; link: { issue_id?: number } };
        delete data.issue.id;
        delete data.link.issue_id;
      }
      return result;
    };
    await issueBatch(scope, [first], run, () => true).submit(() => {});
    const lostKey = first.request!.key;
    expect(first.state).toBe('failed');
    expect(fixedRow(first)).toBe(true);
    expect(count('diagram_issue_links')).toBe(1);
    await commit(1);
    await issueBatch(scope, [second], send, () => true).submit(() => {});
    const rejectedKey = second.request!.key;
    expect(second.state).toBe('failed');
    expect(fixedRow(second)).toBe(false);
    expect(count('diagram_issue_links')).toBe(1);
    await issueBatch({ ...scope, rev: 2 }, [first, second], send, () => true).submit(() => {});
    expect(first.request!.key).toBe(lostKey);
    expect(first.state).toBe('created');
    expect(second.request!.key).not.toBe(rejectedKey);
    expect(second.state).toBe('created');
    expect(count('diagram_issue_links')).toBe(2);
    expect(count('issues')).toBe(4);
  });

  test('the queue stops when the view is gone or edit access is revoked between anchor and issue writes', async () => {
    for (const revoke of [false, true]) {
      const { rows, sqlite, send, count } = await fixture();
      let live = true;
      let hits = 0;
      const run: Send = async <T>(url: string, opts?: Parameters<Send>[1]) => {
        hits++;
        const response = await send<T>(url, opts);
        if (revoke) sqlite.exec("UPDATE project_members SET role='guest' WHERE user_id=1");
        else live = false;
        return response;
      };
      await issueBatch(scope, rows, run, () => live).submit(() => {});
      expect(hits).toBeLessThanOrEqual(revoke ? 6 : 3);
      expect(rows.every((r) => r.state === 'failed')).toBe(true);
      expect(count('diagram_issue_links')).toBe(0);
      expect(count('issues')).toBe(2);
    }
  });
});
