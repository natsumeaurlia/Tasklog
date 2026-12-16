import { digest } from '../spec/deployment.ts';
import { isUpgrade } from '../spec/build.ts';
import { MAX_RELEASE_BYTES, type Bundle, type Installer, type Release } from './types.ts';

const releases = 'https://github.com/natsumeaurlia/Tasklog/releases/download/';
const binary = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
class MissingManifest extends Error {}
async function download(version: string, file: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Expected a stable version');
  const response = await fetch(releases + 'v' + version + '/' + file, { redirect: 'follow', signal: AbortSignal.timeout(45000) });
  if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > MAX_RELEASE_BYTES) {
    await response.body?.cancel();
    if (file === 'update.json' && response.status === 404) throw new MissingManifest('Release unavailable');
    throw new Error('Release unavailable');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RELEASE_BYTES) {
      await reader.cancel();
      throw new Error('Release too large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
export async function findUpdate(
  installer: Installer,
  current: string,
  applied: string[],
  approved?: string
): Promise<Release | 'manual' | null> {
  const response = await fetch('https://registry.npmjs.org/tasklog-cli', {
    headers: { Accept: 'application/vnd.npm.install-v1+json' },
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('Registry unavailable');
  const { versions } = await response.json<{ versions: Record<string, unknown> }>();
  const newer = Object.keys(versions).filter((v) => isUpgrade(current, v));
  if (approved !== undefined && !newer.includes(approved)) throw new Error('承認した版が公開されていません');
  // Newest first. A newer release can require an intermediate one.
  let unavailable: unknown;
  for (const version of approved ? [approved] : newer.sort((a, b) => (isUpgrade(a, b) ? 1 : -1))) {
    try {
      const release = await manifest(installer, version);
      if (release.from === current && release.model === installer.model && applied.every((name) => release.names.includes(name)))
        return release;
    } catch (err) {
      if (approved === undefined && err instanceof MissingManifest) continue;
      unavailable ??= err;
    }
  }
  if (unavailable) throw unavailable;
  return newer.length ? 'manual' : null;
}
export async function manifest(installer: Installer, version: string): Promise<Release> {
  const response = await download(version, 'update.json');
  const { payload, signature }: { payload: string; signature: string } = JSON.parse(new TextDecoder().decode(response));
  const key = await crypto.subtle.importKey('spki', binary(installer.publicKey), 'Ed25519', false, ['verify']);
  if (!(await crypto.subtle.verify('Ed25519', key, binary(signature), new TextEncoder().encode(payload))))
    throw new Error('Invalid release signature');
  const data: Release = JSON.parse(payload);
  if (
    data.format !== 1 ||
    data.version !== version ||
    !/^[a-f0-9]{40}$/.test(data.commit) ||
    !/^[a-f0-9-]{36}$/.test(data.buildId) ||
    !/^[a-f0-9]{64}$/.test(data.integrity) ||
    !Array.isArray(data.names)
  )
    throw new Error('Invalid release');
  return data;
}
export async function downloadBundle(release: Release) {
  const bytes = await download(release.version, 'tasklog-worker.json');
  if ((await digest(bytes)) !== release.integrity) throw new Error('Invalid release digest');
  const bundle: Bundle = JSON.parse(new TextDecoder().decode(bytes));
  if (
    !bundle.modules['index.js'] ||
    !release.names.every((name) => Array.isArray(bundle.migrations[name])) ||
    !Object.values(bundle.modules).some((text) => text.includes(release.buildId)) ||
    !atob(bundle.assets['/index.html'].data).includes(`name="tasklog-build" content="${release.buildId}"`)
  )
    throw new Error('Invalid release content');
  return bundle;
}
