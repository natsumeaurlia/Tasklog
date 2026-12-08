/**
 * The optional time of day on the start and due dates of issues and checklist items. A time is `HH:MM` on the
 * 24-hour clock, stored as typed with no time zone, like the dates. '' means the date has no time.
 */

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export type TimeField = 'start_time' | 'due_time';
export type TimeErrorCode = 'INVALID_TIME' | 'TIME_WITHOUT_DATE';
export type TimeError = { code: TimeErrorCode; message: string };
type Checked<T> = { error: TimeError; value?: undefined } | { error: null; value: T };

/** Each date that can carry a time, and the word its messages use. */
export const DATE_TIME_PAIRS = [
  { date: 'start_date', time: 'start_time', label: '開始' },
  { date: 'due_date', time: 'due_time', label: '期限' },
] as const;

const INVALID_TIME: TimeError = { code: 'INVALID_TIME', message: '時刻は HH:MM の形式で入力してください（例: 09:30）' };

export function isTimeOfDay(value: unknown): value is string {
  return typeof value === 'string' && TIME_RE.test(value);
}

function isEmptyDate(date: unknown): boolean {
  return String(date ?? '') === '';
}

/** `undefined` when the time was not sent, '' to take it off, or the time. Anything else is `INVALID_TIME`. */
export function parseTimeOfDay(value: unknown): Checked<string | undefined> {
  if (value === undefined) return { error: null, value: undefined };
  if (value === null || value === '') return { error: null, value: '' };
  if (isTimeOfDay(value)) return { error: null, value };
  return { error: INVALID_TIME };
}

/**
 * The time columns a write sets, from the dates and times `body` carries and the values `current` holds now. A time
 * needs its date: one sent for an empty date is `TIME_WITHOUT_DATE`, and emptying a date takes its time off too.
 * A body that sends only a date leaves the time as it is.
 */
export function resolveTimes(
  current: Partial<Record<'start_date' | 'due_date' | TimeField, unknown>>,
  body: Record<string, unknown>
): Checked<Partial<Record<TimeField, string>>> {
  const changes: Partial<Record<TimeField, string>> = {};
  for (const { date, time, label } of DATE_TIME_PAIRS) {
    if (body[date] === undefined && body[time] === undefined) continue;
    const parsed = parseTimeOfDay(body[time]);
    if (parsed.error !== null) return parsed;
    const nextDate = body[date] !== undefined ? body[date] : current[date];
    if (isEmptyDate(nextDate)) {
      if (parsed.value) {
        return { error: { code: 'TIME_WITHOUT_DATE', message: `${label}時刻を付けるには${label}日を入力してください` } };
      }
      changes[time] = '';
    } else if (parsed.value !== undefined) {
      changes[time] = parsed.value;
    }
  }
  return { error: null, value: changes };
}

/**
 * The SET clause of a time column, with one `?` for the time. A write that leaves the date alone sets the time only
 * while the date is still there, as another request may have emptied it since the date was read.
 */
export function timeSetSql(time: TimeField, dateSent: boolean): string {
  const date = time === 'start_time' ? 'start_date' : 'due_date';
  return dateSent ? `${time} = ?` : `${time} = CASE WHEN ${date} = '' THEN '' ELSE ? END`;
}

/** For imported data: the time when it is `HH:MM` and its date is set, otherwise ''. */
export function importedTime(time: unknown, date: unknown): string {
  return isTimeOfDay(time) && !isEmptyDate(date) ? time : '';
}

/** The due time to order by after the due date: a date without a time is due by the end of that day, so it comes last. */
export const DUE_TIME_ORDER = "CASE WHEN i.due_time = '' THEN '24:00' ELSE i.due_time END";
