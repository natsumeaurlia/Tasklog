import { sql } from 'drizzle-orm';
import { nowSql } from '../http.ts';
import { audience, current, denyLink, MemoryError, RECORD, type MemoryEnv, type MemoryRecord } from '../memory.ts';
import { orm } from '../orm.ts';
import { visibleProjectsWhere } from '../projects.ts';
import type { AuthUser, MemoryKind } from '../types.ts';
import { contentUnits, coverage } from './ranking.ts';
import { listSkills } from './skills.ts';

const SECTIONS: [title: string, kinds: MemoryKind[]][] = [
  ['否定・訂正とルール', ['denial', 'rule', 'exception']],
  ['決定事項', ['decision']],
  ['引き継ぎと観測', ['handoff', 'observation']],
];
const LABEL: Record<MemoryKind, string> = {
  denial: '否定・訂正',
  rule: 'ルール',
  exception: '例外',
  decision: '判断',
  handoff: '引き継ぎ',
  observation: '観測',
};
const BODY_CHARS = 300;

export const clampContextTokens = (value: number | undefined) => Math.min(8000, Math.max(200, value ?? 1500));

/**
 * What an AI should know before working in a project, read from D1 alone: denials, rules and exceptions first, then
 * decisions, then handoffs and observations, each the current approved version the caller may read, and the Skills the
 * caller may use. A topic keeps only memories that name it. Lines are added until `maxTokens` (counted as characters,
 * which overestimates) would be passed. No model is called, so nothing needs consent or budget.
 */
export async function projectContext(
  env: MemoryEnv,
  user: AuthUser,
  o: { projectId: number; topic?: string; maxTokens?: number; skills?: boolean }
) {
  denyLink(user);
  const maxTokens = clampContextTokens(o.maxTokens);
  const now = nowSql();
  const db = orm(env.DB);
  const [rows, [project]] = await Promise.all([
    db.all<MemoryRecord>(sql`SELECT sm.*, ${RECORD(user)}
      WHERE sm.project_id = ${o.projectId} AND ${audience(user)} AND ${current(now)}
      ORDER BY sm.authority = 'user_confirmed' DESC, sm.updated_at DESC, sm.id DESC LIMIT 200`),
    db.all<{ project_key: string }>(
      sql`SELECT p.project_key FROM projects p WHERE p.id = ${o.projectId} AND ${visibleProjectsWhere(user, sql`p.id`)}`
    ),
  ]);
  if (!(project as { project_key: string } | undefined)) throw new MemoryError('プロジェクトが見つかりません', 404, 'NOT_FOUND');
  const units = contentUnits(o.topic ?? '');
  const relevance = (m: MemoryRecord) => (units.length ? coverage(units, `${m.title}\n${m.body}\n${m.applies_to}`) : 1);
  const { skills } = o.skills === false ? { skills: [] } : await listSkills(env, user, { projectId: o.projectId, q: undefined });
  const lines = [`# ${project.project_key} の文脈${o.topic ? `（${o.topic.slice(0, 100)}）` : ''}`];
  let used = lines[0].length;
  let truncated = false;
  const memoryIds: number[] = [];
  const add = (line: string) => {
    if (used + line.length + 1 > maxTokens) return !(truncated = true);
    lines.push(line);
    used += line.length + 1;
    return true;
  };
  for (const [title, kinds] of SECTIONS) {
    const picked = rows
      .filter((m) => kinds.includes(m.kind) && relevance(m) > 0)
      .sort((a, b) => relevance(b) - relevance(a) || kinds.indexOf(a.kind) - kinds.indexOf(b.kind));
    if (!picked.length || !add(`## ${title}`)) continue;
    for (const m of picked) {
      const source = [m.source_issue_key, m.source_wiki_name && `Wiki「${m.source_wiki_name}」`, m.source_document_title]
        .filter(Boolean)
        .join(' / ');
      const line = `- [M${m.id} v${m.version} ${LABEL[m.kind]}${m.authority === 'candidate' ? '・候補由来' : ''}] ${m.title}: ${m.body.replace(/\s+/g, ' ').slice(0, BODY_CHARS)}${source ? `（出典: ${source}）` : ''}`;
      if (add(line)) memoryIds.push(m.id);
    }
  }
  const usable = skills.filter((s) => s.usable && (!units.length || coverage(units, `${s.title}\n${s.description ?? ''}`) > 0));
  const skillIds: number[] = [];
  if (usable.length && add('## 使える Skills（get_skill で手順を取得）'))
    for (const s of usable) if (add(`- [S${s.id}] ${s.title}: ${(s.description ?? '').slice(0, 200)}`)) skillIds.push(s.id);
  return {
    project_id: o.projectId,
    topic: o.topic ?? null,
    max_tokens: maxTokens,
    used_tokens: used,
    truncated,
    memory_ids: memoryIds,
    skill_ids: skillIds,
    text: lines.join('\n'),
  };
}
