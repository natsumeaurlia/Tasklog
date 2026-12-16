import { icon } from '../../icons.ts';
import { PageIndex } from '../editor-geometry.ts';
import { renderPreview } from '../editor-paint.ts';
import { drawioPreview, type DrawioPreview } from './drawio-version.ts';
import { conversionNotes } from './drawio-warnings.ts';
import type { DiagramImport } from './types.ts';

type Attachment = { name: string; image?: DrawioPreview; error?: string };

export function drawioPreviewPanel(host: HTMLElement, imported: DiagramImport, signal: AbortSignal, ready: (valid: boolean) => void) {
  host.classList.add('drawio-review');
  host.innerHTML = `<div class="drawio-preview">
    <div class="drawio-toolbar">
      <h2>変換後のプレビュー</h2>
      <span data-page-name></span>
      <select class="form-control" aria-label="プレビューするページ" data-page></select>
      <button class="btn" type="button" data-zoom aria-pressed="false">${icon('search', 14)}<span>拡大</span></button>
    </div>
    <div class="diagrams-compare">
      <figure hidden><figcaption>原本のPNG</figcaption><div data-original></div></figure>
      <figure><figcaption hidden>変換後の標準図</figcaption><div data-converted></div></figure>
    </div>
    <div class="drawio-attachment">
      <div>
        <strong>原本のプレビュー画像</strong> <span>任意</span>
        <p>draw.ioから書き出したPNGを追加すると、変換後の図と見比べられます。</p>
      </div>
      <div class="diagrams-bar">
        <button class="btn" type="button" data-pick>${icon('image')}<span>PNGを追加</span></button>
        <input type="file" hidden accept=".png,image/png" data-png-file>
        <button class="btn" type="button" data-remove>PNGを外す</button>
      </div>
      <p role="status"></p>
      <p role="alert"></p>
    </div>
  </div>`;
  if (imported.warnings.length) host.prepend(conversionNotes(imported));
  const select = host.querySelector<HTMLSelectElement>('[data-page]')!;
  const pageName = host.querySelector<HTMLElement>('[data-page-name]')!;
  const zoom = host.querySelector<HTMLButtonElement>('[data-zoom]')!;
  const compare = host.querySelector<HTMLElement>('.diagrams-compare')!;
  zoom.onclick = () => {
    const expanded = compare.classList.toggle('is-zoomed');
    zoom.setAttribute('aria-pressed', String(expanded));
    zoom.querySelector('span')!.textContent = expanded ? '全体表示' : '拡大';
  };
  const file = host.querySelector<HTMLInputElement>('[data-png-file]')!;
  const pick = host.querySelector<HTMLButtonElement>('[data-pick]')!;
  const remove = host.querySelector<HTMLButtonElement>('[data-remove]')!;
  const status = host.querySelector<HTMLElement>('[role=status]')!;
  const alert = host.querySelector<HTMLElement>('[role=alert]')!;
  const original = host.querySelector<HTMLElement>('[data-original]')!;
  const converted = host.querySelector<HTMLElement>('[data-converted]')!;
  const caption = converted.parentElement!.querySelector('figcaption')!;
  const { pages } = imported.scene;
  const assets = new Map(imported.assets.map((asset) => [asset.id, asset]));
  const files = new Map<number, Attachment>();
  const urls = new Map<HTMLElement, string>();
  let generation = 0;
  for (const [index, page] of pages.entries()) select.add(new Option(index + 1 + '. ' + page.name, String(index)));
  select.hidden = pages.length === 1;
  pageName.hidden = !select.hidden;
  pageName.textContent = pages[0].name;

  function clear(container: HTMLElement) {
    const url = urls.get(container);
    if (url) URL.revokeObjectURL(url);
    urls.delete(container);
    container.replaceChildren();
  }
  function release() {
    generation++;
    clear(original);
    clear(converted);
  }
  signal.addEventListener('abort', release, { once: true });
  function image(container: HTMLElement, blob: Blob, alt: string) {
    const img = document.createElement('img');
    img.alt = alt;
    img.src = URL.createObjectURL(blob);
    urls.set(container, img.src);
    container.replaceChildren(img);
  }
  function attachments() {
    const current = files.get(select.selectedIndex);
    remove.hidden = !current;
    pick.querySelector('span')!.textContent = current ? 'PNGを選び直す' : 'PNGを追加';
    clear(original);
    original.parentElement!.hidden = caption.hidden = !current?.image;
    if (current?.image) image(original, current.image.blob, '原本のプレビュー ' + pages[select.selectedIndex].name);
    const invalid = [...files].find(([, item]) => item.error);
    const checking = [...files.values()].some((item) => !item.image && !item.error);
    const partial = files.size > 0 && files.size !== pages.length;
    const info = current ? [current.name] : [];
    if (pages.length > 1) info.push(`PNG ${files.size} / ${pages.length}ページ`);
    if (checking) info.push('画像を確認中…');
    else if (partial && !invalid) info.push('残りのページにもPNGを追加するか、追加したPNGを外してください。');
    status.textContent = info.join(' ・ ');
    alert.textContent = invalid ? (pages.length > 1 ? `${invalid[0] + 1}ページ目：` : '') + invalid[1].error : '';
    ready(!checking && !partial && !invalid);
  }
  function show() {
    release();
    const current = generation;
    const page = pages[select.selectedIndex];
    attachments();
    converted.textContent = 'プレビューを作成中…';
    void renderPreview(new PageIndex(page), async (id) => {
      const asset = assets.get(id);
      if (!asset) throw new Error('画像がありません。');
      return new Blob([asset.bytes], { type: asset.mime });
    })
      .then(({ blob }) => {
        if (generation === current) image(converted, blob, '変換後の標準図 ' + page.name);
      })
      .catch(() => {
        if (generation === current) converted.textContent = 'プレビューを表示できません。原本はそのまま保存できます。';
      });
  }
  file.onchange = async () => {
    const png = file.files?.[0];
    if (!png) return;
    file.value = '';
    const index = select.selectedIndex;
    const item: Attachment = { name: png.name };
    files.set(index, item);
    attachments();
    try {
      item.image = await drawioPreview(png);
    } catch (error) {
      item.error =
        error instanceof Error && !(error instanceof DOMException) ? error.message : '画像を読み込めません。別のPNGを選択してください。';
    }
    if (!signal.aborted && files.get(index) === item) attachments();
  };
  pick.onclick = () => file.click();
  remove.onclick = () => {
    files.delete(select.selectedIndex);
    attachments();
  };
  select.onchange = show;
  show();
  function previews() {
    if (!files.size) return [];
    return pages.map((_, index) => {
      const image = files.get(index)?.image;
      if (!image) throw new Error(`${index + 1}ページ目のPNGを確認してください。`);
      return image;
    });
  }
  function lockOriginal() {
    pick.disabled = remove.disabled = true;
  }
  return { release, previews, lockOriginal };
}
