import { Leafer, Group, Rect, Ellipse, Text, Line, Image as Picture } from 'bench:leafer';
import { width, height, nodeData } from './fixture.mjs';

function path(edge, shapes) {
  const [x0, y0, w, h0] = shapes.get(edge.from.id).box;
  const [tx, ty, , h1] = shapes.get(edge.to.id).box;
  const x = x0 + w,
    y = y0 + h0 / 2,
    end = ty + h1 / 2;
  if (edge.route === 'straight') return [x, y, tx, end];
  const mid = (x + tx) / 2;
  return [x, y, mid, y, mid, end, tx, end];
}

export function mount(host, assets) {
  const app = new Leafer({ view: host, width, height, pixelRatio: 1, start: false });
  const layer = new Group();
  app.add(layer);
  app.start();
  const nodes = new Map(),
    shapes = new Map(),
    links = new Map(),
    edges = new Map();
  function render() {
    app.renderer.render();
  }
  function add(shape) {
    const { x, y, w, h, id, kind, fill, stroke, strokeWidth, fontSize, text, imageHref } = nodeData(shape, assets);
    const group = new Group({ x, y, id });
    const bounds = { width: w, height: h };
    if (kind === 'image') {
      group.add(new Picture({ ...bounds, url: imageHref }));
    } else {
      const Primitive = kind === 'ellipse' ? Ellipse : Rect;
      group.add(new Primitive({ ...bounds, stroke, strokeWidth, fill, hitFill: 'all' }));
    }
    if (text)
      group.add(
        new Text({ ...bounds, text, fontSize, fontFamily: 'sans-serif', textAlign: 'center', verticalAlign: 'middle', fill: '#2d3142' })
      );
    nodes.set(id, group);
    layer.add(group);
  }
  return {
    load(page) {
      layer.clear();
      shapes.clear();
      nodes.clear();
      edges.clear();
      links.clear();
      for (const shape of page.elements) if (shape.box) shapes.set(shape.id, shape);
      for (const edge of page.elements) {
        if (edge.kind !== 'connector') continue;
        const line = new Line({ stroke: '#334155', strokeWidth: 2, points: path(edge, shapes) });
        edges.set(edge.id, line);
        layer.add(line);
        for (const end of [edge.from, edge.to]) {
          if (!links.has(end.id)) links.set(end.id, []);
          links.get(end.id).push(edge);
        }
      }
      for (const shape of shapes.values()) add(shape);
      render();
    },
    patch(shape) {
      const group = nodes.get(shape.id);
      const [x, y] = shape.box;
      group.set({ x, y });
      if (shape.text && shape.text !== shapes.get(shape.id).text) group.children[1].text = shape.text;
      shapes.set(shape.id, shape);
      for (const edge of links.get(shape.id) ?? []) edges.get(edge.id).points = path(edge, shapes);
      render();
    },
    transform({ zoom, x, y }) {
      layer.set({ x, y, scaleX: zoom, scaleY: zoom });
      render();
    },
    pick(x, y) {
      return app.pick({ x, y }).target?.parent?.id;
    },
    async png() {
      return app.view.toDataURL('image/png');
    },
    counts() {
      return { nodes: nodes.size, edges: edges.size };
    },
    dispose() {
      app.destroy();
      host.replaceChildren();
    },
  };
}
