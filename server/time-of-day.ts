export type TimeField = 'start_time' | 'due_time';
type Resolved =
  | { error: { code: 'INVALID_TIME' | 'TIME_WITHOUT_DATE'; message: string }; value?: undefined }
  | { error: null; value: Partial<Record<TimeField, string>> };

export const DATE_TIME_PAIRS = [
  { date: 'start_date', time: 'start_time', label: '開始' },
  { date: 'due_date', time: 'due_time', label: '期限' },
] as const;

/** A due date without a time sorts after the timed ones of its day, whichever the direction. */
export const dueTimeOrderSql = (dir: 'ASC' | 'DESC') => `(i.due_time = '') ASC, i.due_time ${dir}`;

export const isTimeOfDay = (value: unknown): value is string => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

/** A day that exists, as `YYYY-MM-DD`: the only kind of date that can carry a time. */
export function isIssueDate(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const ms = Date.parse(raw);
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(raw);
}

/** The times to store once `body` is applied to `current`: a time needs its date, and goes when the date is emptied. */
export function resolveTimes(
  current: Partial<Record<'start_date' | 'due_date' | TimeField, string | null>>,
  body: Record<string, unknown>
): Resolved {
  const value: Partial<Record<TimeField, string>> = {};
  for (const { date, time, label } of DATE_TIME_PAIRS) {
    if (body[date] === undefined && body[time] === undefined) continue;
    const asked = body[time] === null ? '' : body[time];
    if (asked !== undefined && asked !== '' && !isTimeOfDay(asked)) {
      return { error: { code: 'INVALID_TIME', message: '時刻は HH:MM の形式で入力してください（例: 09:30）' } };
    }
    const nextDate = String((body[date] !== undefined ? body[date] : current[date]) || '');
    const nextTime = asked !== undefined ? asked : nextDate ? current[time] || '' : '';
    if (nextTime && !isIssueDate(nextDate)) {
      return { error: { code: 'TIME_WITHOUT_DATE', message: `${label}時刻を付けるには${label}日を入力してください` } };
    }
    value[time] = nextTime;
  }
  return { error: null, value };
}
