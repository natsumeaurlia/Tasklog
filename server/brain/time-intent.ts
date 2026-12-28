// Japanese and English dates and periods in a question, read by rule in Asia/Tokyo and turned into UTC
// 'YYYY-MM-DD HH:MM:SS' bounds. Nothing here is stored or sent anywhere.
// Period reading follows rahilp/second-brain-cloudflare (src/text/temporal.ts).
// Copyright (c) 2026 Rahil Pirani, MIT License.
type Range = [start: number, end: number];
type Edge = 'from' | 'to' | 'before' | 'at';

export interface TimeIntent {
  cleanedQuery: string;
  /** Inclusive lower bound. */
  from: string | null;
  /** Exclusive upper bound. */
  to: string | null;
  asOf: string | null;
  release: { tag: string; edge: Edge | 'near' } | null;
  history: boolean;
  matched: string[];
}

const JST_MS = 9 * 3_600_000;
const DAY_MS = 86_400_000;
const sqlTime = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const midnight = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) - JST_MS;
const day = (y: number, m: number, d: number): Range | null => {
  const start = midnight(y, m, d);
  return m >= 1 && m <= 12 && new Date(start + JST_MS).getUTCDate() === d ? [start, start + DAY_MS] : null;
};
const month = (y: number, m: number): Range | null => (m >= 1 && m <= 12 ? [midnight(y, m, 1), midnight(y, m + 1, 1)] : null);
const year = (y: number): Range => [midnight(y, 1, 1), midnight(y + 1, 1, 1)];

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_NAME =
  '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const monthOf = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;

type Reader = (m: RegExpExecArray, now: { y: number; m: number; d: number; dow: number; today: number }) => Range | null;

const UNITS: Record<string, 'day' | 'week' | 'month' | 'year'> = {
  日: 'day',
  週間: 'week',
  か月: 'month',
  ヶ月: 'month',
  カ月: 'month',
  年: 'year',
  day: 'day',
  week: 'week',
  month: 'month',
  year: 'year',
};

function ago(n: number, unit: string, now: Parameters<Reader>[1]): Range {
  const kind = UNITS[unit.toLowerCase().replace(/s$/, '')];
  if (kind === 'day') return [now.today - n * DAY_MS, now.today - (n - 1) * DAY_MS];
  if (kind === 'week') return [now.today - 7 * n * DAY_MS, now.today - 7 * (n - 1) * DAY_MS];
  if (kind === 'month') return [midnight(now.y, now.m - n, 1), midnight(now.y, now.m - n + 1, 1)];
  return year(now.y - n);
}

const week = (now: Parameters<Reader>[1], shift: number): Range => {
  const monday = now.today - ((now.dow + 6) % 7) * DAY_MS + shift * 7 * DAY_MS;
  return [monday, monday + 7 * DAY_MS];
};
const relative = (now: Parameters<Reader>[1], unit: string, shift: number): Range =>
  unit === 'week' || unit === '週'
    ? week(now, shift)
    : unit === 'month' || unit === '月'
      ? [midnight(now.y, now.m + shift, 1), midnight(now.y, now.m + shift + 1, 1)]
      : year(now.y + shift);

const PATTERNS: [RegExp, Reader][] = [
  [/(?<!\d)(\d{4})[年/.-](\d{1,2})[月/.-](\d{1,2})日?/g, (m) => day(+m[1], +m[2], +m[3])],
  [/(?<![\w-])((?:19|20)\d{2})(\d{2})(\d{2})(?![\w-])/g, (m) => day(+m[1], +m[2], +m[3])],
  [/(?<!\d)(\d{4})年(\d{1,2})月(?![末初頭中\d])/g, (m) => month(+m[1], +m[2])],
  [/(?<!\d)(\d{4})[/-](\d{1,2})(?![\d/-])/g, (m) => month(+m[1], +m[2])],
  [/(?<!\d)(\d{4})年(?![\d度])/g, (m) => year(+m[1])],
  [/(?<![\d/])(\d{1,2})月(\d{1,2})日/g, (m, now) => day(now.y, +m[1], +m[2])],
  [/(?<![\d/.])(\d{1,2})\/(\d{1,2})(?![\d/])/g, (m, now) => day(now.y, +m[1], +m[2])],
  [/(?<![\d/])(\d{1,2})月(?![末初頭中曜\d])/g, (m, now) => month(now.y, +m[1])],
  [new RegExp(`\\b${MONTH_NAME}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'gi'), (m) => day(+m[3], monthOf(m[1]), +m[2])],
  [new RegExp(`\\b${MONTH_NAME}\\.?\\s+(\\d{4})\\b`, 'gi'), (m) => month(+m[2], monthOf(m[1]))],
  [/\b(?:in|during)\s+((?:19|20)\d{2})\b/gi, (m) => year(+m[1])],
  [/今日|本日|\btoday\b/gi, (_, now) => [now.today, now.today + DAY_MS]],
  [/一昨日|おととい/g, (_, now) => [now.today - 2 * DAY_MS, now.today - DAY_MS]],
  [/昨日|\byesterday\b/gi, (_, now) => [now.today - DAY_MS, now.today]],
  [
    /(先|今|前)(週|月)|(去|昨|今|本)年/g,
    (m, now) => relative(now, m[2] || '年', m[1] === '先' || m[1] === '前' || m[3] === '去' || m[3] === '昨' ? -1 : 0),
  ],
  [/\b(last|previous|this)\s+(week|month|year)\b/gi, (m, now) => relative(now, m[2].toLowerCase(), m[1].toLowerCase() === 'this' ? 0 : -1)],
  [/(\d{1,3})\s*(日|週間|か月|ヶ月|カ月|年)前/g, (m, now) => ago(+m[1], m[2], now)],
  [/\b(\d{1,3})\s+(days?|weeks?|months?|years?)\s+ago\b/gi, (m, now) => ago(+m[1], m[2], now)],
  [
    /(?:直近|過去|ここ)(\d{1,3})日(?:間)?|\b(?:past|last)\s+(\d{1,3})\s+days\b/gi,
    (m, now) => [now.today - +(m[1] || m[2]) * DAY_MS, now.today + DAY_MS],
  ],
];

const EDGE_AFTER = /^\s*の?\s*(以降|から|より後|以前|まで|より前|時点|当時|の頃|頃)/;
const EDGE_BEFORE = /\b(since|after|from|before|until|till|to|by|as of)\s+$/i;
const EDGES: Record<string, Edge> = {
  以降: 'from',
  から: 'from',
  より後: 'from',
  since: 'from',
  after: 'from',
  from: 'from',
  以前: 'to',
  まで: 'to',
  until: 'to',
  till: 'to',
  to: 'to',
  by: 'to',
  より前: 'before',
  before: 'before',
  時点: 'at',
  当時: 'at',
  の頃: 'at',
  頃: 'at',
  'as of': 'at',
};
const RELEASE = /(?<![\w.])v(\d+\.\d+(?:\.\d+)?)(?![\w.])/gi;
const HISTORY = /経緯|変更前|以前は|いつから|履歴|\bhistory\b/i;

interface Found {
  start: number;
  end: number;
  range: Range | null;
  edge: Edge | null;
  release?: string;
}

/** Periods, points in time and release tags named in `query`; `cleanedQuery` is the question without them. */
export function parseTimeIntent(query: string, nowMs = Date.now()): TimeIntent {
  const local = new Date(nowMs + JST_MS);
  const now = { y: local.getUTCFullYear(), m: local.getUTCMonth() + 1, d: local.getUTCDate(), dow: local.getUTCDay(), today: 0 };
  now.today = midnight(now.y, now.m, now.d);
  const found: Found[] = [];
  const add = (start: number, text: string, range: Range | null, release?: string) => {
    let end = start + text.length;
    if (found.some((f) => start < f.end && end > f.start)) return;
    const after = EDGE_AFTER.exec(query.slice(end));
    const before = EDGE_BEFORE.exec(query.slice(0, start));
    const edge = after ? EDGES[after[1]] : before ? EDGES[before[1].toLowerCase()] : null;
    if (after) end += after[0].length;
    found.push({ start: before && !after ? start - before[0].length : start, end, range, edge, release });
  };
  for (const [pattern, read] of PATTERNS) for (const m of query.matchAll(pattern)) add(m.index, m[0], read(m, now));
  for (const m of query.matchAll(RELEASE)) add(m.index, m[0], null, `v${m[1]}`);
  found.sort((a, b) => a.start - b.start);

  const intent: TimeIntent = {
    cleanedQuery: query,
    from: null,
    to: null,
    asOf: null,
    release: null,
    history: HISTORY.test(query),
    matched: [],
  };
  const dated = found.filter((f) => f.range);
  const [first, second] = [dated.at(0), dated.at(1)];
  if (first && second && first.edge === 'from' && second.edge === 'to')
    [intent.from, intent.to] = [sqlTime(first.range![0]), sqlTime(second.range![1])];
  else if (first) {
    const [start, end] = first.range!;
    if (first.edge === 'at') intent.asOf = sqlTime(end - 1000);
    else {
      intent.from = first.edge === 'to' || first.edge === 'before' ? null : sqlTime(start);
      intent.to = first.edge === 'from' ? null : sqlTime(first.edge === 'before' ? start : end);
    }
  }
  const release = found.find((f) => f.release);
  if (release) intent.release = { tag: release.release!, edge: release.edge ?? 'near' };
  const removed = found.filter((f) => f.range || f.edge);
  if (!removed.length) return intent;
  intent.matched = removed.map((f) => query.slice(f.start, f.end).trim());
  let cleaned = '';
  let at = 0;
  for (const f of removed) [cleaned, at] = [cleaned + query.slice(at, f.start) + ' ', f.end];
  intent.cleanedQuery = (cleaned + query.slice(at)).replace(/\s+/g, ' ').trim();
  return intent;
}
