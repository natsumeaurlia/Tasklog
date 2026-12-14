import { createElement as element } from 'bench:react';
import { createRoot } from 'bench:root';
import { flushSync } from 'bench:dom';
import { DiagramLayer } from 'bench:layer';
import { useDiagramStore as store } from 'bench:store';
import { width, height, nodeData } from './fixture.mjs';

function port({ id, port }) {
  return { kind: 'port', nodeId: id, rel: { x: port === 'right' ? 1 : 0, y: 0.5 } };
}

export function mount(host, assets) {
  const root = createRoot(host);
  flushSync(() =>
    root.render(
      element('svg', { width, height, xmlns: 'http://www.w3.org/2000/svg' }, element('g', { id: 'camera' }, element(DiagramLayer)))
    )
  );
  const svg = host.querySelector('svg');
  const camera = host.querySelector('#camera');
  return {
    load(page) {
      const nodes = [],
        edges = [];
      for (const shape of page.elements) {
        if (shape.kind === 'connector')
          edges.push({
            id: shape.id,
            source: port(shape.from),
            target: port(shape.to),
            routing: shape.route === 'orthogonal' ? 'elbow' : 'straight',
            stroke: '#334155',
            strokeWidth: 2,
            endArrow: false,
          });
        else nodes.push(nodeData(shape, assets));
      }
      flushSync(() => store.getState().loadDiagram(nodes, edges));
    },
    patch(shape) {
      flushSync(() => store.getState().updateNode(shape.id, nodeData(shape, assets)));
    },
    transform({ zoom, x, y }) {
      camera.setAttribute('transform', 'translate(' + x + ' ' + y + ') scale(' + zoom + ')');
    },
    pick(x, y) {
      const bounds = svg.getBoundingClientRect();
      return document
        .elementFromPoint(bounds.left + x, bounds.top + y)
        ?.closest('[data-diagram-node]')
        ?.getAttribute('data-diagram-node');
    },
    async png() {
      const clone = svg.cloneNode(true);
      clone.querySelectorAll('[data-editor-only]').forEach((e) => e.remove());
      const src = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml' }));
      try {
        const img = new Image();
        img.src = src;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0);
        return canvas.toDataURL('image/png');
      } finally {
        URL.revokeObjectURL(src);
      }
    },
    counts() {
      return { nodes: svg.querySelectorAll('[data-diagram-node]').length, edges: svg.querySelectorAll('[data-diagram-edge]').length };
    },
    dispose() {
      root.unmount();
      store.getState().loadDiagram([], []);
      host.replaceChildren();
    },
  };
}
