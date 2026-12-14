import { existingDiagramRoom, type DiagramRoomBinding } from '../spec/diagrams/room-binding.ts';
import type { Bundle, Target } from './types.ts';

interface Binding {
  name: string;
  type: string;
  database_id?: string;
  bucket_name?: string;
  jurisdiction?: string;
  text?: string;
}
interface Session {
  jwt: string;
  buckets: string[][];
}

export function cloudflare(target: Target, token: string) {
  const root = 'https://api.cloudflare.com/client/v4/accounts/' + encodeURIComponent(target.account) + '/workers';
  const script = '/scripts/' + encodeURIComponent(target.name);
  async function request<T>(
    endpoint: string,
    body?: FormData | string | Uint8Array<ArrayBuffer>,
    credential = token,
    contentType?: string
  ) {
    const headers = new Headers({ Authorization: 'Bearer ' + credential });
    if (contentType) headers.set('Content-Type', contentType);
    else if (typeof body === 'string') headers.set('Content-Type', 'application/json');
    const response = await fetch(root + endpoint, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) throw new Error('Cloudflare API ' + response.status);
    const result = await response.json<{ success: boolean; result: T }>();
    if (!result.success) throw new Error('Cloudflare API request failed');
    return result.result;
  }
  async function current() {
    const data = await request<{ deployments: { versions: { version_id: string; percentage: number }[] }[] }>(script + '/deployments');
    const versions = data.deployments[0].versions;
    if (versions.length !== 1 || versions[0].percentage !== 100 || !versions[0].version_id) throw new Error('Expected a single deployment');
    return versions[0].version_id;
  }
  let verifiedRoom: DiagramRoomBinding | undefined;
  let checked = false;
  async function checkBindings(id: string) {
    const {
      resources: { bindings },
    } = await request<{ resources: { bindings: Binding[] } }>(script + '/versions/' + encodeURIComponent(id));
    const room = existingDiagramRoom(bindings, target.name);
    if (checked && room?.script_name !== verifiedRoom?.script_name) throw new Error('Diagram room binding changed');
    const db = bindings.find((b) => b.name === 'DB' && b.type === 'd1');
    const storage = bindings.find((b) => b.name === 'STORAGE' && b.type === 'r2_bucket');
    const model = bindings.find((b) => b.name === 'WORKERS_AI_MODEL' && b.type === 'plain_text');
    if (
      db?.database_id !== target.database ||
      storage?.bucket_name !== target.bucket ||
      (storage.jurisdiction || '') !== (target.jurisdiction || '') ||
      model?.text !== target.installer.model ||
      !bindings.some((b) => b.name === 'ASSETS' && b.type === 'assets') ||
      !bindings.some((b) => b.name === 'AI' && b.type === 'ai') ||
      !bindings.some((b) => b.name === 'TASKLOG_VERSION_METADATA' && b.type === 'version_metadata') ||
      bindings.some(
        (b) =>
          !['plain_text', 'json', 'secret_text', 'secret_key'].includes(b.type) &&
          b !== db &&
          b !== storage &&
          !(room && b.name === room.name && b.type === room.type) &&
          !(b.name === 'AI' && b.type === 'ai') &&
          !(b.name === 'ASSETS' && b.type === 'assets') &&
          !(b.name === 'TASKLOG_VERSION_METADATA' && b.type === 'version_metadata')
      )
    )
      throw new Error('Worker bindings differ from the registered installation');
    verifiedRoom = room;
    checked = true;
  }
  async function check(id: string) {
    await checkBindings(id);
    if ((await current()) !== id) throw new Error('Unexpected deployment');
  }
  async function assets(files: Bundle['assets']) {
    const manifest = Object.fromEntries(Object.entries(files).map(([name, { hash, size }]) => [name, { hash, size }]));
    const session = await request<Session>(script + '/assets-upload-session', JSON.stringify({ manifest }));
    if (!session.jwt) throw new Error('No upload session');
    if (!session.buckets.flat().length) return session.jwt;
    const byHash = new Map(Object.values(files).map((f) => [f.hash, f]));
    let completion: string | undefined;
    const single = singleFileMode(session.jwt);
    for (const bucket of session.buckets) {
      const form = new FormData();
      for (const hash of bucket) {
        const file = byHash.get(hash);
        if (!file) throw new Error('Unexpected asset requested');
        if (single) {
          const bytes = Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0));
          const answer = await request<{ jwt?: string }>('/assets/upload/' + hash, bytes, session.jwt, file.type);
          completion = answer.jwt || completion;
        } else form.append(hash, new Blob([file.data], { type: file.type }), hash);
      }
      if (!single) {
        const answer = await request<{ jwt?: string }>('/assets/upload?base64=true', form, session.jwt);
        completion = answer.jwt || completion;
      }
    }
    if (!completion) throw new Error('Incomplete asset upload');
    return completion;
  }
  async function upload(bundle: Bundle) {
    const jwt = await assets(bundle.assets);
    const form = new FormData();
    form.set(
      'metadata',
      JSON.stringify({
        main_module: 'index.js',
        compatibility_date: bundle.compatibility_date,
        compatibility_flags: bundle.compatibility_flags,
        keep_bindings: ['plain_text', 'json', 'secret_text', 'secret_key'],
        bindings: [
          ...(verifiedRoom ? [verifiedRoom] : []),
          { name: 'TASKLOG_VERSION_METADATA', type: 'version_metadata' },
          { name: 'DB', type: 'd1', id: target.database },
          { name: 'STORAGE', type: 'r2_bucket', bucket_name: target.bucket, jurisdiction: target.jurisdiction },
          { name: 'AI', type: 'ai' },
          { name: 'ASSETS', type: 'assets' },
        ],
        assets: { jwt, config: bundle.routing },
      })
    );
    for (const [name, text] of Object.entries(bundle.modules))
      form.append(name, new Blob([text], { type: 'application/javascript+module' }), name);
    const result = await request<{ id: string }>(script + '/versions?bindings_inherit=strict', form);
    if (!result.id) throw new Error('Missing uploaded version');
    await checkBindings(result.id);
    return result.id;
  }
  async function switchTo(id: string) {
    await request(script + '/deployments', JSON.stringify({ strategy: 'percentage', versions: [{ version_id: id, percentage: 100 }] }));
  }
  return { current, check, upload, switchTo };
}

// Wrangler accepts opaque session tokens and also supports the single-asset mode advertised in newer sessions.
function singleFileMode(jwt: string) {
  const part = jwt.split('.')[1];
  if (!part) return false;
  const data = JSON.parse(atob(part.replaceAll('-', '+').replaceAll('_', '/')));
  return data.wrangler_single_asset_uploads === true;
}
