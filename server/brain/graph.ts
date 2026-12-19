import { sql, type SQL } from 'drizzle-orm';
import { audience, denyLink, internalVisible } from '../memory.ts';
import { orm } from '../orm.ts';
import { visibleProjectsWhere } from '../projects.ts';
import type { AuthUser } from '../types.ts';
import { readableMemoriesCte, skillVisible, versionReadableWithCte } from './skills.ts';

const col = (name: string) => sql.raw(name);
const MAX_NODES = 400;

export interface GraphNode {
  id: string;
  type: 'memory' | 'issue' | 'wiki' | 'document' | 'skill' | 'project';
  label: string;
  project_key?: string | null;
  kind?: string;
  status?: string;
  origin?: string;
  created_at?: string;
  updated_at?: string;
  ref?: number;
  counts?: Record<string, number>;
}

export interface GraphEdge {
  source: string;
  target: string;
  relation: string;
}

interface MemoryNodeRow {
  id: number;
  title: string;
  kind: string;
  status: string;
  origin: string;
  project_id: number | null;
  project_key: string | null;
  project_name: string | null;
  created_at: string;
  updated_at: string;
  promoted_from: number | null;
  superseded_by: number | null;
  retrieved: number;
  viewed: number;
  used: number;
}

/**
 * The knowledge the caller may read as points and lines: up to 400 memories plus their connected projects, originals
 * and skills. Usage counts are pre-aggregated once per target type using the covering `idx_brain_usage_type_day` index,
 * and every point, line and count passes the same read check as search.
 */
export async function brainGraph(
  db: D1Database,
  user: AuthUser,
  f: { projectId?: number; until?: string; days?: number; candidates?: boolean }
) {
  denyLink(user);
  const days = Math.min(365, Math.max(1, f.days ?? 90));
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  const statuses = f.candidates ? sql`('approved', 'superseded', 'proposed')` : sql`('approved', 'superseded')`;
  const where: SQL = sql`${audience(user)} AND sm.status IN ${statuses}
    ${f.projectId === undefined ? sql`` : sql`AND sm.project_id = ${f.projectId}`}
    ${f.until ? sql`AND sm.created_at <= ${f.until}` : sql``}`;

  const memories = await orm(db).all<MemoryNodeRow>(sql`
    WITH mem_usage AS (
      SELECT target_id,
        SUM(CASE WHEN event = 'retrieved' THEN count ELSE 0 END) AS retrieved,
        SUM(CASE WHEN event = 'viewed' THEN count ELSE 0 END) AS viewed,
        SUM(CASE WHEN event = 'used' THEN count ELSE 0 END) AS used
      FROM brain_usage WHERE target_type = 'memory' AND day >= ${since}
      GROUP BY target_id
    )
    SELECT sm.id, sm.title, sm.kind, sm.status, sm.origin, sm.project_id,
      p.project_key, p.name AS project_name, sm.created_at, sm.updated_at, sm.promoted_from, sm.superseded_by,
      COALESCE(mu.retrieved, 0) AS retrieved, COALESCE(mu.viewed, 0) AS viewed, COALESCE(mu.used, 0) AS used
    FROM shared_memories sm
    LEFT JOIN projects p ON p.id = sm.project_id
    LEFT JOIN mem_usage mu ON mu.target_id = sm.id
    WHERE ${where}
    ORDER BY (COALESCE(mu.retrieved, 0) + COALESCE(mu.viewed, 0) + COALESCE(mu.used, 0) * 3) DESC, sm.updated_at DESC
    LIMIT ${MAX_NODES}`);

  const ids = memories.map((m) => m.id);
  const idsJson = JSON.stringify(ids);
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const seenEdges = new Set<string>();
  const edge = (source: string, target: string, relation: string) => {
    if (source === target) return;
    const key = `${source}\0${target}\0${relation}`;
    if (seenEdges.has(key)) return;
    seenEdges.add(key);
    edges.push({ source, target, relation });
  };
  for (const m of memories) {
    nodes.set(`m${m.id}`, {
      id: `m${m.id}`,
      type: 'memory',
      label: m.title,
      project_key: m.project_key,
      kind: m.kind,
      status: m.status,
      origin: m.origin,
      created_at: m.created_at,
      updated_at: m.updated_at,
      ref: m.id,
      counts: { retrieved: m.retrieved, viewed: m.viewed, used: m.used },
    });
    if (m.project_id !== null && m.project_key) {
      nodes.set(`p${m.project_id}`, {
        id: `p${m.project_id}`,
        type: 'project',
        label: m.project_name ?? m.project_key,
        project_key: m.project_key,
        ref: m.project_id,
      });
      edge(`m${m.id}`, `p${m.project_id}`, 'in_project');
    }
  }
  if (!ids.length) return { nodes: [...nodes.values()], edges, truncated: false };

  const visible = (alias: string) => visibleProjectsWhere(user, col(`${alias}.project_id`));
  const [originals, links, skills] = await Promise.all([
    orm(db).all<{ memory_id: number; type: string; id: number; label: string | null; project_key: string | null }>(sql`
      WITH refs (memory_id, type, id) AS (
        SELECT memory_id, source_type, source_id FROM brain_sources WHERE memory_id IN (SELECT value FROM json_each(${idsJson}))
        UNION SELECT id, 'issue', source_issue_id FROM shared_memories WHERE id IN (SELECT value FROM json_each(${idsJson})) AND source_issue_id IS NOT NULL
        UNION SELECT id, 'wiki', source_wiki_id FROM shared_memories WHERE id IN (SELECT value FROM json_each(${idsJson})) AND source_wiki_id IS NOT NULL
        UNION SELECT id, 'document', source_document_id FROM shared_memories WHERE id IN (SELECT value FROM json_each(${idsJson})) AND source_document_id IS NOT NULL
      )
      SELECT r.memory_id, r.type, r.id, COALESCE(i.issue_key || ' ' || i.summary, w.name, d.title) AS label, p.project_key
      FROM refs r
        LEFT JOIN issues i ON r.type = 'issue' AND i.id = r.id AND ${visible('i')}
        LEFT JOIN wikis w ON r.type = 'wiki' AND w.id = r.id AND ${visible('w')} AND ${internalVisible(user, 'w')}
        LEFT JOIN documents d ON r.type = 'document' AND d.id = r.id AND ${visible('d')}
        JOIN projects p ON p.id = COALESCE(i.project_id, w.project_id, d.project_id)`),
    orm(db).all<{ memory_id: number; target_id: number; relation: string }>(sql`SELECT l.memory_id, l.target_id, l.relation
      FROM shared_memory_links l WHERE l.target_type = 'memory' AND l.memory_id IN (SELECT value FROM json_each(${idsJson}))
        AND l.target_id IN (SELECT value FROM json_each(${idsJson}))`),
    orm(db).all<{
      id: number;
      title: string;
      project_key: string | null;
      memory_id: number;
      fetched: number;
      succeeded: number;
      failed: number;
    }>(sql`
      WITH ${readableMemoriesCte(user)},
      skill_usage AS (
        SELECT target_id,
          SUM(CASE WHEN event = 'skill_fetched' THEN count ELSE 0 END) AS fetched,
          SUM(CASE WHEN event = 'skill_success' THEN count ELSE 0 END) AS succeeded,
          SUM(CASE WHEN event = 'skill_failure' THEN count ELSE 0 END) AS failed
        FROM brain_usage WHERE target_type = 'skill' AND day >= ${since}
        GROUP BY target_id
      )
      SELECT bk.id, bk.title, p.project_key, ss.memory_id,
        COALESCE(su.fetched, 0) AS fetched, COALESCE(su.succeeded, 0) AS succeeded, COALESCE(su.failed, 0) AS failed
      FROM brain_skills bk
      JOIN brain_skill_versions bv ON bv.skill_id = bk.id AND bv.version = bk.current_version AND bv.status = 'approved'
      JOIN brain_skill_sources ss ON ss.skill_version_id = bv.id
      LEFT JOIN projects p ON p.id = bk.project_id
      LEFT JOIN skill_usage su ON su.target_id = bk.id
      WHERE bk.status = 'active' AND ${skillVisible(user)} AND ${versionReadableWithCte(col('bv.id'))}
        AND ss.memory_id IN (SELECT value FROM json_each(${idsJson}))`),
  ]);

  const prefix: Record<string, string> = { issue: 'i', wiki: 'w', document: 'd' };
  for (const o of originals) {
    const id = `${prefix[o.type]}${o.id}`;
    nodes.set(id, { id, type: o.type as GraphNode['type'], label: o.label ?? '', project_key: o.project_key, ref: o.id });
    edge(`m${o.memory_id}`, id, 'derived_from');
  }
  for (const l of links) edge(`m${l.memory_id}`, `m${l.target_id}`, l.relation);
  for (const m of memories) {
    if (m.promoted_from !== null && nodes.has(`m${m.promoted_from}`)) edge(`m${m.id}`, `m${m.promoted_from}`, 'promoted_from');
    if (m.superseded_by !== null && nodes.has(`m${m.superseded_by}`)) edge(`m${m.superseded_by}`, `m${m.id}`, 'supersedes');
  }
  for (const s of skills) {
    nodes.set(`s${s.id}`, {
      id: `s${s.id}`,
      type: 'skill',
      label: s.title,
      project_key: s.project_key,
      ref: s.id,
      counts: { fetched: s.fetched, success: s.succeeded, failure: s.failed },
    });
    edge(`s${s.id}`, `m${s.memory_id}`, 'cites');
  }
  return { nodes: [...nodes.values()], edges, truncated: memories.length >= MAX_NODES };
}

/**
 * What was searched, read, used and reported, over the memories and active readable skills the caller may read.
 * Skill totals are computed across all matching skills before applying the top-10 ranking limit.
 */
export async function brainStats(db: D1Database, user: AuthUser, f: { projectId?: number; days?: number }) {
  denyLink(user);
  const days = Math.min(365, Math.max(1, f.days ?? 30));
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  const project = f.projectId === undefined ? sql`` : sql`AND sm.project_id = ${f.projectId}`;
  const activeSkillsCte = sql`WITH ${readableMemoriesCte(user)},
    active_skills AS (
      SELECT bk.id, bk.title, p.project_key
      FROM brain_skills bk
      JOIN brain_skill_versions bv ON bv.skill_id = bk.id AND bv.version = bk.current_version AND bv.status = 'approved'
      LEFT JOIN projects p ON p.id = bk.project_id
      WHERE bk.status = 'active' AND ${skillVisible(user)} AND ${versionReadableWithCte(col('bv.id'))}
        ${f.projectId === undefined ? sql`` : sql`AND bk.project_id = ${f.projectId}`}
    )`;

  const [memoryEvents, top, searches, skillTotals, skills, knowledge] = await Promise.all([
    orm(db).all<{ day: string; event: string; n: number }>(sql`SELECT u.day, u.event, SUM(u.count) AS n FROM brain_usage u
      JOIN shared_memories sm ON sm.id = u.target_id WHERE u.target_type = 'memory' AND u.day >= ${since} AND ${audience(user)} ${project}
      GROUP BY u.day, u.event ORDER BY u.day`),
    orm(db).all<{
      id: number;
      title: string;
      kind: string;
      project_key: string | null;
      retrieved: number;
      viewed: number;
      used: number;
    }>(sql`
      SELECT sm.id, sm.title, sm.kind, p.project_key,
        SUM(CASE WHEN u.event = 'retrieved' THEN u.count ELSE 0 END) AS retrieved,
        SUM(CASE WHEN u.event = 'viewed' THEN u.count ELSE 0 END) AS viewed,
        SUM(CASE WHEN u.event = 'used' THEN u.count ELSE 0 END) AS used
      FROM brain_usage u JOIN shared_memories sm ON sm.id = u.target_id LEFT JOIN projects p ON p.id = sm.project_id
      WHERE u.target_type = 'memory' AND u.day >= ${since} AND ${audience(user)} ${project}
      GROUP BY sm.id ORDER BY used * 3 + viewed + retrieved DESC LIMIT 10`),
    orm(db).all<{
      day: string;
      n: number;
    }>(sql`SELECT u.day, SUM(u.count) AS n FROM brain_usage u WHERE u.event = 'search' AND u.day >= ${since}
      AND ((u.target_type = 'project' AND ${f.projectId === undefined ? visibleProjectsWhere(user, col('u.target_id')) : sql`u.target_id = ${f.projectId} AND ${visibleProjectsWhere(user, col('u.target_id'))}`})
        ${f.projectId === undefined && user.role !== 'guest' && !user.connector ? sql`OR u.target_type = 'space'` : sql``})
      GROUP BY u.day ORDER BY u.day`),
    orm(db).all<{ fetched: number; success: number; failure: number }>(sql`
      ${activeSkillsCte}
      SELECT
        COALESCE(SUM(CASE WHEN u.event = 'skill_fetched' THEN u.count ELSE 0 END), 0) AS fetched,
        COALESCE(SUM(CASE WHEN u.event = 'skill_success' THEN u.count ELSE 0 END), 0) AS success,
        COALESCE(SUM(CASE WHEN u.event = 'skill_failure' THEN u.count ELSE 0 END), 0) AS failure
      FROM brain_usage u JOIN active_skills bk ON bk.id = u.target_id
      WHERE u.target_type = 'skill' AND u.day >= ${since}`),
    orm(db).all<{
      id: number;
      title: string;
      project_key: string | null;
      fetched: number;
      success: number;
      failure: number;
      partial: number;
    }>(sql`
      ${activeSkillsCte}
      SELECT bk.id, bk.title, bk.project_key,
        SUM(CASE WHEN u.event = 'skill_fetched' THEN u.count ELSE 0 END) AS fetched,
        SUM(CASE WHEN u.event = 'skill_success' THEN u.count ELSE 0 END) AS success,
        SUM(CASE WHEN u.event = 'skill_failure' THEN u.count ELSE 0 END) AS failure,
        SUM(CASE WHEN u.event = 'skill_partial' THEN u.count ELSE 0 END) AS partial
      FROM brain_usage u JOIN active_skills bk ON bk.id = u.target_id
      WHERE u.target_type = 'skill' AND u.day >= ${since}
      GROUP BY bk.id ORDER BY fetched DESC LIMIT 10`),
    orm(db).all<{ status: string; origin: string; n: number }>(sql`SELECT sm.status, sm.origin, COUNT(*) AS n FROM shared_memories sm
      WHERE ${audience(user)} ${project} GROUP BY sm.status, sm.origin`),
  ]);
  const series = new Map<string, Record<string, number>>();
  const at = (day: string) => series.get(day) ?? series.set(day, { search: 0, retrieved: 0, viewed: 0, used: 0 }).get(day)!;
  for (const r of memoryEvents) at(r.day)[r.event] = r.n;
  for (const r of searches) at(r.day).search = r.n;
  const st = skillTotals[0] ?? { fetched: 0, success: 0, failure: 0 };
  return {
    days,
    series: [...series.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, counts]) => ({ day, ...counts })),
    totals: {
      searches: searches.reduce((sum, r) => sum + r.n, 0),
      retrieved: memoryEvents.filter((r) => r.event === 'retrieved').reduce((sum, r) => sum + r.n, 0),
      viewed: memoryEvents.filter((r) => r.event === 'viewed').reduce((sum, r) => sum + r.n, 0),
      used: memoryEvents.filter((r) => r.event === 'used').reduce((sum, r) => sum + r.n, 0),
      skill_fetched: st.fetched,
      skill_success: st.success,
      skill_failure: st.failure,
    },
    top_memories: top,
    skills,
    knowledge,
  };
}
