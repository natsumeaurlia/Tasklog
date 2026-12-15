import { type Layout, blue, gold, ink, lilac, mint, mist, paper, rose, tone } from './drawing.ts';

type Device = 'generic' | 'pixel' | 'iphone' | 'galaxy' | 'android' | 'ios';
type Screen = readonly [heading: string, primary: string, lines: string[], button: string];
export function phones(device: Device, ...screens: Screen[]): Layout {
  return ({ box, path, label }) => {
    const w = device === 'galaxy' ? 254 : device === 'iphone' ? 235 : 247;
    const ios = device === 'ios' || device === 'iphone';
    screens.forEach(([heading, primary, lines, button], i) => {
      const x = i * (w + 55),
        fill = [blue, lilac, mint][i % 3];
      box('', [x, 0, w, 488], paper, 'rect', { width: 3 });
      if (device === 'iphone') box('', [x + w / 2 - 33, 9, 66, 13], ink, 'rect', { width: 0 });
      else if (device !== 'generic') box('', [x + (device === 'android' ? 18 : w / 2 - 5), 9, 10, 10], ink, 'ellipse');
      label(heading, [x + 8, 33, w - 16, 48], 19, ink, ios ? 'center' : 'start');
      if (device === 'pixel' || device === 'ios') {
        box('', [x + w / 2 - 35, 91, 70, 70], fill, 'ellipse');
        label(primary, [x + 12, 162, w - 24, 46], 17);
      } else {
        box(primary, [x + 14, 90, w - 28, 103], fill, 'rect', { fontSize: 18 });
      }
      const h = 172 / lines.length;
      lines.forEach((line, j) => {
        const y = 213 + h * j;
        if (device === 'android' || device === 'galaxy') box('', [x + 17, y + 9, 24, 24], tone(j), 'ellipse');
        const pad = device === 'android' || device === 'galaxy' ? 51 : 16;
        label(line, [x + pad, y, w - pad - 13, h - 5], 15, ink, 'start');
        path(
          [
            [x + 14, y + h - 3],
            [x + w - 14, y + h - 3],
          ],
          '#c7d2e2',
          1
        );
      });
      box(button, [x + 15, 402, w - 30, 50], ink, 'rect', { stroke: paper, width: 0 });
      if (ios || device === 'pixel')
        path(
          [
            [x + w / 2 - 44, 473],
            [x + w / 2 + 44, 473],
          ],
          ink,
          4
        );
      else for (let j = 0; j < 3; j++) box('', [x + w / 2 - 37 + j * 32, 465, 11, 11], mist, j === 1 ? 'ellipse' : 'rect');
    });
  };
}

export function site(
  layout: 'shop' | 'landing' | 'corporate' | 'feed' | 'profile' | 'news' | 'sketch',
  name: string,
  nav: string[],
  featured: string,
  items: string[],
  action: string
): Layout {
  return ({ box, label, path }) => {
    box('', [0, 0, 900, 526], paper, 'rect', { width: 2 });
    box(name, [15, 13, 184, 51], layout === 'sketch' ? mist : blue);
    nav.forEach((item, i) => label(item, [420 + i * 153, 16, 140, 46], 16));
    path(
      [
        [0, 79],
        [900, 79],
      ],
      ink,
      1.5
    );
    if (layout === 'feed' || layout === 'profile') {
      const profile = layout === 'profile';
      if (profile) box('', [18, 96, 860, 111], lilac);
      box('', [46, profile ? 128 : 108, 110, 110], mint, 'ellipse');
      label(featured, [17, profile ? 246 : 226, 178, 64], 18);
      box(action, [18, 322, 173, 52], blue);
      items.forEach((t, i) => {
        const x = 221 + (i % 2) * 331,
          y = (profile ? 223 : 99) + Math.floor(i / 2) * (profile ? 145 : 203);
        box('', [x, y, 320, profile ? 133 : 192], mist);
        box('', [x + 14, y + 12, 41, 41], tone(i), 'ellipse');
        label(t, [x + 65, y + 10, 235, 44], 16, ink, 'start');
        for (let j = 0; j < 3; j++)
          path(
            [
              [x + 18, y + 70 + j * 18],
              [x + 276 - 34 * j, y + 70 + j * 18],
            ],
            '#92a6bf',
            4
          );
      });
      return;
    }
    const banner = layout === 'landing' || layout === 'corporate';
    const sketch = layout === 'sketch';
    const left = layout === 'shop' || layout === 'news' ? 184 : 18;
    if (left > 18)
      ['すべて', '新着', 'カテゴリー', '保存済み'].forEach((s, i) => box(s, [15, 98 + i * 77, 151, 66], i === 0 ? blue : mist));
    const width = 882 - left;
    box('', [left, 98, width, banner ? 218 : 164], sketch ? paper : layout === 'shop' ? gold : layout === 'corporate' ? blue : mist);
    if (sketch) {
      path([
        [19, 99],
        [881, 261],
      ]);
      path([
        [881, 99],
        [19, 261],
      ]);
    }
    box(featured, [left + 22, 114, width - 44, banner ? 90 : 65], sketch ? paper : 'transparent', 'rect', { fontSize: 24, width: 0 });
    box(action, [left + width / 2 - 94, banner ? 221 : 191, 188, 52], sketch ? mist : mint);
    const w = (width + 12) / items.length;
    items.forEach((title, i) => {
      const y = banner ? 333 : 281;
      const x = left + i * w;
      box(title, [x, y, w - 12, 505 - y], sketch ? paper : [lilac, mint, blue, rose][i], 'rect', { fontSize: 18 });
      if (sketch)
        path(
          [
            [x + 17, y + 27],
            [x + w - 34, y + 25],
            [x + w - 37, y + 64],
            [x + 17, y + 67],
            [x + 17, y + 27],
          ],
          '#516383',
          2
        );
      else box('', [x + 20, y + 17, w - 52, 31], paper, 'rect', { width: 0 });
    });
  };
}
export const tablet: Layout = ({ box, label, path }) => {
  box('', [0, 0, 802, 556], mist, 'rect', { width: 5 });
  box('', [26, 24, 750, 508], paper);
  box('ノート一覧', [26, 24, 214, 72], blue);
  ['今週の記録', '会議', 'アイデア', '下書き'].forEach((s, i) => box(s, [37, 111 + 72 * i, 192, 62], i === 0 ? mint : mist));
  label('今週の記録', [272, 46, 330, 56], 22, ink, 'start');
  box('共有', [644, 48, 98, 44], gold);
  for (let i = 0; i < 5; i++)
    path(
      [
        [273, 134 + i * 38],
        [706 - (i % 2) * 78, 134 + i * 38],
      ],
      '#98aac2',
      4
    );
  box('写真', [272, 327, 225, 158], lilac);
  box('スケッチ', [515, 327, 225, 158], rose);
};
