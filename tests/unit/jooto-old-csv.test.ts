import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { parseCsvRows } from '../../importers/csv.ts';
import { detectJootoCsv } from '../../importers/jooto/detect.ts';
import { restoreEmoji } from '../../importers/jooto/emoji.ts';
import { zonedDate, zonedInstant } from '../../importers/jooto/model.ts';
import { boardNameFromFileName, parseOldDate, readOldCsv, splitComment, unescapeMarkdown } from '../../importers/jooto/old-csv.ts';

const HEADER = 'リスト,タスク番号,タスク名,説明,ラベル,担当者,開始日,締切日,チェックリスト,チェックリスト項目,コメント';

/** An old export of a made-up project, written the way Jooto writes it: BOM, CRLF and quoted multi-line cells. */
const CSV = `\uFEFF${[
  HEADER,
  '未着手,1,T-001 要件整理,"概要\n- \\*\\*太字\\*\\* と \\`code\\`\nC:\\temp は残す","優先度:高, 設計",山田 太郎,2026-03-01T09:30:00+09:00,2026-03-12T18:00:00+09:00,手順,下書き,"山田 太郎: 下書きしました :thumbsup:\n次は 09:00:00 に確認 :unknown_code:"',
  ',,,,,,,,"",見直し,"佐藤 花子:  "',
  ',,,,,,,,レビュー観点,誤字,佐藤 花子: 時刻は 10:30: で確定',
  ',,,,,,,,"",表記ゆれ,',
  '未着手,3,T-003 日付だけ,,指定なし,,2026-03-05,2026-03-06,,,コロンの無いコメント',
  '完了,2,T-002 世界時,,"優先度:低",,2026-03-14T23:00:00+00:00,,,,',
  '',
].join('\r\n')}`;

describe('Jooto old CSV: cells', () => {
  it('splits CSV rows with BOM, CRLF, quotes and line breaks in a cell', () => {
    assert.deepEqual(parseCsvRows('\uFEFFa,"b,1"\r\n"c\n""d""",e\n'), [
      ['a', 'b,1'],
      ['c\n"d"', 'e'],
    ]);
  });

  it('recognizes the old export only with a task name column', () => {
    assert.equal(detectJootoCsv(CSV), 'old');
    assert.equal(detectJootoCsv('リスト,タスク番号,説明'), null);
    assert.equal(detectJootoCsv('キー,件名\r\n'), null);
  });

  it('removes the backslash only before the characters the export escapes', () => {
    assert.equal(unescapeMarkdown('\\*\\*a\\*\\* \\` \\# \\\\ \\q C:\\temp'), '**a** ` # \\ \\q C:\\temp');
  });

  it('turns known shortcodes back into emoji and leaves times and unknown codes', () => {
    assert.equal(
      restoreEmoji(':thumbsup: :pray::rocket: 09:00:00 :nope: 10:blush:'),
      '\u{1F44D} \u{1F64F}\u{1F680} 09:00:00 :nope: 10\u{1F60A}'
    );
    assert.equal(restoreEmoji('12:30:thumbsup:'), '12:30\u{1F44D}');
  });

  it('splits a comment at the first colon and space', () => {
    assert.deepEqual(splitComment('作成者: 本文: 続き'), { author: '作成者', body: '本文: 続き' });
    assert.deepEqual(splitComment('作成者:  '), { author: '作成者', body: '' });
    assert.deepEqual(splitComment('名前の無い本文'), { author: null, body: '名前の無い本文' });
  });

  it('reads a date alone as it is and a date and time on the calendar of the time zone', () => {
    assert.deepEqual(parseOldDate('2026-03-05', 'Asia/Tokyo'), { date: '2026-03-05', time: null });
    assert.deepEqual(parseOldDate('2026-03-01T09:30:00+09:00', 'Asia/Tokyo'), { date: '2026-03-01', time: '09:30' });
    assert.deepEqual(parseOldDate('2026-03-14T23:00:00+00:00', 'Asia/Tokyo'), { date: '2026-03-15', time: '08:00' });
    assert.equal(parseOldDate('', 'Asia/Tokyo'), null);
    assert.equal(parseOldDate('来週', 'Asia/Tokyo'), undefined);
    assert.equal(parseOldDate('2026-02-29', 'Asia/Tokyo'), undefined);
    assert.equal(parseOldDate('2026-02-29T09:00:00+09:00', 'Asia/Tokyo'), undefined);
  });

  it('shows midnight as 00:00 and turns a wall-clock time back into the same instant', () => {
    assert.deepEqual(zonedDate(new Date('2026-03-14T15:00:00Z'), 'Asia/Tokyo'), { date: '2026-03-15', time: '00:00' });
    assert.equal(zonedInstant('2026-03-15', '00:00', 'Asia/Tokyo').toISOString(), '2026-03-14T15:00:00.000Z');
    assert.equal(zonedInstant('2026-07-01', '12:00', 'America/New_York').toISOString(), '2026-07-01T16:00:00.000Z');
  });

  it('takes the project name from the file name the export gives', () => {
    assert.equal(boardNameFromFileName('/tmp/2026-12-08_120000_サイト改修.csv'), 'サイト改修');
    assert.equal(boardNameFromFileName('export.csv'), 'export');
  });
});

describe('Jooto old CSV: snapshot', () => {
  const snapshot = readOldCsv({ boardName: 'サンプル', text: CSV, fingerprint: 'f'.repeat(64), timeZone: 'Asia/Tokyo' });
  const [board] = snapshot.boards;
  const task = (number: number) => board.tasks.find((t) => t.number === number)!;

  it('describes the source and has no ids', () => {
    assert.deepEqual(snapshot.source, { kind: 'old_csv', id: 'jooto:csv', has_ids: false, fingerprint: 'f'.repeat(64) });
    assert.equal(board.key, 'サンプル');
    assert.deepEqual(snapshot.warnings, []);
  });

  it('keeps lists and labels in the order they first appear', () => {
    assert.deepEqual(
      board.lists.map((list) => [list.key, list.position]),
      [
        ['list:未着手', 1],
        ['list:完了', 2],
      ]
    );
    assert.deepEqual(
      board.labels.map((label) => label.name),
      ['優先度:高', '設計', '優先度:低']
    );
  });

  it('reads a task row and adds the rows after it as items and comments', () => {
    const first = task(1);
    assert.equal(first.key, '#1');
    assert.equal(first.title, 'T-001 要件整理');
    assert.equal(first.description, '概要\n- **太字** と `code`\nC:\\temp は残す');
    assert.deepEqual(first.label_keys, ['label:優先度:高', 'label:設計']);
    assert.deepEqual(first.assignee_keys, ['name:山田 太郎']);
    assert.deepEqual(first.start, { date: '2026-03-01', time: '09:30' });
    assert.deepEqual(first.deadline, { date: '2026-03-12', time: '18:00' });
    assert.deepEqual(first.checklists, [
      {
        title: '手順',
        items: [
          { content: '下書き', checked: null, assignee_keys: [], start: null, deadline: null },
          { content: '見直し', checked: null, assignee_keys: [], start: null, deadline: null },
        ],
      },
      {
        title: 'レビュー観点',
        items: [
          { content: '誤字', checked: null, assignee_keys: [], start: null, deadline: null },
          { content: '表記ゆれ', checked: null, assignee_keys: [], start: null, deadline: null },
        ],
      },
    ]);
    assert.deepEqual(
      first.comments.map(({ key, author_key, author_name, body }) => ({ key, author_key, author_name, body })),
      [
        {
          key: '#1/cm1',
          author_key: 'name:山田 太郎',
          author_name: '山田 太郎',
          body: '下書きしました \u{1F44D}\n次は 09:00:00 に確認 :unknown_code:',
        },
        { key: '#1/cm2', author_key: 'name:佐藤 花子', author_name: '佐藤 花子', body: '' },
        { key: '#1/cm3', author_key: 'name:佐藤 花子', author_name: '佐藤 花子', body: '時刻は 10:30: で確定' },
      ]
    );
  });

  it('reads "指定なし" as no label and a comment without a name as one with no author', () => {
    const third = task(3);
    assert.deepEqual(third.label_keys, []);
    assert.deepEqual(third.start, { date: '2026-03-05', time: null });
    assert.deepEqual(third.comments[0].author_key, null);
    assert.equal(third.comments[0].body, 'コロンの無いコメント');
  });

  it('moves a UTC time nine hours ahead when read in Asia/Tokyo', () => {
    assert.deepEqual(task(2).start, { date: '2026-03-15', time: '08:00' });
    assert.equal(task(2).deadline, null);
  });

  it('leaves out what the old export does not carry', () => {
    for (const t of board.tasks) {
      assert.equal(t.status, null);
      assert.equal(t.created_at, null);
      assert.equal(t.archived, false);
      assert.deepEqual(t.attachments, []);
    }
    assert.deepEqual(
      snapshot.users.map((user) => user.key),
      ['name:山田 太郎', 'name:佐藤 花子']
    );
  });

  it('compares task numbers by value and keeps unknown emoji names intact', () => {
    assert.equal(restoreEmoji(':constructor: :__proto__:'), ':constructor: :__proto__:');
    const text = [HEADER, 'A,01,一', 'B,1,二'].join('\n');
    const result = readOldCsv({ boardName: 'x', text, fingerprint: '', timeZone: 'UTC' });
    assert.deepEqual(
      result.boards[0].tasks.map((t) => t.number),
      [1, null]
    );
    assert.match(result.warnings.join(''), /重複/);
  });

  it('warns about a date it cannot read and a repeated task number', () => {
    const text = [HEADER, 'A,1,一,,,,来週,,,,', 'A,1,二,,,,,,,,'].join('\n');
    const read = readOldCsv({ boardName: 'x', text, fingerprint: '', timeZone: 'Asia/Tokyo' });
    assert.equal(read.boards[0].tasks.length, 2);
    assert.equal(read.boards[0].tasks[1].number, null);
    assert.equal(read.warnings.length, 2);
  });
});
