import { esc, type ApiData } from '../api.ts';

export function releasePath(projectKey: string, id: string) {
  return '/projects/' + encodeURIComponent(projectKey) + '/releases?release=' + encodeURIComponent(id);
}

type Point = { date: string; remaining: number };
type Marker = { published_at: string; tag: string };

// Day boundaries match the UTC dates in the issue history. Include a late
// publication in the axis even when the planned finish was earlier.
export function burndownChart(data: ApiData, markers: Marker[], compact = false): string {
  const series: Point[] = data.series;
  const plan = data.milestone;
  const width = compact ? 310 : 460;
  const height = compact ? 134 : 152;
  const left = 30,
    right = width - 24,
    top = 25,
    bottom = height - 24;
  const dates = markers.map((m) => m.published_at.slice(0, 10));
  const days = [plan.start_date, plan.release_due_date, series[0]?.date, series.at(-1)?.date, ...dates]
    .filter((day): day is string => Boolean(day && Number.isFinite(Date.parse(day))))
    .sort();
  if (!series.length || !days.length) return '';
  const start = Date.parse(days[0]);
  const end = Date.parse(days.at(-1)!);
  const high = Math.max(1, data.total, ...series.map((p) => p.remaining));
  const x = (day: string) => left + Math.round(((Date.parse(day) - start) / Math.max(1, end - start)) * (right - left));
  const y = (count: number) => bottom - Math.round((count / high) * (bottom - top));
  const points = series.map((p) => `${x(p.date)},${y(p.remaining)}`).join(' ');
  const first = series[0],
    last = series.at(-1)!;
  const dateLabel = (day: string) => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
  const ticks = [days[0], days.at(-1)!];
  for (const date of [...dates, series[Math.floor(series.length / 2)].date]) {
    if (ticks.every((t) => Math.abs(x(t) - x(date)) > 46)) ticks.push(date);
  }
  const step = Math.max(1, Math.ceil(high / 4));
  const lines = [0];
  for (let n = step; n < high; n += step) if (y(n) - top >= 14) lines.push(n);
  lines.push(high);
  const mark = dates[0];
  const aria = `${plan.name} のバーンダウンチャート。${last.date} 時点で残り ${last.remaining} 件`;
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(aria)}" style="width:100%;max-height:${compact ? 166 : 230}px;display:block;font-size:10px;fill:var(--text-secondary);font-variant-numeric:tabular-nums">
    ${lines.map((n) => `<line x1="${left}" x2="${right}" y1="${y(n)}" y2="${y(n)}" stroke="var(--border-light)"/><text x="${left - 6}" y="${y(n) + 3}" text-anchor="end">${n}</text>`).join('')}
    ${plan.start_date && plan.release_due_date ? `<line x1="${x(plan.start_date)}" y1="${y(data.total)}" x2="${x(plan.release_due_date)}" y2="${bottom}" stroke="var(--border)" stroke-dasharray="4 3"/>` : ''}
    <polygon points="${x(first.date)},${bottom} ${points} ${x(last.date)},${bottom}" fill="var(--brand-primary)" fill-opacity=".1"/>
    <polyline points="${points}" fill="none" stroke="var(--brand-primary)" stroke-linejoin="round" stroke-width="2"/>
    ${[...new Set(dates)].map((day) => `<line x1="${x(day)}" x2="${x(day)}" y1="${top - 5}" y2="${bottom}" stroke="#087c70" stroke-width="1.4" stroke-dasharray="3 3"><title>${esc(day)} 公開</title></line>`).join('')}
    ${mark ? `<text x="${Math.min(right - 48, Math.max(left + 48, x(mark)))}" y="13" text-anchor="middle" font-weight="700" fill="#08675e">${esc(markers[0].tag.length <= 12 ? markers[0].tag : dateLabel(mark))} 公開</text>` : ''}
    ${(series.length <= 45 ? series : [last]).map((p) => `<circle cx="${x(p.date)}" cy="${y(p.remaining)}" r="${p === last ? 3.7 : 2.3}" fill="var(--brand-primary)" stroke="var(--surface)"><title>${esc(p.date)} 残り ${p.remaining} 件</title></circle>`).join('')}
    ${[...new Set(ticks)].map((day) => `<text x="${x(day)}" y="${height - 7}" text-anchor="middle" font-weight="${dates.includes(day) ? 700 : 400}">${dateLabel(day)}</text>`).join('')}
  </svg>`;
}
