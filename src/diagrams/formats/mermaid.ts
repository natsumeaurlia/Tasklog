const pending = new WeakMap<HTMLElement, symbol>();

export class MermaidSourceError extends Error {
  readonly line: number;

  constructor(message: string) {
    const line = Number(/\bline\s+(\d+)/i.exec(message)?.[1] ?? 1);
    super(line + ' 行目: ' + message);
    this.name = 'MermaidSourceError';
    this.line = line;
  }
}

/** The Markdown renderer serializes Mermaid renders and replaces a successful block with a sanitized image. */
export async function renderMermaidPreview(host: HTMLElement, source: string) {
  const generation = Symbol();
  pending.set(host, generation);
  const stage = document.createElement('div');
  stage.hidden = true;
  const code = stage.appendChild(document.createElement('pre')).appendChild(document.createElement('code'));
  code.textContent = source;
  document.body.appendChild(stage);
  try {
    const { drawDiagram } = await import('../../markdown.ts');
    await drawDiagram(code);
    if (pending.get(host) !== generation) return;
    const image = stage.querySelector('img.mermaid-diagram');
    if (!image) throw new MermaidSourceError(stage.querySelector('p')?.textContent ?? 'Mermaid の図を表示できません');
    host.replaceChildren(image);
  } finally {
    stage.remove();
    if (pending.get(host) === generation) pending.delete(host);
  }
}
