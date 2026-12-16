import { createId, type Scene, type Shape } from '../../spec/diagrams/scene.ts';
import {
  diagramFromTemplate,
  premiumTemplates,
  searchTemplates,
  templateById,
  templateFields,
  templateCategories,
  type DiagramTemplate,
} from '../../spec/diagrams/templates.ts';
import { json } from '../http.ts';
import { diagramAccess, diagramInfo } from './access.ts';
import { inputBody, nameField, numberParam, pageSize, visibleDiagram, type DiagramContext } from './api.ts';
import { forbidden, invalid, unavailable } from './errors.ts';
import { commitOnce, priorResult, receipt } from './requests.ts';
import { attachBlobs, editScene, revisionScene, storePendingScene, wholeAnchor } from './revisions.ts';
import { destination, insertDiagram } from './spaces.ts';
import { objectKey, sceneValue, sha256 } from './storage.ts';

function describe([id, name, category, description]: DiagramTemplate) {
  return { id, name, category, description, premium: premiumTemplates.has(id) };
}

function slice<T>(url: URL, entries: readonly T[]) {
  const offset = numberParam(url.searchParams.get('offset') ?? 0, true);
  const items = entries.slice(offset, offset + pageSize(url));
  const end = offset + items.length;
  return { items, total: entries.length, offset, next_offset: end < entries.length ? end : null };
}

export async function listTemplates({ url }: DiagramContext) {
  const q = url.searchParams;
  const premium = q.get('premium') ?? 'false';
  if (!['true', 'false', '1', '0'].includes(premium)) return invalid('premium は true または false で指定してください');
  const templates = searchTemplates(q.get('q') ?? '', q.get('category') ?? '', premium === 'true' || premium === '1');
  const page = slice(url, templates);
  return json({ ...page, items: page.items.map(describe), categories: templateCategories });
}

export async function getTemplate({ params, url }: DiagramContext) {
  const template = templateById(params.template) ?? unavailable();
  const page = diagramFromTemplate(template[0]).pages[0];
  const fields = templateFields(page).map(({ key, element }) => ({
    key,
    kind: element.kind,
    text: element.text,
    box: 'box' in element ? element.box : undefined,
  }));
  return json({ ...describe(template), fields, preview_url: new URL('/diagrams?template=' + encodeURIComponent(template[0]), url).href });
}

function substitute(entries: Iterable<readonly [string, Shape]>, values: unknown) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return invalid('文字の変更はキーと文字列の組で指定してください');
  const targets = new Map(entries);
  for (const [key, text] of Object.entries(values)) {
    const shape = targets.get(key);
    if (!shape || shape.locked || shape.kind === 'image' || shape.kind === 'pen')
      return invalid('変更できる記入欄または図形IDを指定してください');
    if (typeof text !== 'string' || text.includes('\u0000')) return invalid('変更する文字列を確認してください');
    shape.text = text;
  }
  return Object.keys(values).length;
}

function newPage(templateId: unknown, values: unknown, page: unknown) {
  if (templateId !== undefined && page !== undefined) return invalid('テンプレートと独自ページは一方だけを指定してください');
  if (typeof templateId === 'string') {
    const template = templateById(templateId) ?? invalid('テンプレートIDを確認してください');
    const created = diagramFromTemplate(template[0]).pages[0];
    if (values !== undefined)
      substitute(
        templateFields(created).map(({ key, element }) => [key, element] as const),
        values
      );
    return created;
  }
  if (templateId !== undefined || values !== undefined || !page || typeof page !== 'object' || !('name' in page) || 'id' in page)
    return invalid('テンプレートIDまたは name と elements を持つページを指定してください');
  const created = sceneValue({ schema: 1, pages: [{ ...page, name: nameField(page.name), id: createId('p') }] }).pages[0];
  if (created.elements.some((item) => item.kind === 'image')) return invalid('画像は編集画面から追加してください');
  return created;
}

function links(ctx: DiagramContext, id: string) {
  const url = new URL('/diagrams/' + encodeURIComponent(id), ctx.url).href;
  return { url, edit_url: url + '/edit' };
}

function onlyKeys(body: Record<string, unknown>, keys: string[]) {
  if (Object.keys(body).some((k) => !keys.includes(k))) return invalid('指定できない項目があります');
}

export async function composeDiagram(ctx: DiagramContext) {
  const {
    env: { DB: db, STORAGE: storage },
    user,
    key,
  } = ctx;
  const body = await inputBody(ctx);
  onlyKeys(body, ['title', 'personal', 'project_id', 'space_id', 'template_id', 'values', 'page']);
  const title = nameField(body.title);
  if (body.personal !== undefined && typeof body.personal !== 'boolean') return invalid();
  const space = await destination(ctx, body);
  const token = await receipt(user.id, 'diagram.compose', key, [space.id, title, body.template_id, body.values, body.page]);
  let result = await priorResult<{ id: string }>(db, token);
  if (!result) {
    const scene = sceneValue({ schema: 1, pages: [newPage(body.template_id, body.values, body.page)] });
    const id = createId('d');
    const { source, manifest } = await storePendingScene(db, storage, id, user.id, scene);
    const create = insertDiagram(db, {
      id,
      space: space.id,
      title,
      format: 'scene',
      mode: 'single',
      actor: user.id,
      initialRevision: true,
    });
    const save = db
      .prepare(
        'INSERT INTO diagram_revisions(diagram_id,rev,request_id,request_hash,source_key,manifest_key,sha256,purpose,created_by,preview_pending) ' +
          "SELECT id,1,?,?,?,?,?,'manual',?,1 FROM diagrams WHERE id=?"
      )
      .bind(key, token.hash, objectKey(id, source), objectKey(id, manifest), source.slice(4), user.id, id);
    result = await commitOnce(
      db,
      token,
      [create, save],
      { id },
      {
        after: [attachBlobs(db, id, 1, key, token.hash, [source, manifest]), wholeAnchor(db, id, token.hash)],
      }
    );
  }
  const diagram = await diagramAccess(db, result.id, user.id);
  if (!diagram || diagram.space_id !== space.id) return unavailable();
  return json({ diagram: diagramInfo(diagram), rev: 1, ...links(ctx, diagram.id) }, 201);
}

export async function diagramContent(ctx: DiagramContext) {
  const d = await visibleDiagram(ctx);
  if (!d.canReadSource) return forbidden();
  if (d.format !== 'scene') return invalid('作図エディターで作成した図を指定してください');
  const scene = await revisionScene(ctx.env.DB, ctx.env.STORAGE, d.id, d.head);
  const wanted = ctx.url.searchParams.get('page_id') ?? scene.pages[0].id;
  const page = scene.pages.find((p) => p.id === wanted) ?? unavailable();
  const pages = scene.pages.map(({ id, name, elements }) => ({ id, name, count: elements.length }));
  return json({ ...diagramInfo(d), ...links(ctx, d.id), pages, page_id: page.id, ...slice(ctx.url, page.elements) });
}

function applyEdit(scene: Scene, body: Record<string, unknown>) {
  const count =
    body.changes === undefined
      ? 0
      : substitute(
          scene.pages.flatMap((page) => page.elements.map((element) => [element.id, element] as const)),
          body.changes
        );
  if (body.append_template !== undefined || body.page !== undefined || body.values !== undefined)
    scene.pages.push(newPage(body.append_template, body.values, body.page));
  else if (!count && body.title === undefined) return invalid('名前・変更する文字・追加するページのいずれかを指定してください');
}

export async function updateDiagramContent(ctx: DiagramContext) {
  const { env, id, user, key } = ctx;
  const d = await visibleDiagram(ctx);
  const body = await inputBody(ctx);
  onlyKeys(body, ['title', 'changes', 'append_template', 'page', 'values', 'base_rev', 'epoch', 'expected_updated_at']);
  if (typeof body.expected_updated_at !== 'string' || !body.expected_updated_at) return invalid('取得した updated_at を指定してください');
  const result = await editScene(
    env.DB,
    env.STORAGE,
    d,
    user.id,
    key,
    {
      baseRev: numberParam(body.base_rev, true),
      epoch: numberParam(body.epoch),
      expectedUpdatedAt: body.expected_updated_at,
      title: body.title === undefined ? undefined : nameField(body.title),
      hash: await sha256(JSON.stringify(['edit', id, user.id, body])),
    },
    (scene) => applyEdit(scene, body)
  );
  return json({ id, ...result, ...links(ctx, id) }, 201);
}
