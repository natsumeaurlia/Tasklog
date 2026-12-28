export type IssueSchedule = Partial<Record<'start_date' | 'due_date' | 'start_time' | 'due_time', string | null>>;

export const INVALID_TIME_RANGE = '期限日時を開始日時より前に設定することはできません';

/** Date-only endpoints have no implicit time of day. */
export function reversedTimes({ start_date, start_time, due_date, due_time }: IssueSchedule): boolean {
  if (!start_date || !due_date || !start_time || !due_time) return false;
  return due_date < start_date || (due_date === start_date && due_time < start_time);
}
