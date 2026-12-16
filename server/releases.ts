import { dailyRemaining, snapshotAt, type Log, type Plan, type ReleaseSnapshot, type State } from './burndown.ts';
import { error, json } from './http.ts';
import { githubReleaseInput, type ReleaseInput, publishedRelease, releaseFromNotes } from './release-github.ts';
import type { Env, GithubRepoRow } from './types.ts';

type ReleaseRow = {
  id: string;
  project_id: number;
  repo_id: number | null;
  github_id: number | null;
  tag: string;
  published_at: string;
  milestone_id: number | null;
  notes: string;
  coverage: ReleaseInput['coverage'];
  snapshot_json: string | null;
  owner: string | null;
  repo: string | null;
  name: string | null;
  start_date: string | null;
  release_due_date: string | null;
};

function matchPlan(plans: Plan[], tag: string) {
  const version = tag.replace(/^v(?=\d)/i, '');
  const minor = version.match(/^(\d+\.\d+)\.\d+(?:\+[\w.-]+)?$/)?.[1];
  for (const candidate of [version, minor]) {
    const matches = plans.filter((m) => m.name.trim().replace(/^v(?=\d)/i, '') === candidate);
    if (matches.length > 0) return matches.length === 1 ? matches[0] : null;
  }
  return null;
}

async function planAt(db: D1Database, projectId: number, tag: string, at: string, selected?: number | null) {
  if (selected === null) return null;
  const { results } = await db
    .prepare('SELECT id,name,start_date,release_due_date FROM milestones WHERE project_id=?')
    .bind(projectId)
    .all<Plan>();
  const plan = selected === undefined ? matchPlan(results, tag) : results.find((p) => p.id === selected);
  if (!plan) return selected === undefined ? null : error('このプロジェクトのマイルストーンを選択してください', 400);
  return snapshotAt(db, projectId, plan, at);
}

function releaseLinks(db: D1Database, id: string, input: ReleaseInput) {
  const links = input.keys.map((key) => [key, 0]);
  for (const pull of input.pulls) {
    for (const key of pull.keys ?? []) links.push([key, pull.number]);
  }
  const statements: D1PreparedStatement[] = [];
  if (input.pulls.length)
    statements.push(
      db
        .prepare(
          `INSERT INTO release_pulls (release_id,number,title)
    SELECT r.id,json_extract(p.value,'$.number'),json_extract(p.value,'$.title')
    FROM project_releases r, json_each(?) p WHERE r.id=?
    ON CONFLICT(release_id,number) DO UPDATE SET title=excluded.title`
        )
        .bind(JSON.stringify(input.pulls.map(({ number, title }) => ({ number, title }))), id)
    );
  if (links.length)
    statements.push(
      db
        .prepare(
          `INSERT INTO release_issues (release_id,issue_id,pull_number)
    SELECT r.id,i.id,json_extract(l.value,'$[1]') FROM project_releases r
    CROSS JOIN json_each(?) l CROSS JOIN issues i ON i.issue_key=json_extract(l.value,'$[0]') AND i.project_id=r.project_id
    WHERE r.id=? ON CONFLICT DO NOTHING`
        )
        .bind(JSON.stringify(links), id)
    );
  return statements;
}

async function insertRelease(db: D1Database, projectId: number, input: ReleaseInput, selected?: number | null) {
  const plan = await planAt(db, projectId, input.tag, input.at, selected);
  if (plan instanceof Response) return plan;
  const id = crypto.randomUUID();
  // Children select the newly generated id. A concurrent replay never adds rows to the original release.
  const [created] = await db.batch([
    db
      .prepare(
        `INSERT INTO project_releases (id,project_id,repo_id,github_id,tag,published_at,milestone_id,notes,coverage,snapshot_json)
      SELECT ?,?,?,?,?,?,?,?,?,?
      WHERE (? IS NULL OR EXISTS(SELECT 1 FROM github_repos WHERE id=? AND project_id=?))
        AND (? IS NOT NULL OR (SELECT count(*) FROM json_each(?) k CROSS JOIN issues i ON i.issue_key=k.value WHERE i.project_id=?)=?)
      ON CONFLICT DO NOTHING`
      )
      .bind(
        id,
        projectId,
        input.repoId,
        input.githubId,
        input.tag,
        input.at,
        plan?.milestone.id ?? null,
        input.notes,
        input.coverage,
        plan ? JSON.stringify(plan) : null,
        input.repoId,
        input.repoId,
        projectId,
        input.repoId,
        JSON.stringify(input.keys),
        projectId,
        input.keys.length
      ),
    ...releaseLinks(db, id, input),
  ]);
  if (!created.meta.changes) {
    if (!input.repoId) {
      const existing = await db
        .prepare('SELECT id FROM project_releases WHERE project_id=? AND repo_id IS NULL AND tag=?')
        .bind(projectId, input.tag)
        .first();
      if (!existing) return error('このプロジェクトの課題キーを指定してください', 400);
    }
    return error('このリリースは登録済みです', 409, 'CONFLICT');
  }
  return { id, tag: input.tag, milestone_id: plan?.milestone.id ?? null, coverage: input.coverage };
}

export async function storeRelease(db: D1Database, projectId: number, input: ReleaseInput, selected?: number | null) {
  const release = await insertRelease(db, projectId, input, selected);
  return release instanceof Response ? release : json({ release }, 201);
}

export async function receiveRelease(env: Env, repo: GithubRepoRow, payload: unknown, ctx: Pick<ExecutionContext, 'waitUntil'>) {
  const release = publishedRelease(payload);
  if (!release) return false;
  const seen = await env.DB.prepare('SELECT id FROM project_releases WHERE repo_id=? AND github_id=?').bind(repo.id, release.id).first();
  if (seen) return false;
  // Acknowledge only after the publication and its snapshot are durable.
  // A slow comparison must not delay GitHub or overwrite a subsequent reassignment.
  const saved = await insertRelease(env.DB, repo.project_id, releaseFromNotes(repo, release));
  if (saved instanceof Response) return false;
  ctx.waitUntil(
    githubReleaseInput(env, repo, release)
      .then((input) =>
        env.DB.batch([
          env.DB.prepare('UPDATE project_releases SET coverage=? WHERE id=? AND project_id=?').bind(
            input.coverage,
            saved.id,
            repo.project_id
          ),
          ...releaseLinks(env.DB, saved.id, input),
        ])
      )
      .catch((cause: unknown) =>
        console.warn('Release enrichment failed', repo.id, release.id, cause instanceof Error ? cause.name : 'unknown')
      )
  );
  return true;
}

export function releaseSummaries(db: D1Database, projectId: number, git: boolean, offset = 0, limit = 51) {
  return db
    .prepare(
      `SELECT r.id,r.tag,r.published_at,r.milestone_id,r.repo_id,r.coverage,g.owner,g.repo,
    json_extract(r.snapshot_json,'$.milestone.name') AS milestone_name,
    json_array_length(r.snapshot_json,'$.planned') AS total,
    json_array_length(r.snapshot_json,'$.open') AS remaining
    FROM project_releases r LEFT JOIN github_repos g ON g.id=r.repo_id
    WHERE r.project_id=? AND (? OR r.repo_id IS NULL)
    ORDER BY r.published_at DESC,r.id DESC LIMIT ? OFFSET ?`
    )
    .bind(projectId, Number(git), limit, offset);
}

export function releasesForIssue(db: D1Database, projectId: number, issueId: number) {
  return db
    .prepare(
      `SELECT DISTINCT r.id,r.tag,r.published_at,g.owner,g.repo
    FROM release_issue_links l CROSS JOIN project_releases r ON r.id=l.release_id
    JOIN projects p ON p.id=r.project_id LEFT JOIN github_repos g ON g.id=r.repo_id
    WHERE l.issue_id=? AND r.project_id=? AND (p.git_enabled=1 OR r.repo_id IS NULL)
    ORDER BY r.published_at DESC,r.id DESC LIMIT 50`
    )
    .bind(issueId, projectId);
}

export async function getRelease(db: D1Database, projectId: number, id: string, git: boolean) {
  return db
    .prepare(
      `SELECT r.*,g.owner,g.repo,m.name,m.start_date,m.release_due_date FROM project_releases r
    LEFT JOIN github_repos g ON g.id=r.repo_id
    LEFT JOIN milestones m ON m.id=r.milestone_id AND m.project_id=r.project_id
    WHERE r.id=? AND r.project_id=? AND (? OR r.repo_id IS NULL)`
    )
    .bind(id, projectId, Number(git))
    .first<ReleaseRow>();
}

export async function changeReleasePlan(db: D1Database, row: ReleaseRow, selected: number | null) {
  if (selected === row.milestone_id && (selected !== null || !row.snapshot_json)) return json({ release: { id: row.id, tag: row.tag } });
  const plan = await planAt(db, row.project_id, row.tag, row.published_at, selected);
  if (plan instanceof Response) return plan;
  const result = await db
    .prepare(
      `UPDATE project_releases SET milestone_id=?,snapshot_json=?
    WHERE project_id=? AND id=? AND milestone_id IS ?`
    )
    .bind(selected, plan ? JSON.stringify(plan) : null, row.project_id, row.id, row.milestone_id)
    .run();
  if (!result.meta.changes) return error('変更内容が競合しました。再読み込みしてください', 409, 'CONFLICT');
  return json({ release: { id: row.id, tag: row.tag, milestone_id: selected } });
}

type Item = {
  id: number;
  issue_key: string;
  created_at: string;
  summary: string;
  status_name: string | null;
  is_closed: number;
  milestone_id: number | null;
  milestone_name: string | null;
  due: string | null;
  issue_type_name: string | null;
};
// Start from the selected ids. Looking up each row by id avoids traversing
// the project's entire issue index to return a handful of release items.
function issueRows(selection: string) {
  return `SELECT i.id,i.issue_key,i.created_at,i.summary,s.name AS status_name,COALESCE(s.is_closed,0) AS is_closed,
  i.milestone_id,m.name AS milestone_name,m.release_due_date AS due,it.name AS issue_type_name
  FROM (${selection}) chosen CROSS JOIN issues i ON i.id=chosen.id
  LEFT JOIN statuses s ON s.id=i.status_id LEFT JOIN milestones m ON m.id=i.milestone_id
  LEFT JOIN issue_types it ON it.id=i.issue_type_id
  WHERE i.project_id=? ORDER BY i.key_id`;
}

export async function releaseDetail(db: D1Database, row: ReleaseRow, chart: boolean) {
  const { snapshot_json, name, start_date, release_due_date, ...release } = row;
  const milestone = row.milestone_id && name ? { id: row.milestone_id, name, start_date, release_due_date } : null;
  const showSeries = Boolean(chart && milestone?.start_date);
  const saved: ReleaseSnapshot | null = snapshot_json ? JSON.parse(snapshot_json) : null;
  const [included, items, pulls, statuses, logs] = await db.batch([
    db.prepare(issueRows('SELECT DISTINCT issue_id AS id FROM release_issue_links WHERE release_id=?')).bind(row.id, row.project_id),
    db
      .prepare(issueRows('SELECT value AS id FROM json_each(?) UNION SELECT id FROM issues WHERE milestone_id=?'))
      .bind(JSON.stringify(saved?.open ?? []), row.milestone_id, row.project_id),
    db
      .prepare(
        `SELECT p.number,coalesce((SELECT e.title FROM github_events e
      WHERE e.repo_id=? AND e.ref_number=p.number AND e.event_type='pull_request' AND e.state='merged'
      ORDER BY e.id DESC LIMIT 1),p.title) AS title FROM release_pulls p WHERE p.release_id=? ORDER BY p.number`
      )
      .bind(row.repo_id, row.id),
    ...(showSeries
      ? [
          db.prepare('SELECT id,name,is_closed FROM statuses WHERE project_id=?').bind(row.project_id),
          db
            .prepare(
              `SELECT issue_id,created_at,change_log_json FROM issue_comments
        WHERE issue_id IN (SELECT id FROM issues INDEXED BY idx_issues_milestone_status WHERE milestone_id=? AND project_id=?) AND instr(change_log_json,'"status_id"')>0
        ORDER BY created_at,id`
            )
            .bind(row.milestone_id, row.project_id),
        ]
      : []),
  ]);
  const scope = (items.results as Item[]).filter((i) => i.milestone_id === row.milestone_id);
  const remaining = scope.filter((i) => !i.is_closed);
  const today = new Date().toISOString().slice(0, 10);
  const open = new Set(saved?.open);
  const planned = new Set(saved?.planned);
  return json({
    release,
    pulls: pulls.results,
    issues: (included.results as Item[]).map((i) => ({ ...i, planned: saved ? planned.has(i.id) : null })),
    current: milestone
      ? {
          milestone,
          total: scope.length,
          remaining: remaining.length,
          closed: scope.length - remaining.length,
          open_issues: remaining,
          series: showSeries
            ? dailyRemaining({ ...milestone, release_due_date: today }, today, statuses.results as State[], scope, logs.results as Log[])
            : [],
        }
      : null,
    snapshot: saved
      ? {
          milestone: saved.milestone,
          series: chart ? saved.series : [],
          total: saved.planned.length,
          remaining: saved.open.length,
          closed: saved.planned.length - saved.open.length,
          open_issues: (items.results as Item[]).filter((i) => open.has(i.id)),
        }
      : null,
  });
}
