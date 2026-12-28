import { afterEach, it, setSystemTime } from 'bun:test';
import assert from 'node:assert/strict';
import * as calendar from '../../routes/api/dashboard/calendar.ics.ts';
import * as dashboard from '../../routes/api/dashboard/index.ts';
import type { Env } from '../../server/types.ts';
import { createMemoryDb, issueApiKey } from '../helpers/memory-db.ts';
import { createRouteApp } from '../helpers/route-app.ts';

function workspace() {
  const { DB, sqlite } = createMemoryDb();
  sqlite.exec(`
    INSERT INTO users(id,user_id,email,name,password_hash,role) VALUES
      (1,'admin','admin@example.invalid','A','h','admin'), (2,'member','member@example.invalid','B','h','member');
    INSERT INTO projects(id,project_key,name) VALUES (1,'ONE','One'), (2,'TWO','Two');
    INSERT INTO project_members(project_id,user_id,role) VALUES (1,2,'member');
  `);
  const app = createRouteApp({ DB } as unknown as Env, { '/api/dashboard': dashboard, '/api/dashboard/calendar.ics': calendar });
  const keys = [issueApiKey(sqlite, 1), issueApiKey(sqlite, 2)];
  const read = async (suffix: string, user = 1) => {
    const res = await app.request('/api/dashboard' + suffix, { headers: { 'X-API-Key': keys[user - 1] } });
    assert.equal(res.status, 200);
    return res.data;
  };
  return { sqlite, read };
}

afterEach(() => setSystemTime());

it('uses the same local day for dashboard counts and rows across midnight in Japan', async () => {
  const { sqlite, read } = workspace();
  sqlite.exec(`
    INSERT INTO issues(project_id,key_id,issue_key,summary,assignee_id,created_by,due_date) VALUES
      (1,1,'ONE-1','yesterday',1,1,'2026-12-31'), (1,2,'ONE-2','today',1,1,'2027-01-01'),
      (1,3,'ONE-3','four days',1,1,'2027-01-05'), (1,4,'ONE-4','later',1,1,'2027-01-06');
  `);
  const due = async (filter: string, tz = '') => {
    const { myIssues, counts } = await read('?dueFilter=' + filter + tz);
    return [myIssues.map((row: { issue_key: string }) => row.issue_key), counts.dueToday, counts.overdue, counts.due4days];
  };
  setSystemTime(new Date('2026-12-31T14:59:59Z'));
  assert.deepEqual(await due('today', '&tz=-540'), [['ONE-1'], 1, 0, 2]);
  setSystemTime(new Date('2026-12-31T15:00:00Z'));
  assert.deepEqual(await due('today'), [['ONE-2'], 1, 1, 2]);
  assert.deepEqual(await due('overdue', '&tz=-540'), [['ONE-1'], 1, 1, 2]);
  assert.deepEqual(await due('4days', '&tz=-540'), [['ONE-2', 'ONE-3'], 1, 1, 2]);
  setSystemTime(new Date('2026-12-31T23:59:59Z'));
  assert.deepEqual(await due('today', '&tz=-540'), [['ONE-2'], 1, 1, 2]);
  assert.deepEqual(await due('today', '&tz=0'), [['ONE-1'], 1, 0, 2]);
});

it('searches keys and summaries before paging within the viewer, role and due filters', async () => {
  const { sqlite, read } = workspace();
  sqlite.exec(`
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<51)
    INSERT INTO issues(id,project_id,key_id,issue_key,summary,assignee_id,created_by,due_date)
      SELECT n,1,52-n,'ONE-'||(52-n),'件名 '||n,2,1,'2026-04-09' FROM seq;
    UPDATE issues SET summary='件名 100%_Done École', assignee_id=1 WHERE id=1;
    INSERT INTO issue_assignees(issue_id,user_id,role) VALUES (1,2,'assignee');
    INSERT INTO issues(project_id,key_id,issue_key,summary,assignee_id,created_by) VALUES (2,1,'TWO-1','100%_Done',2,1);
  `);
  setSystemTime(new Date('2026-04-09T01:00:00Z'));
  const first = await read('?myFilter=assigned', 2);
  assert.equal(first.myIssues.length, 50);
  assert.equal(first.myIssues.at(-1).id, 2);
  const keys = async (query: string) => (await read('?' + query, 2)).myIssues.map((row: { issue_key: string }) => row.issue_key);
  assert.deepEqual(await keys('q=one-51&dueFilter=today'), ['ONE-51']);
  assert.deepEqual(await keys('q=%25_done'), ['ONE-51']);
  assert.deepEqual(await keys('q=éCOLE'), ['ONE-51']);
  assert.deepEqual(await keys('q=100&myFilter=created'), []);
  assert.deepEqual(await keys('q=100&dueFilter=overdue'), []);
  assert.equal(first.myIssuesHasMore, true);
  const expanded = await read('?q=件名&limit=100', 2);
  assert.equal(expanded.myIssues.length, 51);
  assert.equal(expanded.myIssues.at(-1).id, 1);
  assert.equal(expanded.myIssuesHasMore, false);
});

it('refreshes the whole visible range when an unseen issue has moved to the front', async () => {
  const { sqlite, read } = workspace();
  sqlite.exec(`
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<51)
    INSERT INTO issues(id,project_id,key_id,issue_key,summary,assignee_id,created_by,updated_at)
      SELECT n,1,n,'ONE-'||n,'作業 '||n,1,1,'2026-01-01' FROM seq;
  `);
  const first = await read('');
  assert.equal(first.myIssues.at(-1).id, 2);
  sqlite.exec("UPDATE issues SET updated_at='2026-01-02' WHERE id=1");
  const expanded = await read('?limit=100');
  const ids = expanded.myIssues.map((row: { id: number }) => row.id);
  assert.equal(ids[0], 1);
  assert.equal(ids.length, 51);
  assert.equal(new Set(ids).size, 51);
  assert.equal(expanded.myIssuesHasMore, false);
});

it('searches later batches with Unicode case matching and returns results in deadline order', async () => {
  const { sqlite, read } = workspace();
  sqlite.exec(`
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<501)
    INSERT INTO issues(id,project_id,key_id,issue_key,summary,assignee_id,created_by,due_date)
      SELECT n,1,n,'ONE-'||n,'作業',1,1,'2026-12-10' FROM seq;
    UPDATE issues SET summary='École' WHERE id IN (1,501);
    UPDATE issues SET due_date='2026-12-09' WHERE id=1;
  `);
  const result = await read('?q=éCOLE');
  assert.deepEqual(
    result.myIssues.map((i: { id: number }) => i.id),
    [1, 501]
  );
  assert.equal(result.myIssuesHasMore, false);
  const first = await read('?q=作業');
  assert.equal(first.myIssues.length, 50);
  assert.equal(first.myIssuesHasMore, true);
});

it('keeps a one-day event at the maximum calendar date without emitting a five-digit end year', async () => {
  const { sqlite, read } = workspace();
  sqlite.exec(`
    INSERT INTO issues(project_id,key_id,issue_key,summary,assignee_id,created_by,due_date)
      VALUES (1,1,'ONE-1','last day',1,1,'9999-12-31');
  `);
  const cal = String(await read('/calendar.ics'));
  assert.match(cal, /DTSTART;VALUE=DATE:99991231\r\n/);
  assert.doesNotMatch(cal, /DTEND/);
});

it('exports every visible assigned deadline once, using the following day as the exclusive end', async () => {
  const { sqlite, read } = workspace();
  sqlite.exec(`
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<513)
    INSERT INTO issues(id,project_id,key_id,issue_key,summary,assignee_id,created_by,due_date)
      SELECT n,1,n,'ONE-'||n,'Task '||n,1,1,'2028-02-29' FROM seq;
    UPDATE issues SET due_date='2028-12-31', due_time='09:00' WHERE id=513;
    INSERT INTO issue_assignees(issue_id,user_id,role) VALUES (513,2,'assignee');
    INSERT INTO issues(project_id,key_id,issue_key,summary,assignee_id,created_by,due_date) VALUES
      (2,1,'TWO-1','invisible',2,1,'2028-12-31'), (1,514,'ONE-514','undated',1,1,'');
  `);
  const cal = String(await read('/calendar.ics'));
  const ids = [...cal.matchAll(/^UID:ONE-(\d+)@tasklog/gm)].map((m) => Number(m[1]));
  assert.equal(ids.length, 513);
  assert.equal(new Set(ids).size, 513);
  assert.equal(ids.at(-1), 513);
  assert.match(cal, /DTSTART;VALUE=DATE:20280229\r\nDTEND;VALUE=DATE:20280301/);
  assert.match(cal, /DTSTART;VALUE=DATE:20281231\r\nDTEND;VALUE=DATE:20290101/);
  const member = String(await read('/calendar.ics', 2));
  assert.deepEqual(member.match(/^UID:.*$/gm), ['UID:ONE-513@tasklog']);
  assert.ok(member.includes('Task 513（期限 09:00）'));
});
