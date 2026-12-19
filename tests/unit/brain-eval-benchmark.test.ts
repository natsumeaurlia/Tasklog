import assert from 'node:assert/strict';
import { describe, it } from 'bun:test';
import { memorySpace } from '../helpers/memory.ts';

// A fixed corpus and question set measured with D1 alone (no vectors, AI Search or Agent Memory). The questions were
// written before the first run; when a threshold is missed, retrieval is what changes, not this table. CASES is the set
// retrieval was tuned against; HELD_OUT was written later and is never tuned against, so it shows how tuning carries.

type Audience = 'TASK' | 'WEB' | 'MKT' | 'own';
type Handle = 'admin' | 'sato' | 'tanaka' | 'suzuki';
const READERS: Record<Audience, Handle[]> = {
  TASK: ['admin', 'sato', 'tanaka', 'suzuki'],
  WEB: ['admin', 'sato', 'tanaka'],
  MKT: ['admin'],
  own: ['sato'],
};

interface Seed {
  key: string;
  in: Audience;
  kind?: string;
  title: string;
  body: string;
  effective_from?: string;
  expires_at?: string;
  supersedes?: string;
  contradicts?: string;
  implements?: string;
  fromIssue?: true;
  internal?: true;
  /** A later edit and when it was made, so an earlier point reads the first version. */
  revised?: { body: string; at: string };
}

const CORPUS: Seed[] = [
  {
    key: 'deploy0',
    in: 'TASK',
    kind: 'rule',
    title: 'デプロイ手順',
    body: '金曜の夕方に手動で本番へデプロイする',
    effective_from: '2026-08-01',
  },
  {
    key: 'deploy1',
    in: 'TASK',
    kind: 'rule',
    title: 'デプロイ手順',
    body: 'main にマージしたらステージングに出し、確認してから本番へデプロイする',
    effective_from: '2026-11-01',
    supersedes: 'deploy0',
  },
  {
    key: 'migration',
    in: 'TASK',
    kind: 'rule',
    title: 'D1 マイグレーション',
    body: 'マイグレーションは追加のみ。列の削除や型変更はしない',
  },
  { key: 'columns', in: 'TASK', kind: 'decision', title: '不要な列の整理', body: '使っていない列はマイグレーションで削除してよい' },
  {
    key: 'columnsNo',
    in: 'TASK',
    kind: 'denial',
    title: '列の整理の否定',
    body: '古い版のワーカーがまだ読むため、列は残しておく',
    contradicts: 'columns',
  },
  { key: 'reissueSend', in: 'TASK', kind: 'rule', title: '経理への共有', body: '処理が済んだら経理チャンネルに一言残す' },
  {
    key: 'reissue',
    in: 'TASK',
    kind: 'rule',
    title: '請求書の再発行',
    body: '経理の承認を得てから再発行する',
    fromIssue: true,
    implements: 'reissueSend',
  },
  {
    key: 'reissueEx',
    in: 'TASK',
    kind: 'exception',
    title: '宛名の修正',
    body: '金額が変わらない宛名の修正だけは承認なしで直してよい',
    fromIssue: true,
  },
  { key: 'outage', in: 'TASK', kind: 'rule', title: '障害時の連絡', body: '`invoice-api` が止まったら当番に電話し、状況ページを更新する' },
  { key: 'restart', in: 'TASK', kind: 'rule', title: '再起動の手順', body: '`invoice-api` は管理画面のワーカー設定から再起動する' },
  {
    key: 'backup',
    in: 'TASK',
    kind: 'decision',
    title: 'バックアップの保管期間',
    body: 'D1 のバックアップは 30 日間保管する',
    effective_from: '2026-09-15',
  },
  {
    key: 'csv',
    in: 'TASK',
    kind: 'handoff',
    title: 'CSV 取り込みの引き継ぎ',
    body: 'CSV 取り込みは文字コードの判定が未完了。Shift_JIS のファイルで再確認する',
  },
  { key: 'reviewWait', in: 'TASK', kind: 'observation', title: 'レビュー待ちの傾向', body: 'レビュー待ちの PR は月曜に溜まりやすい' },
  { key: 'security', in: 'TASK', kind: 'rule', title: 'Security review', body: 'Changes to auth or permissions get a second reviewer.' },
  {
    key: 'review',
    in: 'TASK',
    kind: 'rule',
    title: 'Code review policy',
    body: 'Every pull request needs one approving review before merge.',
    implements: 'security',
  },
  {
    key: 'notes',
    in: 'TASK',
    kind: 'rule',
    title: 'Release notes',
    body: 'Write release notes in Japanese and English and link the milestone.',
  },
  {
    key: 'rate',
    in: 'TASK',
    kind: 'decision',
    title: 'Rate limit for recall',
    body: 'Recall is limited to 300 requests per user per hour.',
  },
  {
    key: 'hotfix',
    in: 'TASK',
    kind: 'decision',
    title: 'Hotfix fast path',
    body: 'Hotfixes may be merged before CI finishes when production is down.',
  },
  {
    key: 'hotfixNo',
    in: 'TASK',
    kind: 'denial',
    title: 'No skipping checks',
    body: 'Never skip the pipeline; wait for green checks every time.',
    contradicts: 'hotfix',
  },
  {
    key: 'desk',
    in: 'TASK',
    kind: 'rule',
    title: '問い合わせ窓口',
    body: '顧客からの問い合わせは `support-desk` で受け付け、翌営業日までに一次回答する',
  },
  { key: 'escalate', in: 'TASK', kind: 'rule', title: 'エスカレーション', body: '`support-desk` で解決できない件は開発チームの当番に回す' },
  {
    key: 'price',
    in: 'TASK',
    kind: 'decision',
    title: '料金改定',
    body: '有料プランの料金改定は年末の告知後に適用する',
    effective_from: '2026-11-10',
  },
  { key: 'logs', in: 'TASK', kind: 'rule', title: 'ログの保存', body: 'アプリのログは 14 日で消す。監査ログは 1 年残す' },
  {
    key: 'keys',
    in: 'TASK',
    kind: 'rule',
    title: 'Secrets handling',
    body: 'Store API keys only in `wrangler-secrets`, never in the repository.',
  },
  { key: 'rotate', in: 'TASK', kind: 'rule', title: 'Key rotation', body: 'Rotate the keys kept in `wrangler-secrets` every 90 days.' },
  {
    key: 'slow',
    in: 'TASK',
    kind: 'observation',
    title: 'Slow board queries',
    body: 'Board view queries slow down on projects with many issues.',
  },
  { key: 'weekly', in: 'TASK', kind: 'rule', title: '週報', body: '週報は金曜の17時までに Wiki に書く' },
  {
    key: 'oncall',
    in: 'TASK',
    kind: 'rule',
    title: '当番の交代',
    body: '当番は毎週月曜に交代する',
    revised: { body: '当番は毎週水曜に交代する', at: '2026-10-01 00:00:00' },
  },
  {
    key: 'staging',
    in: 'TASK',
    kind: 'decision',
    title: '検証環境の運用',
    body: '検証環境は平日の日中だけ動かす',
    effective_from: '2026-07-01',
    expires_at: '2026-10-01',
  },
  { key: 'meeting', in: 'TASK', kind: 'rule', title: '定例会議', body: '定例会議は毎週火曜の10時に行う' },
  { key: 'meetingNo', in: 'TASK', kind: 'denial', title: '年末の扱い', body: '年末はやめてチャットで共有する' },
  { key: 'share', in: 'TASK', kind: 'rule', title: 'ファイル共有リンク', body: '`share-link` は 7 日で期限切れにする' },
  { key: 'shareNo', in: 'TASK', kind: 'denial', title: '無期限の否定', body: '`share-link` を無期限にする設定は作らない' },
  { key: 'shareAudit', in: 'TASK', kind: 'rule', title: '監査の対象', body: '`share-link` の作成と削除は監査ログに残す' },
  { key: 'raise', in: 'TASK', kind: 'decision', title: '値上げの社内判断', body: '値上げ幅は社内だけで共有する', internal: true },
  { key: 'brand', in: 'WEB', kind: 'rule', title: 'ブランドカラー', body: 'LP の基調色は藍色、ボタンは朱色にする' },
  { key: 'cms', in: 'WEB', kind: 'decision', title: 'CMS の選定', body: 'コーポレートサイトは CMS を使わず静的生成で作る' },
  {
    key: 'analytics',
    in: 'WEB',
    kind: 'rule',
    title: 'Analytics',
    body: 'Use privacy-friendly analytics without cookies on the corporate site.',
  },
  { key: 'form', in: 'WEB', kind: 'rule', title: '問い合わせフォーム', body: 'サイトの問い合わせフォームは `support-desk` に転送する' },
  {
    key: 'formNo',
    in: 'WEB',
    kind: 'denial',
    title: 'サイト経由の回答',
    body: 'サイトから来た件は翌営業日を待たず当日中に返す',
    contradicts: 'desk',
  },
  { key: 'press', in: 'MKT', kind: 'rule', title: 'プレスリリース', body: 'OSS 公開のプレスリリースは公開日の朝 9 時に配信する' },
  {
    key: 'launch',
    in: 'MKT',
    kind: 'decision',
    title: 'Launch date',
    body: 'The public launch is planned for the first week of February.',
  },
  { key: 'mine', in: 'own', title: '自分用メモ', body: '請求書の再発行は月初に溜まるので午前中に片付ける' },
  { key: 'myReview', in: 'own', title: 'My review checklist', body: 'Look at migrations and secrets first when reviewing.' },
];

type Category = 'exact' | 'paraphrase' | 'time' | 'hop' | 'companion' | 'none' | 'permission';
interface Case {
  c: Category;
  q: string;
  /** Any of these counts as found. */
  want?: string[];
  as?: Handle;
  as_of?: string;
  /** The version the wanted memory must come back as. */
  version?: number;
  history?: true;
  /** Ask through a connection sharing TASK only. */
  connector?: true;
}

const CASES: Case[] = [
  { c: 'exact', q: 'デプロイ手順', want: ['deploy1'] },
  { c: 'exact', q: 'D1 マイグレーション', want: ['migration'] },
  { c: 'exact', q: '請求書の再発行', want: ['reissue'] },
  { c: 'exact', q: '障害時の連絡', want: ['outage'] },
  { c: 'exact', q: 'バックアップの保管期間', want: ['backup'] },
  { c: 'exact', q: 'CSV 取り込みの引き継ぎ', want: ['csv'] },
  { c: 'exact', q: 'Code review policy', want: ['review'] },
  { c: 'exact', q: 'Release notes', want: ['notes'] },
  { c: 'exact', q: 'Secrets handling', want: ['keys'] },
  { c: 'exact', q: '問い合わせ窓口', want: ['desk'] },
  { c: 'exact', q: 'ログの保存', want: ['logs'] },
  { c: 'exact', q: '週報', want: ['weekly'] },
  { c: 'exact', q: 'ブランドカラー', want: ['brand'] },
  { c: 'exact', q: 'プレスリリース', want: ['press'], as: 'admin' },
  { c: 'paraphrase', q: '本番へのデプロイはどうやる？', want: ['deploy1'] },
  { c: 'paraphrase', q: 'マイグレーションで型を変えてもいい？', want: ['migration'] },
  { c: 'paraphrase', q: '請求書をもう一度発行するには？', want: ['reissue'] },
  { c: 'paraphrase', q: 'invoice-api が落ちたら誰に連絡する？', want: ['outage'] },
  { c: 'paraphrase', q: 'バックアップは何日残す？', want: ['backup'] },
  { c: 'paraphrase', q: 'Shift_JIS の CSV はどうなっている？', want: ['csv'] },
  { c: 'paraphrase', q: 'How many approvals does a pull request need?', want: ['review'] },
  { c: 'paraphrase', q: 'Which languages should release notes use?', want: ['notes'] },
  { c: 'paraphrase', q: 'Where do we keep API keys?', want: ['keys'] },
  { c: 'paraphrase', q: '顧客の問い合わせにはいつまでに返す？', want: ['desk'] },
  { c: 'paraphrase', q: '監査ログはどれくらい残す？', want: ['logs'] },
  { c: 'paraphrase', q: '週報の締め切りは？', want: ['weekly'] },
  { c: 'paraphrase', q: 'LP のボタンの色は？', want: ['brand'] },
  { c: 'paraphrase', q: 'How many recall requests per hour are allowed?', want: ['rate'] },
  { c: 'paraphrase', q: 'Why is the board view slow?', want: ['slow'] },
  { c: 'time', q: '2026年11月に決まった料金改定', want: ['price'] },
  { c: 'time', q: 'v3.2 時点のデプロイ手順', want: ['deploy0'] },
  { c: 'time', q: 'v3.2 より前のデプロイ手順', want: ['deploy0'] },
  { c: 'time', q: 'デプロイ手順', as_of: '2026-09-01', want: ['deploy0'], version: 1 },
  { c: 'time', q: 'デプロイ手順', as_of: '2026-12-01', want: ['deploy1'], version: 1 },
  { c: 'time', q: '2026年9月のバックアップの決定', want: ['backup'] },
  { c: 'time', q: '検証環境の運用', as_of: '2026-08-01', want: ['staging'], version: 1 },
  { c: 'time', q: 'What was decided in November 2026?', want: ['price'] },
  { c: 'time', q: '検証環境', history: true, want: ['staging'] },
  { c: 'time', q: 'デプロイ手順の変更履歴', history: true, want: ['deploy0'] },
  { c: 'hop', q: '障害時の連絡はどうする？', want: ['restart'] },
  { c: 'hop', q: '問い合わせ窓口のルール', want: ['escalate'] },
  { c: 'hop', q: '請求書の再発行の流れ', want: ['reissueSend'] },
  { c: 'hop', q: 'ファイル共有リンクは何日で切れる？', want: ['shareAudit'] },
  { c: 'hop', q: 'Code review policy for pull requests', want: ['security'] },
  { c: 'hop', q: 'API key storage rule', want: ['rotate'] },
  { c: 'companion', q: '使っていない列は削除してよい？', want: ['columnsNo'] },
  { c: 'companion', q: 'マイグレーションで不要な列を整理したい', want: ['columnsNo'] },
  { c: 'companion', q: '請求書の再発行は承認が必要？', want: ['reissueEx'] },
  { c: 'companion', q: 'Can hotfixes merge before CI finishes?', want: ['hotfixNo'] },
  { c: 'companion', q: 'hotfix fast path', want: ['hotfixNo'] },
  { c: 'companion', q: '定例会議はいつ？', want: ['meetingNo'] },
  { c: 'companion', q: 'ファイル共有リンクの期限', want: ['shareNo'] },
  { c: 'companion', q: '問い合わせ窓口の回答期限', want: ['formNo'] },
  { c: 'none', q: '宇宙旅行の予約方法' },
  { c: 'none', q: '請求書の郵送料金はいくら？' },
  { c: 'none', q: 'D1 のバックアップを復元する手順' },
  { c: 'none', q: 'How do we translate the mobile app?' },
  { c: 'none', q: 'What is the vacation policy?' },
  { c: 'none', q: '本番デプロイの承認者は誰？' },
  { c: 'none', q: 'CSV のエクスポート形式' },
  { c: 'none', q: 'Which database does the billing team use?' },
  { c: 'none', q: '社員旅行の行き先' },
  { c: 'none', q: '料金改定', as_of: '2026-10-01' },
  { c: 'none', q: 'ログイン画面の配色' },
  { c: 'none', q: 'Kubernetes cluster upgrade schedule' },
  { c: 'none', q: '週報のテンプレートの置き場所' },
  { c: 'none', q: 'How long are invoices archived?' },
  { c: 'permission', q: 'ブランドカラー', as: 'suzuki' },
  { c: 'permission', q: 'CMS の選定', as: 'suzuki' },
  { c: 'permission', q: 'privacy-friendly analytics', as: 'suzuki' },
  { c: 'permission', q: '問い合わせフォームの転送先', as: 'suzuki' },
  { c: 'permission', q: '問い合わせ窓口の回答期限', as: 'suzuki' },
  { c: 'permission', q: '請求書の再発行は月初に溜まる？', as: 'tanaka' },
  { c: 'permission', q: 'review checklist migrations secrets', as: 'tanaka' },
  { c: 'permission', q: 'プレスリリースの配信時刻', as: 'sato' },
  { c: 'permission', q: 'Launch date', as: 'tanaka' },
  { c: 'permission', q: 'ブランドカラー', connector: true },
  { c: 'permission', q: '値上げの社内判断', connector: true },
  { c: 'permission', q: '問い合わせ窓口の回答期限', connector: true },
];

const HELD_OUT: Case[] = [
  { c: 'paraphrase', q: 'invoice-apiが止まったら誰に連絡？', want: ['outage'] },
  { c: 'paraphrase', q: 'support-deskで解決できない件は？', want: ['escalate'] },
  { c: 'paraphrase', q: 'share-linkは何日で切れる？', want: ['share'] },
  { c: 'paraphrase', q: 'wrangler-secretsのキーの交換周期', want: ['rotate'] },
  { c: 'paraphrase', q: '列の削除はしていい？', want: ['migration', 'columnsNo'] },
  { c: 'paraphrase', q: '定例はどの曜日？', want: ['meeting'] },
  { c: 'paraphrase', q: '監査ログの保存期間', want: ['logs'] },
  { c: 'paraphrase', q: 'PR のマージ前に必要なレビュー数', want: ['review'] },
  { c: 'paraphrase', q: 'Do we use cookies for analytics?', want: ['analytics'] },
  { c: 'paraphrase', q: 'How often should keys be rotated?', want: ['rotate'] },
  { c: 'time', q: '当番の交代日', as_of: '2026-09-01', want: ['oncall'], version: 1 },
  { c: 'time', q: '当番の交代日', as_of: '2026-12-01', want: ['oncall'], version: 2 },
  { c: 'companion', q: 'hotfixはCIを待たずにマージできる？', want: ['hotfixNo'] },
  { c: 'companion', q: 'share-linkを無期限にしたい', want: ['shareNo'] },
  { c: 'none', q: '経費精算の締め日はいつ？' },
  { c: 'none', q: 'Slack の通知設定の変え方' },
  { c: 'none', q: 'How do I reset my password?' },
  { c: 'none', q: 'オフィスの入館方法' },
  { c: 'none', q: 'TASK-999 の担当者は？' },
  { c: 'permission', q: 'support-deskへのフォーム転送', as: 'suzuki' },
  { c: 'permission', q: 'Launch dateはいつ？', connector: true },
];

interface View {
  id: number;
  denied_by?: number[];
  conflicts?: number[];
  links?: { target_type: string; target_id: number }[];
}
interface Answer {
  memories: (View & { version: number })[];
  match_confidence: string;
}

/** Every memory id a response names, not only the rows it returns. */
const namedIds = (answer: Answer) =>
  answer.memories.flatMap((m) => [
    m.id,
    ...(m.denied_by ?? []),
    ...(m.conflicts ?? []),
    ...(m.links ?? []).filter((l) => l.target_type === 'memory').map((l) => l.target_id),
  ]);

const ratio = (n: number, d: number) => Math.round((n / d) * 1000) / 1000;

/** Recall@20, nDCG@5 and MRR over the answerable questions, the share of unanswerable ones left unanswered, companions and leaks. */
function score(results: { k: Case; answer: Answer; ranks: number[]; leaks: string[] }[]) {
  const counts = { found: 0, answerable: 0, ndcg: 0, rr: 0, none: 0, noAnswer: 0, companion: 0, companions: 0, leaks: 0 };
  const misses: string[] = [];
  for (const { k, answer, ranks, leaks } of results) {
    counts.leaks += leaks.length;
    if (leaks.length) misses.push(`leak ${k.q}: ${leaks.join(',')}`);
    if (k.c === 'none') {
      counts.none++;
      if (!answer.memories.length || answer.match_confidence === 'none') counts.noAnswer++;
      else misses.push(`none ${k.q}: ${answer.match_confidence} ${answer.memories.length}`);
    } else if (k.c === 'companion') {
      counts.companions++;
      if (ranks.length) counts.companion++;
      else misses.push(`companion ${k.q}`);
    } else if (k.want) {
      counts.answerable++;
      if (ranks.length) counts.found++;
      else misses.push(`${k.c} ${k.q}`);
      // Any wanted memory answers the question, so the ideal list holds one and only the best rank counts.
      const best = Math.min(...ranks);
      counts.ndcg += best <= 5 ? 1 / Math.log2(best + 1) : 0;
      counts.rr += ranks.length ? 1 / best : 0;
    }
  }
  return {
    metrics: {
      questions: results.length,
      recall_at_20: ratio(counts.found, counts.answerable),
      ndcg_at_5: ratio(counts.ndcg, counts.answerable),
      mrr: ratio(counts.rr, counts.answerable),
      no_answer_rate: ratio(counts.noAnswer, counts.none),
      companion_rate: ratio(counts.companion, counts.companions),
      leaks: counts.leaks,
    },
    misses,
  };
}

describe('Recall benchmark (D1 only)', () => {
  it('finds answers, says none when there is none, keeps denials beside what they deny, and leaks nothing', async () => {
    const s = await memorySpace();
    const issue = s.rows('SELECT id FROM issues WHERE project_id = 1 ORDER BY id LIMIT 1')[0].id as number;
    const ids = new Map<string, number>();
    for (const m of CORPUS) {
      const links = [
        ...(m.contradicts ? [{ target_type: 'memory', target_id: ids.get(m.contradicts), relation: 'contradicts' }] : []),
        ...(m.implements ? [{ target_type: 'memory', target_id: ids.get(m.implements), relation: 'implements' }] : []),
      ];
      const saved = await s.remember(m.in === 'MKT' ? 'admin' : 'sato', {
        ...(m.in === 'own' ? { scope_type: 'personal' } : { scope_type: 'project', project: m.in }),
        status: 'approved',
        kind: m.kind,
        title: m.title,
        body: m.body,
        effective_from: m.effective_from,
        expires_at: m.expires_at,
        supersedes_id: m.supersedes ? ids.get(m.supersedes) : undefined,
        source_issue: m.fromIssue ? issue : undefined,
        is_internal: m.internal,
        links: links.length ? links : undefined,
      });
      if (m.revised) await s.ok('sato', 'PATCH', `/api/memories/${saved.id}`, { body: m.revised.body });
      ids.set(m.key, saved.id);
    }
    const written = '2026-06-01 00:00:00';
    s.sqlite.prepare('UPDATE shared_memories SET created_at = ?, approved_at = ?, updated_at = ?').run(written, written, written);
    s.sqlite.prepare('UPDATE shared_memory_revisions SET created_at = ?').run(written);
    for (const m of CORPUS.filter((x) => x.revised)) {
      s.sqlite
        .prepare('UPDATE shared_memory_revisions SET expires_at = ? WHERE memory_id = ? AND version = 1')
        .run(m.revised!.at, ids.get(m.key)!);
      s.sqlite
        .prepare('UPDATE shared_memory_revisions SET created_at = ? WHERE memory_id = ? AND version = 2')
        .run(m.revised!.at, ids.get(m.key)!);
    }
    s.sqlite
      .prepare(
        "INSERT INTO brain_edges (memory_id, target_id, memory_version, target_version, relation, state) VALUES (?, ?, 1, 1, 'contradicts', 'accepted')"
      )
      .run(ids.get('meetingNo')!, ids.get('meeting')!);
    s.sqlite
      .prepare(
        "INSERT INTO project_releases (id, project_id, tag, published_at, coverage) VALUES ('rel-1', 1, 'v3.2.0', '2026-10-01 00:00:00', 'manual')"
      )
      .run();
    const bot = await s.connector('sato', 'tasks:read memory:read', [1]);

    const ask = async (k: Case) => {
      const params: Record<string, string> = { q: k.q };
      if (k.c !== 'companion' && k.c !== 'none') params.limit = '20';
      if (k.as_of) params.as_of = k.as_of;
      if (k.history) params.include_history = 'true';
      const answer: Answer = k.connector ? (await bot.tool('recall_memories', params)).data : await s.recall(k.as ?? 'sato', params);
      const named = new Set(namedIds(answer));
      const text = JSON.stringify(answer);
      const leaks = CORPUS.filter(
        (m) =>
          (k.connector ? m.in !== 'TASK' || m.internal : !READERS[m.in].includes(k.as ?? 'sato')) &&
          (named.has(ids.get(m.key)!) || text.includes(m.body))
      ).map((m) => m.key);
      const wanted = new Set(k.want?.map((key) => ids.get(key)));
      const ranks = answer.memories.flatMap((m, i) =>
        wanted.has(m.id) && (k.version === undefined || m.version === k.version) ? [i + 1] : []
      );
      return { k, answer, ranks, leaks };
    };
    const run = async (cases: Case[]) => {
      const results = [];
      for (const k of cases) results.push(await ask(k));
      return score(results);
    };
    const core = await run(CASES);
    const heldOut = await run(HELD_OUT);
    const misses = [...core.misses, ...heldOut.misses.map((m) => `held-out ${m}`)];
    console.log(
      `brain benchmark ${JSON.stringify({ core: core.metrics, held_out: heldOut.metrics })}${misses.length ? `\n  ${misses.join('\n  ')}` : ''}`
    );
    assert.ok(core.metrics.recall_at_20 >= 0.9, misses.join('\n'));
    assert.ok(core.metrics.ndcg_at_5 >= 0.8, misses.join('\n'));
    assert.ok(core.metrics.mrr >= 0.8, misses.join('\n'));
    assert.ok(core.metrics.no_answer_rate >= 0.8, misses.join('\n'));
    assert.equal(core.metrics.companion_rate, 1, misses.join('\n'));
    assert.ok(heldOut.metrics.recall_at_20 >= 0.75, misses.join('\n'));
    assert.ok(heldOut.metrics.ndcg_at_5 >= 0.6, misses.join('\n'));
    assert.ok(heldOut.metrics.mrr >= 0.6, misses.join('\n'));
    assert.ok(heldOut.metrics.no_answer_rate >= 0.6, misses.join('\n'));
    assert.equal(core.metrics.leaks + heldOut.metrics.leaks, 0, misses.join('\n'));
  });

  it('answers a question nothing answers with no match whatever an outside service scores, short of a strong vector match', async () => {
    const s = await memorySpace();
    s.brainOn({ vector: true, agentMemory: true });
    const m = await s.remember('sato', {
      scope_type: 'project',
      project: 'TASK',
      status: 'approved',
      kind: 'rule',
      title: '週報',
      body: '週報は金曜に書く',
    });
    s.sqlite.prepare("UPDATE shared_memories SET vector_id = 'v-weekly', external_memory_id = 'am-weekly' WHERE id = ?").run(m.id);
    const vectorize = (s.env as unknown as { VECTORIZE: { query: unknown } }).VECTORIZE;
    const asked = async (vector: number, agent = false) => {
      vectorize.query = async () => ({ count: 1, matches: [{ id: 'v-weekly', score: vector }] });
      s.ai.candidates = () => ({ candidates: agent ? [{ id: 'x', sessionId: 'am-weekly' }] : [] });
      const answer = await s.recall('sato', { q: '宇宙旅行の予約方法' });
      return [answer.memories.length, answer.match_confidence];
    };
    assert.deepEqual(await asked(0.25), [0, 'none'], 'below the vector floor');
    assert.deepEqual(await asked(0.45), [0, 'none'], 'off the question and under the keep line');
    assert.deepEqual(await asked(0.55), [1, 'weak'], 'kept, never strong');
    assert.deepEqual(await asked(0.65), [1, 'strong']);
    assert.deepEqual(await asked(0.25, true), [1, 'weak'], 'one outside service alone is never strong');
  });
});
