// Weighted reciprocal rank fusion, floor-bounded recency, query intent, lookup tokens and MMR follow
// rahilp/second-brain-cloudflare (src/recall/rrf.ts, src/recall/math.ts, src/recall/query-profile.ts,
// src/recall/model-reranker.ts). Copyright (c) 2026 Rahil Pirani, MIT License.
import { cjkBigrams, normalizeJapanese, segmentNormalizedRuns } from '../jp-search.ts';
import type { MemoryKind } from '../types.ts';

export interface Arm {
  name: string;
  weight: number;
  /** Best first. An item weight scales the arm weight for that item. */
  ids: readonly (number | { id: number; weight: number })[];
}

export interface Fused {
  id: number;
  score: number;
  legs: string[];
}

export function weightedRrfFuse(arms: readonly Arm[], k = 10): Fused[] {
  const fused = new Map<number, Fused>();
  for (const arm of arms) {
    const seen = new Set<number>();
    for (const item of arm.ids) {
      const { id, weight } = typeof item === 'number' ? { id: item, weight: 1 } : item;
      if (seen.has(id)) continue;
      seen.add(id);
      const entry = fused.get(id) ?? { id, score: 0, legs: [] };
      entry.score += (arm.weight * weight) / (k + seen.size);
      entry.legs.push(arm.name);
      fused.set(id, entry);
    }
  }
  return [...fused.values()].sort((a, b) => b.score - a.score || a.id - b.id);
}

/**
 * A token naming one thing exactly, which full text already answers: `#` or `_`, a digit beside a letter (v1.2), a
 * hyphen-joined id or date with a numeric part (TASKLOG-38, 2026-12-19), or a dotted file name or version (config.yaml).
 */
export function lookupShaped(token: string): boolean {
  const t = token.replace(/[.,;:!?)\]"']+$/u, '');
  if (/[#_]/.test(t) || /\p{L}\d|\d\p{L}/u.test(t)) return true;
  const parts = t.split('-').filter(Boolean);
  const numeric = parts.filter((x) => /^\d+(\.\d+)*$/.test(x)).length;
  if (parts.length > 1 && (numeric === parts.length || (numeric > 0 && parts.some((x) => /\p{L}/u.test(x))))) return true;
  const innerDots = (t.match(/[\p{L}\p{N}]\.(?=[\p{L}\p{N}])/gu) ?? []).length;
  return innerDots >= 2 || (innerDots === 1 && /\p{L}{3,}\.[\p{L}\p{N}]|[\p{L}\p{N}]\.\p{L}{3,}/u.test(t));
}

/** The Latin, digit and symbol tokens of a question that look like identifiers. */
export const lookupTokens = (query: string) =>
  [...new Set((query.match(/[A-Za-z0-9#_][A-Za-z0-9#_.\-/:]*/g) ?? []).map((t) => t.replace(/[.,:/-]+$/, '')))].filter(lookupShaped);

const PARTICLES = /について|とは|って|では|には|から|まで|です|か|の|は|が|を|に|で|と|へ|も|や/gu;

/** Whether a question names only identifiers: "TASKLOG-38 は？" does, while "TASKLOG-38の対応方針は？" also asks about something. */
export function onlyIdentifiers(query: string) {
  const ids = lookupTokens(query);
  const rest = ids.reduce((text, id) => text.split(id).join(' '), query);
  return ids.length > 0 && !rest.replace(/[\p{P}\p{S}\s]/gu, '').replace(PARTICLES, '');
}

export type QueryIntent = 'current' | 'chronology' | 'causal' | 'direct';

const INTENTS: [QueryIntent, RegExp][] = [
  ['causal', /なぜ|どうして|理由|原因|決めた|決まった|\b(?:why|reasons?|because|decided?|chose|choice|switched)\b/i],
  ['chronology', /経緯|変更前|以前は|いつから|履歴|推移|\b(?:history|before|after|evolution|became|changed?)\b/i],
  ['current', /最新|最近|現行|現在|今の|今も|\b(?:current|now|still|latest)\b/i],
];

export const classifyQueryIntent = (query: string): QueryIntent => INTENTS.find(([, pattern]) => pattern.test(query))?.[0] ?? 'direct';

const DAY_MS = 86_400_000;
const DECAY: Record<MemoryKind, [floor: number, halfLifeDays: number]> = {
  rule: [1, Infinity],
  denial: [1, Infinity],
  decision: [0.9, 365],
  exception: [0.9, 365],
  observation: [0.8, 90],
  handoff: [0.7, 30],
};

/** Age lowers a score toward the floor of its kind, never below it, so a strong old match still outranks a weak new one. */
export function floorBoundedTimeDecay(kind: MemoryKind, updatedAt: string, nowMs: number, isStale: boolean, intent: QueryIntent): number {
  const [floor, halfLife] = DECAY[kind];
  const ageDays = (nowMs - Date.parse(updatedAt.replace(' ', 'T') + 'Z')) / DAY_MS;
  const recency = Number.isFinite(ageDays) && halfLife !== Infinity ? floor + (1 - floor) * 0.5 ** (Math.max(0, ageDays) / halfLife) : 1;
  return recency * (isStale ? (intent === 'current' ? 0.85 : 0.9) : 1);
}

const HIRAGANA = /[\u3041-\u309f]+/g;
export const STOP_WORDS = new Set(
  'a about an and any are as at be been by can could did do does each ever for from had has have how i if in into is it its just many me much my no not of on or our should so some than that the their them then there these they this to was we were what when where which who whom why will with would you your'.split(
    ' '
  )
);
/** An English word without its ending, unless that leaves a fragment shorter than three letters ("using" stays). */
const stem = (word: string) => {
  const root = word.length > 4 ? word.replace(/(?:ies|es|ed|ing|s)$/, '') : word;
  return root.length >= 3 ? root : word;
};

/**
 * The words of a text, each as its kanji and katakana bigrams or its Latin stem, leaving out hiragana grammar, English
 * stop words and words that only ask (何日, 誰).
 */
export function contentWords(text: string): string[][] {
  const words: string[][] = [];
  for (const run of segmentNormalizedRuns(normalizeJapanese(text.replace(HIRAGANA, ' ')))) {
    if (run.text.length < 2) continue;
    if (run.kind === 'word') {
      if (!STOP_WORDS.has(run.text)) words.push([stem(run.text)]);
    } else if (!/^[何誰幾]/.test(run.text)) words.push(cjkBigrams(run.text));
  }
  return words;
}

export const contentUnits = (text: string) => [...new Set(contentWords(text).flat())];

const KIND_NAMES = (
  [
    ['decision', '決定事項|決定|判断|決ま|decisions?|decided'],
    ['rule', 'ルール|規則|rules?'],
    ['denial', '否定|訂正|denials?'],
    ['exception', '例外|exceptions?'],
    ['handoff', '引き?継ぎ|引継|hand-?offs?'],
    ['observation', '観測|observations?'],
  ] as const
).map(([kind, words]) => [kind, new RegExp(`(?<![A-Za-z])(?:${words})(?![A-Za-z])`, 'i')] as const);
const KIND_WORD = new RegExp(KIND_NAMES.map(([, pattern]) => pattern.source).join('|'), 'gi');

/** The kinds a question names ("11月の決定", "rules of v3.2"). */
export const kindsNamed = (text: string): MemoryKind[] => KIND_NAMES.filter(([, pattern]) => pattern.test(text)).map(([kind]) => kind);

/** A question without the words that name a kind, which say what sort of record is wanted rather than what it is about. */
export const withoutKindWords = (text: string) => text.replace(KIND_WORD, ' ');

/** The share of a question's `n` words a text must hold: half of a short question, and √n of a longer one. */
export const enoughShare = (n: number) => Math.min(0.5, 1 / Math.sqrt(n));

/** The share of `units` a text contains after normalization. */
export function coverage(units: readonly string[], text: string): number {
  if (!units.length) return 0;
  const target = normalizeJapanese(text);
  return units.filter((u) => target.includes(u)).length / units.length;
}

/** The mean share of each word's units a text contains, so that one long katakana word cannot stand for the question. */
export function wordCoverage(words: readonly string[][], text: string): number {
  if (!words.length) return 0;
  const target = normalizeJapanese(text);
  return words.reduce((sum, word) => sum + word.filter((u) => target.includes(u)).length / word.length, 0) / words.length;
}

/** FTS5 phrases of the kanji, katakana and Latin runs of a question, any of which may match. */
export function phraseQuery(text: string): string | null {
  const phrases = new Set<string>();
  for (const run of segmentNormalizedRuns(normalizeJapanese(text.replace(HIRAGANA, ' ')))) {
    if (run.text.length < 2 || STOP_WORDS.has(run.text)) continue;
    phrases.add(
      run.kind === 'cjk' ? `"${cjkBigrams(run.text).join(' ')}"` : run.text.length > 3 ? `"${stem(run.text)}"*` : `"${run.text}"`
    );
  }
  return phrases.size ? [...phrases].slice(0, 8).join(' OR ') : null;
}

const median = (sorted: readonly number[]) => {
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * How far the best of one question's vector scores stands above their median, in units of their median distance from
 * it. Embedding models differ in how alike unrelated texts look, and only the spread of the question's own matches
 * tells a best match that stands out from one that merely leads a crowd.
 */
export function vectorClarity(scores: readonly number[]): number {
  const sorted = [...scores].sort((a, b) => b - a);
  const middle = median(sorted);
  const typical = median(sorted.map((score) => Math.abs(score - middle)).sort((a, b) => a - b));
  return typical > 0 ? (sorted[0] - middle) / typical : Infinity;
}

export interface MmrCandidate {
  id: number;
  score: number;
  units: ReadonlySet<string>;
  fingerprint: string;
}

function similarity(a: MmrCandidate, b: MmrCandidate) {
  let both = 0;
  for (const unit of a.units) if (b.units.has(unit)) both++;
  const any = a.units.size + b.units.size - both;
  return Math.max(any ? both / any : 0, a.fingerprint && a.fingerprint === b.fingerprint ? 0.5 : 0);
}

/** Picks up to `limit` diverse candidates by relevance, then appends every pinned one, which is never dropped. */
export function mmrSelect<T extends MmrCandidate>(
  candidates: readonly T[],
  lambda = 0.7,
  limit = 5,
  pinnedIds: ReadonlySet<number> = new Set()
): T[] {
  const pinned = candidates.filter((c) => pinnedIds.has(c.id));
  const pool = candidates.filter((c) => !pinnedIds.has(c.id)).sort((a, b) => b.score - a.score);
  const top = pool[0]?.score || 1;
  const chosen: T[] = [];
  while (chosen.length < limit && pool.length) {
    let best = 0;
    let bestValue = -Infinity;
    pool.forEach((c, i) => {
      const redundancy = Math.max(0, ...[...chosen, ...pinned].map((s) => similarity(c, s)));
      const value = lambda * (c.score / top) - (1 - lambda) * redundancy;
      if (value > bestValue) [best, bestValue] = [i, value];
    });
    chosen.push(pool.splice(best, 1)[0]);
  }
  return [...chosen, ...pinned];
}
