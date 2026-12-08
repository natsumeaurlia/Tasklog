import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { issuePieces, issuesToSend, nextIssueRequest, oversizedIssues } from '../../importers/bundle.ts';
import type { BundleIssue } from '../../importers/bundle.ts';
import { estimateRows, freePlanNote } from '../../importers/jooto/estimate.ts';
import type { JBoard, JList, JTask, JootoSnapshot } from '../../importers/jooto/model.ts';
import {
  ARCHIVE_STATUS,
  ATTACHMENT_ONLY_COMMENT,
  FIELD_ORIGINAL_LIST,
  FIELD_STATUS,
  boardToImport,
  closedDecision,
  projectKeyFor,
} from '../../importers/jooto/to-bundle.ts';

const NOW = new Date('2026-04-01T00:00:00Z');

function list(id: number, name: string, extra: Partial<JList> = {}): JList {
  return { key: `l${id}`, name, position: id, color: null, auto_status: null, archived: false, ...extra };
}

function task(id: number, listKey: string, extra: Partial<JTask> = {}): JTask {
  return {
    key: `t${id}`,
    number: id,
    list_key: listKey,
    title: `タスク ${id}`,
    description: '',
    status: null,
    start: null,
    deadline: null,
    effort: null,
    actual: null,
    archived: false,
    label_keys: [],
    assignee_keys: [],
    follower_keys: [],
    creator_key: null,
    created_at: null,
    updated_at: null,
    checklists: [],
    comments: [],
    attachments: [],
    ...extra,
  };
}

const USERS: JootoSnapshot['users'] = [
  { key: 'u1', name: 'kanri', display_name: '管理 一郎', email: 'admin@example.com', org_role: 'administrator' },
  { key: 'u2', name: 'staff', display_name: '担当 二郎', email: 'staff@example.com', org_role: 'staff' },
  { key: 'u3', name: 'guest', display_name: '外部 三子', email: 'guest@example.com', org_role: 'guest' },
  { key: 'u4', name: 'viewer', display_name: '閲覧 四郎', email: 'viewer@example.com', org_role: 'viewer' },
];

const BOARD: JBoard = {
  key: 'b10',
  title: 'Web 改修',
  description: '説明',
  archived: false,
  members: [
    { user_key: 'u1', role: 'owner' },
    { user_key: 'u2', role: 'member' },
    { user_key: 'u3', role: 'sub_member' },
    { user_key: 'u4', role: 'viewer' },
  ],
  lists: [
    list(1, '未着手', { auto_status: 'to_do', color: '#4dabff' }),
    list(2, 'Done'),
    list(3, '確認待ち'),
    list(4, '中止', { auto_status: 'cancel' }),
    list(5, '未着手'),
    list(6, '旧要件', { archived: true }),
  ],
  labels: [
    { key: 'c1', name: '優先度:高', color: '#ff0000', position: 1 },
    { key: 'c2', name: '優先度:中', color: null, position: 2 },
    { key: 'c3', name: 'デザイン', color: 'red', position: 3 },
  ],
  tasks: [
    task(1, 'l1', {
      status: 'done',
      start: { date: '2026-03-15', time: '08:00' },
      deadline: { date: '2026-03-16', time: null },
      label_keys: ['c3', 'c2', 'c1'],
      assignee_keys: ['u2', 'u1', 'u4'],
      follower_keys: ['u1'],
      creator_key: 'u2',
      created_at: '2026-03-01 00:00:00',
      checklists: [
        {
          title: '手順',
          items: [
            {
              content: '確認',
              checked: true,
              assignee_keys: ['u2', 'u1', 'u3'],
              start: { date: '2026-03-02', time: '10:00' },
              deadline: { date: '2026-03-03', time: '17:00' },
            },
            { content: '連絡', checked: null, assignee_keys: [], start: null, deadline: null },
          ],
        },
      ],
      comments: [
        { key: 'cm1', author_key: 'u2', author_name: '担当 二郎', body: '了解', created_at: '2026-03-02 01:00:00', attachment_keys: [] },
        { key: 'cm2', author_key: 'u9', author_name: '退会 九郎', body: '', created_at: null, attachment_keys: ['a1'] },
        { key: 'cm3', author_key: null, author_name: '', body: '名前なし', created_at: null, attachment_keys: [] },
      ],
      attachments: [
        {
          key: 'a1',
          file_name: 'shot.png',
          content_type: 'image/png',
          size: 10,
          uploaded_at: '2026-03-02 02:00:00',
          owner_key: 'u9',
          comment_key: 'cm2',
          locator: 'attachment/1/shot.png',
        },
      ],
    }),
    task(2, 'l2', { status: 'to_do' }),
    task(3, 'l3', { archived: true, start: { date: '2026-01-01', time: null } }),
    task(4, 'l6'),
    task(5, 'l5', { number: null }),
  ],
};

const SNAPSHOT: Pick<JootoSnapshot, 'source' | 'users'> = {
  source: { kind: 'org_zip', id: 'jooto:org:1', has_ids: true, fingerprint: 'fp' },
  users: USERS,
};

describe('Jooto to Tasklog: lists', () => {
  it('decides closed lists by option, auto status, name and otherwise open', () => {
    const options = { closedLists: ['P/確認待ち'], openLists: ['P/Done'] };
    assert.deepEqual(closedDecision('P', { name: '確認待ち', auto_status: null }, options), { closed: true, reason: 'option' });
    assert.deepEqual(closedDecision('P', { name: 'Done', auto_status: null }, options), { closed: false, reason: 'option' });
    assert.deepEqual(closedDecision('P', { name: 'x', auto_status: 'cancel' }, {}), { closed: true, reason: 'auto_status' });
    assert.deepEqual(closedDecision('P', { name: ' Completed ', auto_status: null }, {}), { closed: true, reason: 'name' });
    assert.deepEqual(closedDecision('P', { name: '完了済み', auto_status: null }, {}), { closed: true, reason: 'name' });
    assert.deepEqual(closedDecision('P', { name: '作業中', auto_status: 'done' }, {}), { closed: true, reason: 'auto_status' });
    assert.deepEqual(closedDecision('P', { name: '作業中', auto_status: 'in_progress' }, {}), { closed: false, reason: 'default' });
  });

  it('makes each open list a status in order, with an archive status last when anything is archived', () => {
    const project = boardToImport(SNAPSHOT, BOARD, { now: NOW });
    assert.deepEqual(project.bundle.statuses, [
      { name: '未着手', color: '#4DABFF', is_closed: 0, hidden_on_board: 0 },
      { name: 'Done', is_closed: 1, hidden_on_board: 0 },
      { name: '確認待ち', is_closed: 0, hidden_on_board: 0 },
      { name: '中止', is_closed: 1, hidden_on_board: 0 },
      { name: '未着手 (2)', is_closed: 0, hidden_on_board: 0 },
      { name: ARCHIVE_STATUS, color: '#9E9E9E', is_closed: 1, hidden_on_board: 1 },
    ]);
    assert.deepEqual(
      project.lists.map((decision) => [decision.name, decision.status_name, decision.reason, decision.tasks]),
      [
        ['未着手', '未着手', 'default', 1],
        ['Done', 'Done', 'name', 1],
        ['確認待ち', '確認待ち', 'default', 1],
        ['中止', '中止', 'auto_status', 0],
        ['未着手', '未着手 (2)', 'default', 1],
        ['旧要件', null, 'default', 1],
      ]
    );
  });

  it('puts archived tasks and tasks of archived lists in the archive status with their list kept', () => {
    const { issues } = boardToImport(SNAPSHOT, BOARD, { now: NOW }).bundle;
    const byKey = new Map(issues.map((issue) => [issue.source_key, issue]));
    assert.equal(byKey.get('t3')?.status_name, ARCHIVE_STATUS);
    assert.equal(byKey.get('t3')?.custom_fields[FIELD_ORIGINAL_LIST], '確認待ち');
    assert.equal(byKey.get('t4')?.status_name, ARCHIVE_STATUS);
    assert.equal(byKey.get('t4')?.custom_fields[FIELD_ORIGINAL_LIST], '旧要件');
    assert.equal(byKey.get('t5')?.status_name, '未着手 (2)');
  });

  it('counts tasks whose status and list disagree on being finished', () => {
    const project = boardToImport(SNAPSHOT, BOARD, { now: NOW });
    assert.deepEqual(project.mismatches, { closed_status_in_open_list: 1, open_status_in_closed_list: 1 });
  });
});

describe('Jooto to Tasklog: tasks', () => {
  const project = boardToImport(SNAPSHOT, BOARD, { now: NOW });
  const first = project.bundle.issues[0];

  it('maps the fields of a task', () => {
    assert.equal(first.key_id, 1);
    assert.equal(first.issue_type_name, 'タスク');
    assert.deepEqual(first.category_names, ['デザイン', '優先度:中', '優先度:高']);
    assert.equal(first.category_name, 'デザイン');
    assert.equal(first.priority_id, 2);
    assert.deepEqual(first.assignee_refs, ['u2', 'u1']);
    assert.equal(first.assignee_ref, 'u2');
    assert.deepEqual(first.watcher_refs, ['u1']);
    assert.equal(first.created_by_ref, 'u2');
    assert.equal(first.created_at, '2026-03-01 00:00:00');
    assert.equal(first.start_date, '2026-03-15');
    assert.equal(first.start_time, '08:00');
    assert.equal(first.due_date, '2026-03-16');
    assert.equal(first.due_time, '');
    assert.deepEqual(first.custom_fields, { [FIELD_STATUS]: '完了' });
    assert.equal(project.bundle.issues[1].priority_id, 3);
  });

  it('numbers a task without a number after the largest and says so', () => {
    assert.equal(project.bundle.issues[4].key_id, 5);
    assert.ok(project.warnings.some((warning) => warning.includes('5 番')));
  });

  it('creates the custom fields only for what the project has, and none for the times', () => {
    assert.deepEqual(
      project.bundle.customFields.map((field) => [field.name, field.field_type, field.options]),
      [
        [FIELD_STATUS, 'select', ['未着手', '進行中', '完了', '中止', '保留']],
        [FIELD_ORIGINAL_LIST, 'text', []],
      ]
    );
    const plain = boardToImport(SNAPSHOT, { ...BOARD, lists: [list(1, 'A')], tasks: [task(1, 'l1')] }, { now: NOW });
    assert.deepEqual(plain.bundle.customFields, []);
    assert.deepEqual(
      plain.bundle.statuses.map((status) => status.name),
      ['A']
    );
  });

  it('keeps label colours and order as categories', () => {
    assert.deepEqual(project.bundle.categories, [
      { name: '優先度:高', color: '#FF0000', display_order: 1 },
      { name: '優先度:中', display_order: 2 },
      { name: 'デザイン', display_order: 3 },
    ]);
  });

  it('turns checklist items into rows with the main assignee, their times, and notes for the other assignees', () => {
    assert.deepEqual(first.checklists, [
      {
        title: '手順',
        items: [
          {
            content: '確認（ほかの担当: 管理 一郎、外部 三子）',
            checked: 1,
            assignee_ref: 'u2',
            start_date: '2026-03-02',
            due_date: '2026-03-03',
            start_time: '10:00',
            due_time: '17:00',
          },
          { content: '連絡', checked: 0, assignee_ref: null, start_date: '', due_date: '', start_time: '', due_time: '' },
        ],
      },
    ]);
  });

  it('keeps comment authors only when linked in an administrator import, and fills missing bodies and times', () => {
    assert.deepEqual(first.comments, [
      {
        content: '**担当 二郎**（Jooto での投稿者）\n\n了解',
        author_ref: 'u2',
        author: '担当 二郎',
        created_at: '2026-03-02 01:00:00',
        source_key: 'cm1',
      },
      {
        content: `**退会 九郎**（Jooto での投稿者）\n\n${ATTACHMENT_ONLY_COMMENT}`,
        author_ref: null,
        author: '退会 九郎',
        created_at: '2026-04-01 00:00:02',
        source_key: 'cm2',
      },
      { content: '名前なし', author_ref: null, author: null, created_at: '2026-04-01 00:00:03', source_key: 'cm3' },
    ]);
    const linked = boardToImport(SNAPSHOT, BOARD, { now: NOW, authors: { isAdmin: true, linked: new Set(['u2']) } });
    assert.equal(linked.bundle.issues[0].comments[0].content, '了解');
    const notAdmin = boardToImport(SNAPSHOT, BOARD, { now: NOW, authors: { isAdmin: false, linked: new Set(['u2']) } });
    assert.ok(notAdmin.bundle.issues[0].comments[0].content.startsWith('**担当 二郎**'));
  });

  it('lists attachments with the comment they belong to and leaves out an owner who is not in the project', () => {
    assert.deepEqual(project.attachments, [
      {
        source_key: 'a1',
        issue: 't1',
        comment: 'cm2',
        filename: 'shot.png',
        content_type: 'image/png',
        uploaded_at: '2026-03-02 02:00:00',
        size: 10,
        locator: 'attachment/1/shot.png',
      },
    ]);
  });
});

describe('Jooto to Tasklog: people and keys', () => {
  it('leaves viewers out unless asked, and maps roles', () => {
    const project = boardToImport(SNAPSHOT, BOARD, { now: NOW });
    assert.deepEqual(project.bundle.users, [
      { ref: 'u1', name: '管理 一郎', email: 'admin@example.com', role: 'member', project_role: 'admin' },
      { ref: 'u2', name: '担当 二郎', email: 'staff@example.com', role: 'member', project_role: 'member' },
      { ref: 'u3', name: '外部 三子', email: 'guest@example.com', role: 'guest', project_role: 'member' },
    ]);
    assert.deepEqual(project.excluded_viewers, ['閲覧 四郎']);
    const withViewers = boardToImport(SNAPSHOT, BOARD, { now: NOW, includeViewers: true });
    assert.deepEqual(withViewers.bundle.users.at(-1), {
      ref: 'u4',
      name: '閲覧 四郎',
      email: 'viewer@example.com',
      role: 'guest',
      project_role: 'member',
    });
    assert.deepEqual(withViewers.bundle.issues[0].assignee_refs, ['u2', 'u1', 'u4']);
  });

  it('decides the project key from the option, the name or JOOTO', () => {
    assert.equal(projectKeyFor('Web 改修', undefined), 'WEB');
    assert.equal(projectKeyFor('社内業務', undefined), 'JOOTO');
    assert.equal(projectKeyFor('社内業務', 'ops-1'), 'OPS1');
    assert.equal(projectKeyFor('A', undefined), 'JOOTO');
    const project = boardToImport(SNAPSHOT, BOARD, { now: NOW, projectKeys: new Map([['Web 改修', 'site']]) });
    assert.equal(project.project_key, 'SITE');
    assert.equal(project.bundle.project.project_key, 'SITE');
  });

  it('starts a key taken from the name with a letter, as the import form asks', () => {
    assert.equal(projectKeyFor('合成ボード_tasks', undefined), 'TASKS');
    assert.equal(projectKeyFor('2026 Plan', undefined), 'PLAN');
    assert.equal(projectKeyFor('第2期 B', undefined), 'JOOTO');
    assert.equal(projectKeyFor('Web 改修', '2026_ops'), '2026_OPS');
  });

  it('counts what it writes and estimates rows', () => {
    const project = boardToImport(SNAPSHOT, BOARD, { now: NOW });
    assert.deepEqual(project.counts, {
      issues: 5,
      comments: 3,
      checklists: 1,
      items: 2,
      labelLinks: 3,
      assigneeLinks: 2,
      watchers: 1,
      attachments: 1,
      attachmentBytes: 10,
    });
    assert.equal(estimateRows(project.counts), 5 * 22 + 3 * 4 + 2 + 2 * 2 + 3 * 2 + 2 * 3 + 3 + 7);
    assert.equal(freePlanNote(100_000), null);
    assert.match(freePlanNote(100_001) ?? '', /Free/);
  });
});

describe('Import requests: chunks', () => {
  const comment = (n: number, content = 'c') => ({
    content,
    author_ref: null,
    author: null,
    created_at: '2026-01-01 00:00:00',
    source_key: `cm${n}`,
  });
  const issue = (key: string, comments: number, description = ''): BundleIssue => ({
    key_id: 1,
    summary: key,
    description,
    issue_type_name: 'タスク',
    status_name: 'A',
    priority_id: 3,
    category_name: null,
    assignee_ref: null,
    start_date: '',
    due_date: '',
    estimated_hours: null,
    actual_hours: null,
    custom_fields: {},
    created_by_ref: null,
    source_key: key,
    comments: Array.from({ length: comments }, (_, i) => comment(i)),
  });

  it('splits an issue with too many comments or too many bytes into pieces', () => {
    assert.deepEqual(
      issuePieces(issue('t1', 450)).map((piece) => piece.comments.length),
      [200, 200, 50]
    );
    const big = { ...issue('t2', 0), comments: [comment(1, 'x'.repeat(500_000)), comment(2, 'y'.repeat(500_000))] };
    assert.deepEqual(
      issuePieces(big).map((piece) => piece.comments.map((c) => c.source_key)),
      [['cm1'], ['cm2']]
    );
    assert.equal(issuePieces(issue('t3', 3)).length, 1);
  });

  it('fits every request of a split issue in the byte limit, counting the request around it', () => {
    const body = (pieces: readonly unknown[]) => new TextEncoder().encode(JSON.stringify({ issues: pieces })).length;
    const base = new TextEncoder().encode(JSON.stringify(issue('t4', 0))).length;
    // Two comments that bring the issue to 899,999 bytes: alone it fits, in a request it does not.
    const half = Math.floor((899_999 - base - 1) / 2);
    const comments = [comment(1), comment(2)].map((c) => ({ ...c, content: '' }));
    const pad = half - new TextEncoder().encode(JSON.stringify(comments[0])).length;
    const nearly = { ...issue('t4', 0), comments: comments.map((c) => ({ ...c, content: 'x'.repeat(pad) })) };
    const total = new TextEncoder().encode(JSON.stringify(nearly)).length;
    assert.ok(total <= 899_999 && total > 900_000 - body([]), String(total));
    const pieces = issuePieces(nearly);
    assert.equal(pieces.length, 2);
    for (let at = 0; at < pieces.length;) {
      const request = nextIssueRequest(pieces, at, 50);
      assert.ok(body(request) <= 900_000, String(body(request)));
      at += request.length;
    }

    // A later piece carries only what finds the issue imported, so a long description is not sent again with it.
    const described = { ...issue('t5', 0, 'd'.repeat(600_000)), comments: [1, 2, 3].map((n) => comment(n, 'c'.repeat(150_000))) };
    const split = issuePieces(described);
    assert.deepEqual(
      split.map((piece) => [Object.keys(piece).length > 3 ? 'whole' : Object.keys(piece).sort().join(','), piece.comments.length]),
      [
        ['whole', 1],
        ['comments,key_id,source_key', 2],
      ]
    );
  });

  it('names the issues no request can carry, before anything is sent', () => {
    const huge = { ...issue('t6', 0), key_id: 6, comments: [comment(1, 'z'.repeat(950_000))] };
    const long = { ...issue('t7', 0, 'd'.repeat(950_000)), key_id: 7 };
    assert.deepEqual(
      oversizedIssues([issue('t1', 3), huge, issue('t8', 450), long]).map((i) => i.key_id),
      [6, 7]
    );
  });

  it('fills a request up to the count, the comments and never two pieces of one issue', () => {
    const pieces = [issue('a', 150), issue('b', 40), issue('c', 20), ...issuePieces(issue('d', 250)), issue('e', 0)];
    const requests: string[][] = [];
    for (let at = 0; at < pieces.length;) {
      const request = nextIssueRequest(pieces, at, 3);
      requests.push(request.map((piece) => `${piece.source_key}:${piece.comments.length}`));
      at += request.length;
    }
    assert.deepEqual(requests, [['a:150', 'b:40'], ['c:20'], ['d:200'], ['d:50', 'e:0']]);
  });

  it('leaves out imported issues and keeps their comments not imported yet', () => {
    const left = issuesToSend([issue('a', 2), issue('b', 2), issue('c', 1)], new Set(['a', 'b']), new Set(['cm0', 'cm1']));
    assert.deepEqual(
      left.map((piece) => [piece.source_key, piece.comments.length]),
      [['c', 1]]
    );
    const partly = issuesToSend([issue('a', 3)], new Set(['a']), new Set(['cm0']));
    assert.deepEqual(
      partly[0].comments.map((c) => c.source_key),
      ['cm1', 'cm2']
    );
  });
});
