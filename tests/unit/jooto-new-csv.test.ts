import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { detectJootoCsv } from '../../importers/jooto/detect.ts';
import { parseClock, parseSlashDate, readNewCsv } from '../../importers/jooto/new-csv.ts';

const ITEMS_HEADER =
  'リスト名*,タスク名*,説明,ステータス*,ラベル,タスク担当者,タスク開始日,タスク開始時間,タスク締切日,タスク締切時間,予定,実績,チェックリスト名,アイテム名,アイテム完了フラグ,アイテム担当者,アイテム開始日,アイテム開始時間,アイテム締切日,アイテム締切時間';
const TASKS_HEADER =
  'リスト名,タスク名,説明,ステータス,ラベル,タスク担当者,タスク開始日,タスク開始時間,タスク締切日,タスク締切時間,予定,実績';
const COMMENTS_HEADER = 'リスト名,タスク名,コメント投稿日,コメント投稿時間,コメント投稿者,コメント投稿内容';

/** A file in the shape of the import template: a note row, then a task spread over item rows, then a repeated name. */
const ITEMS = [
  ITEMS_HEADER,
  '"2〜100文字","2〜100文字",説明,未着手、進行中、完了、保留、中止のいずれかの値を入力,,,,,,,,,,,,,,,,',
  'ToDo,設計書,本文,進行中,優先度:高、設計,担当A、担当B,2026/3/1,8:00,2026/3/31,17:30,10,2.5,観点,構成,1,担当A、担当B,2026/3/2,10:00,2026/3/3,,',
  'ToDo,設計書,,,,,,,,,,,観点,用語,0,,,,,,',
  'ToDo,設計書,,,,,,,,,,,,補足,,,,,,,',
  'ToDo,設計書,,,,,,,,,,,別の観点,図,,,,,,,',
  'ToDo,別タスク,,完了,,,2026/1/5,,,,,,,,,,,,,',
  'ToDo,設計書,二つ目,未着手,,,,,,,,,,,,,,,,',
].join('\r\n');

const COMMENTS = [
  COMMENTS_HEADER,
  'ToDo,設計書,2026/3/2,9:05,担当A,"確認します\n明日まで"',
  'ToDo,設計書,2026/3/2,,担当B,時刻なし',
  'ToDo,無いタスク,2026/3/2,9:05,担当A,行き先なし',
].join('\n');

describe('Jooto new CSV', () => {
  it('detects the three kinds of file by their headers', () => {
    assert.equal(detectJootoCsv(ITEMS), 'new_items');
    assert.equal(detectJootoCsv(TASKS_HEADER), 'new_tasks');
    assert.equal(detectJootoCsv(COMMENTS), 'new_comments');
  });

  it('reads dates and times written without zero padding', () => {
    assert.equal(parseSlashDate('2023/1/1'), '2023-01-01');
    assert.equal(parseClock('8:00'), '08:00');
    assert.equal(parseClock('24:00'), undefined);
    assert.equal(parseSlashDate(''), null);
    assert.equal(parseSlashDate('2024/2/29'), '2024-02-29');
    assert.equal(parseSlashDate('2026/2/29'), undefined);
    assert.equal(parseSlashDate('2026/13/1'), undefined);
    assert.equal(parseClock('09:01:60'), undefined);
  });

  const snapshot = readNewCsv({
    boardName: 'サンプル',
    files: [
      { name: 'items.csv', text: ITEMS },
      { name: 'comments.csv', text: COMMENTS },
    ],
    fingerprint: 'abc',
    timeZone: 'Asia/Tokyo',
  });
  const [board] = snapshot.boards;

  it('skips the note row and joins the item rows of one task', () => {
    assert.equal(snapshot.source.kind, 'new_csv');
    assert.deepEqual(
      board.tasks.map((task) => [task.key, task.number, task.status]),
      [
        ['list:ToDo/task:設計書', 1, 'in_progress'],
        ['list:ToDo/task:別タスク', 2, 'done'],
        ['list:ToDo/task:設計書#2', 3, 'to_do'],
      ]
    );
    const [task] = board.tasks;
    assert.equal(task.description, '本文');
    assert.deepEqual(task.label_keys, ['label:優先度:高', 'label:設計']);
    assert.deepEqual(task.assignee_keys, ['name:担当A', 'name:担当B']);
    assert.deepEqual(task.start, { date: '2026-03-01', time: '08:00' });
    assert.deepEqual(task.deadline, { date: '2026-03-31', time: '17:30' });
    assert.equal(task.effort, 10);
    assert.equal(task.actual, 2.5);
    assert.deepEqual(
      task.checklists.map((checklist) => [checklist.title, checklist.items.map((item) => [item.content, item.checked])]),
      [
        [
          '観点',
          [
            ['構成', true],
            ['用語', false],
            ['補足', null],
          ],
        ],
        ['別の観点', [['図', null]]],
      ]
    );
    assert.deepEqual(task.checklists[0].items[0].assignee_keys, ['name:担当A', 'name:担当B']);
    assert.deepEqual(task.checklists[0].items[0].start, { date: '2026-03-02', time: '10:00' });
    assert.deepEqual(task.checklists[0].items[0].deadline, { date: '2026-03-03', time: null });
  });

  it('gives comments to the first task of the name, in UTC, and counts the ones with no task', () => {
    const [task, , twin] = board.tasks;
    assert.deepEqual(
      task.comments.map(({ key, author_key, body, created_at }) => ({ key, author_key, body, created_at })),
      [
        { key: 'list:ToDo/task:設計書/cm1', author_key: 'name:担当A', body: '確認します\n明日まで', created_at: '2026-03-02 00:05:00' },
        { key: 'list:ToDo/task:設計書/cm2', author_key: 'name:担当B', body: '時刻なし', created_at: '2026-03-01 15:00:00' },
      ]
    );
    assert.deepEqual(twin.comments, []);
    assert.ok(snapshot.warnings.some((warning) => warning.includes('同じ名前のタスク「設計書」')));
    assert.ok(snapshot.warnings.some((warning) => warning.includes('コメント 1 件')));
  });

  it('distinguishes list and task names containing separators and leaves an invalid comment time unset', () => {
    const result = readNewCsv({
      boardName: 'x',
      fingerprint: '',
      timeZone: 'UTC',
      files: [
        { name: 'tasks.csv', text: [TASKS_HEADER, 'A,B/task:C', 'A/task:B,C'].join('\n') },
        { name: 'comments.csv', text: [COMMENTS_HEADER, 'A/task:B,C,2026/3/2,24:00,担当者,対象'].join('\n') },
      ],
    });
    const [a, b] = result.boards[0].tasks;
    assert.equal(a.comments.length, 0);
    assert.equal(b.comments[0].body, '対象');
    assert.equal(b.comments[0].created_at, null);
    assert.match(result.warnings.join(''), /投稿日時/);
  });

  it('reads a task file without items as one task per row', () => {
    const tasks = readNewCsv({
      boardName: 'x',
      files: [
        {
          name: 'tasks.csv',
          text: [TASKS_HEADER, 'A,一,,保留,,,,,,,,', ',,,,,,,,,,,', 'A,一,,中止,,,,,,,,', 'A,一,,未着手,,,,,,,,'].join('\n'),
        },
      ],
      fingerprint: '',
      timeZone: 'Asia/Tokyo',
    });
    assert.deepEqual(
      tasks.boards[0].tasks.map((task) => [task.key, task.status]),
      [
        ['list:A/task:一', 'pending'],
        ['list:A/task:一#2', 'cancel'],
        ['list:A/task:一#3', 'to_do'],
      ]
    );
  });

  it('keeps separate tasks with the same name and different details, and rejects rows without a task name', () => {
    const read = (rows: string[]) =>
      readNewCsv({
        boardName: 'x',
        files: [{ name: 'tasks.csv', text: [ITEMS_HEADER, ...rows].join('\n') }],
        fingerprint: '',
        timeZone: 'Asia/Tokyo',
      });
    const first = 'A,確認,初稿,進行中,,,,,,,,,項目,本文';
    const second = 'A,確認,改訂,完了,,,,,,,,,項目,図版';
    const tasks = read([first, second]).boards[0].tasks;
    assert.deepEqual(
      tasks.map((task) => [task.description, task.checklists[0].items.length]),
      [
        ['初稿', 1],
        ['改訂', 1],
      ]
    );
    assert.throws(() => read(['A,,本文,未着手']), /タスク名/);
  });

  it('refuses two task files or a file that is not a Jooto CSV', () => {
    const read = (files: { name: string; text: string }[]) => () => readNewCsv({ boardName: 'x', files, fingerprint: '', timeZone: 'UTC' });
    assert.throws(read([{ name: 'a.csv', text: 'キー,件名\n' }]), /新エクスポート CSV/);
    assert.throws(
      read([
        { name: 'a.csv', text: TASKS_HEADER },
        { name: 'b.csv', text: TASKS_HEADER },
      ]),
      /1 つ/
    );
  });
});
