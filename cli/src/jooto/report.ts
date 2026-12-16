import { keys } from 'remeda';
import { estimateRows } from '../../../importers/jooto/estimate.ts';
import type { ImportCounts } from '../../../importers/jooto/estimate.ts';
import type { ClosedReason } from '../../../importers/jooto/to-bundle.ts';
import type { Plan, Prepared } from '../import-jooto.ts';
import { renderTable } from '../output.ts';
import type { InspectReport } from './inspect.ts';
import type { Options } from './options.ts';
import type { ProjectAction } from './push.ts';
import type { ProjectOutcome } from './push-run.ts';
import { decisionRows } from './users.ts';
import type { Importer, UserDecision } from './users.ts';

/** What the server would do with each project, null without a server. */
type Actions = readonly (ProjectAction | null)[];

export const SKIP_TEXT = {
  too_large: '25MB を超えるため送らなかった添付',
  missing: 'エクスポートにファイルが無い添付',
  not_asked: '--no-attachments で送らなかった添付',
  not_in_file: '-o で書き出した JSON に入らない添付（移すには直接取り込む）',
} as const;

export type SkipReason = keyof typeof SKIP_TEXT;

/** Only a file too large or not in the export is something lost. */
export const isLost = (reason: SkipReason): boolean => reason === 'too_large' || reason === 'missing';

/** Non-empty file lists grouped in the display order of `SKIP_TEXT`. */
export function skippedByReason(
  skipped: Prepared['skipped'],
  filter: (reason: SkipReason) => boolean = () => true
): { reason: SkipReason; files: string[] }[] {
  const out: { reason: SkipReason; files: string[] }[] = [];
  for (const reason of keys(SKIP_TEXT)) {
    if (!filter(reason)) continue;
    const files = skipped.filter((skip) => skip.reason === reason).map((skip) => skip.attachment.filename);
    if (files.length > 0) out.push({ reason, files });
  }
  return out;
}

const formatBytes = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;

function describeCounts(counts: ImportCounts): string {
  return `課題 ${counts.issues}、コメント ${counts.comments}、チェックリスト ${counts.checklists}（アイテム ${counts.items}）、添付 ${counts.attachments} 個（${formatBytes(counts.attachmentBytes)}）`;
}

const REASONS: Readonly<Record<ClosedReason, string>> = { option: '指定', auto_status: '自動ステータス', name: 'リスト名', default: '' };

/** One project for the `--json` output. */
function summaryOf(prepared: Prepared) {
  const { project } = prepared;
  return {
    name: project.name,
    project_key: prepared.key,
    archived: project.archived,
    issues: project.counts.issues,
    comments: project.counts.comments,
    checklists: project.counts.checklists,
    items: project.counts.items,
    bytes: prepared.bytes,
    rows: estimateRows(project.counts),
    attachments: {
      send: prepared.send.length,
      skipped: prepared.skipped.map(({ attachment, reason }) => ({ filename: attachment.filename, issue: attachment.key_id, reason })),
    },
    warnings: project.warnings,
  };
}

function projectLines(prepared: Prepared, label: string, options: Options): string[] {
  const { project } = prepared;
  const lines = [
    '',
    `${label} ${project.name} → ${prepared.key}${project.archived ? '［アーカイブ済み］' : ''}`,
    '  リスト → 状態:',
    ...renderTable(
      project.lists.map((list) => ({
        name: list.name,
        to: list.archived ? '状態「アーカイブ」（ボードに出さない）' : list.status_name,
        closed: list.archived ? '' : list.closed ? `完了扱い${REASONS[list.reason] ? `（${REASONS[list.reason]}）` : ''}` : '未完了',
        tasks: `${list.tasks} 件`,
      })),
      ['name', 'to', 'closed', 'tasks']
    )
      .split('\n')
      .slice(1)
      .map((line) => `    ${line}`),
    `  件数: ${describeCounts(project.counts)}`,
    `  JSON の大きさ: ${formatBytes(prepared.bytes)}${prepared.bytes > options.limits.body ? '（上限 48MB を超えるため送れません）' : ''}`,
  ];
  const { closed_status_in_open_list: closedInOpen, open_status_in_closed_list: openInClosed } = project.mismatches;
  if (closedInOpen + openInClosed > 0)
    lines.push(
      `  ステータスとリストの食い違い: 完了・中止なのに未完了のリスト ${closedInOpen} 件、未完了なのに完了扱いのリスト ${openInClosed} 件`
    );
  if (project.excluded_viewers.length > 0)
    lines.push(
      `  招待しない閲覧者: ${project.excluded_viewers.length} 人（${project.excluded_viewers.join('、')}）。含めるなら --include-viewers`
    );
  for (const { reason, files } of skippedByReason(prepared.skipped))
    lines.push(`  ${SKIP_TEXT[reason]}: ${files.length} 個（${files.join('、')}）`);
  return lines;
}

/** What `--inspect` shows as it is, said at the end of its output and wherever it is asked for. */
const VERBATIM_NOTE = [
  'データベースの値（タスクの内容・氏名・メールアドレスなど）は含めていません。',
  'ただし「入力」のファイル名、「最上位」のファイル名とフォルダ名、README の本文はそのまま表示しています。共有する前に、氏名やメールアドレスが含まれていないか確かめてください。',
];

export function inspectLines(report: InspectReport): string[] {
  const lines = [
    `入力: ${report.input}（ファイル ${report.entries} 個、合計 ${formatBytes(report.total_bytes)}）`,
    `最上位: ${report.top_level.join('、')}`,
  ];
  if (report.readme !== null)
    lines.push(
      'README:',
      ...report.readme
        .trimEnd()
        .split(/\r?\n/)
        .map((line) => `  | ${line}`)
    );
  lines.push('', `テーブル（${report.tables.length} 個）:`);
  for (const table of report.tables) {
    const columns = table.columns.map((column) => (column.type ? `${column.name} ${column.type}` : column.name));
    lines.push(`  ${table.name}（${table.rows} 行）`, `    列: ${columns.join(', ')}`);
    for (const [column, shapes] of Object.entries(table.shapes)) lines.push(`    ${column} の値の形: ${shapes.join(' / ')}`);
  }
  lines.push('', `合うプロファイル: ${report.profile ?? 'なし（このままでは取り込めません）'}`);
  for (const [id, missing] of Object.entries(report.missing)) {
    lines.push(`  ${id} に足りないもの:`);
    if (missing.tables.length > 0) lines.push(`    テーブル: ${missing.tables.join(', ')}`);
    for (const [table, columns] of Object.entries(missing.columns)) lines.push(`    ${table} の列: ${columns.join(', ')}`);
  }
  lines.push('', ...VERBATIM_NOTE);
  return lines;
}

const ACTION_TEXT = { new: '新しいプロジェクトとして作る', skip: '取り込み済み（飛ばす）', resume: '添付ファイルの続きから送る' } as const;

const actionText = (action: ProjectAction): string => (action.action === 'stop' ? `止まる: ${action.reason}` : ACTION_TEXT[action.action]);

function userLines(decisions: readonly UserDecision[], importer: Importer): string[] {
  const lines = [
    'ユーザーの結び付け:',
    ...renderTable(decisionRows(decisions), ['name', 'result', 'by'])
      .split('\n')
      .map((line) => `  ${line}`),
    '  結果は有効なユーザーで判定しています。招待中・停止中のアカウントに同じメールアドレスがあると、そのアカウントに結び付きます。',
  ];
  if (!importer.isAdmin)
    lines.push('  スペース管理者でないため、課題の登録者とコメントの投稿者はあなたになり、招待中のアカウントは作られません。');
  return lines;
}

export function userSummary(decisions: readonly UserDecision[], importer: Importer): string[] {
  const count = (result: UserDecision['result']) => decisions.filter((d) => d.result === result).length;
  const unlinked = decisions.filter((d) => d.result === 'none').map((d) => d.name);
  const lines = [
    `ユーザーの結び付け: 既存のユーザー ${count('existing')} 人 / 招待 ${count('invite')} 人 / 結び付けなし ${count('none')} 人${count('unconfirmed') > 0 ? ` / 確かめられない ID ${count('unconfirmed')} 人` : ''}`,
  ];
  if (unlinked.length > 0) lines.push(`  結び付かない人: ${unlinked.join('、')}（--user-map で変えられます。確認は --dry-run）`);
  if (!importer.isAdmin)
    lines.push('  スペース管理者でないため、課題の登録者とコメントの投稿者はあなたになり、招待中のアカウントは作られません');
  return lines;
}

function outcomeLine(outcome: ProjectOutcome): string | null {
  const { project, counts, users, attachments } = outcome;
  if (outcome.state === 'skipped') return null;
  const files = `添付 ${attachments.sent} 件${attachments.found > 0 ? `（送信済みだった ${attachments.found} 件を除く）` : ''}`;
  if (outcome.state === 'resumed') return `続きを送りました: ${project.project_key} (${outcome.name}) [${files}]`;
  return `取り込みました: ${project.project_key} (${outcome.name}) [課題 ${counts?.issues ?? 0}件 / コメント ${counts?.comments ?? 0}件 / 紐付け ${users?.linked ?? 0}名 / 招待 ${users?.invited ?? 0}名 / ${files}]`;
}

/** The decisions about the people of one project. */
const shownIn = (plan: Plan, p: Prepared): UserDecision[] => {
  const refs = new Set(p.project.bundle.users.map((user) => user.ref));
  return plan.decisions.filter((decision) => refs.has(decision.ref));
};

/** The decisions about the people of every project, each person once. */
export const shownDecisions = (plan: Plan): UserDecision[] => [
  ...new Map(plan.prepared.flatMap((p) => shownIn(plan, p)).map((d) => [d.ref, d])).values(),
];

/** The run for `--json`: each project with what the server would do with it, what was sent, warnings and notes. */
export function jsonReport(plan: Plan, actions: Actions, problems: readonly string[], ok: boolean, imported: ProjectOutcome[] | null) {
  const { options, prepared } = plan;
  return {
    ok,
    partial: prepared.some((p) => p.skipped.some((skip) => isLost(skip.reason))),
    mode: options.mode,
    out: options.out ?? null,
    source: plan.source.label,
    exported: prepared.map((p, i) => ({
      ...summaryOf(p),
      ...(actions[i] ? { action: actions[i] } : {}),
      ...(plan.server ? { users: shownIn(plan, p).map(({ link: _link, ...decision }) => decision) } : {}),
    })),
    imported: imported ? { projects: imported } : null,
    warnings: plan.warnings,
    notes: problems.length > 0 ? [...plan.notes, ...problems] : plan.notes,
  };
}

function dryRunLines(plan: Plan, actions: Actions, problems: readonly string[]): string[] {
  const { options, prepared, server } = plan;
  return [
    `確認しました（書き込みなし / ${plan.source.label}、時刻帯 ${options.timeZone}）`,
    ...prepared.flatMap((p, i) => {
      const action = actions[i];
      return [...projectLines(p, `[${i + 1}/${prepared.length}]`, options), ...(action ? [`  Tasklog: ${actionText(action)}`] : [])];
    }),
    ...(server ? ['', ...userLines(shownDecisions(plan), server.importer)] : []),
    ...(problems.length > 0 ? ['', '直接取り込むと、次の理由で何も送らずに止まります:', ...problems.map((p) => `  - ${p}`)] : []),
    '',
    `合計: ${describeCounts(plan.total)}`,
    `書き込み行数の見積もり: 約 ${estimateRows(plan.total).toLocaleString('en-US')} 行`,
  ];
}

/** What the run came to: the report with `--json`, else the dry run, the file saved, each project sent, notes and warnings. */
export function printResult(plan: Plan, actions: Actions, problems: readonly string[], imported: ProjectOutcome[] | null): void {
  const { io, options, total } = plan;
  if (options.json) {
    io.out(JSON.stringify(jsonReport(plan, actions, problems, options.mode !== 'dry-run' || problems.length === 0, imported), null, 2));
    return;
  }
  if (options.mode === 'dry-run') dryRunLines(plan, actions, problems).forEach((line) => io.out(line));
  if (options.out !== undefined)
    io.out(
      `保存しました: ${options.out}（${plan.prepared.length} プロジェクト / 課題 ${total.issues} 件 / コメント ${total.comments} 件）`
    );
  for (const outcome of imported ?? []) {
    const line = outcomeLine(outcome);
    if (line) io.out(line);
  }
  for (const note of plan.notes) io.err(`補足: ${note}`);
  if (!imported) for (const warning of plan.warnings) io.err(`警告: ${warning}`);
}
