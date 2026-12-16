import { api, esc } from '../api.ts';
import { insidePixels, MAX_PUBLIC_CROP_PIXELS, MAX_PUBLIC_SOURCE_PIXELS, type CropRegion } from '../../spec/diagrams/public-region.ts';

type PageRef = { page_id: string; world_bounds: CropRegion };
type Page = PageRef & { name: string; pixel_width: number; pixel_height: number; preview_url: string | null };
type Link = { kind: 'issue' | 'project'; id: number; issue_key?: string; has_password?: number; created_at?: string };
type Grant = { id: string; rev: number; page_id: string; width: number; height: number; share: Link };
type Listing = { items: Grant[]; links: (Link & { generation: string })[] };

const label = (link: Link) =>
  link.kind === 'issue'
    ? `課題 ${link.issue_key ?? ''}（共有 #${link.id}）`
    : `プロジェクト共有 #${link.id}${link.has_password ? '・パスワードあり' : ''}${link.created_at ? '・' + link.created_at + ' UTC' : ''}`;
const message = (err: unknown) => (err instanceof Error ? err.message : '操作できませんでした。再試行してください。');

/** Manager-only, lazy panel. The entire preview remains inside the private editor. */
export async function mountPublicCrops(container: HTMLElement, diagramId: string, revision: number, page?: PageRef): Promise<void> {
  const base = `/api/diagrams/${encodeURIComponent(diagramId)}`;
  const endpoint = base + '/public-crops';
  const panel = document.createElement('section');
  panel.setAttribute('aria-label', '図の範囲を外部共有');
  panel.innerHTML = `<h3>版${esc(String(revision))} の範囲を外部共有</h3>
    <p role="status" aria-live="polite">共有先を読み込み中です…</p>`;
  container.replaceChildren(panel);
  const status = panel.querySelector('p')!;
  let listing: Listing;
  let pages: Page[];
  try {
    const [grants, snapshot] = await Promise.all([api(endpoint), api(base + '?rev=' + encodeURIComponent(String(revision)))]);
    listing = grants;
    pages = snapshot.revision?.rev === revision && !snapshot.revision.preview_pending ? snapshot.pages : [];
  } catch (err) {
    status.textContent = message(err);
    return;
  }
  if (!container.contains(panel)) return;
  const grants = document.createElement('div');
  const review = document.createElement('div');
  panel.append(grants, review);
  const actions = new Map<string, string>();
  function renderList() {
    grants.replaceChildren();
    if (!listing.items.length) return;
    const heading = document.createElement('strong');
    heading.textContent = '共有設定';
    grants.append(heading);
    for (const row of listing.items) {
      const grant = listing.links.find((link) => link.kind === row.share.kind && link.id === row.share.id) ?? row.share;
      const item = document.createElement('p');
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'btn btn-sm';
      stop.textContent = '共有を解除';
      stop.onclick = async () => {
        stop.disabled = true;
        const key = actions.get(row.id) ?? crypto.randomUUID();
        actions.set(row.id, key);
        try {
          await api(endpoint + '/' + encodeURIComponent(row.id), { method: 'DELETE', headers: { 'Idempotency-Key': key } });
          listing.items = listing.items.filter((entry) => entry.id !== row.id);
          renderList();
          status.textContent = '共有を解除しました。';
        } catch (err) {
          status.textContent = message(err);
          stop.disabled = false;
        }
      };
      item.append(`${label(grant)}・版${row.rev}（${row.width} × ${row.height} px） `, stop);
      grants.append(item);
    }
  }
  renderList();
  const current = page ? pages.find((p) => p.page_id === page.page_id) : pages[0];
  if (!listing.links.length) {
    status.textContent = '先に同じプロジェクトの課題またはプロジェクトで共有リンクを作成してください。';
    return;
  }
  if (!current?.preview_url || !current.preview_url.startsWith(`${base}/revisions/${revision}/blobs/b_p_`)) {
    status.textContent = 'このページはプレビューの確定後に共有できます。';
    return;
  }
  const { world_bounds: bounds, pixel_width: pw, pixel_height: ph } = current;
  if (pw * ph > MAX_PUBLIC_SOURCE_PIXELS || Math.max(pw, ph) > 4096) {
    status.textContent = '共有可能なプレビューは合計419万画素以内、長辺4096ピクセル以内です。';
    return;
  }
  review.innerHTML = `<p>「${esc(current.name)}」の画像をドラッグして範囲を選択するか、座標を入力してください。</p>
    <div style="position:relative;overflow:hidden;max-width:100%">
      <img alt="版${revision}の非公開プレビュー" draggable="false" style="display:block;width:100%;touch-action:none;cursor:crosshair">
      <div data-box hidden style="position:absolute;pointer-events:none;outline:2px solid #007375;box-shadow:0 0 0 9999px #14272a80"></div>
    </div>
    <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin:8px 0">
      ${['左端 X', '上端 Y', '幅', '高さ'].map((text) => `<label>${text}<input type="number" step="any" class="form-control" style="width:100%"></label>`).join('')}
    </div>
    <label>共有先<select class="form-control" style="width:100%"><option value="">選択してください</option>
      ${listing.links.map((link, i) => `<option value="${i}">${esc(label(link))}</option>`).join('')}</select></label>
    <p data-hint aria-live="polite"></p>
    <canvas hidden aria-label="公開する部分のプレビュー" style="max-width:100%;height:auto;background:white"></canvas>
    <p><label><input type="checkbox"> この範囲の画像を、選択したリンクを知る人に公開します。解除しても保存済みの画像は回収できません。</label></p>
    <button type="button" class="btn btn-primary" disabled>この範囲を共有</button>`;
  const image = review.querySelector('img')!;
  const box = review.querySelector<HTMLElement>('[data-box]')!;
  const inputs = Array.from(review.querySelectorAll<HTMLInputElement>('input[type=number]'));
  const destination = review.querySelector('select')!;
  const confirm = review.querySelector<HTMLInputElement>('input[type=checkbox]')!;
  const send = review.querySelector('button')!;
  const output = review.querySelector('canvas')!;
  const hint = review.querySelector<HTMLElement>('[data-hint]')!;
  const selected = () => inputs.map((input) => input.valueAsNumber) as CropRegion;
  let ready = false,
    valid = false,
    busy = false;
  let requestKey = crypto.randomUUID();
  const updateButton = () => {
    send.disabled = busy || !valid || destination.value === '' || !confirm.checked;
  };
  function update() {
    requestKey = crypto.randomUUID();
    confirm.checked = false;
    valid = false;
    box.hidden = output.hidden = true;
    updateButton();
    if (!ready) return;
    const rect = insidePixels(bounds, pw, ph, selected());
    if (!rect) {
      hint.textContent = 'ページ内の一部を選んでください。';
      return;
    }
    const { left, top, width, height } = rect;
    Object.assign(box.style, {
      left: (left / pw) * 100 + '%',
      top: (top / ph) * 100 + '%',
      width: (width / pw) * 100 + '%',
      height: (height / ph) * 100 + '%',
    });
    box.hidden = false;
    if (width * height > MAX_PUBLIC_CROP_PIXELS) {
      hint.textContent = '範囲を合計104万画素以内に縮めてください。';
      return;
    }
    output.width = width;
    output.height = height;
    const drawing = output.getContext('2d');
    if (!drawing) {
      hint.textContent = '画像を確認できません。';
      return;
    }
    drawing.drawImage(image, left, top, width, height, 0, 0, width, height);
    output.hidden = false;
    hint.textContent = `公開する画像（${width} × ${height} px）`;
    valid = true;
    updateButton();
  }
  for (const input of inputs) input.oninput = update;
  destination.onchange = update;
  confirm.onchange = updateButton;
  const point = (event: PointerEvent) => {
    const rect = image.getBoundingClientRect();
    const clamp = (v: number) => Math.max(0, Math.min(1, v));
    return [
      bounds[0] + bounds[2] * clamp((event.clientX - rect.left) / rect.width),
      bounds[1] + bounds[3] * clamp((event.clientY - rect.top) / rect.height),
    ];
  };
  let drag: { start: number[]; id: number } | undefined;
  image.onpointerdown = (event) => {
    if (!ready || busy || drag || event.button !== 0) return;
    image.setPointerCapture(event.pointerId);
    drag = { start: point(event), id: event.pointerId };
    for (const input of inputs) input.value = '';
    update();
  };
  const mark = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.id || busy) return;
    const {
      start: [x, y],
    } = drag;
    const [a, b] = point(event);
    const up = (value: number) => Math.ceil(value * 1e6) / 1e6;
    const down = (value: number) => Math.floor(value * 1e6) / 1e6;
    const left = up(Math.min(x, a)),
      top = up(Math.min(y, b));
    const region = [left, top, down(Math.max(a, x) - left), down(Math.max(b, y) - top)];
    inputs.forEach((field, i) => {
      field.value = String(region[i]);
    });
    update();
  };
  image.onpointermove = mark;
  image.onpointerup = (event) => {
    mark(event);
    if (drag?.id === event.pointerId) drag = undefined;
  };
  image.onlostpointercapture = () => {
    drag = undefined;
  };
  image.onload = () => {
    ready = image.naturalWidth === pw && image.naturalHeight === ph;
    status.textContent = ready ? '画像は選択した版に固定されます。' : 'プレビューの寸法が一致しません。';
    update();
  };
  image.onerror = () => {
    status.textContent = 'プレビューを読み込めませんでした。';
  };
  image.src = current.preview_url;
  send.onclick = async () => {
    if (send.disabled || !confirm.checked || !valid || busy) return;
    const link = listing.links[Number(destination.value)];
    const share = { kind: link.kind, id: link.id, generation: link.generation };
    const body = { rev: revision, page_id: current.page_id, region: selected(), share, confirmed: true };
    busy = true;
    updateButton();
    for (const field of [...inputs, destination, confirm]) field.disabled = true;
    try {
      const result = await api(endpoint, { method: 'POST', body, headers: { 'Idempotency-Key': requestKey } });
      listing.items.unshift({ id: result.id, rev: revision, page_id: current.page_id, width: result.width, height: result.height, share });
      renderList();
      destination.value = '';
      update();
      status.textContent = label(link) + ' に選択範囲を共有しました。';
    } catch (err) {
      status.textContent = message(err);
    } finally {
      busy = false;
      for (const field of [...inputs, destination, confirm]) field.disabled = false;
      updateButton();
    }
  };
}
