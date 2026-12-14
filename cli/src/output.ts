import { valueAt } from '../../spec/client.ts';

/** Code point ranges a terminal draws two cells wide: CJK, kana, Hangul, full-width forms and pictographs. */
const WIDE: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2e80, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe4f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x1f300, 0x1faff],
  [0x20000, 0x3fffd],
];

function cellsOf(char: string): number {
  const code = char.codePointAt(0)!;
  // Combining marks and variation selectors take no cell of their own.
  if ((code >= 0x300 && code <= 0x36f) || (code >= 0xfe00 && code <= 0xfe0f) || code === 0x200d) return 0;
  return WIDE.some(([from, to]) => code >= from && code <= to) ? 2 : 1;
}

/** The number of terminal cells a text takes. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) width += cellsOf(char);
  return width;
}

const MAX_CELL_WIDTH = 60;

const isScalar = (value: unknown): value is string | number | boolean | bigint | null | undefined =>
  value === null ||
  value === undefined ||
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean' ||
  typeof value === 'bigint';

function truncate(text: string, max: number): string {
  if (displayWidth(text) <= max) return text;
  let out = '';
  let width = 0;
  for (const char of text) {
    width += cellsOf(char);
    if (width > max - 3) break;
    out += char;
  }
  return `${out}...`;
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  const isList = Array.isArray(value) && value.every(isScalar);
  // A column can name an inherited function, which has no JSON text.
  const text = isList ? value.join(', ') : isScalar(value) ? String(value) : typeof value === 'object' ? JSON.stringify(value) : '';
  return truncate(text.replace(/\s+/g, ' ').trim(), MAX_CELL_WIDTH);
}

/** A table with one line per row. A column is a property name or a dotted path. */
export function renderTable(rows: readonly unknown[], columns: readonly string[]): string {
  const table = [
    columns.map((column) => column.toUpperCase()),
    ...rows.map((row) => columns.map((column) => cellText(valueAt(row, column)))),
  ];
  const widths = columns.map((_, index) => Math.max(...table.map((line) => displayWidth(line[index]))));
  return table
    .map((line) =>
      line
        .map((cell, index) => (index === line.length - 1 ? cell : cell + ' '.repeat(widths[index] - displayWidth(cell))))
        .join('  ')
        .trimEnd()
    )
    .join('\n');
}

const isEmpty = (value: unknown): boolean =>
  value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);

function describeEntry(label: string, value: unknown, indent: string): string[] {
  if (Array.isArray(value)) {
    if (value.every(isScalar)) return [`${indent}${label}: ${value.join(', ')}`];
    return [`${indent}${label}:`, ...value.flatMap((item) => describeItem(item, `${indent}  `))];
  }
  if (typeof value === 'object' && value !== null) return [`${indent}${label}:`, ...describeLines(value, `${indent}  `)];
  const text = String(value);
  if (!text.includes('\n')) return [`${indent}${label}: ${text}`];
  return [`${indent}${label}: |`, ...text.split('\n').map((line) => `${indent}  ${line}`.trimEnd())];
}

function describeItem(item: unknown, indent: string): string[] {
  if (isScalar(item)) return [`${indent}- ${String(item)}`];
  const lines = describeLines(item, `${indent}  `);
  if (lines.length === 0) return [];
  return [`${indent}- ${lines[0].trimStart()}`, ...lines.slice(1)];
}

function describeLines(value: unknown, indent: string): string[] {
  return Object.entries(value as Record<string, unknown>)
    .filter(([, inner]) => !isEmpty(inner))
    .flatMap(([key, inner]) => describeEntry(key, inner, indent));
}

/** A readable, indented rendering of an answer. Empty values are left out: `--json` shows everything. */
export function describe(value: unknown): string {
  if (isScalar(value)) return String(value ?? '');
  if (Array.isArray(value)) return value.flatMap((item) => describeItem(item, '')).join('\n');
  return describeLines(value, '').join('\n');
}
