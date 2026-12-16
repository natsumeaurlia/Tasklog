import { defineHandler } from 'void';
import { ASSIGNED_TO_USER, assignmentCandidates, selectIssueRows } from '#server/issue-selection.ts';
import { requireAuth } from '#server/auth.ts';
import { visibleJoinedProject } from '#server/projects.ts';
import type { IssueRow } from '#server/types.ts';

type CalendarIssue = Pick<IssueRow, 'issue_key' | 'summary' | 'start_date' | 'due_date' | 'due_time'> & { project_name: string };

// iCalendar (.ics) export for "カレンダー取込"
export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const visible = visibleJoinedProject(user);
  const query = selectIssueRows({
    select: (ids) => `SELECT i.issue_key, i.summary, i.start_date, i.due_date, i.due_time, p.name as project_name
       FROM issues i
       JOIN projects p ON p.id = i.project_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE ${ASSIGNED_TO_USER}
         AND COALESCE(st.is_closed, 0) = 0 AND i.due_date != '' AND ${visible.sql} ${ids}`,
    pageOrder: 'i.due_date ASC, i.issue_key ASC',
    candidates: assignmentCandidates(user),
    params: [user.id, user.id, ...visible.params],
    limit: 100,
  });
  const { results } = await c.env.DB.prepare(query.sql)
    .bind(...query.params)
    .all<CalendarIssue>();
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Tasklog//Calendar//JA',
    'CALSCALE:GREGORIAN',
    'X-WR-CALNAME:Tasklog 自分の課題',
  ];
  for (const r of results) {
    const dt = (r.due_date || '').replace(/-/g, '');
    if (!/^\d{8}$/.test(dt)) continue;
    lines.push(
      'BEGIN:VEVENT',
      `UID:${r.issue_key}@tasklog`,
      `DTSTART;VALUE=DATE:${dt}`,
      `DTEND;VALUE=DATE:${dt}`,
      // Keep all-day VEVENT because issue times carry no time zone.
      `SUMMARY:[${r.issue_key}] ${(r.summary || '').replace(/[\r\n]+/g, ' ')}${r.due_time ? `（期限 ${r.due_time}）` : ''}`,
      `DESCRIPTION:Project: ${(r.project_name || '').replace(/[\r\n]+/g, ' ')}`,
      'END:VEVENT'
    );
  }
  lines.push('END:VCALENDAR');
  return new Response(lines.join('\r\n'), {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'attachment; filename="tasklog-my-issues.ics"',
    },
  });
});
