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
import { drawioPreview, drawioVersion, priorDrawioMapping } from './drawio-version.ts';
import { importDiagram, remapImportedAssets, type DiagramImport } from './index.ts';

const message = (error: unknown) => (error instanceof Error ? error.message : 'ファイルを確認してください。');

/** Local-only file exchange. No frame or editor protocol is loaded here. */
export function drawioReview(host: HTMLElement, imported: DiagramImport, signal: AbortSignal) {
  host.classList.add('diagrams-stack');
  host.innerHTML = `<p>原本のプレビューには、draw.ioから書き出したPNGを各ページに追加してください。画像なしでも原本を保存できます。</p>
    <div class="diagrams-bar">
      <label>ページ <select class="form-control" data-page></select></label>
      <button class="btn" type="button" data-pick>PNGを選ぶ</button>
      <input type="file" hidden accept=".png,image/png" data-png-file>
      <button class="btn" type="button" data-remove>PNGを外す</button>
      <span role="status"></span>
    </div>
    <div class="diagrams-compare">
      <figure><figcaption>原本のPNG</figcaption><div data-original></div></figure>
      <figure><figcaption>標準図に変換した場合</figcaption><div data-converted></div></figure>
    </div>`;
  const select = host.querySelector<HTMLSelectElement>('[data-page]')!;
  const file = host.querySelector<HTMLInputElement>('[data-png-file]')!;
  const remove = host.querySelector<HTMLButtonElement>('[data-remove]')!;
  const status = host.querySelector<HTMLElement>('[role=status]')!;
  const original = host.querySelector<HTMLElement>('[data-original]')!;
  const converted = host.querySelector<HTMLElement>('[data-converted]')!;
  const { pages } = imported.scene;
  const files = new Map<number, File>();
  const urls: string[] = [];
  let generation = 0;
  const validations = new WeakMap<File, 'pending' | 'valid' | 'invalid'>();
  for (const [index, page] of pages.entries()) select.add(new Option(index + 1 + '. ' + page.name, String(index)));
  if (imported.warnings.length) {
    const warnings = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = '変換時の注意点 ' + imported.warnings.length + '件（元のページID・セルID・理由）';
    warnings.append(summary);
    const list = document.createElement('pre');
    warnings.ontoggle = () => {
      if (warnings.open && !list.textContent)
        list.textContent = imported.warnings.map((w) => [w.pageId, w.cellId, w.reason].join(' / ')).join('\n');
    };
    warnings.append(list);
    host.prepend(warnings);
  }
  const assets = new Map(imported.assets.map((asset) => [asset.id, asset]));
  function release() {
    generation++;
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
  }
  signal.addEventListener('abort', release, { once: true });
  function show() {
    release();
    const current = generation;
    const index = select.selectedIndex;
    const page = pages[index];
    const picked = files.get(index);
    remove.hidden = !picked;
    status.textContent = 'PNG ' + files.size + '/' + pages.length + 'ページ';
    original.textContent = picked ? '確認中…' : 'PNG未指定';
    converted.textContent = '変換中…';
    function image(container: HTMLElement, blob: Blob) {
      if (generation !== current || signal.aborted) return;
      const img = document.createElement('img');
      img.alt = page.name;
      img.src = URL.createObjectURL(blob);
      urls.push(img.src);
      container.replaceChildren(img);
    }
    if (picked) {
      validations.set(picked, 'pending');
      void drawioPreview(picked)
        .then(({ blob }) => {
          validations.set(picked, 'valid');
          image(original, blob);
        })
        .catch((error: unknown) => {
          validations.set(picked, 'invalid');
          if (generation !== current) return;
          original.textContent = message(error);
          status.textContent = 'このページのPNGを選び直すか外してください。';
        });
    }
    void renderPreview(new PageIndex(page), async (id) => {
      const asset = assets.get(id);
      if (!asset) throw new Error('画像がありません。');
      return new Blob([asset.bytes], { type: asset.mime });
    })
      .then(({ blob }) => image(converted, blob))
      .catch((error: unknown) => {
        if (generation === current) converted.textContent = message(error);
      });
  }
  file.onchange = () => {
    const picked = file.files?.[0];
    if (picked) files.set(select.selectedIndex, picked);
    file.value = '';
    show();
  };
  host.querySelector<HTMLButtonElement>('[data-pick]')!.onclick = () => file.click();
  remove.onclick = () => {
    files.delete(select.selectedIndex);
    show();
  };
  select.onchange = show;
  show();
  let pending: { id: string; head: number; epoch: number; images: File[]; update: ReturnType<typeof drawioVersion> } | undefined;
  function snapshot() {
    for (const [i, png] of files) {
      if (validations.get(png) === 'invalid') throw new Error(i + 1 + 'ページのPNGを選び直すか外してください。');
      if (validations.get(png) !== 'valid') throw new Error('PNGの確認中です。');
    }
    if (files.size && files.size !== pages.length) throw new Error('すべてのページにPNGを指定するか、PNGを外してください。');
    const ordered = files.size ? pages.map((_, i) => files.get(i)!) : [];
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
        for (const [index, png] of ordered.entries()) await update.addPreview(index, await drawioPreview(png));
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
  return { snapshot, release, copyTo };
}

export function replaceDrawio(host: HTMLElement, detail: DiagramDetail, signal: AbortSignal, saved: () => void) {
  const { diagram, revision, capabilities } = detail;
  if (diagram.format !== 'drawio' || revision?.rev !== diagram.head || !capabilities.can_edit || !capabilities.can_read_source) return;
  const section = document.createElement('section');
  section.className = 'diagrams-stack';
  section.innerHTML = `<h2>draw.ioファイルで新しい版を保存</h2>
    <p>版${diagram.head}は履歴に残ります。元のページIDと一致しない参照は自動で移しません。</p>
    <label class="diagrams-bar">原本（.drawio / .xml）<input type="file" accept=".drawio,.xml"></label>
    <p role="status"></p><div data-review></div>
    <div class="diagrams-bar"><button class="btn btn-primary" disabled type="button" data-submit>新しい版として保存</button>
      <button class="btn" type="button" data-cancel>キャンセル</button></div>`;
  host.replaceChildren(section);
  const source = section.querySelector('input')!;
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
    if (!file) return;
    try {
      if (!/\.(drawio|xml)$/i.test(file.name)) throw new Error('draw.ioのファイルを選択してください。');
      status.textContent = '読み込み中…';
      const imported = await importDiagram(file, current);
      if (current.aborted || !section.isConnected) return;
      const review = drawioReview(panel, imported, current);
      status.textContent = imported.scene.pages.length + 'ページ・' + imported.manifest.counts.elements + '要素';
      save.disabled = false;
      save.onclick = async () => {
        save.disabled = source.disabled = cancel.disabled = true;
        try {
          status.textContent = '保存中…';
          await review.snapshot()(diagram, revision);
          if (!current.aborted && section.isConnected) saved();
        } catch (error) {
          status.textContent = message(error);
          save.disabled = source.disabled = cancel.disabled = false;
        }
      };
    } catch (error) {
      if (!current.aborted) status.textContent = message(error);
    }
  };
  section.scrollIntoView({ block: 'nearest' });
  source.focus();
}
