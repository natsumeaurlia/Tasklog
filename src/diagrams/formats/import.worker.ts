import { readDiagramSource } from './read.ts';
import { checkSize, type DiagramFormat, type ImportResponse } from './types.ts';

// Keep the client's DOM tsconfig separate from worker-only globals.
const worker = self as unknown as {
  onmessage: (event: MessageEvent<unknown>) => void;
  postMessage: (data: ImportResponse, transfer?: Transferable[]) => void;
};

worker.onmessage = (event) => {
  // A dedicated worker has one owner endpoint; its MessageEvent has an empty origin in Chromium.
  // Do not accept a foreign-origin or Window/MessagePort-originated event.
  if (event.origin !== '' && event.origin !== self.location.origin) return;
  if (event.source !== null) return;
  const data = event.data;
  if (!data || typeof data !== 'object' || !('file' in data) || !(data.file instanceof Blob) || !('format' in data)) return;
  if (data.format !== 'drawio' && data.format !== 'mermaid' && data.format !== 'scene') return;
  void readFile(data.file, data.format);
};

async function readFile(file: Blob, format: DiagramFormat) {
  try {
    checkSize(format, file.size);
    const source = new Uint8Array(await file.arrayBuffer());
    const result = await readDiagramSource(format, source);
    worker.postMessage({ result }, [source.buffer, ...result.assets.map((asset) => asset.bytes.buffer)]);
  } catch (error) {
    worker.postMessage({ error: error instanceof Error ? error.message : '図を読み込めませんでした' });
  }
}
