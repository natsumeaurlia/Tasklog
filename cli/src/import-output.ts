import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Only replace the output once the complete export is on disk. */
export function writeAtomicChunks(outPath: string, chunks: Iterable<string>): void {
  const resolved = path.resolve(outPath);
  const dir = path.dirname(resolved);
  mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(resolved)}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`);
  try {
    const fd = openSync(tmpPath, 'wx', 0o600);
    try {
      for (const chunk of chunks) writeFileSync(fd, `${chunk}\n`, 'utf8');
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch (cleanupErr) {
      if (err instanceof Error && !err.cause) err.cause = cleanupErr;
    }
    throw err;
  }
}
