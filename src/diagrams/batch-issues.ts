/** A row owns its two request identities. Never recreate the issue as a separate
 * write from its link; the diagram issue route commits them atomically. */
export interface BatchScope {
  diagramId: string;
  projectId: number;
  projectKey: string;
  pageId: string;
  rev: number;
}

export interface BatchFields {
  summary: string;
  assigneeId: number | null;
  dueDate: string;
  parentKey: string;
  typeId: number | null;
  embed: boolean;
  custom: Record<string, string>;
}

interface IssueBody {
  rev: number;
  anchor_id: string;
  role: 'work';
  embed: boolean;
  issue: {
    project_id: number;
    summary: string;
    assignee_ids: number[];
    due_date: string;
    parent_issue_key?: string;
    issue_type_id: number | null;
    custom_fields: Record<string, string>;
  };
}

export interface BatchRow {
  elementId: string;
  fields: BatchFields;
  state: 'ready' | 'sending' | 'created' | 'failed';
  error?: string;
  issueKey?: string;
  anchor?: { rev: number; key: string; id?: string };
  request?: { key: string; body: IssueBody; uncertain: boolean };
}

interface Created {
  issue: { id: number; issue_key: string; project_id: number };
  link: { id: string; issue_id: number; diagram_id: string; anchor_id: string };
}

type Send = <T>(url: string, options?: { method: 'POST'; headers: Record<string, string>; body: unknown }) => Promise<T>;

export function issueRow(elementId: string, summary: string, typeId: number | null): BatchRow {
  return {
    elementId,
    state: 'ready',
    fields: { summary, typeId, assigneeId: null, dueDate: '', parentKey: '', embed: true, custom: {} },
  };
}

export function fixedRow(row: BatchRow): boolean {
  return row.state === 'created' || row.state === 'sending' || !!row.request?.uncertain;
}

const header = (key: string) => ({ 'Idempotency-Key': key });
const errorStatus = (err: unknown) => (err instanceof Error && 'status' in err ? Number(err.status) : 0);

async function prepareRow(scope: BatchScope, row: BatchRow, base: string, send: Send, check: () => void) {
  // A lost acknowledgement may mean the issue already exists. Replay exactly
  // that body, even if a parent disappeared or the room has since advanced.
  if (row.request?.uncertain) return row.request;
  const fields = row.fields;
  const summary = fields.summary.trim();
  if (!summary || summary.length > 200) throw new Error('件名を1〜200文字で入力してください');
  const parent = fields.parentKey.trim().toUpperCase();
  const prefix = scope.projectKey + '-';
  if (parent && (!parent.startsWith(prefix) || !/^[1-9]\d*$/.test(parent.slice(prefix.length))))
    throw new Error('同じプロジェクトの親課題キーを指定してください');
  check();
  if (row.anchor?.rev !== scope.rev) row.anchor = { rev: scope.rev, key: crypto.randomUUID() };
  const anchor = row.anchor;
  if (!anchor.id) {
    const { anchor_id } = await send<{ anchor_id: string }>(base + '/anchors', {
      method: 'POST',
      headers: header(anchor.key),
      body: { rev: scope.rev, target: { kind: 'element', pageId: scope.pageId, elementId: row.elementId } },
    });
    if (typeof anchor_id !== 'string' || !anchor_id.startsWith('a_')) throw new Error('図形の参照先を確認できません');
    anchor.id = anchor_id;
  }
  const body: IssueBody = {
    rev: scope.rev,
    anchor_id: anchor.id,
    role: 'work',
    embed: fields.embed,
    issue: {
      project_id: scope.projectId,
      summary,
      assignee_ids: fields.assigneeId ? [fields.assigneeId] : [],
      due_date: fields.dueDate,
      ...(parent ? { parent_issue_key: parent } : {}),
      issue_type_id: fields.typeId,
      custom_fields: { ...fields.custom },
    },
  };
  if (!row.request || JSON.stringify(row.request.body) !== JSON.stringify(body)) {
    row.request = { key: crypto.randomUUID(), body, uncertain: false };
  }
  return row.request;
}

export function issueBatch(scope: BatchScope, rows: BatchRow[], send: Send, live: () => boolean) {
  const base = '/api/diagrams/' + encodeURIComponent(scope.diagramId);
  let running = false;

  async function submit(changed: (row: BatchRow) => void) {
    if (running || !live()) return;
    const queue = rows.filter((row) => row.state === 'ready' || row.state === 'failed');
    let next = 0;
    let stopped = '';
    function check() {
      if (stopped || !live()) throw new Error(stopped || '課題の作成を中断しました');
    }
    async function work() {
      while (next < queue.length && live() && !stopped) {
        const row = queue[next++];
        row.state = 'sending';
        row.error = undefined;
        changed(row);
        try {
          const request = await prepareRow(scope, row, base, send, check);
          check();
          const retrying = request.uncertain;
          request.uncertain = true;
          const { issue, link } = await send<Created>(base + '/issues', {
            method: 'POST',
            headers: header(request.key),
            body: request.body,
          }).catch((err: unknown) => {
            // A validation rejection is safe to correct. A timeout, a malformed
            // success or an unavailable server must not mint a second key.
            const status = errorStatus(err);
            const stale = status === 409 && err instanceof Error && 'code' in err && err.code === 'CONFLICT';
            if (stale || (!retrying && [400, 413, 422, 429].includes(status))) request.uncertain = false;
            throw err;
          });
          if (
            !Number.isSafeInteger(issue.id) ||
            issue.id < 1 ||
            typeof issue.issue_key !== 'string' ||
            !issue.issue_key ||
            issue.project_id !== scope.projectId ||
            !link.id ||
            link.diagram_id !== scope.diagramId ||
            link.anchor_id !== request.body.anchor_id ||
            link.issue_id !== issue.id
          )
            throw new Error('課題との関連付けを確認できません');
          request.uncertain = false;
          row.issueKey = issue.issue_key;
          row.state = 'created';
        } catch (err) {
          const status = errorStatus(err);
          if ([401, 403, 404].includes(status)) stopped = '図の編集権限を確認してください';
          if (status === 409) stopped = '図の最新版を開き、関連課題を確認してください';
          row.state = 'failed';
          row.error =
            stopped ||
            (row.request?.uncertain
              ? '結果不明。同じ内容で再送して確認してください'
              : status === 429
                ? 'しばらく待ってから再送してください'
                : err instanceof Error
                  ? err.message
                  : '作成できませんでした');
        }
        changed(row);
      }
    }
    running = true;
    try {
      await Promise.all(Array.from({ length: Math.min(3, queue.length) }, work));
      while (next < queue.length) {
        const row = queue[next++];
        row.state = 'failed';
        row.error = stopped || '未送信';
        changed(row);
      }
      return stopped;
    } finally {
      running = false;
    }
  }
  return { submit };
}
