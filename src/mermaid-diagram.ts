import DOMPurify from 'dompurify';
import mermaid from 'mermaid';

mermaid.initialize({
  startOnLoad: false,
  securityLevel: 'strict',
  layout: 'dagre',
  suppressErrorRendering: true,
  // SVG sanitization drops foreignObject, where HTML labels live, and diagram CSS or fonts could fetch external URLs during layout.
  htmlLabels: false,
  secure: ['htmlLabels', 'themeCSS', 'fontFamily'],
});

export function diagramSvg(svg: string) {
  const el = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true }, RETURN_DOM: true })?.querySelector('svg');
  const box = el?.viewBox.baseVal;
  if (!el || !box?.width) throw new Error('図に大きさがありません');
  el.setAttribute('width', String(box.width));
  el.setAttribute('height', String(box.height));
  return el;
}

type DiagramNode = { img?: string; description?: string; properties?: { icon?: string } };
type Nodes = { getVertices?: () => Map<string, DiagramNode>; getActors?: () => Map<string, DiagramNode> };

const katex = /\$\$.*?\$\$/;

// Image nodes and sequence actor icons load from any origin while Mermaid draws, and a slow one holds every later diagram.
// So does an <img> in a label with $$…$$, which Mermaid draws as HTML, and the image of the diagram drops that HTML anyway.
async function loadsImages(source: string) {
  if (katex.test(source)) return true;
  const db = (await mermaid.mermaidAPI.getDiagramFromText(source)).db as Nodes;
  // An actor alias is YAML, which can spell $$ with escapes.
  const nodes = [...(db.getVertices?.().values() ?? []), ...(db.getActors?.().values() ?? [])];
  return nodes.some((n) => n.img || n.properties?.icon || katex.test(n.description ?? ''));
}

export async function renderDiagram(code: Element) {
  const source = code.textContent;
  // The image check parses the text, so it keeps Mermaid's size limit, counting comments so that padding cannot skip it.
  if (source.length > mermaid.mermaidAPI.getConfig().maxTextSize!) throw new Error('図が長すぎます');
  if (await loadsImages(source)) throw new Error('画像や数式を含む図は表示できません');
  // Checked after the waits above, so a block that a preview edit or a page change dropped meanwhile is not drawn.
  if (!code.isConnected) return;
  const svg = diagramSvg((await mermaid.render('mermaid-svg', source)).svg);
  // XML cannot hold most control characters, which pasted terminal output brings, and a browser refuses an SVG image with one.
  const xml = new XMLSerializer().serializeToString(svg).replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '');
  const src = `data:image/svg+xml,${encodeURIComponent(xml)}`;
  // An <img> runs no script and keeps the diagram's ids, styles and links out of the page.
  // Its alt is the code, the only text of the diagram a screen reader can reach.
  (code.closest('pre') ?? code).replaceWith(Object.assign(new Image(), { className: 'mermaid-diagram', alt: source, src }));
}
