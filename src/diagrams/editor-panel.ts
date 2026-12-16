import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignStartHorizontal,
  AlignStartVertical,
  BringToFront,
  Circle,
  Copy,
  createElement,
  Diamond,
  Eye,
  EyeOff,
  Frame,
  Group,
  Hand,
  Image,
  Shapes,
  LayoutTemplate,
  Lock,
  LockOpen,
  Maximize,
  Minus,
  MousePointer2,
  PanelRight,
  Pencil,
  Plus,
  Redo2,
  RectangleHorizontal,
  Route,
  Scan,
  SendToBack,
  StickyNote,
  Trash2,
  Type,
  Undo2,
  Ungroup,
  X,
} from 'lucide';
import type { IconNode } from 'lucide';
import { arrowheads, type Arrowhead, DEFAULT_STYLE, MAX_COORDINATE } from '../../spec/diagrams/scene.ts';
import type { Box, Page, Scene, Shape, Style } from '../../spec/diagrams/scene.ts';
import { labels, shapeName } from './editor-commands.ts';
import type { PageIndex, Tool } from './editor-geometry.ts';

export type LayoutAction = 'distributeX' | 'distributeY' | 'layoutGrid' | 'flowRight' | 'flowDown' | 'mindMap';
type Action =
  | LayoutAction
  | 'undo'
  | 'redo'
  | 'copy'
  | 'delete'
  | 'toFront'
  | 'toBack'
  | 'group'
  | 'ungroup'
  | 'image'
  | 'icon'
  | 'changeIcon'
  | 'removeIcon'
  | 'templates'
  | 'addPage'
  | 'duplicatePage'
  | 'deletePage'
  | 'zoomIn'
  | 'zoomOut'
  | 'fit'
  | 'resetZoom'
  | 'exitGroup'
  | 'text'
  | 'waypoint'
  | 'removeWaypoint'
  | 'selectAll';

export interface PanelEvents {
  tool: (tool: Tool) => void;
  action: (action: Action) => void;
  page: (id: string) => void;
  rename: (value: string, pageId: string) => void;
  select: (id: string, extend: boolean) => void;
  update: (changes: Shape[]) => void;
  style: (style: Style) => void;
  geometry: (box: Box, rotation: number) => void;
  align: (axis: 0 | 1, factor: 0 | 0.5 | 1) => void;
}

interface UIState {
  index: PageIndex;
  scene: Scene;
  selected: string[];
  tool: Tool;
  scope?: string;
  readOnly: boolean;
  canUndo: boolean;
  canRedo: boolean;
  hasRegion: boolean;
}

export const shortcuts = {
  v: 'select',
  h: 'hand',
  r: 'rect',
  o: 'ellipse',
  d: 'diamond',
  l: 'connector',
  p: 'pen',
  n: 'note',
  t: 'text',
  f: 'frame',
  b: 'region',
} satisfies Record<string, Tool>;

const tools: [Tool, string, IconNode][] = [
  ['select', '選択', MousePointer2],
  ['hand', '手のひら', Hand],
  ['rect', labels.rect, RectangleHorizontal],
  ['ellipse', labels.ellipse, Circle],
  ['diamond', labels.diamond, Diamond],
  ['connector', labels.connector, Route],
  ['pen', labels.pen, Pencil],
  ['note', labels.note, StickyNote],
  ['text', labels.text, Type],
  ['frame', labels.frame, Frame],
  ['region', '範囲を指定', Scan],
];

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const el = document.createElement(tag);
  el.className = className;
  if (text) el.textContent = text;
  return el;
}

function button(label: string, icon: IconNode | undefined, click: (event: MouseEvent) => void, hint = label) {
  const el = node('button', 'tld-btn');
  el.type = 'button';
  el.title = hint;
  el.setAttribute('aria-label', label);
  if (icon) {
    const svg = createElement([
      'svg',
      {
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': 2,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      },
      icon,
    ]);
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('width', '17');
    svg.setAttribute('height', '17');
    el.append(svg);
  } else el.textContent = label;
  el.addEventListener('click', click);
  return el;
}

function field(label: string, control: HTMLElement) {
  const el = node('label', 'tld-field', label);
  el.append(control);
  return el;
}

function input(type: string, value: string, change: (s: string) => void) {
  const el = node('input', 'tld-input');
  el.type = type;
  el.value = value;
  el.onchange = () => change(el.value);
  return el;
}

function numberField(label: string, value: number, min: number, max: number, change: (n: number) => void) {
  const el = input('number', String(+value.toFixed(2)), (value) => {
    if (value && Number.isFinite(Number(value))) change(Math.min(max, Math.max(min, Number(value))));
  });
  el.min = String(min);
  el.max = String(max);
  el.step = 'any';
  return field(label, el);
}

function options<T extends string>(label: string, values: [T, string][], current: T, change: (value: T) => void) {
  const el = node('select', 'tld-input');
  for (const [value, text] of values) el.add(new Option(text, value, false, value === current));
  el.onchange = () => change(el.value as T);
  return field(label, el);
}

const arrowNames: Record<Arrowhead, string> = {
  none: 'なし',
  open: '開いた矢印',
  block: '三角',
  classic: '標準矢印',
  diamond: 'ひし形',
  oval: '丸',
  openThin: '開いた矢印（細）',
  blockThin: '三角（細）',
  classicThin: '標準矢印（細）',
  diamondThin: 'ひし形（細）',
};

function arrowFields(style: Required<Style>, events: PanelEvents) {
  const group = node('div', 'tld-fields');
  const choices = arrowheads.map<[Arrowhead, string]>((key) => [key, arrowNames[key]]);
  for (const [label, key, fill] of [
    ['始点', 'startArrow', 'startFill'],
    ['終点', 'endArrow', 'endFill'],
  ] as const) {
    const end = node('div', 'tld-marker');
    group.append(end);
    end.append(options(label + 'の矢印', choices, style[key], (value) => events.style({ [key]: value })));
    if (style[key] === 'none' || style[key].startsWith('open')) continue;
    end.append(
      options(
        label + 'の塗り',
        [
          ['solid', '塗りつぶし'],
          ['outline', '輪郭のみ'],
        ],
        style[fill] ? 'solid' : 'outline',
        (value) => events.style({ [fill]: value === 'solid' })
      )
    );
  }
  return group;
}

function colorValue(value: string) {
  if (value === 'transparent') return '#ffffff';
  if (value.length <= 5) return '#' + Array.from(value.slice(1, 4), (c) => c + c).join('');
  return value.slice(0, 7);
}

function propertyFields(ui: UIState, events: PanelEvents, action: (command: Action, label: string, icon?: IconNode) => HTMLButtonElement) {
  const body = node('div', 'tld-fields');
  const { index, selected } = ui;
  const shape = index.byId.get(selected[0])!;
  const single = selected.length === 1;
  const style = { ...DEFAULT_STYLE, ...shape.style };
  const position = node('div', 'tld-fields');
  if (single && 'box' in shape) {
    const box = shape.box;
    for (const [i, key] of ['X', 'Y', '幅', '高さ'].entries()) {
      position.append(
        numberField(key, box[i], i < 2 ? -1e7 : 1, 1e7, (n) => {
          const next: Box = [...box];
          next[i] = n;
          events.geometry(next, shape.rotation ?? 0);
        })
      );
    }
    position.append(numberField('回転 °', shape.rotation ?? 0, -360, 360, (n) => events.geometry(box, n)));
  }
  if (single && (shape.kind === 'rect' || shape.kind === 'diamond' || (shape.kind === 'connector' && shape.route !== 'curve'))) {
    const max = 'box' in shape ? Math.min(shape.box[2], shape.box[3]) / 2 : MAX_COORDINATE;
    position.append(numberField('角丸の半径', Math.min(style.cornerRadius, max), 0, max, (cornerRadius) => events.style({ cornerRadius })));
  }
  if (single && shape.kind === 'rect') {
    position.append(action('changeIcon', shape.icon ? 'アイコンを変更' : 'アイコンを付ける'));
    if (shape.icon) position.append(action('removeIcon', 'アイコンを外す'));
  }
  if (single && shape.kind === 'image') {
    position.append(
      field(
        '代替テキスト',
        input('text', shape.alt, (alt) => events.update([{ ...shape, alt }]))
      )
    );
  }
  if (single && shape.kind === 'connector') {
    position.append(
      options(
        '経路',
        [
          ['orthogonal', '直交'],
          ['straight', '直線'],
          ['curve', '曲線'],
        ],
        shape.route,
        (route) => events.update([{ ...shape, route }])
      )
    );
    position.append(arrowFields(style, events));
    const remove = action('removeWaypoint', '経由点を削除');
    remove.disabled = !shape.via.length;
    position.append(action('waypoint', '経由点を追加'), remove);
    if (index.review.has(shape.id)) position.append(node('span', 'tld-message', '経路を確認してください。'));
  }
  if (single && shape.kind !== 'image' && shape.kind !== 'pen' && shape.kind !== 'group') {
    position.append(action('text', '文字を編集'));
  }
  body.append(position);
  if (!single || (shape.kind !== 'image' && shape.kind !== 'group')) {
    const appearance = node('div', 'tld-fields');
    const stroke = input('color', colorValue(style.stroke), (stroke) => events.style({ stroke }));
    appearance.append(
      field('線・文字色', stroke),
      numberField('線幅', style.width, 0, 1024, (width) => events.style({ width }))
    );
    if (!single || shape.kind !== 'pen') {
      const fill = input('color', colorValue(style.fill), (fill) => events.style({ fill }));
      appearance.append(
        field('塗り', fill),
        button('透明', undefined, () => events.style({ fill: 'transparent' })),
        numberField('文字サイズ', style.fontSize, 1, 1024, (fontSize) => events.style({ fontSize })),
        options(
          '文字揃え',
          [
            ['start', '左'],
            ['center', '中央'],
            ['end', '右'],
          ],
          style.align,
          (align) => events.style({ align })
        )
      );
    }
    body.append(appearance);
  }

  const commands = node('div', 'tld-bar');
  if (selected.length > 1) {
    const alignment = node('div', 'tld-bar');
    const list: [string, IconNode, 0 | 1, 0 | 0.5 | 1][] = [
      ['左揃え', AlignStartVertical, 0, 0],
      ['左右中央', AlignCenterVertical, 0, 0.5],
      ['右揃え', AlignEndVertical, 0, 1],
      ['上揃え', AlignStartHorizontal, 1, 0],
      ['上下中央', AlignCenterHorizontal, 1, 0.5],
      ['下揃え', AlignEndHorizontal, 1, 1],
    ];
    for (const [label, icon, axis, factor] of list) alignment.append(button(label, icon, () => events.align(axis, factor)));
    const count = selected.filter((id) => index.byId.get(id)?.kind !== 'connector').length;
    if (count >= 2) {
      const layout = node('div', 'tld-fields');
      layout.setAttribute('role', 'group');
      layout.setAttribute('aria-label', '選択した図形の配置');
      if (count >= 3) layout.append(action('distributeX', '横に等間隔'), action('distributeY', '縦に等間隔'));
      layout.append(
        action('flowRight', '横フロー'),
        action('flowDown', '縦フロー'),
        action('layoutGrid', 'グリッド'),
        action('mindMap', 'マインドマップ')
      );
      body.append(alignment, layout);
    }
    commands.append(action('group', 'グループ化', Group));
  } else if (shape.kind === 'group' || shape.kind === 'frame')
    commands.append(action('ungroup', shape.kind === 'frame' ? 'フレームを解除' : 'グループ解除', Ungroup));
  commands.append(
    action('toFront', '最前面へ', BringToFront),
    action('toBack', '最背面へ', SendToBack),
    action('copy', '複製', Copy),
    action('delete', '削除', Trash2)
  );
  body.append(commands);
  return body;
}

function showLayers(search: HTMLInputElement, rows: HTMLElement, ui: UIState, events: PanelEvents) {
  const { index, selected, readOnly } = ui;
  const chosen = new Set(selected);
  let limit = 64;
  let filter = search.value.trim().toLowerCase();
  const matches = index.page.elements.slice().reverse();
  function render() {
    const content = document.createDocumentFragment();
    let count = 0;
    for (const shape of matches) {
      const name = shapeName(shape);
      if (filter && !name.toLowerCase().includes(filter)) continue;
      if (++count > limit) {
        content.append(
          button('さらに表示', undefined, () => {
            limit += 64;
            render();
          })
        );
        break;
      }
      const locked = index.locked.has(shape.id),
        hidden = index.hidden.has(shape.id);
      const status = (locked ? '、ロック中' : '') + (hidden ? '、非表示' : '');
      const row = node('div', 'tld-layer');
      row.setAttribute('role', 'listitem');
      const item = button(name, undefined, (e) => events.select(shape.id, e.shiftKey), name + status);
      item.setAttribute('aria-label', name + status);
      item.setAttribute('aria-pressed', String(chosen.has(shape.id)));
      item.disabled = locked || hidden;
      row.append(item);
      if (!readOnly) {
        const show = button(shape.hidden ? '表示' : '非表示', shape.hidden ? EyeOff : Eye, () =>
          events.update([{ ...shape, hidden: !shape.hidden }])
        );
        const lock = button(shape.locked ? 'ロック解除' : 'ロック', shape.locked ? Lock : LockOpen, () =>
          events.update([{ ...shape, locked: !shape.locked }])
        );
        show.disabled = !!shape.parentId && index.hidden.has(shape.parentId);
        lock.disabled = !!shape.parentId && index.locked.has(shape.parentId);
        row.append(show, lock);
      }
      content.append(row);
    }
    rows.replaceChildren(content);
  }
  search.hidden = matches.length <= 20 && !search.value && document.activeElement !== search;
  search.oninput = () => {
    filter = search.value.trim().toLowerCase();
    limit = 64;
    render();
  };
  render();
}

export function mountPanel(host: HTMLElement, events: PanelEvents, canImage: boolean) {
  const root = node('section', 'tld-editor');
  root.setAttribute('aria-label', '図エディタ');
  const head = node('div', 'tld-head');
  const palette = node('div', 'tld-palette');
  palette.setAttribute('role', 'group');
  palette.setAttribute('aria-label', '描画ツール');
  const stage = node('div', 'tld-stage');
  stage.tabIndex = 0;
  stage.setAttribute('aria-label', '作図領域。矢印で移動、Enterで文字編集、Spaceを押しながらドラッグでパン');
  const inspector = node('aside', 'tld-inspector');
  inspector.setAttribute('aria-label', 'プロパティと要素一覧');
  const foot = node('div', 'tld-foot');
  const inputs = node('input', 'tld-upload');
  inputs.type = 'file';
  inputs.accept = 'image/png,image/jpeg,image/webp';
  inputs.hidden = true;
  root.append(head, palette, stage, inspector, foot, inputs);
  host.replaceChildren(root);

  function action(command: Action, label: string, icon?: IconNode) {
    const item = button(label, icon, () => events.action(command));
    item.dataset.command = command;
    return item;
  }
  const undo = action('undo', '元に戻す', Undo2),
    redo = action('redo', 'やり直す', Redo2);
  const undoGroup = action('exitGroup', 'グループの外へ');
  const live = node('span', 'tld-status');
  live.setAttribute('role', 'status');
  const narrow = () => window.innerWidth <= 767;
  const toggle = button('プロパティと要素一覧', PanelRight, () => {
    if (narrow()) setSheet(!root.classList.contains('tld-sheet'));
    else toggle.setAttribute('aria-expanded', String(!root.classList.toggle('tld-collapsed')));
  });
  toggle.setAttribute('aria-expanded', String(!narrow()));
  function setSheet(open: boolean) {
    root.classList.toggle('tld-sheet', open);
    if (narrow()) toggle.setAttribute('aria-expanded', String(open));
  }
  head.append(undo, redo, undoGroup, live, toggle);
  const toolButtons = tools.map(([tool, title, icon]) => {
    const key = Object.keys(shortcuts).find((k) => shortcuts[k as keyof typeof shortcuts] === tool)!;
    const item = button(title, icon, () => events.tool(tool), title + ' (' + key.toUpperCase() + ')');
    item.dataset.tool = tool;
    item.setAttribute('aria-keyshortcuts', key);
    palette.append(item);
    return { item, tool };
  });
  const templates = action('templates', 'テンプレート', LayoutTemplate);
  palette.insertBefore(templates, toolButtons[2].item);
  const icon = action('icon', 'アイコン', Shapes);
  palette.insertBefore(icon, toolButtons[2].item);
  const welcome = node('div', 'tld-start');
  welcome.append(
    node('strong', '', 'ここから作図を始めましょう'),
    node('p', '', '図形を選び、キャンバスをドラッグして描けます。'),
    action('templates', 'テンプレートを選ぶ', LayoutTemplate)
  );
  root.append(welcome);
  const image = action('image', '画像', Image);
  if (canImage) palette.insertBefore(image, toolButtons.at(-2)!.item);

  const pages = node('select', 'tld-pages');
  pages.setAttribute('aria-label', 'ページ');
  pages.onchange = () => events.page(pages.value);
  const addPage = action('addPage', 'ページを追加', Plus);
  const zoom = action('resetZoom', '100%');
  const fit = action('fit', '全体表示', Maximize);
  foot.append(pages, addPage, node('span', 'tld-spacer'), action('zoomOut', '縮小', Minus), zoom, action('zoomIn', '拡大', Plus), fit);

  function updateZoom(value: number) {
    const label = Math.round(value * 100) + '%';
    if (zoom.textContent !== label) zoom.textContent = label;
  }
  const heading = node('div', 'tld-heading');
  const content = node('div', 'tld-body');
  const search = node('input', 'tld-input');
  search.type = 'search';
  search.placeholder = '要素を検索';
  search.setAttribute('aria-label', search.placeholder);
  const rows = node('div', 'tld-layers');
  rows.setAttribute('role', 'list');
  content.append(search, rows);
  inspector.append(heading, content);
  let layerPage: string | undefined;
  let nameField: HTMLInputElement | undefined, editingPageId: string | undefined;
  let composing = false;
  let deferred: UIState | undefined;
  function render(ui: UIState) {
    const { index, scene, readOnly, scope, selected, tool, hasRegion } = ui;
    root.classList.toggle('tld-readonly', readOnly);
    stage.dataset.tool = tool;
    for (const entry of toolButtons) {
      entry.item.hidden = readOnly && !['select', 'hand', 'region'].includes(entry.tool);
      entry.item.setAttribute('aria-pressed', String(entry.tool === tool));
    }
    undo.hidden = redo.hidden = image.hidden = icon.hidden = addPage.hidden = templates.hidden = readOnly;
    welcome.hidden = readOnly || !!index.page.elements.length || tool !== 'select' || hasRegion;
    undo.disabled = !ui.canUndo;
    redo.disabled = !ui.canRedo;
    undoGroup.hidden = !scope;
    pages.replaceChildren(
      ...scene.pages.map((page: Page, i) => new Option(i + 1 + '. ' + page.name, page.id, false, page.id === index.page.id))
    );
    const status = selected.length ? selected.length + '件選択中' : hasRegion ? '範囲を指定中' : index.page.elements.length + '件の要素';
    live.textContent = readOnly
      ? '閲覧専用 ・ ' + status
      : !index.page.elements.length && tool === 'select'
        ? '白紙のページ'
        : selected.length || hasRegion
          ? status
          : (toolButtons.find((entry) => entry.tool === tool)?.item.getAttribute('aria-label') ?? '') + ' ・ ' + status;
    // A remote edit must not detach the focused input: doing so cancels native
    // IME composition and discards the uncommitted text and caret position.
    if (!readOnly && nameField && editingPageId === index.page.id && (composing || document.activeElement === nameField)) {
      deferred = ui;
      return;
    }
    nameField = undefined;
    composing = false;
    deferred = undefined;
    const title =
      selected.length === 1
        ? labels[index.byId.get(selected[0])!.kind]
        : selected.length > 1
          ? status
          : 'ページ（' + scene.pages.length + '）';
    heading.replaceChildren(
      title,
      button('閉じる', X, () => toggle.click())
    );
    if (layerPage !== index.page.id) search.value = '';
    layerPage = index.page.id;
    // Keep the live search input attached so composition, focus and caret survive remote edits.
    while (search.previousSibling) search.previousSibling.remove();
    const properties = document.createDocumentFragment();
    if (!readOnly) {
      if (selected.length) properties.append(propertyFields(ui, events, action));
      else {
        const rename = input('text', index.page.name, (value) => {
          if (nameField === rename && !composing) events.rename(value.trim(), index.page.id);
        });
        nameField = rename;
        editingPageId = index.page.id;
        rename.addEventListener('compositionstart', () => {
          if (nameField === rename) composing = true;
        });
        rename.addEventListener('compositionend', () => {
          if (nameField === rename) composing = false;
        });
        rename.addEventListener('blur', () => {
          if (nameField !== rename) return;
          composing = false;
          queueMicrotask(() => {
            if (deferred && nameField === rename && root.isConnected) render(deferred);
          });
        });
        rename.maxLength = 100;
        rename.placeholder = '例：申請の流れ';
        const duplicate = action('duplicatePage', 'ページを複製');
        const remove = action('deletePage', 'ページを削除');
        remove.disabled = scene.pages.length === 1;
        const create = action('addPage', 'ページを追加', Plus);
        create.classList.add('tld-new-page');
        properties.append(field('ページ名', rename), create, duplicate, remove);
      }
    }
    const count = node('div', 'tld-heading', '要素 ・ ' + index.page.elements.length);
    if (!readOnly && index.page.elements.length) count.append(action('selectAll', 'すべて選択'));
    content.prepend(properties, count);
    showLayers(search, rows, ui, events);
  }
  return {
    root,
    stage,
    inputs,
    render,
    updateZoom,
    setSheet,
    isComposing: () => composing,
    notify: (message: string) => {
      live.textContent = message;
      live.title = message;
    },
  };
}
