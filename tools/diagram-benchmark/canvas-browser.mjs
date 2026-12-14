// Browser-only harness. Only the renderer stress cells bypass the editor and
// never enter document validation, history, API or storage.
import { mountDiagramEditor } from '../../src/diagrams/editor.ts';
import { mountCanvas } from '../../src/diagrams/canvas.ts';
import { bindGestures } from '../../src/diagrams/editor-gestures.ts';
import { MAX_PAGE_ELEMENTS, isScene, parseScene } from '../../spec/diagrams/scene.ts';
import { fixture, center } from './fixture.mjs';

const host = document.querySelector('main');
const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(performance.now())));
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 140));
  await frame();
  await frame();
};
function check(value, message) {
  if (!value) throw Error(message);
}

function stress(page, { width, height }) {
  host.className = 'tld-editor';
  const stage = document.createElement('div');
  stage.className = 'tld-stage';
  stage.dataset.tool = 'select';
  host.append(stage);
  const controller = new AbortController();
  const canvas = mountCanvas(stage, page, {
    onView() {},
    onError(message) {
      throw Error(message);
    },
  });
  check(canvas.size[0] === width && canvas.size[1] === height, 'Unexpected stress viewport');
  let selected = [];
  const overlay = (delta) => canvas.overlay({ selected, peers: [], readOnly: false, ...delta });
  const gestures = bindGestures(
    stage,
    canvas,
    {
      tool: () => 'select',
      selection: () => selected,
      scope: () => undefined,
      readOnly: () => false,
      space: () => false,
      trackPointer: false,
      flush: () => true,
      feedback: overlay,
      select(ids) {
        selected = ids;
        overlay();
      },
      commit(next, ids) {
        selected = ids;
        canvas.load(next);
        overlay();
      },
      open() {},
      pointer() {},
    },
    controller.signal
  );
  return {
    reset(view) {
      gestures.cancel();
      selected = [];
      overlay();
      if (page !== canvas.index.page) canvas.load(page);
      canvas.setView(view);
    },
    result: () => canvas.index.page,
    dispose() {
      controller.abort();
      canvas.dispose();
      host.replaceChildren();
      host.className = '';
    },
  };
}

let session;
async function open(config) {
  const { count, limited, rendererOnly, width, height, pages = 1, images = 0 } = config;
  const scene = fixture(count, config);
  const page = scene.pages[0];
  check(page.elements.length === count * 2.5, 'Wrong fixture size');
  check(!!rendererOnly === page.elements.length > MAX_PAGE_ELEMENTS, 'Renderer/product scenario mismatch');
  check(isScene(scene) === !rendererOnly, 'Unexpected model validation');
  const source = JSON.stringify(scene);
  const zoom = limited ? 0.2 : count >= 5000 ? 0.05 : count === 100 ? 0.4 : 0.1;
  const visible = page.elements.filter((s) => s.box && s.box[0] * zoom < width && s.box[1] * zoom < height);
  check(visible.length === (limited ? 500 : count), 'Unexpected initial visibility: ' + visible.length);
  const target = visible.find(
    (s) => s.kind !== 'group' && !s.parentId && center(s.box)[0] * zoom >= width * 0.25 && center(s.box)[1] * zoom >= height * 0.25
  );
  check(target, 'No drag target');
  host.style.width = width + 302 + 'px';
  host.style.height = height + 90 + 'px';
  let current = page;
  let bitmap;
  const loaded = new Set();
  if (images) {
    const tile = document.createElement('canvas');
    tile.width = 224;
    tile.height = 96;
    const ctx = tile.getContext('2d');
    ctx.fillStyle = '#3166cc';
    ctx.fillRect(0, 0, tile.width, tile.height);
    bitmap = await new Promise((resolve) => tile.toBlob(resolve));
  }
  const start = performance.now();
  const raw = rendererOnly && stress(page, config);
  const editor =
    !rendererOnly &&
    mountDiagramEditor(host, scene, {
      onChange(next) {
        current = next.pages[0];
      },
      loadImage: async (id) => {
        loaded.add(id);
        return bitmap;
      },
    });
  const stage = host.querySelector('.tld-stage');
  check(stage.clientWidth === width && stage.clientHeight === height, 'Unexpected editor viewport');
  const afterMountMs = (await frame()) - start;
  const transitions = [];
  if (editor && pages > 1) {
    const menu = host.querySelector('.tld-pages');
    for (const p of [...scene.pages.slice(1), page]) {
      const begin = performance.now();
      menu.value = p.id;
      menu.dispatchEvent(new Event('change'));
      await frame();
      await frame();
      check(editor.getTarget().pageId === p.id, 'Page transition missed');
      transitions.push(performance.now() - begin);
    }
  }
  session = {
    async reset(op) {
      if (raw) raw.reset({ zoom, pan: [0, 0] });
      else {
        if (current !== page) {
          editor.applyRemote(scene);
          current = page;
        }
        editor.focus({ kind: 'region', pageId: page.id, bounds: [36 / zoom, 36 / zoom, (width - 72) / zoom, (height - 72) / zoom] });
        stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      }
      await settle();
      const { x, y } = stage.getBoundingClientRect();
      const [cx, cy] = center(target.box);
      return op === 'drag' ? [x + cx * zoom, y + cy * zoom] : [x + width / 2, y + height / 2];
    },
    async verifyDrag() {
      const actual = raw ? raw.result() : current;
      check(actual.elements.length === page.elements.length, 'Element count changed');
      const moved = actual.elements.some((s, i) => s.box && (s.box[0] !== page.elements[i].box[0] || s.box[1] !== page.elements[i].box[1]));
      check(moved, 'Drag did not commit a shape change');
      if (editor) {
        const saved = JSON.stringify(editor.getScene());
        check(JSON.stringify(parseScene(saved)) === saved, 'Round-trip mismatch');
      }
    },
    close() {
      if (raw) raw.dispose();
      else editor.dispose();
      check(!host.querySelector('canvas'), 'Attached canvas after dispose');
    },
  };
  const deadline = performance.now() + 10000;
  while (loaded.size < images && performance.now() < deadline) await frame();
  await settle();
  check(loaded.size === images, 'Unexpected image load count: ' + loaded.size);
  return {
    visible: visible.length,
    modelAccepted: !rendererOnly,
    canvasCount: stage.querySelectorAll('canvas').length,
    sourceBytes: new Blob([source]).size,
    afterMountMs,
    transitions,
    imagesLoaded: loaded.size,
  };
}
let raf;
function startFrames() {
  const samples = [];
  const vsync = [];
  const transforms = new Set();
  const plane = host.querySelector('.tld-still');
  let previous, previousStamp;
  const tick = (stamp) => {
    const now = performance.now();
    if (previous !== undefined) samples.push(now - previous);
    if (previousStamp !== undefined) vsync.push(stamp - previousStamp);
    transforms.add(plane.style.transform);
    previous = now;
    previousStamp = stamp;
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  window.stopFrames = () => {
    cancelAnimationFrame(raf);
    return { samples, vsync, transforms: transforms.size };
  };
}
window.workload = {
  open,
  reset: (op) => session.reset(op),
  startFrames,
  verifyDrag: () => session.verifyDrag(),
  close() {
    session.close();
    session = undefined;
  },
};
