import { Parser } from 'htmlparser2';
import { MAX_PAGES } from './scene.ts';

const EXPANDED_LIMIT = 32 * 1024 * 1024;

export type XmlNode = { name: string; attrs: Partial<Record<string, string>>; children: XmlNode[]; text: string };

export function child(node: XmlNode, name: string, role?: string) {
  return node.children.find((item) => item.name === name && (role === undefined || item.attrs.as === role));
}

/** Data only: htmlparser2 neither creates elements in the browser nor resolves external entities. */
function parseXml(xml: string) {
  const document: XmlNode = { name: '', attrs: {}, children: [], text: '' };
  const stack = [document];
  let nodes = 0;
  // htmlparser2 silently ignores unmatched end tags before delivering callbacks.
  class StrictXmlParser extends Parser {
    override onclosetag(start: number, endIndex: number) {
      if (stack.length < 2 || xml.slice(start, endIndex) !== stack[stack.length - 1].name) throw new Error('XML の終了タグが一致しません');
      super.onclosetag(start, endIndex);
    }
  }
  const parser = new StrictXmlParser(
    {
      onprocessinginstruction(name) {
        if (name !== '?xml') throw new Error('外部実体や宣言を含む XML は読み込めません');
      },
      onopentag(name, attrs) {
        if (stack.length > 64 || ++nodes > 250_000) throw new Error('XML の要素数または階層が上限を超えています');
        const node = { name, attrs, children: [], text: '' };
        stack[stack.length - 1].children.push(node);
        stack.push(node);
      },
      ontext(text) {
        const top = stack[stack.length - 1];
        if (top.name === 'diagram') top.text += text;
        if (!top.name && text.trim()) throw new Error('XML の外に文字があります');
      },
      onclosetag(name, implied) {
        // htmlparser2 also reports implicit closes for unclosed tags. Accept them only for <tag/>.
        if ((implied && xml.slice(parser.endIndex - 1, parser.endIndex + 1) !== '/>') || stack.pop()?.name !== name) {
          throw new Error('XML の終了タグが一致しません');
        }
      },
    },
    { xmlMode: true }
  );
  parser.end(xml);
  if (document.children.length !== 1 || stack.length !== 1) throw new Error('XML のルート要素がありません');
  return document.children[0];
}

export function decodeBase64(text: string) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

type Budget = { remaining: number };

async function inflate(text: string, budget: Budget) {
  const stream = new Blob([decodeBase64(text)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  const data: string[] = [];
  // Replace a page's base64 payload in the envelope budget, counting output before URI decoding.
  budget.remaining += text.length;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    budget.remaining -= value.byteLength;
    if (budget.remaining < 0) {
      await reader.cancel();
      throw new Error('展開後の合計サイズは 32 MiB までです');
    }
    data.push(decoder.decode(value, { stream: true }));
  }
  data.push(decoder.decode());
  return decodeURIComponent(data.join(''));
}

async function modelOf(page: XmlNode, budget: Budget) {
  if (page.name === 'mxGraphModel') return page;
  const text = page.text.trim();
  if (page.name !== 'diagram' || page.children.length + Number(Boolean(text)) !== 1) throw new Error('draw.io のページ形式が不正です');
  const model = text ? parseXml(text.startsWith('<') ? text : await inflate(text, budget)) : page.children[0];
  if (model.name !== 'mxGraphModel') throw new Error('mxGraphModel が見つかりません');
  return model;
}

export async function* drawioPages(source: Uint8Array) {
  const xml = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(source);
  const doc = parseXml(xml);
  if (doc.name !== 'mxfile' && doc.name !== 'mxGraphModel') throw new Error('draw.io の XML を選択してください');
  const pages = doc.name === 'mxfile' ? doc.children : [doc];
  if (pages.length < 1 || pages.length > MAX_PAGES) throw new Error('ページ数は 1 から 100 までです');
  const budget = { remaining: EXPANDED_LIMIT - source.byteLength };
  for (const [index, page] of pages.entries()) {
    const model = await modelOf(page, budget);
    const root = child(model, 'root');
    if (!root || model.children.filter((node) => node.name === 'root').length !== 1) throw new Error('ページに root が必要です');
    const name = page.attrs.name?.trim() || 'ページ ' + (index + 1);
    yield { root, name, sourcePageId: page.attrs.id ?? '' };
  }
}

const blockTags = new Set(['div', 'p', 'li', 'tr', 'h1', 'h2', 'h3']);

export function plainLabel(value: string) {
  let label = '';
  let newline = false;
  let skip = 0;
  const parser = new Parser({
    onopentag(name) {
      if (name === 'style' || name === 'script') skip++;
      if (name === 'br') {
        label += '\n';
        newline = false;
      }
      if (blockTags.has(name)) newline = true;
    },
    onclosetag(name) {
      if (name === 'style' || name === 'script') skip--;
      if (blockTags.has(name)) newline = true;
    },
    ontext(text) {
      if (skip > 0) return;
      if (newline && label && !label.endsWith('\n')) label += '\n';
      newline = false;
      label += text;
    },
  });
  parser.end(value);
  return label.replaceAll('\u00a0', ' ');
}
