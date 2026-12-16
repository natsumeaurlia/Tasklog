import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { parseScene, type AnchorTarget, type Scene } from '../../spec/diagrams/scene.ts';
import { diagramFromTemplate, diagramTemplates, premiumTemplates, searchTemplates, templateById } from '../../spec/diagrams/templates.ts';

// The client has its own DOM types. These checks exercise user events without
// pretending that a mock canvas measures actual rendering or native IME timing.
const editorModule = '../../src/diagrams/editor.ts';

async function withDom(
  test: (
    window: JSDOM['window'],
    changes: Scene[],
    editor: {
      flush(): boolean;
      getScene(): Scene;
      applyRemote(scene: Scene): void;
      getTarget(): AnchorTarget;
      focus(target: AnchorTarget): void;
      setReadOnly(value: boolean): void;
    }
  ) => void | Promise<void>,
  readOnly = false
) {
  const { window } = new JSDOM('<main></main>');
  const { document } = window;
  const host = document.querySelector('main')!;
  const changes: Scene[] = [];
  const fonts = Object.assign(new window.EventTarget(), { ready: Promise.resolve() });
  Object.defineProperty(document, 'fonts', { value: fonts });
  Object.assign(window.HTMLCanvasElement.prototype, {
    getContext() {
      return { canvas: this };
    },
  });
  Object.assign(window.HTMLElement.prototype, { setPointerCapture() {}, scrollIntoView() {} });
  Object.defineProperties(window.HTMLElement.prototype, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  const env = {
    window,
    document,
    Option: window.Option,
    AbortController: window.AbortController,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  };
  const saved = Object.keys(env).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  try {
    Object.assign(globalThis, env);
    const { mountDiagramEditor } = await import(editorModule);
    const scene: Scene = {
      schema: 1,
      pages: [{ id: 'p_1', name: '受付', elements: [{ id: 'e_1', kind: 'rect', box: [0, 0, 160, 80], text: '申込' }] }],
    };
    const editor = mountDiagramEditor(host, scene, { readOnly, onChange: (s: Scene) => changes.push(s) });
    try {
      assert.equal(host.querySelectorAll('canvas').length, 3);
      editor.focus({ kind: 'element', pageId: 'p_1', elementId: 'e_1' });
      await test(window, changes, editor);
    } finally {
      editor.dispose();
      editor.dispose();
      assert.equal(host.childElementCount, 0);
    }
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    window.close();
  }
}

describe('diagram templates', () => {
  it('builds independent editable scenes with valid links and unique identities', () => {
    assert.equal(diagramTemplates.length, 187);
    assert.equal(premiumTemplates.size, 27);
    const signatures = new Set<string>();
    for (const [key, name] of diagramTemplates) {
      assert.equal(templateById(key)?.[1], name);
      assert.ok(searchTemplates(name).some(([id]) => id === key));
      assert.equal(
        searchTemplates(name, '', true).some(([id]) => id === key),
        premiumTemplates.has(key)
      );
      const first = parseScene(diagramFromTemplate(key)).pages[0];
      const next = parseScene(diagramFromTemplate(key)).pages[0];
      assert.equal(first.name, name);
      assert.ok(first.elements.some((e) => 'text' in e && e.text));
      const signature = JSON.stringify(first.elements).replace(/e_[0-9a-f-]{36}/g, 'shape');
      assert.ok(!signatures.has(signature), key);
      signatures.add(signature);
      assert.notEqual(first.id, next.id);
      const ids = new Set(first.elements.map((shape) => shape.id));
      assert.ok(next.elements.every((shape) => !ids.has(shape.id)));
    }
  });

  it('filters premium templates, preserves an IME composition and puts the chosen template first in recent items', async () => {
    await withDom(async ({ document, HTMLCanvasElement, HTMLDialogElement, Event, KeyboardEvent }) => {
      Object.assign(HTMLCanvasElement.prototype, { getContext: () => null });
      Object.assign(HTMLDialogElement.prototype, {
        showModal() {},
        close(this: { dispatchEvent(event: InstanceType<typeof Event>): void }) {
          this.dispatchEvent(new Event('close'));
        },
      });
      const templateLibrary = '../../src/diagrams/template-library.ts';
      const { openTemplateLibrary } = await import(templateLibrary);
      const selected: string[] = [];
      const life = new AbortController();
      const open = () =>
        openTemplateLibrary(document.querySelector('main'), {
          signal: life.signal,
          useLabel: 'この見本で作成',
          destination: '開発プロジェクト',
          onUse: (scene: Scene, title: string) => {
            const first = scene.pages[0].elements[0];
            if ('text' in first) selected.push(first.text + ' / ' + title);
          },
        });
      open();
      const category = (name: string) => [...document.querySelectorAll('[data-category]')].find((el) => el.textContent === name)!.click();
      category('プレミアム');
      const cards = () => document.querySelectorAll('.template-grid button:not([hidden])');
      assert.equal(cards().length, 27);
      const search = document.querySelector('dialog input[type=search]')!;
      search.value = '該当する項目はない';
      search.dispatchEvent(new Event('input'));
      assert.equal(cards().length, 0);
      document.querySelector('dialog [data-clear]')!.click();
      assert.equal(cards().length, diagramTemplates.length);
      document.querySelector('dialog [data-template=okr]')!.click();
      const title = document.querySelector('dialog input[name=template-title]')!;
      title.value = '次の目標';
      const toggle = document.querySelector('dialog [data-edit-fields]')!;
      toggle.click();
      assert.equal(toggle.getAttribute('aria-expanded'), 'true');
      const area = document.querySelector('dialog textarea[name=t1]')!;
      const original = area.value;
      area.value = '目標を変更';
      area.dispatchEvent(new Event('input'));
      document.querySelector('[data-restore-fields]')!.click();
      assert.equal(area.value, original);
      area.value = '継続率を改善';
      area.dispatchEvent(new Event('input'));
      document.querySelector('[data-close-fields]')!.click();
      assert.equal(toggle.getAttribute('aria-expanded'), 'false');
      assert.ok(document.querySelector('dialog [data-destination]')!.textContent.includes('開発プロジェクト'));
      title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
      assert.deepEqual(selected, []);
      title.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      assert.deepEqual(selected, ['継続率を改善 / 次の目標']);
      open();
      category('最近使った');
      assert.equal(cards()[0].getAttribute('data-template'), 'okr');
      document.querySelector('dialog .template-close')!.click();
      open();
      assert.ok(document.querySelector('dialog.template-library'));
      life.abort();
      assert.equal(document.querySelector('dialog.template-library'), null);
      open();
      assert.equal(document.querySelector('dialog.template-library'), null);
    });
  });

  it('previews without edits, filters by category and name, then adds an undoable page without replacing existing work', async () => {
    await withDom(({ document, HTMLCanvasElement, HTMLDialogElement, Event }, changes, editor) => {
      Object.assign(HTMLCanvasElement.prototype, { getContext: () => null });
      Object.assign(HTMLDialogElement.prototype, {
        showModal(this: { open: boolean }) {
          this.open = true;
        },
        close(this: { remove(): void }) {
          this.remove();
        },
      });
      const first = editor.getScene().pages[0];
      document.querySelector('.tld-palette [data-command=templates]')!.click();
      const dialog = document.querySelector('dialog')!;
      const search = dialog.querySelector('input')!;
      search.value = 'ＫＰＴ';
      search.dispatchEvent(new Event('input'));
      assert.equal(dialog.querySelectorAll('.template-grid button:not([hidden])').length, 1);
      const categories = [...dialog.querySelectorAll('[data-category]')];
      categories.find((item) => item.textContent === '設計・開発')!.click();
      assert.equal(dialog.querySelectorAll('.template-grid button:not([hidden])').length, 0);
      categories.find((item) => item.textContent === '会議・発想')!.click();
      dialog.querySelector('[data-template=kpt]')!.click();
      assert.equal(changes.length, 0);
      dialog.querySelector('.diagram-back')!.click();
      assert.equal(search.value, 'ＫＰＴ');
      dialog.querySelector('[data-template=kpt]')!.click();
      dialog.querySelector('[data-use]')!.click();
      const pages = editor.getScene().pages;
      assert.equal(pages.length, 2);
      assert.deepEqual(pages[0], first);
      assert.equal(pages[1].name, 'KPT ふりかえり');
      document.querySelector('[data-command=undo]')!.click();
      assert.deepEqual(editor.getScene().pages, [first]);
    });
  });
});

describe('diagram editor input', () => {
  it('edits corner radius and both arrowheads independently with undo and redo', async () => {
    await withDom((window, _changes, editor) => {
      const scene = editor.getScene();
      scene.pages[0].elements[0].style = { cornerRadius: 9, fill: '#abcdef' };
      scene.pages[0].elements.push({
        kind: 'connector',
        id: 'e_2',
        from: { id: 'e_1', port: 'right' },
        to: { point: [350, 100] },
        route: 'orthogonal',
        via: [],
        style: { endArrow: 'block', stroke: '#334455' },
      });
      editor.applyRemote(scene);
      function edit(name: string, value: string) {
        const label = [...window.document.querySelectorAll('.tld-field')].find((el) => el.firstChild?.textContent === name);
        const control = label?.querySelector('input, select');
        assert.ok(control instanceof window.HTMLSelectElement || control instanceof window.HTMLInputElement);
        control.value = value;
        control.dispatchEvent(new window.Event('change', { bubbles: true }));
      }
      edit('角丸の半径', '18');
      editor.focus({ kind: 'element', pageId: 'p_1', elementId: 'e_2' });
      edit('始点の矢印', 'diamond');
      edit('始点の塗り', 'outline');
      edit('終点の矢印', 'none');
      const [box, edge] = parseScene(editor.getScene()).pages[0].elements;
      assert.deepEqual(box.style, { cornerRadius: 18, fill: '#abcdef' });
      assert.deepEqual(edge.style, { startArrow: 'diamond', startFill: false, endArrow: 'none', stroke: '#334455' });
      window.document.querySelector('[data-command="undo"]')!.click();
      assert.equal(editor.getScene().pages[0].elements[1].style?.endArrow, 'block');
      window.document.querySelector('[data-command="redo"]')!.click();
      assert.deepEqual(editor.getScene().pages[0].elements[1], edge);
    });
  });

  it('follows successive remote label edits until the local user starts typing', async () => {
    await withDom(({ document, KeyboardEvent }, changes, editor) => {
      const stage = document.querySelector('.tld-stage')!;
      stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const field = document.querySelector('textarea.tld-edit')!;
      const remote = editor.getScene();
      for (const text of ['先の変更', '続きの変更']) {
        const shape = remote.pages[0].elements[0];
        if ('text' in shape) shape.text = text;
        editor.applyRemote(remote);
        assert.equal(field.value, text);
      }
      field.blur();
      assert.equal(changes.length, 0);
      assert.deepEqual(editor.getScene(), remote);
    });
  });
  it('preserves the zoom label node when a gesture does not change the displayed percentage', async () => {
    await withDom(({ document, WheelEvent }, changes) => {
      const stage = document.querySelector('.tld-stage')!;
      const button = document.querySelector('[data-command="resetZoom"]')!;
      const original = button.firstChild;
      assert.equal(button.textContent, '100%');
      stage.dispatchEvent(new WheelEvent('wheel', { deltaX: 8, deltaY: 4 }));
      stage.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: 0.1 }));
      assert.equal(button.firstChild, original);
      stage.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -5 }));
      assert.equal(button.textContent, '106%');
      assert.equal(changes.length, 0);
    });
  });

  it('does not intercept conversion keys and commits exactly once after composition and blur', async () => {
    await withDom(({ document, CompositionEvent, KeyboardEvent, InputEvent }, changes) => {
      const stage = document.querySelector('.tld-stage')!;
      const key = (key: string, isComposing = false) => new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true });
      stage.dispatchEvent(key('Enter'));
      const input = document.querySelector('textarea')!;
      assert.equal(input.value, '申込');
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      input.value = '申込受付';
      for (const name of ['Escape', 'Enter', 'Delete']) assert.equal(input.dispatchEvent(key(name, true)), true);
      assert.equal(changes.length, 0);
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      assert.ok(input.isConnected);
      input.blur();
      assert.equal(changes.length, 1);
      const first = changes[0].pages[0].elements[0];
      assert.equal(first.kind, 'rect');
      assert.equal(first.text, '申込受付');
      stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
      const undone = changes[1].pages[0].elements[0];
      assert.equal(undone.kind, 'rect');
      assert.equal(undone.text, '申込');
      stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }));
      assert.deepEqual(changes[2], changes[0]);
    });
  });

  it('keeps the label through a trailing IME Enter after processing ordinary keys', async () => {
    await withDom(({ document, CompositionEvent, KeyboardEvent, InputEvent }, changes) => {
      const stage = document.querySelector('.tld-stage')!;
      const enter = () => new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      stage.dispatchEvent(enter());
      const input = document.querySelector('textarea')!;
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      const typing = new KeyboardEvent('keydown', { key: 'Process', code: 'KeyN', isComposing: true, bubbles: true });
      Object.defineProperty(typing, 'keyCode', { value: 229 });
      input.dispatchEvent(typing);
      input.value = 'にほん';
      input.dispatchEvent(new CompositionEvent('compositionend', { data: '日本', bubbles: true }));
      input.dispatchEvent(enter());
      assert.equal(document.activeElement, input);
      assert.equal(changes.length, 0);
      input.value = '日本';
      input.dispatchEvent(new InputEvent('input', { data: '日本', bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
      input.dispatchEvent(enter());
      assert.equal(input.isConnected, false);
      assert.equal(changes.length, 1);
      const shape = changes[0].pages[0].elements[0];
      assert.equal(shape.kind, 'rect');
      assert.equal(shape.text, '日本');
      for (const shiftKey of [false, true])
        stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, shiftKey, bubbles: true }));
      assert.equal(changes.length, 3);
      assert.deepEqual(changes[2], changes[0]);
    });
  });

  it('defers a manual snapshot while composing and commits the final label when ready', async () => {
    await withDom(({ document, CompositionEvent, KeyboardEvent, InputEvent }, changes, editor) => {
      const stage = document.querySelector('.tld-stage')!;
      stage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const input = document.querySelector('textarea')!;
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      input.value = 'にほん';
      assert.equal(editor.flush(), false);
      assert.equal(document.activeElement, input);
      assert.equal(changes.length, 0);
      input.value = '日本';
      input.dispatchEvent(new CompositionEvent('compositionend', { data: '日本', bubbles: true }));
      input.dispatchEvent(new InputEvent('input', { data: '日本', bubbles: true }));
      assert.equal(editor.flush(), true);
      assert.equal(editor.flush(), true);
      assert.equal(changes.length, 1);
      const shape = changes[0].pages[0].elements[0];
      assert.equal(shape.kind, 'rect');
      assert.equal(shape.text, '日本');
    });
  });

  it('does not change the document through keyboard shortcuts on a read-only page', async () => {
    await withDom(({ document, KeyboardEvent }, changes) => {
      const stage = document.querySelector('.tld-stage')!;
      for (const key of ['Delete', 'Enter', 'ArrowUp', 'd', 'g', 'z', 'a']) {
        stage.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ctrlKey: key.length === 1 }));
      }
      assert.equal(document.querySelector('textarea'), null);
      assert.equal(changes.length, 0);
      assert.ok(document.querySelector('[data-tool="rect"]')!.hidden);
    }, true);
  });

  it('keeps the active shape and page during IME even when an external anchor requests a page switch', async () => {
    await withDom(({ document, KeyboardEvent, CompositionEvent }, changes, editor) => {
      const next = editor.getScene();
      next.pages.push({ id: 'p_2', name: '新規', elements: [{ id: 'e_2', kind: 'rect', box: [0, 0, 100, 60] }] });
      editor.applyRemote(next);
      document.querySelector('.tld-stage')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const input = document.querySelector('textarea')!;
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      input.value = '入力中';
      const target: AnchorTarget = { kind: 'element', pageId: 'p_2', elementId: 'e_2' };
      editor.focus(target);
      assert.deepEqual(editor.getTarget(), { kind: 'element', pageId: 'p_1', elementId: 'e_1' });
      assert.ok(input.isConnected);
      assert.equal(changes.length, 0);
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      editor.focus(target);
      assert.deepEqual(editor.getTarget(), target);
      assert.equal(changes.length, 1);
      const shape = changes[0].pages[0].elements[0];
      assert.equal(shape.kind, 'rect');
      assert.equal(shape.text, '入力中');
    });
  });

  it('updates filtered layers without replacing the search field or losing the selected region', async () => {
    await withDom(({ document, Event }, _changes, editor) => {
      const remote = editor.getScene();
      for (let i = 0; i < 21; ++i) remote.pages[0].elements.push({ id: 'e_more' + i, kind: 'rect', box: [i, 0, 10, 10], text: '追加' + i });
      remote.pages.push({ id: 'p_other', name: '別ページ', elements: [] });
      editor.applyRemote(remote);
      const target: AnchorTarget = { kind: 'region', pageId: 'p_1', bounds: [10, 10, 40, 30] };
      editor.focus(target);
      const input = document.querySelector('.tld-inspector input[type=search]')!;
      input.focus();
      input.value = '申込';
      input.setSelectionRange(1, 1);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      assert.equal(document.querySelectorAll('.tld-layer').length, 1);
      remote.pages[1].name = '別の編集';
      remote.pages[0].elements.push({ id: 'e_changed', kind: 'rect', box: [20, 0, 10, 10], text: '申込先' });
      editor.applyRemote(remote);
      assert.equal(document.activeElement, input);
      assert.equal(input.selectionStart, 1);
      assert.equal(input.value, '申込');
      assert.equal(document.querySelectorAll('.tld-layer').length, 2);
      assert.deepEqual(editor.getTarget(), target);
      remote.pages.shift();
      editor.applyRemote(remote);
      assert.equal(input.value, '');
      assert.deepEqual(editor.getTarget(), { kind: 'page', pageId: 'p_other' });
    });
  });

  it('preserves page-name composition and caret across remote changes, then renames the latest page only', async () => {
    await withDom(({ document, Event, KeyboardEvent, CompositionEvent }, changes, editor) => {
      document.querySelector('.tld-stage')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const input = document.querySelector('.tld-inspector input[type=text]')!;
      input.focus();
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      input.value = '受付中';
      input.setSelectionRange(1, 2);
      const remote = editor.getScene();
      remote.pages[0].elements.push({ kind: 'ellipse', id: 'e_2', box: [200, 40, 80, 80] });
      editor.applyRemote(remote);
      assert.equal(document.activeElement, input);
      assert.equal(input.value, '受付中');
      assert.equal(input.selectionStart, 1);
      assert.equal(input.selectionEnd, 2);
      assert.equal(changes.length, 0);
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.blur();
      assert.equal(changes.length, 1);
      assert.equal(changes[0].pages[0].name, '受付中');
      assert.equal(changes[0].pages[0].elements.length, 2);
    });
  });

  it('retains unrelated remote updates during a drag but never overwrites a changed target', async () => {
    await withDom(({ document, KeyboardEvent, PointerEvent }, changes, editor) => {
      const stage = document.querySelector('.tld-stage')!;
      const pointer = (type: string, x: number, y: number) =>
        stage.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX: x, clientY: y, bubbles: true }));
      for (const key of ['r', 'Enter']) stage.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      pointer('pointerdown', 420, 300);
      const remote = editor.getScene();
      const other = remote.pages[0].elements[0];
      assert.equal(other.kind, 'rect');
      other.text = '別の編集';
      editor.applyRemote(remote);
      pointer('pointerup', 470, 350);
      assert.equal(changes.length, 2);
      const edited = editor.getScene().pages[0].elements;
      assert.deepEqual(edited[0], other);
      assert.equal(edited[1].kind, 'rect');
      assert.deepEqual(edited[1].box, [50, 50, 160, 80]);
      pointer('pointerdown', 470, 350);
      edited[1].text = '同じ図形を更新';
      editor.applyRemote({ ...remote, pages: [{ ...remote.pages[0], elements: edited }] });
      pointer('pointerup', 510, 410);
      assert.equal(changes.length, 2);
      assert.deepEqual(editor.getScene().pages[0].elements, edited);
    });
  });

  it('extends equal spacing in a real drag and bypasses guides while Alt is held', async () => {
    await withDom(({ document, PointerEvent }, _changes, editor) => {
      const initial = editor.getScene();
      initial.pages[0].elements.push(
        { kind: 'rect', id: 'e_2', box: [200, 0, 160, 80] },
        { kind: 'rect', id: 'e_3', box: [400, 0, 160, 80] }
      );
      editor.applyRemote(initial);
      const stage = document.querySelector('.tld-stage')!;
      function drag(altKey: boolean) {
        for (const [type, clientX] of [
          ['pointerdown', 400],
          ['pointerup', 404],
        ] as const) {
          stage.dispatchEvent(new PointerEvent(type, { pointerId: 1, clientX, clientY: 300, bubbles: true, altKey }));
        }
        const shape = editor.getScene().pages[0].elements[0];
        assert.equal(shape.kind, 'rect');
        return shape.box[0];
      }
      assert.equal(drag(false), 0);
      assert.equal(drag(true), 4);
    });
  });

  it('loads a layout on demand and commits exactly one undoable edit through the inspector', async () => {
    await withDom(async ({ document }, changes, editor) => {
      const initial = editor.getScene();
      initial.pages[0].elements.push(
        { kind: 'note', id: 'e_2', box: [100, 100, 100, 80] },
        { kind: 'ellipse', id: 'e_3', box: [500, 50, 100, 60] },
        { kind: 'connector', id: 'e_4', route: 'orthogonal', via: [], from: { id: 'e_1', port: 'right' }, to: { id: 'e_2', port: 'left' } }
      );
      editor.applyRemote(initial);
      const command = (name: string) => document.querySelector('[data-command="' + name + '"]')!;
      command('selectAll').click();
      command('distributeX').click();
      await import('../../src/diagrams/layout.ts');
      await Bun.sleep(0);
      assert.equal(changes.length, 1);
      const distributed = changes[0].pages[0].elements;
      assert.equal(distributed[1].kind, 'note');
      assert.deepEqual(distributed[1].box, [280, 100, 100, 80]);
      assert.deepEqual(distributed[3], initial.pages[0].elements[3]);
      command('distributeX').click();
      await Bun.sleep(0);
      assert.equal(changes.length, 1);
      command('undo').click();
      assert.deepEqual(changes[1], initial);
      command('redo').click();
      assert.deepEqual(changes[2], changes[0]);

      command('mindMap').click();
      editor.setReadOnly(true);
      editor.setReadOnly(false);
      await import('../../src/diagrams/layout-mindmap.ts');
      await Bun.sleep(0);
      assert.equal(changes.length, 3);
      command('flowRight').click();
      const remote = editor.getScene();
      remote.pages[0].name = '共同編集';
      editor.applyRemote(remote);
      await Bun.sleep(0);
      assert.deepEqual(editor.getScene(), remote);
      assert.equal(changes.length, 3);
      command('flowDown').click();
      command('addPage').click();
      await Bun.sleep(0);
      assert.equal(changes.length, 4);
      assert.deepEqual(editor.getScene().pages[0], remote.pages[0]);
      editor.setReadOnly(true);
      assert.equal(document.querySelector('[data-command="layoutGrid"]'), null);
    });
  });

  it('creates a shape and a second page from keyboard and toolbar controls', async () => {
    await withDom(({ document, KeyboardEvent }, changes) => {
      const stage = document.querySelector('.tld-stage')!;
      for (const key of ['r', 'Enter']) stage.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      assert.equal(changes[0].pages[0].elements.length, 2);
      document.querySelector('[data-command="addPage"]')!.click();
      assert.equal(changes[1].pages.length, 2);
      document.querySelector('[data-command="undo"]')!.click();
      assert.deepEqual(changes[2], changes[0]);
    });
  });
});
