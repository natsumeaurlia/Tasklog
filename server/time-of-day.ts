import * as v from 'valibot';
import { INVALID_TIME_RANGE, reversedTimes, type IssueSchedule } from '../spec/issue-dates.ts';
import { asText } from './http.ts';

export type TimeField = 'start_time' | 'due_time';
type Resolved =
  | { error: { code: 'INVALID_TIME' | 'TIME_WITHOUT_DATE' | 'INVALID_TIME_RANGE'; message: string }; value?: undefined }
  | { error: null; value: Partial<Record<TimeField, string>> };

export const DATE_TIME_PAIRS = [
  { date: 'start_date', time: 'start_time', label: '開始' },
  { date: 'due_date', time: 'due_time', label: '期限' },
] as const;

/** A due date without a time sorts after the timed ones of its day, whichever the direction. */
export const dueTimeOrderSql = (dir: 'ASC' | 'DESC') => `(i.due_time = '') ASC, i.due_time ${dir}`;

const TimeOfDay = v.pipe(v.string(), v.isoTime());
// isoDate takes any day up to 31 in any month, and Date carries such a day over into the next month.
const dayExists = (day: string) => new Date(day).getUTCDate() === Number(day.slice(-2));
const IssueDate = v.pipe(v.string(), v.isoDate(), v.check(dayExists));

export const isTimeOfDay = (value: unknown): value is string => v.is(TimeOfDay, value);
/** A day that exists, as `YYYY-MM-DD`: the only kind of date that can carry a time. */
export const isIssueDate = (raw: unknown): raw is string => v.is(IssueDate, raw);

/** The times to store once `body` is applied to `current`: a time needs its date, and goes when the date is emptied. */
export function resolveTimes(current: IssueSchedule, body: Record<string, unknown>): Resolved {
  const value: Partial<Record<TimeField, string>> = {};
  const next: IssueSchedule = { ...current };
  for (const { date, time, label } of DATE_TIME_PAIRS) {
    if (body[date] === undefined && body[time] === undefined) continue;
    const asked = body[time] === null ? '' : body[time];
    if (asked !== undefined && asked !== '' && !isTimeOfDay(asked)) {
      return { error: { code: 'INVALID_TIME', message: '時刻は HH:MM の形式で入力してください（例: 09:30）' } };
    }
    const nextDate = asText((body[date] !== undefined ? body[date] : current[date]) || '');
    const nextTime = asked !== undefined ? asked : nextDate ? current[time] || '' : '';
    if (nextTime && !isIssueDate(nextDate)) {
      return { error: { code: 'TIME_WITHOUT_DATE', message: `${label}時刻を付けるには${label}日を入力してください` } };
    }
    next[date] = nextDate;
    next[time] = value[time] = nextTime;
  }
  if (Object.keys(value).length && reversedTimes(next)) {
    return { error: { code: 'INVALID_TIME_RANGE', message: INVALID_TIME_RANGE } };
  }
  return { error: null, value };
}
