import { isPng } from './drawio-style.ts';
import { decodeBase64 } from './drawio-xml.ts';
import { DRAWIO_LIMIT } from './types.ts';

const origin = 'https://embed.diagrams.net';
const pngPrefix = 'data:image/png;base64,';

type EditorAccess = { enabledByAdmin?: boolean; consented?: boolean };
type EditorHandlers = {
  commit: (xml: string, png: Uint8Array<ArrayBuffer>) => Promise<void>;
  backupLocally: (xml: string) => void;
  confirmDiscard: () => boolean;
  close: () => void;
};

/** Only a dedicated host page may opt in. Diagram file import never calls this protocol. */
export function editorUrl(access: EditorAccess = {}) {
  return access.enabledByAdmin === true && access.consented === true ? origin + '/?embed=1&proto=json' : null;
}

function readXml(value: unknown) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > DRAWIO_LIMIT ||
    new TextEncoder().encode(value).byteLength > DRAWIO_LIMIT
  ) {
    throw new Error('draw.io の XML のサイズが不正です');
  }
  return value;
}

/** The caller owns the message/offline listeners and must detach them on close. No navigation or CSP changes here. */
export function createEditorProtocol(access: EditorAccess, target: Window | null, source: string, handlers: EditorHandlers) {
  if (!editorUrl(access) || !target) return null;
  const frame = target;
  let saved = readXml(source);
  let latest = saved;
  let initialized = false;
  let closed = false;
  let pending: { xml: string; exit: boolean; id: string } | undefined;
  let committing = false;
  function send(message: object) {
    frame.postMessage(JSON.stringify(message), origin);
  }
  function disconnect() {
    if (!closed && (latest !== saved || pending)) handlers.backupLocally(latest);
  }
  function close() {
    closed = true;
    handlers.close();
  }
  async function receive(event: MessageEvent) {
    if (closed || event.origin !== origin || event.source !== target || typeof event.data !== 'string') return;
    let payload: unknown;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    const data = payload as Record<string, unknown>;
    if (data.event === 'init' && !initialized) {
      initialized = true;
      send({ action: 'load', xml: saved, autosave: 1 });
    } else if (initialized && data.event === 'autosave') {
      latest = readXml(data.xml);
    } else if (initialized && data.event === 'save' && !pending) {
      latest = readXml(data.xml);
      pending = { xml: latest, exit: data.exit === true, id: crypto.randomUUID() };
      send({ action: 'export', format: 'png', xml: latest, requestId: pending.id });
    } else if (initialized && data.event === 'exit' && !pending) {
      if ((data.modified !== true && latest === saved) || handlers.confirmDiscard()) close();
    } else if (data.event === 'export' && data.format === 'png' && pending && !committing) {
      const reply = data.message;
      if (!reply || typeof reply !== 'object' || !('requestId' in reply) || reply.requestId !== pending.id) return;
      committing = true;
      try {
        if (typeof data.data !== 'string' || !data.data.startsWith(pngPrefix) || data.data.length > 14 * 1024 * 1024) {
          throw new Error('PNG を取得できませんでした');
        }
        const png = decodeBase64(data.data.slice(pngPrefix.length));
        if (!isPng(png)) throw new Error('PNG の形式が不正です');
        await handlers.commit(pending.xml, png);
        saved = pending.xml;
        if (pending.exit && latest === saved) close();
      } catch (error) {
        disconnect();
        throw error;
      } finally {
        committing = false;
        pending = undefined;
      }
    }
  }
  return { receive, disconnect };
}
