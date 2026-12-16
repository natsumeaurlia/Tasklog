import type { DiagramImport, ImportWarning } from './types.ts';

const decorations: Record<string, string> = {
  rounded: '角丸',
  arcSize: '角丸の大きさ',
  shadow: '影',
  dashed: '破線',
  gradientColor: 'グラデーション',
  fontStyle: '文字の装飾',
  fontColor: '文字色',
  fontFamily: 'フォント',
  opacity: '透明度',
  startArrow: '始点の矢印',
  endArrow: '終点の矢印',
  sketch: '手描き風の線',
};

// Keep the original per-cell values intact in the import manifest.
function descriptions(reason: string) {
  const [message, keys] = reason.split(': ');
  if (message === '再現できない装飾' && keys) return keys.split(', ').map((key) => (decorations[key] ?? '装飾') + 'を省略');
  if (message === '未対応の色指定') return [keys === 'fillColor' ? '塗り色を変更' : '線の色を変更'];
  if (message === '範囲外のサイズ指定') return [keys === 'fontSize' ? '文字サイズを変更' : '線幅を変更'];
  if (message === '未対応の図形を矩形に置き換えました') return ['図形を長方形に変更'];
  return [message];
}

export function conversionNotes(imported: DiagramImport) {
  const groups = new Map<string, ImportWarning[]>();
  for (const item of imported.warnings) {
    for (const description of descriptions(item.reason)) {
      const items = groups.get(description) ?? [];
      items.push(item);
      groups.set(description, items);
    }
  }
  const details = document.createElement('details');
  details.className = 'drawio-notes';
  const summary = document.createElement('summary');
  const sorted = [...groups].sort((a, b) => b[1].length - a[1].length);
  const labels = sorted.map(([reason, items]) => reason + ' ' + items.length + '件');
  summary.innerHTML = '<strong>変換時の変更点</strong> <span></span>';
  summary.querySelector('span')!.textContent =
    labels.slice(0, 3).join('、') + (labels.length > 3 ? ' ほか' + (labels.length - 3) + '種類' : '');
  details.append(summary);
  details.ontoggle = () => {
    if (!details.open || details.childElementCount > 1) return;
    const names = new Map(imported.manifest.pages.map((page) => [page.sourcePageId || page.pageId, page.name]));
    const list = document.createElement('dl');
    for (const [reason, items] of sorted) {
      const title = document.createElement('dt');
      title.textContent = reason + '（' + items.length + '件）';
      list.append(title);
      const byPage = new Map<string, string[]>();
      for (const { pageId, cellId } of items) {
        const cells = byPage.get(pageId) ?? [];
        if (cellId) cells.push(cellId);
        byPage.set(pageId, cells);
      }
      for (const [id, cells] of byPage) {
        const row = document.createElement('dd');
        row.textContent = (names.get(id) ?? 'ページ') + '（ページID ' + id + '）' + (cells.length ? '  セルID ' + cells.join('、') : '');
        list.append(row);
      }
    }
    details.append(list);
  };
  return details;
}
