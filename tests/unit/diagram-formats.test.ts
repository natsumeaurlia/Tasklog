import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';

// Client modules use the DOM tsconfig rather than the server test project's globals.
const client = '../../src/diagrams/formats/';
const { importDiagram, exportScene, remapImportedAssets } = await import(client + 'index.ts');
const { readDiagramSource } = await import(client + 'read.ts');
const { createEditorProtocol, editorUrl } = await import(client + 'editor-protocol.ts');

const bytes = (text: string) => new TextEncoder().encode(text);
const model = (cells: string) => '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + cells + '</root></mxGraphModel>';
const compressed = (text: string) => deflateRawSync(encodeURIComponent(text)).toString('base64');
const read = (text: string) => readDiagramSource('drawio', bytes(text));
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const rect = '<mxCell id="a" parent="1" vertex="1" value="申込"><mxGeometry x="-8" y="12" width="140" height="48"/></mxCell>';

describe('Diagram file exchange', () => {
  it('reads mixed compressed and uncompressed pages in a worker, retaining byte-exact BOM input and a separate correspondence map', async () => {
    const custom =
      '<mxCell id="a" parent="1" vertex="1" style="shape=mxgraph.custom.example;shadow=1"><mxGeometry width="48" height="24"/></mxCell>';
    const text =
      '\uFEFF<?xml version="1.0" encoding="utf-8"?>\r\n<mxfile>' +
      '<diagram id="first" name="受付">' +
      model(rect) +
      '</diagram>' +
      '<diagram id="second" name="複製">' +
      compressed(model(rect)) +
      '</diagram>' +
      '<diagram id="third" name="独自">' +
      compressed(model(custom)) +
      '</diagram></mxfile>';
    const input = bytes(text);
    const result = await importDiagram(new File([input], '業務.DRAWIO'));
    assert.deepEqual(result.source, input);
    assert.equal(result.format, 'drawio');
    assert.equal(result.sha256, createHash('sha256').update(input).digest('hex'));
    assert.equal(result.manifest.sha256, result.sha256);
    const [first, second, third] = result.scene.pages;
    assert.deepEqual([first.name, second.name, third.name], ['受付', '複製', '独自']);
    assert.deepEqual(first.elements[0].box, [-8, 12, 140, 48]);
    assert.equal(second.elements[0].text, '申込');
    assert.notEqual(first.elements[0].id, second.elements[0].id);
    assert.equal(result.manifest.pages[1].sourcePageId, 'second');
    assert.equal(result.manifest.pages[1].pageId, second.id);
    assert.deepEqual(result.manifest.pages[1].cells, [{ cellId: 'a', elementId: second.elements[0].id }]);
    assert.equal(third.elements[0].kind, 'rect');
    assert.equal(result.warnings[0].pageId, 'third');
    assert.equal(result.warnings[0].cellId, 'a');
    assert.match(result.warnings[0].reason, /shadow/);
    assert.match(result.warnings[1].reason, /未対応の図形/);
    assert.deepEqual(result.manifest.counts, { pages: 3, elements: 3, connectors: 0, assets: 0, warnings: 2 });
    first.elements[0].text = '変更';
    assert.deepEqual(result.source, input);
  });

  it('keeps a rounded rectangle and six filled triangles without reporting any lost decoration', async () => {
    const cells =
      rect.replace('vertex="1"', 'vertex="1" style="rounded=1;"') +
      Array.from(
        { length: 6 },
        (_, i) => `<mxCell id="l${i}" parent="1" edge="1" source="a" style="edgeStyle=orthogonalEdgeStyle;rounded=0;endArrow=block;">
        <mxGeometry><mxPoint as="targetPoint" x="260" y="${i * 60}"/></mxGeometry></mxCell>`
      ).join('');
    const result = await read(model(cells));
    assert.deepEqual(result.warnings, []);
    assert.equal(result.manifest.counts.warnings, 0);
    const [box, ...edges] = JSON.parse(await exportScene(result.scene).text()).pages[0].elements;
    assert.equal(box.style.cornerRadius, 7.2);
    assert.equal(edges.length, 6);
    for (const edge of edges) assert.deepEqual(edge.style, { endArrow: 'block' });
  });

  it('converts absolute, relative and clamped arcs, rounded bends and independent hollow and absent endpoints', async () => {
    const boxes = ['arcSize=25', 'absoluteArcSize=1;arcSize=18', 'arcSize=100'].map((arc, i) =>
      rect.replace('id="a"', `id="r${i}" style="rounded=1;${arc}"`)
    );
    const styles = [
      'rounded=1;edgeStyle=orthogonalEdgeStyle;startArrow=diamondThin;startFill=0;endArrow=classic;endFill=0',
      'startArrow=oval;endArrow=none',
      'startArrow=none;endArrow=openThin',
      'endArrow=custom;rounded=1;arcSize=bad',
    ];
    const links = styles.map((style, i) => `<mxCell id="l${i}" parent="1" edge="1" source="r0" target="r1" style="${style}"/>`);
    const { scene, warnings } = await read(model([...boxes, ...links].join('')));
    const [a, b, c, bent, plain, thin, unsupported] = scene.pages[0].elements;
    assert.deepEqual([a.style.cornerRadius, b.style.cornerRadius, c.style.cornerRadius], [12, 9, 24]);
    assert.deepEqual(bent.style, { cornerRadius: 10, startArrow: 'diamondThin', startFill: false, endArrow: 'classic', endFill: false });
    assert.deepEqual(plain.style, { startArrow: 'oval', endArrow: 'none' });
    assert.deepEqual(thin.style, { startArrow: 'none', endArrow: 'openThin' });
    assert.deepEqual(unsupported.style, {});
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].cellId, 'l3');
    assert.match(warnings[0].reason, /arcSize/);
    assert.match(warnings[0].reason, /endArrow/);
  });

  it('warns before making a transparent shape visible and skips hidden edge labels', async () => {
    const result = await read(
      model(
        rect.replace('vertex="1"', 'vertex="1" style="opacity=0"') +
          '<mxCell id="e" edge="1" parent="1" source="a" target="a" value="次"/>' +
          '<mxCell id="b" vertex="1" parent="e" value="見える"/>' +
          '<mxCell id="c" vertex="1" parent="e" value="非表示" visible="0"/>'
      )
    );
    assert.ok(result.warnings.some((w: { cellId: string; reason: string }) => w.cellId === 'a' && w.reason.includes('opacity')));
    assert.equal(result.scene.pages[0].elements.find((item: { kind: string }) => item.kind === 'connector')?.text, '次\n見える');
  });

  it('resolves out-of-order vertices and groups, relative coordinates, HTML breaks, rotation, ports and waypoints in world space', async () => {
    const draw = model(
      '<mxCell id="e" parent="g" edge="1" source="a" target="b" value="次" style="edgeStyle=orthogonalEdgeStyle;exitX=1;exitY=0.5;entryX=0;entryY=0.5">' +
        '<mxGeometry relative="1"><Array as="points"><mxPoint x="50" y="20"/><mxPoint x="50" y="80"/></Array></mxGeometry></mxCell>' +
        '<object id="a" label="受付&lt;br&gt;申込&lt;div&gt;確認&lt;/div&gt;"><mxCell parent="g" vertex="1" style="ellipse;html=1;rotation=45;fillColor=#abcdef;align=left;">' +
        '<mxGeometry x="5" y="4" width="30" height="20"/></mxCell></object>' +
        '<mxCell id="b" parent="g" vertex="1" style="rhombus;strokeColor=none;strokeWidth=3;fontSize=12;">' +
        '<mxGeometry x="0.5" y="0.5" width="32" height="32" relative="1"><mxPoint as="offset" x="-16" y="-16"/></mxGeometry></mxCell>' +
        '<mxCell id="g" parent="1" vertex="1" style="group;locked=1"><mxGeometry x="100" y="-20" width="200" height="160"/></mxCell>'
    );
    const result = await read(draw);
    const [edge, left, right, group] = result.scene.pages[0].elements;
    assert.equal(group.kind, 'group');
    assert.equal(left.kind, 'ellipse');
    assert.equal(left.locked, true);
    assert.equal(left.parentId, group.id);
    assert.deepEqual(left.box, [105, -16, 30, 20]);
    assert.equal(left.rotation, 45);
    assert.equal(left.text, '受付\n申込\n確認');
    assert.deepEqual(left.style, { fill: '#abcdef', align: 'start' });
    assert.equal(right.kind, 'diamond');
    assert.deepEqual(right.style, { stroke: 'transparent', width: 3, fontSize: 12 });
    assert.deepEqual(right.box, [184, 44, 32, 32]);
    assert.equal(edge.parentId, group.id);
    assert.equal(edge.route, 'orthogonal');
    assert.deepEqual(edge.via, [
      [150, 0],
      [150, 60],
    ]);
    assert.deepEqual(edge.from, { id: left.id, port: 'right' });
    assert.deepEqual(edge.to, { id: right.id, port: 'left' });
    assert.equal(result.manifest.counts.connectors, 1);
    assert.deepEqual(result.warnings, []);
  });

  it('keeps a dangling endpoint at its recorded coordinates and reports a line without usable ends', async () => {
    const result = await read(
      model(
        rect +
          '<mxCell id="wire" parent="1" edge="1" source="a" target="absent"><mxGeometry><mxPoint as="targetPoint" x="250" y="-20"/></mxGeometry></mxCell>' +
          '<mxCell id="gap" parent="1" edge="1"/>'
      )
    );
    assert.deepEqual(result.scene.pages[0].elements[1].to, { point: [250, -20] });
    assert.equal(result.warnings[0].cellId, 'wire');
    assert.equal(result.warnings[1].cellId, 'gap');
    assert.equal(result.manifest.counts.elements, 2);
  });

  it('extracts embedded rasters once, requires destination remapping and never imports an external image URL into a scene', async () => {
    const image = (id: string, value: string) =>
      '<mxCell id="' + id + '" vertex="1" style="shape=image;image=' + value + ';"><mxGeometry width="48" height="48"/></mxCell>';
    const result = await read(
      model(image('x', 'data:image/png;base64,' + png) + image('y', 'data:image/png,' + png) + image('z', 'https://example.org/map.png'))
    );
    assert.equal(result.assets.length, 1);
    assert.equal(result.assets[0].mime, 'image/png');
    assert.deepEqual(Buffer.from(result.assets[0].bytes), Buffer.from(png, 'base64'));
    const { id, ...placeholder } = result.scene.pages[0].elements[2];
    assert.match(id, /^e_[0-9a-f-]+$/);
    assert.deepEqual(placeholder, { kind: 'rect', text: '画像', style: {}, box: [0, 0, 48, 48] });
    assert.equal(result.warnings[0].cellId, 'z');
    assert.throws(() => remapImportedAssets(result.scene, new Map()), /画像/);
    const copy = remapImportedAssets(result.scene, new Map([[result.assets[0].id, 'b_uploaded']]));
    assert.equal(copy.pages[0].elements[0].assetId, 'b_uploaded');
    assert.equal(copy.pages[0].elements[1].assetId, 'b_uploaded');
    assert.notEqual(result.scene.pages[0].elements[0].assetId, 'b_uploaded');
  });

  it('enforces input size, page count, coordinate bounds and ordinary malformed-file errors', async () => {
    await assert.rejects(importDiagram(new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'big.xml')), /10 MiB/);
    await assert.rejects(read('<mxfile>' + ('<diagram>' + model('') + '</diagram>').repeat(101) + '</mxfile>'), /100/);
    await assert.rejects(read(model(rect.replace('x="-8"', 'x="10000001"'))), /範囲外/);
    await assert.rejects(read(model(rect + rect)), /重複/);
    await assert.rejects(read('<mxGraphModel><root>'), /終了タグ/);
    await assert.rejects(read('<mxGraphModel/>'), /root/);
    await assert.rejects(read(model('') + '</orphan>'), /終了タグ/);
    await assert.rejects(read(model('</orphan>')), /終了タグ/);
    await assert.rejects(importDiagram(new File([''], 'blank.xml')), /空/);
    await assert.rejects(importDiagram(new File(['plain text'], 'note.txt')), /対応形式/);
  });

  it('aborts both before starting and during a file read', async () => {
    const file = new File([model(rect)], 'one.xml');
    const controller = new AbortController();
    const opening = importDiagram(file, controller.signal);
    controller.abort();
    await assert.rejects(opening, { name: 'AbortError' });
    await assert.rejects(importDiagram(file, controller.signal), { name: 'AbortError' });
  });

  it('round-trips validated scene JSON and preserves Mermaid source without assigning SVG node ids', async () => {
    const { scene } = await read(model(rect));
    const result = await importDiagram(new File([exportScene(scene)], '図.json'));
    assert.deepEqual(result.scene, scene);
    await assert.rejects(readDiagramSource('scene', bytes('{"schema":2,"pages":[]}')), /Unsupported/);
    const source = bytes('\uFEFFflowchart LR\r\n A --> B\n');
    const mmd = await importDiagram(new File([source], '流れ.mmd'));
    assert.equal(mmd.format, 'mermaid');
    assert.deepEqual(mmd.source, source);
    assert.deepEqual(mmd.scene.pages[0].elements, []);
    assert.deepEqual(mmd.manifest.pages[0].cells, []);
  });
});

describe('Optional draw.io editor protocol', () => {
  it('accepts frame readiness but never sends XML when the fresh access decision is denied', async () => {
    const posted: string[] = [];
    const failures: unknown[] = [];
    const frame = {
      postMessage(data: string) {
        posted.push(data);
      },
    };
    const protocol = createEditorProtocol({ enabledByAdmin: true, consented: true }, frame, model(''), {
      authorize: async () => false,
      prepare: async () => {
        throw new Error('an unauthorized frame must not save');
      },
      backupLocally: () => {},
      saved: () => {},
      failed: (error: unknown) => {
        failures.push(error);
      },
      confirmDiscard: () => false,
      close: () => {},
    });
    await protocol.receive({ origin: 'https://embed.diagrams.net', source: frame, data: JSON.stringify({ event: 'init' }) });
    await protocol.receive({
      origin: 'https://embed.diagrams.net',
      source: frame,
      data: JSON.stringify({ event: 'save', xml: model(rect) }),
    });
    assert.deepEqual(posted, []);
    assert.equal(failures.length, 1);
  });

  it('is unavailable without both authorizations, then commits only a matching PNG for an explicit save', async () => {
    assert.equal(editorUrl(), null);
    assert.equal(editorUrl({ enabledByAdmin: true }), null);
    assert.equal(editorUrl({ consented: true }), null);
    const access = { enabledByAdmin: true, consented: true };
    const origin = 'https://embed.diagrams.net';
    assert.equal(editorUrl(access), origin + '/?embed=1&proto=json');
    const posts: { action: string; xml: string; requestId?: string }[] = [];
    const frame = {
      postMessage(data: string, to: string) {
        assert.equal(to, origin);
        posts.push(JSON.parse(data));
      },
    };
    const results: string[] = [];
    let closed = false;
    const backups: string[] = [];
    const protocol = createEditorProtocol(access, frame, model(''), {
      authorize: async () => true,
      prepare: async (xml: string) => ({
        pageIds: [''],
        preview: async (index: number, data: Uint8Array) => {
          assert.equal(index, 0);
          assert.deepEqual(Buffer.from(data), Buffer.from(png, 'base64'));
        },
        commit: async () => {
          results.push(xml);
        },
      }),
      saved: () => {},
      failed: (error: unknown) => {
        throw error;
      },
      backupLocally: (xml: string) => backups.push(xml),
      confirmDiscard: () => false,
      close: () => {
        closed = true;
      },
    });
    const send = (message: object, source: object = frame, from = origin) =>
      protocol.receive({ origin: from, source, data: JSON.stringify(message) });
    await send({ event: 'init' }, {});
    await send({ event: 'init' }, frame, 'https://example.org');
    assert.equal(posts.length, 0);
    await send({ event: 'init' });
    assert.deepEqual(posts[0], { action: 'load', xml: model(''), autosave: 1 });
    const xml = model(rect);
    await send({ event: 'autosave', xml });
    assert.deepEqual(backups, [xml]);
    protocol.disconnect();
    assert.deepEqual(backups, [xml, xml]);
    await send({ event: 'exit', modified: true });
    assert.equal(closed, false);
    await send({ event: 'save', xml, exit: true });
    assert.equal(posts[1].action, 'export');
    const reply = { event: 'export', format: 'png', data: 'data:image/png;base64,' + png };
    await send(reply);
    assert.equal(results.length, 0);
    await send({ ...reply, message: posts[1] });
    assert.deepEqual(results, [xml]);
    assert.equal(closed, true);
  });
});
