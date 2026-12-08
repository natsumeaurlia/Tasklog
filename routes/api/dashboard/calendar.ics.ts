import { defineHandler } from 'void';
import { requireAuth } from '#server/auth.ts';
import { apiContext } from '#server/context.ts';
import { visibleProjects } from '#server/projects.ts';
import type { IssueRow } from '#server/types.ts';

type CalendarIssue = Pick<IssueRow, 'issue_key' | 'summary' | 'start_date' | 'due_date' | 'due_time'> & { project_name: string };

// iCalendar (.ics) export for "カレンダー取込"
export const GET = defineHandler(async (c) => {
  const { env } = apiContext(c);
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const visible = visibleProjects(user, 'p.id');
  const { results } = await env.DB.prepare(
    `SELECT i.issue_key, i.summary, i.start_date, i.due_date, i.due_time, p.name as project_name
       FROM issues i
       JOIN projects p ON p.id = i.project_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE (i.assignee_id = ? OR EXISTS (SELECT 1 FROM issue_assignees ia WHERE ia.issue_id = i.id AND ia.role = 'assignee' AND ia.user_id = ?))
         AND COALESCE(st.is_closed, 0) = 0 AND i.due_date != '' AND ${visible.sql}
       ORDER BY i.due_date ASC LIMIT 100`
  )
    .bind(user.id, user.id, ...visible.params)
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
      // Still an all-day event: the time has no time zone, so it only goes in the title.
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
