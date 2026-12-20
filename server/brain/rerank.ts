// Rerank routing, percentiles and blending follow rahilp/second-brain-cloudflare (src/recall/model-reranker.ts).
// Copyright (c) 2026 Rahil Pirani, MIT License.
import { nowSql } from '../http.ts';
import { normalizeJapanese } from '../jp-search.ts';
import { ProviderUnavailable, rerankTexts } from './providers.ts';
import { lookupShaped, lookupTokens } from './ranking.ts';
import { externalReady, type BrainEnv, type BrainSettings, type RerankMode, type SearchTicket } from './settings.ts';

export const RERANK = { maxRows: 30, maxTokens: 12_000, excerptChars: 600, ambiguity: 0.15, weight: 0.5, floor: 0.5, failures: 3 };

/** `on` reranks three or more candidates, `auto` only when the top two are close; an identifier is left to full text. */
export function shouldRerank(mode: RerankMode, scores: readonly number[], queryTokens: readonly string[]): boolean {
  if (mode === 'off' || scores.length < 3 || queryTokens.some(lookupShaped)) return false;
  const [leader, second] = scores;
  return mode === 'on' || (leader > 0 && (leader - second) / leader <= RERANK.ambiguity);
}

/** 1 for the best submitted score, 0 for the worst, ties in submitted order; all-equal scores are neutral. */
export function percentilesFromScores(scores: readonly number[]): number[] {
  if (scores.every((s) => s === scores[0])) return scores.map(() => 0.5);
  const out = scores.map(() => 0.5);
  const order = scores.map((_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
  order.forEach((index, rank) => (out[index] = 1 - rank / (scores.length - 1)));
  return out;
}

/**
 * Reorders what the model saw among the places those items held, by score times max(floor, 1 + weight(2p - 1)). An
 * item the model did not see keeps its place, and every place keeps its score.
 */
export function blendRerankerScores<T extends { id: number; score: number }>(
  ranked: readonly T[],
  percentiles: ReadonlyMap<number, number>
): T[] {
  const factor = (item: T) => item.score * Math.max(RERANK.floor, 1 + RERANK.weight * (2 * percentiles.get(item.id)! - 1));
  const seen = ranked.filter((item) => percentiles.has(item.id)).sort((a, b) => factor(b) - factor(a) || b.score - a.score);
  return ranked.map((item) => (percentiles.has(item.id) ? { ...seen.shift()!, score: item.score } : item));
}

const estimate = (text: string) => Math.ceil(text.length * 0.75);

/**
 * The part of a text whose window holds the most different units of the question, opening a little before the first of
 * them, or the start of the text when it holds none.
 */
export function excerpt(text: string, units: readonly string[]): string {
  const normalized = normalizeJapanese(text);
  const source = normalized.length === text.length ? text : normalized;
  const width = RERANK.excerptChars;
  const hits: [at: number, unit: number][] = [];
  units.forEach((u, k) => {
    for (let i = normalized.indexOf(u); u && i >= 0; i = normalized.indexOf(u, i + u.length)) hits.push([i, k]);
  });
  hits.sort((a, b) => a[0] - b[0]);
  const held = new Map<number, number>();
  let [start, most] = [0, 0];
  for (let lo = 0, hi = 0; hi < hits.length; hi++) {
    held.set(hits[hi][1], (held.get(hits[hi][1]) ?? 0) + 1);
    for (; hits[hi][0] - hits[lo][0] > width - 100; lo++) {
      const left = held.get(hits[lo][1])! - 1;
      if (left) held.set(hits[lo][1], left);
      else held.delete(hits[lo][1]);
    }
    if (held.size > most) [start, most] = [hits[lo][0], held.size];
  }
  const at = Math.max(0, Math.min(start - 100, source.length - width));
  return source.slice(at, at + width);
}

export interface RerankInput<T> {
  env: BrainEnv;
  brain: BrainSettings;
  ticket: () => Promise<SearchTicket | null>;
  query: string;
  units: readonly string[];
  /** Text a model may read, or null for a candidate that must not leave D1. */
  textOf: (item: T) => string | null;
}

/**
 * Runs bge-reranker-base over the sendable candidates when the policy asks for it. A failure, a timeout or the paused
 * breaker leaves the fused order and reports it; three failures in a row pause reranking for 15 minutes.
 */
export async function rerank<T extends { id: number; score: number }>(
  ranked: T[],
  input: RerankInput<T>
): Promise<{ ranked: T[]; degraded: boolean }> {
  const { env, brain } = input;
  const scores = ranked.map((r) => r.score);
  if (!input.query || !externalReady(env, brain, 'ai') || !shouldRerank(brain.rerankMode, scores, lookupTokens(input.query))) {
    return { ranked, degraded: false };
  }
  if (brain.rerankPausedUntil && brain.rerankPausedUntil > nowSql()) return { ranked, degraded: true };
  const sent: { id: number; text: string }[] = [];
  let tokens = 0;
  for (const item of ranked.slice(0, RERANK.maxRows)) {
    const full = input.textOf(item);
    const text = full === null ? '' : excerpt(full, input.units);
    if (!text || tokens + estimate(text) + estimate(input.query) > RERANK.maxTokens) continue;
    tokens += estimate(text) + estimate(input.query);
    sent.push({ id: item.id, text });
  }
  if (sent.length < 3) return { ranked, degraded: false };
  const ticket = await input.ticket();
  if (!ticket) return { ranked, degraded: true };
  try {
    const percentiles = percentilesFromScores(
      await rerankTexts(
        env,
        ticket,
        input.query,
        sent.map((s) => s.text)
      )
    );
    if (brain.rerankFailures > 0) await env.DB.prepare('UPDATE org_settings SET brain_rerank_failures = 0 WHERE id = 1').run();
    return { ranked: blendRerankerScores(ranked, new Map(sent.map((s, i) => [s.id, percentiles[i]]))), degraded: false };
  } catch (err) {
    if (!(err instanceof ProviderUnavailable) && !(err instanceof Error && /reranker/.test(err.message))) throw err;
    await env.DB.prepare(
      `UPDATE org_settings SET brain_rerank_failures = CASE WHEN brain_rerank_failures + 1 >= ? THEN 0 ELSE brain_rerank_failures + 1 END,
         brain_rerank_paused_until = CASE WHEN brain_rerank_failures + 1 >= ? THEN datetime('now', '+15 minutes') ELSE brain_rerank_paused_until END
       WHERE id = 1`
    )
      .bind(RERANK.failures, RERANK.failures)
      .run();
    return { ranked, degraded: true };
  }
}
