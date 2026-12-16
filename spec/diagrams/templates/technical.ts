import { blue, gold, ink, lilac, mint, mist, paper, rose, tone, type Layout } from './drawing.ts';

export function sequence(actors: string[], messages: [number, number, string][]): Layout {
  return ({ box, path, arrow }) => {
    actors.forEach((actor, i) => {
      box(actor, [i * 262, 0, 160, 60], tone(i));
      const x = 80 + i * 262;
      for (let y = 68; y < 90 + messages.length * 76; y += 20)
        path(
          [
            [x, y],
            [x, y + 10],
          ],
          '#8295ae',
          2
        );
    });
    messages.forEach(([from, to, message], i) => {
      const y = 96 + i * 76;
      const lifeline = (index: number) => box('', [72 + index * 262, y, 16, 42], tone(index));
      const forward = to > from;
      arrow(lifeline(from), lifeline(to), forward ? 'right' : 'left', forward ? 'left' : 'right', message, 'straight');
    });
  };
}

export function entities(records: [string, ...string[]][], relationships: [number, number, string][]): Layout {
  return ({ box, arrow }) => {
    const tall = Math.max(...records.map((r) => r.length - 1)) * 39 + 68;
    const ids = records.map(([name, ...fields], i) => {
      const x = (i % 3) * 352,
        y = Math.floor(i / 3) * (tall + 102);
      const id = box('', [x, y, 224, tall], paper);
      box(name, [x, y, 224, 54], tone(i), 'rect', { fontSize: 18 });
      fields.forEach((field, j) =>
        box(field, [x + 5, y + 59 + 39 * j, 214, 37], j % 2 ? mist : paper, 'rect', { fontSize: 15, width: 0, align: 'start' })
      );
      return id;
    });
    relationships.forEach(([a, b, relation]) => {
      if (Math.abs(b - a) === 3) arrow(ids[a], ids[b], a < b ? 'bottom' : 'top', a < b ? 'top' : 'bottom', relation);
      else arrow(ids[a], ids[b], a < b ? 'right' : 'left', a < b ? 'left' : 'right', relation);
    });
  };
}

export function topology(gateway: string, middle: string, clients: string[], bus = false): Layout {
  return ({ box, arrow, path }) => {
    const w = clients.length * 180 - 24;
    const start = box(gateway, [w / 2 - 95, 0, 190, 75], blue, 'ellipse');
    const hub = box(middle, [w / 2 - 96, 136, 192, 64], gold);
    arrow(start, hub, 'bottom', 'top');
    if (bus)
      path(
        [
          [0, 257],
          [w, 257],
        ],
        ink,
        5
      );
    clients.forEach((c, i) => {
      const node = box(c, [180 * i, 322, 156, 72], tone(i + 1));
      if (bus)
        path([
          [180 * i + 78, 257],
          [180 * i + 78, 322],
        ]);
      else arrow(hub, node, 'bottom', 'top');
    });
    if (bus)
      path([
        [w / 2, 200],
        [w / 2, 257],
      ]);
  };
}
export function network(boundary: string, entry: string, frontend: string, services: [string, string], storage: [string, string]): Layout {
  return ({ box, arrow }) => {
    box(boundary, [193, 0, 730, 388], '#eef4ff', 'frame', { fontSize: 17, stroke: '#637da8' });
    const client = box(entry, [0, 159, 150, 80], mint, 'ellipse');
    const router = box(frontend, [236, 159, 166, 80], blue);
    arrow(client, router);
    services.forEach((name, i) => {
      const process = box(name, [480, 68 + i * 186, 160, 76], i ? lilac : gold);
      const resource = box(storage[i], [715, 68 + i * 186, 174, 76], i ? rose : mint);
      arrow(router, process);
      arrow(process, resource);
    });
  };
}
export function services(tiles: [string, string][]): Layout {
  return ({ box, label }) => {
    tiles.forEach(([short, caption], i) => {
      const x = (i % 4) * 213,
        y = Math.floor(i / 4) * 172;
      box('', [x, y, 196, 156], mist, 'rect', { stroke: '#b6c5d8' });
      box(short, [x + 47, y + 13, 102, 76], tone(i), i % 3 === 2 ? 'ellipse' : 'rect', { fontSize: 22 });
      label(caption, [x + 6, y + 96, 184, 48], 16);
    });
  };
}
export function useCases(actor: string, system: string, actions: string[], other: string): Layout {
  return ({ box, arrow, label }) => {
    const height = actions.length * 102 + 50;
    box(system, [212, 0, 356, height], mist, 'frame', { fontSize: 18 });
    const who = box(actor, [0, height / 2 - 36, 134, 72], mint, 'rect');
    const target = box(other, [643, height / 2 - 36, 154, 72], gold, 'rect');
    actions.forEach((name, i) => {
      const node = box(name, [273, 38 + 102 * i, 234, 82], i % 2 === 0 ? paper : blue, 'ellipse');
      arrow(who, node, 'right', 'left', undefined, 'straight');
      if (i > 0) arrow(node, target, 'right', 'left', undefined, 'straight');
    });
    label('利用者', [0, height / 2 + 38, 134, 36], 14, ink);
    label('外部サービス', [638, height / 2 + 38, 164, 36], 14, ink);
  };
}
export const timing: Layout = ({ box, path }) => {
  const states = [
    ['操作', 0, 1, 1, 0, 0, 0, 0],
    ['処理', 0, 0, 1, 1, 1, 0, 0],
    ['応答', 0, 0, 0, 0, 0, 1, 1],
  ] as const;
  states.forEach(([name, ...values], i) => {
    const y = 55 + i * 132;
    box(name, [0, y, 120, 87], tone(i));
    const line: [number, number][] = [];
    values.forEach((v, j) => {
      const x = 160 + 96 * j,
        level = y + (v ? 9 : 80);
      line.push([x, level], [x + 96, level]);
      if (i === 0) {
        box('T' + j, [x, 0, 94, 38], mist);
        path(
          [
            [x, 48],
            [x, 440],
          ],
          '#c4d2e2',
          1
        );
      }
    });
    path(line, ink, 3);
  });
};
export const components: Layout = ({ box, arrow }) => {
  box('サービスの境界', [0, 0, 812, 416], mist, 'frame');
  const parts = ['画面', '注文管理', '支払い連携', '通知処理'].map((title, i) => {
    const x = [55, 325, 595, 325][i],
      y = i === 3 ? 266 : 83;
    const id = box(title, [x, y, 165, 90], tone(i));
    for (const dy of [16, 52]) box('', [x - 10, y + dy, 28, 18], paper);
    return id;
  });
  arrow(parts[0], parts[1], 'right', 'left', '注文');
  arrow(parts[1], parts[2], 'right', 'left', '決済');
  arrow(parts[1], parts[3], 'bottom', 'top', '完了イベント');
};
export const deployment: Layout = ({ box, arrow }) => {
  const ids = ['利用端末', 'アプリサーバー', 'データ領域'].map((host, i) => {
    const x = i * 314;
    const base = box('', [x, 0, 226, 274], mist);
    box(host, [x, 0, 226, 58], tone(i));
    box(['ブラウザ', 'API コンテナ', '注文データ'][i], [x + 25, 87, 176, 60], paper);
    box(['キャッシュ', 'ログ収集', 'バックアップ'][i], [x + 25, 177, 176, 60], paper);
    return base;
  });
  arrow(ids[0], ids[1], 'right', 'left', 'HTTPS');
  arrow(ids[1], ids[2], 'right', 'left', 'SQL');
};
