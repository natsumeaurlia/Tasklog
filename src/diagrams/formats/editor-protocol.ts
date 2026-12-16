import { DRAWIO_ORIGIN as origin } from '../../../spec/diagrams/drawio.ts';
import { isPng } from './drawio-style.ts';
import { decodeBase64 } from '../../../spec/diagrams/drawio-xml.ts';
import { DRAWIO_LIMIT } from './types.ts';

const pngPrefix = 'data:image/png;base64,';

type EditorAccess = { enabledByAdmin?: boolean; consented?: boolean };
type Snapshot = {
  pageIds: string[];
  preview: (index: number, png: Uint8Array<ArrayBuffer>) => Promise<void>;
  commit: (signal: AbortSignal) => Promise<void>;
};
type EditorHandlers = {
  authorize: () => Promise<boolean>;
  busy?: (blocked: boolean) => void;
  prepare: (xml: string) => Promise<Snapshot>;
  backupLocally: (xml: string) => void;
  saved: (latestUnsaved?: string) => void;
  confirmDiscard: () => boolean;
  close: () => void;
  failed: (error: unknown) => void;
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

function readPng(data: unknown) {
  if (typeof data !== 'string' || !data.startsWith(pngPrefix) || data.length > 14 * 1024 * 1024)
    throw new Error('PNG を取得できませんでした');
  const png = decodeBase64(data.slice(pngPrefix.length));
  if (!isPng(png) || png.length > DRAWIO_LIMIT) throw new Error('PNG の形式が不正です');
  return png;
}

type Pending = {
  xml: string;
  exit: boolean;
  snapshot: Snapshot;
  page: number;
  requestId?: string;
};

/** One immutable save, one correlated PNG at a time. Only the source XML and protocol parameters cross origins. */
export function createEditorProtocol(
  access: EditorAccess,
  target: Window | null,
  source: string,
  handlers: EditorHandlers,
  restoring = false,
  timeoutMs = 30_000
) {
  if (!editorUrl(access) || !target) return null;
  const frame = target;
  let latest = readXml(source);
  let saved = restoring ? '' : latest;
  let state: 'waiting' | 'authorizing' | 'loaded' | 'closed' = 'waiting';
  let preparing = false;
  let committing = false;
  let queued: { xml: string; exit: boolean } | undefined;
  let pending: Pending | undefined;
  let uncertain: Pending | undefined;
  let ongoing: AbortController | undefined;
  async function timed<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    ongoing = controller;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const reason = new DOMException('保存に時間がかかっています。もう一度保存するかXMLを取得してください。', 'TimeoutError');
        reject(reason);
        controller.abort(reason);
      }, timeoutMs);
    });
    try {
      return await Promise.race([run(controller.signal), timeout]);
    } finally {
      clearTimeout(timer);
      ongoing = undefined;
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  function send(message: object) {
    frame.postMessage(JSON.stringify(message), origin);
  }
  const active = () => state === 'loaded';
  const canLoad = () => state === 'authorizing';
  const dirty = () => state !== 'closed' && (latest !== saved || preparing || !!pending);
  function disconnect() {
    if (dirty()) handlers.backupLocally(latest);
  }
  function dispose() {
    state = 'closed';
    ongoing?.abort();
    handlers.busy?.(false);
    clearTimeout(timer);
    pending = queued = undefined;
  }
  function exit(modified = false) {
    // Once publication is in flight a discard would be misleading. Leave only after confirmed success.
    if (committing && pending) {
      pending.exit = true;
      return;
    }
    if (state === 'closed' || ((modified || dirty()) && !handlers.confirmDiscard())) return;
    dispose();
    handlers.close();
  }
  function exportNext(job: Pending) {
    const pageId = job.snapshot.pageIds[job.page];
    job.requestId = crypto.randomUUID();
    send({ action: 'export', format: 'png', xml: job.xml, ...(pageId ? { pageId } : {}), requestId: job.requestId });
    timer = setTimeout(() => {
      if (pending !== job) return;
      disconnect();
      pending = queued = undefined;
      handlers.busy?.(false);
      handlers.failed(new Error('PNGの応答がありません。保存を再試行するか、XMLを取得してください。'));
    }, timeoutMs);
  }
  async function save(xml: string, exit: boolean) {
    handlers.busy?.(true);
    if (uncertain) {
      // Reconcile lost receipts before preparing another version against a potentially stale head.
      pending = { ...uncertain, exit: xml === uncertain.xml && exit };
      if (xml !== uncertain.xml) queued = { xml, exit };
      return finish(pending);
    }
    preparing = true;
    try {
      const snapshot = await timed(() => handlers.prepare(xml));
      if (!active()) return;
      const ids = snapshot.pageIds;
      if (!ids.length || (ids.length > 1 && (ids.some((id) => !id) || new Set(ids).size !== ids.length)))
        throw new Error('複数ページのIDを識別できません。XMLを取得してファイルから保存してください。');
      pending = { xml, exit, snapshot, page: 0 };
      exportNext(pending);
    } finally {
      preparing = false;
    }
  }
  async function acceptPreview(job: Pending, data: Record<string, unknown>) {
    const reply = data.message;
    if (!job.requestId || !reply || typeof reply !== 'object' || !('requestId' in reply) || reply.requestId !== job.requestId) return;
    // Claim the response before awaiting any work: duplicate events must not stage or publish twice.
    job.requestId = undefined;
    clearTimeout(timer);
    if (data.error || data.format !== 'png') throw new Error('PNGを書き出せませんでした。');
    await timed(() => job.snapshot.preview(job.page, readPng(data.data)));
    if (!active()) return;
    if (++job.page < job.snapshot.pageIds.length) return exportNext(job);
    await finish(job);
  }
  async function finish(job: Pending) {
    committing = true;
    try {
      await timed((signal) => job.snapshot.commit(signal));
    } catch (err) {
      const retry =
        err instanceof TypeError ||
        err instanceof SyntaxError ||
        (err instanceof Error && (err.name === 'TimeoutError' || ('status' in err && Number(err.status) >= 500)));
      uncertain = retry ? job : undefined;
      throw err;
    } finally {
      committing = false;
    }
    if (!active() || pending !== job) return;
    uncertain = undefined;
    saved = job.xml;
    pending = undefined;
    handlers.saved(saved === latest ? undefined : latest);
    const next = queued;
    queued = undefined;
    if (next && next.xml !== saved) await save(next.xml, next.exit);
    else {
      handlers.busy?.(false);
      if ((job.exit || next?.exit) && latest === saved) exit();
    }
  }
  let markFrameReady!: () => void;
  const readySignal = new Promise<void>((resolve) => {
    markFrameReady = resolve;
  });
  // Frame readiness only establishes transport. The fresh server decision and
  // the local consent gate authorize disclosing the original bytes.
  const loadSource = readySignal.then(async () => {
    if (!canLoad() || !editorUrl(access)) return;
    try {
      const permit = await handlers.authorize();
      if (!canLoad()) return;
      if (permit !== true || !editorUrl(access)) throw new Error('現在の編集権限を確認できません。');
      state = 'loaded';
      send({ action: 'load', xml: latest, autosave: 1 });
    } catch (error) {
      dispose();
      handlers.failed(error);
    }
  });

  async function receive(event: MessageEvent) {
    if (state === 'closed' || event.origin !== origin || event.source !== frame || typeof event.data !== 'string') return;
    if (event.data.length > 64 * 1024 * 1024) return handlers.failed(new Error('応答サイズの上限を超えました。'));
    let payload: unknown;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    const data = payload as Record<string, unknown>;
    if (data.event === 'init' && state === 'waiting') {
      state = 'authorizing';
      markFrameReady();
      await loadSource;
      return;
    }
    if (!active()) return;
    if (data.event === 'exit') {
      exit(data.modified === true);
      return;
    }
    if (data.event === 'save' || data.event === 'autosave') {
      try {
        latest = readXml(data.xml);
      } catch (error) {
        handlers.failed(error);
        return;
      }
      handlers.backupLocally(latest);
      if (data.event !== 'save') return;
      if (pending || preparing) {
        queued = { xml: latest, exit: data.exit === true };
        return;
      }
    } else if (data.event !== 'export' || !pending) return;
    try {
      if (pending) await acceptPreview(pending, data);
      else await save(latest, data.exit === true);
    } catch (error) {
      if (!active()) return;
      clearTimeout(timer);
      disconnect();
      pending = queued = undefined;
      handlers.busy?.(false);
      handlers.failed(error);
    }
  }
  return { receive, disconnect, dispose, dirty, exit, xml: () => latest };
}
