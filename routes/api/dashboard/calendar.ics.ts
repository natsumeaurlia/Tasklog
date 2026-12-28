import { defineHandler } from 'void';
import { ASSIGNED_TO_USER, assignmentCandidates, selectIssueRows } from '#server/issue-selection.ts';
import { requireAuth } from '#server/auth.ts';
import { addDaysYmd } from '#server/dashboard.ts';
import { visibleJoinedProject } from '#server/projects.ts';
import { isIssueDate } from '#server/time-of-day.ts';
import type { IssueRow } from '#server/types.ts';

type CalendarIssue = Pick<IssueRow, 'issue_key' | 'summary' | 'due_time'> & { project_name: string; due_date: string };
const pageSize = 500;

function calendarText(value: string) {
  return value.replace(/[\r\n]+/g, ' ').replace(/[\\;,]/g, '\\$&');
}

// iCalendar (.ics) export for "カレンダー取込"
export const GET = defineHandler(async (c) => {
  const { denied, user } = requireAuth(c.get('currentUser'));
  if (denied) return denied;
  const visible = visibleJoinedProject(user);
  const candidates = assignmentCandidates(user);
  const readPage = async (after?: CalendarIssue) => {
    const query = selectIssueRows({
      select: (ids) => `SELECT i.issue_key, i.summary, i.due_date, i.due_time, p.name as project_name
       FROM issues i
       JOIN projects p ON p.id = i.project_id
       LEFT JOIN statuses st ON st.id = i.status_id
       WHERE ${ASSIGNED_TO_USER}
         AND COALESCE(st.is_closed, 0) = 0 AND i.due_date != '' AND ${visible.sql}
         ${after ? 'AND (i.due_date, i.issue_key) > (?, ?)' : ''} ${ids}`,
      pageOrder: 'i.due_date ASC, i.issue_key ASC',
      candidates,
      params: [user.id, user.id, ...visible.params, ...(after ? [after.due_date, after.issue_key] : [])],
      limit: pageSize,
    });
    const { results } = await c.env.DB.prepare(query.sql)
      .bind(...query.params)
      .all<CalendarIssue>();
    return results;
  };

  // The unique issue key disambiguates deadlines that straddle two pages.
  const first = await readPage();
  const encoder = new TextEncoder();
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  let after: CalendarIssue | undefined;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const page = after ? await readPage(after) : first;
      const lines = after
        ? []
        : ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Tasklog//Calendar//JA', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:Tasklog 自分の課題'];
      for (const r of page) {
        if (!isIssueDate(r.due_date)) continue;
        // Times carry no time zone. Export one all-day event with an exclusive end.
        lines.push(
          'BEGIN:VEVENT',
          `UID:${r.issue_key}@tasklog`,
          `DTSTAMP:${stamp}`,
          `DTSTART;VALUE=DATE:${r.due_date.replaceAll('-', '')}`,
          // DATE with no DTEND lasts one day. The day after 9999-12-31 is outside the four-digit year range.
          ...(r.due_date === '9999-12-31' ? [] : [`DTEND;VALUE=DATE:${addDaysYmd(r.due_date, 1).replaceAll('-', '')}`]),
          `SUMMARY:[${r.issue_key}] ${calendarText(r.summary)}${r.due_time ? `（期限 ${r.due_time}）` : ''}`,
          `DESCRIPTION:Project: ${calendarText(r.project_name)}`,
          'END:VEVENT'
        );
      }
      after = page.at(-1);
      if (page.length < pageSize) lines.push('END:VCALENDAR');
      controller.enqueue(encoder.encode(lines.length ? lines.join('\r\n') + '\r\n' : ''));
      if (page.length < pageSize) controller.close();
    },
  });
  return new Response(body, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'attachment; filename="tasklog-my-issues.ics"',
    },
  });
});
