import { PageIndex } from '../editor-geometry.ts';
import { renderPreview } from '../editor-paint.ts';
import {
  publishDiagramRevision,
  uploadDiagramBlob,
  uploadDiagramPreviews,
  type DiagramDetail,
  type DiagramInfo,
  type DiagramRevision,
  type PreviewPage,
} from '../client.ts';
import { drawioPreviewPanel } from './drawio-preview.ts';
import { drawioVersion, priorDrawioMapping, type DrawioPreview } from './drawio-version.ts';
import { importDiagram, remapImportedAssets, type DiagramImport } from './index.ts';

const message = (error: unknown) => (error instanceof Error ? error.message : 'ファイルを確認してください。');

/** Local-only file exchange. No frame or editor protocol is loaded here. */
export function drawioReview(host: HTMLElement, imported: DiagramImport, signal: AbortSignal, ready: (valid: boolean) => void) {
  const { release, previews, lockOriginal } = drawioPreviewPanel(host, imported, signal, ready);
  let pending: { id: string; head: number; epoch: number; images: DrawioPreview[]; update: ReturnType<typeof drawioVersion> } | undefined;
  function snapshot() {
    const ordered = previews();
    return async (diagram: DiagramInfo, revision?: DiagramRevision) => {
      const { id, head, epoch } = diagram;
      if (
        !pending ||
        pending.id !== id ||
        pending.head !== head ||
        pending.epoch !== epoch ||
        pending.images.length !== ordered.length ||
        ordered.some((image, i) => image !== pending?.images[i])
      ) {
        const prior = revision ? await priorDrawioMapping(id, revision, signal) : undefined;
        const update = drawioVersion(diagram, imported, 'import', signal, prior);
        for (const [index, png] of ordered.entries()) await update.addPreview(index, png);
        pending = { id, head, epoch, images: ordered, update };
      }
      const rev = await pending.update.commit();
      pending = undefined;
      return rev;
    };
  }
  /** Commit the independent copy before navigation. Merely reserving an empty scene loses the conversion on reload. */
  async function copyTo(diagram: DiagramInfo) {
    if (diagram.format !== 'scene' || diagram.head !== 0) throw new Error('空の標準図を指定してください。');
    const map = new Map<string, string>();
    const blobs = new Map<string, Blob>();
    for (const asset of imported.assets) {
      signal.throwIfAborted();
      const file = new Blob([asset.bytes], { type: asset.mime });
      const id = await uploadDiagramBlob(diagram.id, 'asset', file);
      map.set(asset.id, id);
      blobs.set(id, file);
    }
    const scene = remapImportedAssets(imported.scene, map);
    const previews: PreviewPage[] = [];
    for (const page of scene.pages) {
      signal.throwIfAborted();
      const data = await renderPreview(new PageIndex(page), async (id) => {
        const blob = blobs.get(id);
        if (!blob) throw new Error('変換した図の画像を取得できません。');
        return blob;
      });
      previews.push({
        page_id: page.id,
        name: page.name,
        ...(await uploadDiagramPreviews(diagram.id, data)),
        world_bounds: data.bounds,
        pixel_width: data.width,
        pixel_height: data.height,
        elements: data.elements,
      });
    }
    signal.throwIfAborted();
    await publishDiagramRevision(diagram.id, scene, 0, diagram.epoch, diagram.title, crypto.randomUUID(), previews, 'import');
  }
  return { snapshot, release, copyTo, lockOriginal };
}

export function replaceDrawio(host: HTMLElement, detail: DiagramDetail, signal: AbortSignal, saved: () => void) {
  const { diagram, revision, capabilities } = detail;
  if (diagram.format !== 'drawio' || revision?.rev !== diagram.head || !capabilities.can_edit || !capabilities.can_read_source) return;
  const section = document.createElement('section');
  section.className = 'diagrams-stack';
  section.innerHTML = `<h2>draw.ioファイルで新しい版を保存</h2>
    <p>版${diagram.head}は履歴に残ります。元のページIDと一致しない参照は自動で移しません。</p>
    <div class="diagrams-bar"><button type="button" class="btn" data-source>draw.ioファイルを選ぶ</button><span data-filename></span>
      <input type="file" hidden accept=".drawio,.xml"></div>
    <p role="status"></p><div data-review></div>
    <div class="diagrams-bar"><button class="btn btn-primary" disabled type="button" data-submit>新しい版として保存</button>
      <button class="btn" type="button" data-cancel>キャンセル</button></div>`;
  host.replaceChildren(section);
  const source = section.querySelector('input')!;
  const choose = section.querySelector<HTMLButtonElement>('[data-source]')!;
  choose.onclick = () => source.click();
  const panel = section.querySelector<HTMLElement>('[data-review]')!;
  const status = section.querySelector<HTMLElement>('[role=status]')!;
  const save = section.querySelector<HTMLButtonElement>('[data-submit]')!;
  const cancel = section.querySelector<HTMLButtonElement>('[data-cancel]')!;
  let task: AbortController | undefined;
  signal.addEventListener('abort', () => task?.abort(), { once: true });
  cancel.onclick = () => {
    task?.abort();
    section.remove();
  };
  source.onchange = async () => {
    task?.abort();
    task = new AbortController();
    const current = task.signal;
    save.disabled = true;
    panel.replaceChildren();
    const file = source.files?.[0];
    section.querySelector('[data-filename]')!.textContent = file?.name ?? '';
    if (!file) return;
    source.value = '';
    try {
      if (!/\.(drawio|xml)$/i.test(file.name)) throw new Error('draw.ioのファイルを選択してください。');
      status.textContent = '読み込み中…';
      const imported = await importDiagram(file, current);
      if (current.aborted || !section.isConnected) return;
      const review = drawioReview(panel, imported, current, (valid) => {
        save.disabled = !valid;
      });
      status.textContent = imported.scene.pages.length + 'ページ・' + imported.manifest.counts.elements + '要素';
      save.onclick = async () => {
        save.disabled = choose.disabled = cancel.disabled = panel.inert = true;
        try {
          status.textContent = '保存中…';
          await review.snapshot()(diagram, revision);
          if (!current.aborted && section.isConnected) saved();
        } catch (error) {
          status.textContent = message(error);
          save.disabled = choose.disabled = cancel.disabled = panel.inert = false;
        }
      };
    } catch (error) {
      if (!current.aborted) status.textContent = message(error);
    }
  };
  section.scrollIntoView({ block: 'nearest' });
  choose.focus();
}
