import { expect, test } from 'bun:test';
import * as issues from '../../routes/api/diagrams/[id]/issues.ts';
import { seededEnv, sessionCookieFor, userIdOf } from '../helpers/org.ts';
import { createRouteApp } from '../helpers/route-app.ts';

test('A06: the linked-issue result and unique counts include secondary assignees, never reviewers or archived projects', async () => {
  const { env, sqlite } = await seededEnv({ DIAGRAMS_MODE: 'single' });
  try {
    const first = userIdOf(sqlite, 'admin'),
      second = userIdOf(sqlite, 'sato'),
      reviewer = userIdOf(sqlite, 'tanaka');
    const project = Number(sqlite.prepare("SELECT id FROM projects WHERE project_key='TASK'").get()?.id);
    const issue = Number(sqlite.prepare("SELECT id FROM issues WHERE issue_key='TASK-1'").get()?.id);
    sqlite.prepare('UPDATE issues SET assignee_id=?, status_id=NULL WHERE id=?').run(first, issue);
    sqlite.prepare('DELETE FROM issue_assignees WHERE issue_id=?').run(issue);
    const assign = sqlite.prepare('INSERT INTO issue_assignees(issue_id,user_id,role) VALUES (?,?,?)');
    assign.run(issue, second, 'assignee');
    assign.run(issue, first, 'assignee');
    assign.run(issue, reviewer, 'reviewer');
    sqlite.prepare("INSERT OR IGNORE INTO diagram_spaces(id,kind,name,project_id) VALUES ('s_review','project','Review',?)").run(project);
    sqlite
      .prepare(
        "INSERT INTO diagrams(id,space_id,title,format,head) SELECT 'd_test',id,'Review','scene',1 FROM diagram_spaces WHERE project_id=?"
      )
      .run(project);
    sqlite.exec(`INSERT INTO diagram_revisions(diagram_id,rev,request_id,request_hash,source_key,manifest_key,sha256,purpose)
      VALUES ('d_test',1,'k1','hash','source','manifest','sha','manual');
      INSERT INTO diagram_anchors(diagram_id,id,target_json,created_rev)
      VALUES ('d_test','whole','{"kind":"whole"}',1),('d_test','a_page','{"kind":"page","pageId":"p_a"}',1);`);
    const link = sqlite.prepare("INSERT INTO diagram_issue_links(id,diagram_id,anchor_id,issue_id,role) VALUES (?,'d_test',?,?,'work')");
    link.run('l_1', 'whole', issue);
    link.run('l_2', 'a_page', issue);
    const app = createRouteApp(env, { '/api/diagrams/:id/issues': issues });
    const headers = { Cookie: sessionCookieFor(sqlite, first) };
    const get = async (person: number) => (await app.request('/api/diagrams/d_test/issues?assignee_id=' + person, { headers })).data;
    const queries = () => (env.DB as unknown as { _queries(): number })._queries();
    for (const user of [first, second]) {
      const before = queries();
      const result = await get(user);
      expect(queries() - before).toBeLessThanOrEqual(3);
      expect(result.items).toHaveLength(2);
      expect(result.counts).toEqual({ total: 1, open: 0, closed: 0, unknown: 1 });
      for (const row of result.items) {
        expect(row.assignees.map((p: { id: number }) => p.id)).toEqual([first, second]);
        expect(row.assignees.every((p: { name: string }) => p.name)).toBe(true);
        expect(row.secondary_json).toBeUndefined();
      }
    }
    const end = (await app.request('/api/diagrams/d_test/issues?cursor=l_2', { headers })).data;
    expect(end.items).toEqual([]);
    expect(end.counts).toEqual({ total: 1, open: 0, closed: 0, unknown: 1 });
    expect((await get(reviewer)).counts.total).toBe(0);
    sqlite.prepare('DELETE FROM issue_assignees WHERE issue_id=?').run(issue);
    expect((await get(first)).items[0].assignees).toMatchObject([{ id: first }]);
    expect((await get(second)).items).toEqual([]);
    sqlite.prepare('UPDATE projects SET archived=1 WHERE id=?').run(project);
    expect((await get(first)).items).toEqual([]);
  } finally {
    sqlite.close();
  }
});
