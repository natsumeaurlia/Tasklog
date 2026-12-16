import { blue, gold, ink, lilac, mint, mist, paper, rose, tone, type Layout } from './drawing.ts';

type Group = readonly [string, ...string[]];

/** Each heading and sticky note is a separate editable element. */
export function columns(...groups: Group[]): Layout {
  return ({ box }) => {
    const w = groups.length > 4 ? 176 : 212;
    groups.forEach(([heading, ...notes], i) => {
      const x = i * (w + 18);
      box(heading, [x, 0, w, 54], tone(i), 'rect', { fontSize: 17 });
      notes.forEach((note, j) => box(note, [x + 5, 74 + j * 98, w - 10, 82], j % 2 === 0 ? tone(i) : mist, 'note'));
    });
  };
}
export function cards(across: number, ...groups: Group[]): Layout {
  return ({ box, label }) => {
    const width = across === 2 ? 340 : 244;
    const height = 76 + Math.max(...groups.map((g) => g.length - 1)) * 52;
    groups.forEach(([heading, ...lines], i) => {
      const x = (i % across) * (width + 16),
        y = Math.floor(i / across) * (height + 16);
      box('', [x, y, width, height], mist, 'rect', { stroke: '#abbad0' });
      box(heading, [x, y, width, 52], tone(i), 'rect', { fontSize: 17 });
      lines.forEach((line, j) => label(line, [x + 10, y + 62 + j * 52, width - 20, 48], 16, ink, 'start'));
    });
  };
}
export function matrix(columnLabels: string[], rowLabels: string[], cells: string[][]): Layout {
  return ({ box }) => {
    const w = columnLabels.length > 5 ? 122 : 174;
    const h = rowLabels.length > 5 ? 48 : 72;
    columnLabels.forEach((text, i) => box(text, [155 + i * (w + 4), 0, w, 52], tone(i)));
    rowLabels.forEach((row, j) => {
      const y = 56 + j * (h + 4);
      box(row, [0, y, 151, h], mist);
      columnLabels.forEach((_, i) => {
        const text = cells[j][i];
        box(text, [155 + i * (w + 4), y, w, h], text === 'A' ? gold : text === 'R' ? mint : j % 2 === 0 ? paper : '#f6f8fe', 'rect', {
          stroke: '#4a607a',
          fontSize: 15,
        });
      });
    });
  };
}
export function quadrants(x: [string, string], y: [string, string], notes: [string, string, string, string]): Layout {
  return ({ box, label, path }) => {
    path(
      [
        [98, 2],
        [98, 430],
        [744, 430],
      ],
      ink,
      3
    );
    path(
      [
        [422, 5],
        [422, 423],
      ],
      '#8fa3bb'
    );
    path(
      [
        [105, 213],
        [738, 213],
      ],
      '#8fa3bb'
    );
    y.forEach((t, i) => label(t, [0, 69 + i * 210, 90, 68], 16));
    x.forEach((t, i) => label(t, [130 + i * 320, 442, 260, 44], 17));
    notes.forEach((n, i) => box(n, [141 + (i % 2) * 320, 40 + Math.floor(i / 2) * 208, 235, 138], tone(i), 'note', { fontSize: 19 }));
  };
}
export function worksheet(title: string, ...rows: Group[]): Layout {
  return ({ box, label }) => {
    box(title, [0, 0, 744, 70], ink, 'rect', { stroke: paper, fontSize: 24, width: 0 });
    rows.forEach(([head, ...notes], i) => {
      const y = 78 + i * 83;
      box(head, [0, y, 178, 75], tone(i));
      const w = 566 / notes.length;
      notes.forEach((text, j) => {
        box('', [186 + j * w, y, w - 8, 75], mist, 'rect', { width: 0 });
        label(text, [192 + j * w, y + 3, w - 20, 69], 16, ink, 'start');
      });
    });
  };
}
export function checklist(title: string, entries: string[], done = 1): Layout {
  return ({ box, label, path }) => {
    box(title, [0, 0, 635, 66], lilac, 'rect', { fontSize: 22 });
    entries.forEach((name, i) => {
      const y = 88 + i * 65;
      box('', [14, y, 36, 36], i < done ? mint : paper);
      if (i < done)
        path(
          [
            [21, y + 17],
            [30, y + 26],
            [43, y + 10],
          ],
          '#126246',
          4
        );
      label(name, [72, y - 6, 455, 48], 18, ink, 'start');
      box(i < done ? '完了' : '未完了', [535, y - 3, 95, 42], i < done ? mint : mist);
      path(
        [
          [4, y + 50],
          [630, y + 50],
        ],
        '#b6c6db',
        1
      );
    });
  };
}
export function persona(role: string, profile: string, goal: string, trouble: string, action: string): Layout {
  return ({ box, label }) => {
    box('', [0, 0, 245, 402], mist);
    box('', [81, 31, 83, 83], blue, 'ellipse');
    box('', [43, 118, 159, 76], blue, 'ellipse');
    label(role, [10, 216, 225, 58], 21);
    label(profile, [14, 286, 217, 84], 16);
    [goal, trouble, action].forEach((note, i) => {
      const y = i * 138;
      box(['達成したいこと', '困りごと', '行動・きっかけ'][i], [265, y, 465, 42], [mint, rose, gold][i]);
      box(note, [265, y + 42, 465, 84], paper, 'rect', { fontSize: 17 });
    });
  };
}
export function slides(topic: string, subtitle: string, story: [string, string, string], dark = false): Layout {
  return ({ box, label }) => {
    const fg = dark ? paper : ink;
    box('', [0, 0, 860, 476], dark ? '#1d2944' : paper);
    box('', [0, 0, 16, 476], mint, 'rect', { width: 0 });
    label(topic, [44, 24, 765, 66], 34, fg, 'start');
    label(subtitle, [44, 102, 765, 52], 20, fg, 'start');
    story.forEach((point, i) => {
      const x = 46 + 264 * i;
      box('0' + (i + 1), [x, 178, 60, 60], [mint, gold, lilac][i], 'ellipse', { fontSize: 20 });
      box(point, [x, 251, 238, 154], [mint, gold, lilac][i], 'rect', { fontSize: 19 });
    });
    label('01   /   ' + topic, [44, 430, 760, 30], 13, fg, 'end');
  };
}
export function calendar(title: string, days: number, weeks: number, events: Partial<Record<number, string>>): Layout {
  return ({ box, label }) => {
    const w = days === 5 ? 176 : 133,
      h = weeks > 1 ? 69 : 112;
    label(title, [0, 0, days * w, 48], 23, ink, 'start');
    for (let i = 0; i < days; i++) {
      box(['月', '火', '水', '木', '金', '土', '日'][i], [i * w, 58, w - 4, 38], i >= 5 ? rose : blue);
      for (let j = 0; j < weeks; j++) {
        const day = j * days + i + 1,
          event = events[day];
        const caption = weeks === 1 ? (event ?? '') : day > 31 ? '' : [String(day), event].filter(Boolean).join('\n');
        box(caption, [i * w, 100 + j * h, w - 4, h - 4], event ? (i % 2 ? gold : mint) : i >= 5 ? mist : paper, 'rect', { fontSize: 15 });
      }
    }
  };
}
export function schedule(units: string[], tasks: [string, number, number][]): Layout {
  return ({ box, path }) => {
    const w = units.length > 7 ? 83 : 122;
    units.forEach((unit, i) => {
      const x = 200 + i * w;
      box(unit, [x, 0, w - 4, 46], mist);
      path(
        [
          [x, 54],
          [x, 54 + tasks.length * 72],
        ],
        '#cfdaea',
        1
      );
    });
    tasks.forEach(([name, from, to], i) => {
      const y = 54 + i * 72;
      box(name, [0, y, 188, 60], mist);
      box(name, [206 + from * w, y + 8, (to - from + 1) * w - 12, 44], tone(i), 'rect', { fontSize: 14 });
    });
  };
}
