import { createBlankScene, createId, type Box, type Port, type Scene } from '../../spec/diagrams/scene.ts';

export const diagramTemplates = [
  ['flow', '業務フロー', '業務と計画', '受付から承認、差し戻しまでの手順を図にします。'],
  ['mind', 'マインドマップ', '会議・発想', 'テーマから課題と解決策を枝分かれさせて考えます。'],
  ['kpt', 'KPT ふりかえり', '会議・発想', '続けたいこと、課題、次に試すことをチームで整理します。'],
  ['organization', '組織図', '業務と計画', '担当チームと責任者の関係をひと目で共有します。'],
  ['wireframe', 'ワイヤーフレーム', '設計・開発', '画面のレイアウトと主な操作を設計します。'],
  ['kanban', 'タスクボード', '業務と計画', '付箋を動かしてタスクの進み具合を共有します。'],
  ['sitemap', 'サイトマップ', '設計・開発', 'トップページから下層ページまでの階層を設計します。'],
  ['matrix', '優先度マトリクス', '業務と計画', '効果と実行のしやすさで、取り組む順番を決めます。'],
  ['system', 'システム構成図', '設計・開発', 'ブラウザ、アプリ、データの流れを可視化します。'],
  ['seats', '座席表', '業務と計画', '会場やオフィスの座席に参加者の名前を入れて使えます。'],
  ['ideas', 'アイデア整理', '会議・発想', '気づきとアイデアを並べ、次の行動につなげます。'],
  ['timeline', 'リリース計画', '業務と計画', '準備、開発、公開の節目と作業内容を時系列で整理します。'],
] as const;

export type DiagramTemplate = (typeof diagramTemplates)[number];
export type TemplateName = DiagramTemplate[0];

const blue = '#c7dcff',
  pink = '#ffd1dc',
  green = '#b7eed9',
  amber = '#ffe295',
  violet = '#dfd4ff',
  gray = '#e4ebf3';

export function diagramFromTemplate(name: TemplateName): Scene {
  const scene = createBlankScene(diagramTemplates.find(([id]) => id === name)![1]);
  const page = scene.pages[0];
  const shape = (text: string, box: Box, fill: string, kind: 'rect' | 'note' | 'ellipse' | 'diamond' = 'rect'): string => {
    const id = createId('e');
    page.elements.push({ id, kind, box, text, style: { fill, stroke: '#334765', width: 1.5, fontSize: 16 } });
    return id;
  };
  function link(from: string, to: string, start: Port = 'right', end: Port = 'left', text?: string) {
    page.elements.push({
      id: createId('e'),
      kind: 'connector',
      route: 'orthogonal',
      via: [],
      from: { id: from, port: start },
      to: { id: to, port: end },
      text,
    });
  }
  switch (name) {
    case 'flow': {
      const start = shape('申請', [22, 55, 138, 62], blue, 'ellipse');
      const check = shape('承認？', [246, 26, 172, 120], amber, 'diamond');
      const done = shape('公開', [523, 55, 138, 62], green, 'ellipse');
      const fix = shape('内容を修正', [251, 230, 162, 62], pink);
      link(start, check);
      link(check, done, 'right', 'left', 'はい');
      link(check, fix, 'bottom', 'top', 'いいえ');
      link(fix, start, 'left', 'bottom');
      break;
    }
    case 'mind': {
      const core = shape('サービス改善', [286, 137, 172, 94], violet, 'ellipse');
      for (const [i, [title, example, color]] of [
        ['利用者', '初めての方', blue],
        ['困りごと', '分かりにくい', pink],
        ['取り組み', 'ガイドを追加', amber],
        ['目標', '利用率の向上', green],
      ].entries()) {
        const left = i < 2;
        const y = i % 2 ? 252 : 54;
        const branch = shape(title, [left ? 148 : 480, y, 116, 58], color);
        const leaf = shape(example, [left ? -46 : 642, y, 150, 58], color);
        link(core, branch, left ? 'left' : 'right', left ? 'right' : 'left');
        link(branch, leaf, left ? 'left' : 'right', left ? 'right' : 'left');
      }
      break;
    }
    case 'kanban':
    case 'kpt': {
      const columns =
        name === 'kpt'
          ? [
              ['Keep ・ 続ける', '朝の情報共有', 'レビュー会', green],
              ['Problem ・ 課題', '手順が複雑', '確認の遅れ', pink],
              ['Try ・ 次に試す', '手順書を作る', '時間を決める', amber],
            ]
          : [
              ['未着手', '要件の確認', '資料作成', gray],
              ['進行中', 'デザイン', '動作確認', blue],
              ['完了', '初回ヒアリング', '環境準備', green],
            ];
      for (const [i, [title, first, second, color]] of columns.entries()) {
        const x = 20 + i * 238;
        shape(title, [x, 20, 218, 52], color);
        shape(first, [x + 8, 90, 200, 80], color, 'note');
        shape(second, [x + 8, 185, 200, 80], color, 'note');
      }
      break;
    }
    case 'sitemap':
    case 'organization': {
      const site = name === 'sitemap';
      const parent = shape(site ? 'トップページ' : 'プロジェクト責任者', [280, 20, 200, 62], violet);
      const groups = site
        ? [
            ['サービス', '機能', '料金'],
            ['会社情報', '概要', '採用'],
            ['サポート', 'FAQ', 'お問い合わせ'],
          ]
        : [
            ['企画', '調査', '広報'],
            ['開発', '設計', '実装'],
            ['運用', '品質管理', '窓口'],
          ];
      for (const [i, [title, a, b]] of groups.entries()) {
        const x = 20 + i * 250;
        const middle = shape(title, [x + 36, 146, 148, 56], [blue, green, amber][i]);
        link(parent, middle, 'bottom', 'top');
        for (const [j, child] of [a, b].entries()) link(middle, shape(child, [x + 115 * j, 272, 105, 60], gray), 'bottom', 'top');
      }
      break;
    }
    case 'wireframe':
      shape('ヘッダー   /   ナビゲーション', [30, 20, 660, 56], blue);
      shape('メニュー', [30, 90, 140, 294], gray);
      shape('メインコンテンツ', [186, 90, 504, 115], '#f5f7fb');
      shape('カード A', [186, 220, 244, 94], violet);
      shape('カード B', [446, 220, 244, 94], green);
      shape('次へ', [535, 332, 155, 52], blue);
      break;
    case 'matrix': {
      const labels = ['計画して進める', 'すぐに着手', '見送る', '空き時間に対応'];
      for (const [i, label] of labels.entries()) {
        const x = 96 + (i % 2) * 292,
          y = 18 + Math.floor(i / 2) * 174;
        shape(label, [x, y, 272, 50], [blue, green, gray, amber][i]);
        shape(
          ['新機能の検討', '離脱の改善', '全面刷新', '文言の修正'][i],
          [x + 43, y + 62, 186, 82],
          [blue, green, gray, amber][i],
          'note'
        );
      }
      shape('効果 大', [0, 21, 80, 48], gray);
      shape('効果 小', [0, 195, 80, 48], gray);
      shape('時間がかかる', [96, 368, 272, 48], gray);
      shape('取り組みやすい', [388, 368, 272, 48], gray);
      break;
    }
    case 'system': {
      const client = shape('ブラウザ', [16, 132, 154, 74], blue);
      const app = shape('アプリ', [274, 132, 154, 74], violet);
      const data = shape('データベース', [536, 30, 174, 74], green);
      const files = shape('ファイル保存', [536, 236, 174, 74], amber);
      link(client, app, 'right', 'left', 'HTTPS');
      link(app, data);
      link(app, files);
      break;
    }
    case 'seats':
      shape('ステージ', [105, 30, 430, 65], green);
      for (let row = 0; row < 4; row++) {
        for (let seat = 0; seat < 6; seat++)
          shape(row + 1 + '-' + (seat + 1), [105 + seat * 72, 125 + row * 70, 56, 48], seat < 3 ? blue : violet);
      }
      break;
    case 'ideas':
      for (const [i, title] of ['いま起きていること', '解決案', '次に試すこと'].entries()) {
        shape(title, [55 + 230 * i, 90, 194, 130], [amber, pink, green][i], 'note');
      }
      break;
    case 'timeline': {
      let previous: string | undefined;
      for (const [i, [phase, task]] of [
        ['準備', '仕様を確定'],
        ['開発', '機能を実装'],
        ['テスト', '品質を確認'],
        ['公開', '動作を確認'],
      ].entries()) {
        const x = 25 + i * 210;
        const next = shape(phase, [x, 60, 150, 70], [blue, violet, amber, green][i], 'ellipse');
        if (previous) link(previous, next);
        link(next, shape(task, [x, 202, 150, 70], gray), 'bottom', 'top');
        previous = next;
      }
    }
  }
  return scene;
}
