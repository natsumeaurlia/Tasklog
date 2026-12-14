import { readDiagramSource } from './read.ts';
import { checkSize, type DiagramFormat, type ImportResponse } from './types.ts';

// Keep the client's DOM tsconfig separate from worker-only globals.
const worker = self as unknown as {
  onmessage: (event: MessageEvent<{ file: Blob; format: DiagramFormat }>) => void;
  postMessage: (data: ImportResponse, transfer?: Transferable[]) => void;
};

worker.onmessage = ({ data: { file, format } }) => {
  void readFile(file, format);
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
